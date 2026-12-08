import { test, expect } from '@playwright/test';
import { parseDateText, parseAmount, parsePhone, parseQty, normalizeExtraction, hasOrderContent } from '../server/ocr/normalize.js';
import { geminiModels, geminiProvider, typhoonProvider, parseJsonLoose, OcrError, fixTyphoonFields } from '../server/ocr/providers.js';
import { runOcr, ocrStatus } from '../server/ocr/handler.js';
import { resolveThaiAddress } from '../server/ocr/thaiAddress.js';
import THAI_POSTCODES from '../server/ocr/thaiPostcodes.js';

const NOW = new Date('2026-11-25T00:00:00Z');
const good = {
  docType: 'order_form', billNumber: 'OD-1', orderDateText: '24/11/69', customerName: 'ทดสอบ หนึ่ง', phone: '0812345678', address: '1 ซอยทดสอบ',
  subDistrict: 'บางนา', district: 'บางนา', province: 'กรุงเทพมหานคร', postcode: '10260', shipDateText: '', items: [{ product: 'ตู้', size: '', color: 'ขาว' }],
  remark: '', total: '1,290', posNumber: 'P1', posTotal: '1290', uncertain: [],
};
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const fakeFetch = (responses, calls = []) => async (url, init) => {
  calls.push({ url, init, body: JSON.parse(init.body) });
  const r = responses.shift();
  return { ok: r.status === undefined || r.status < 400, status: r.status ?? 200, json: async () => r.json };
};

test('dates: Buddhist short/long years, Thai digits, impossible and implausible dates', () => {
  expect(parseDateText('14/7/69', NOW)).toBe('2026-07-14');
  // ชื่อเดือนไทย (เคสจริง: โมเดลคืน "13, พ.ค. 69" แล้วช่องวันที่ว่าง)
  expect(parseDateText('13, พ.ค. 69', NOW)).toBe('2026-05-13');
  expect(parseDateText('13 พ.ค. 69', NOW)).toBe('2026-05-13');
  expect(parseDateText('13/พ.ค./69', NOW)).toBe('2026-05-13');
  expect(parseDateText('1 มกราคม 2569', NOW)).toBe('2026-01-01');
  expect(parseDateText('3 ธค 68', NOW)).toBe('2025-12-03');
  expect(parseDateText('13 ไม่ใช่เดือน 69', NOW)).toBe('');
  expect(parseDateText('24/11/2569', NOW)).toBe('2026-11-24');
  expect(parseDateText('๒๔/๑๑/๖๙', NOW)).toBe('2026-11-24');
  expect(parseDateText('2026-11-24', NOW)).toBe('2026-11-24');
  expect(parseDateText('31/2/69', NOW)).toBe('');
  expect(parseDateText('1/1/50', NOW)).toBe('');
  expect(parseDateText('', NOW)).toBe('');
});

test('amounts and phone numbers are cleaned', () => {
  expect(parseAmount('15,350.00')).toBe('15350');
  expect(parseAmount('฿ 1,290 บาท')).toBe('1290');
  expect(parseAmount('abc')).toBe('');
  expect(parsePhone('081-234-5678')).toBe('0812345678');
  expect(parsePhone('+66 81 234 5678')).toBe('0812345678');
});

test('a clean extraction has no uncertain fields and high confidence', () => {
  const r = normalizeExtraction(good, NOW);
  expect(r.orderDate).toBe('2026-11-24');
  expect(r.total).toBe('1290');
  expect(r.uncertain).toEqual([]);
  expect(r.confidence).toBe(98);
});

test('rule failures and model-declared doubts become uncertain fields; confidence comes from the rules', () => {
  const r = normalizeExtraction({ ...good, phone: '08123', postcode: '102', orderDateText: '99/9/99', uncertain: ['customerName', 'orderDateText', 'bogus'] }, NOW);
  expect(r.uncertain.sort()).toEqual(['customerName', 'orderDate', 'phone', 'postcode'].sort());
  expect(r.confidence).toBe(98 - 9 * 4);
  const other = normalizeExtraction({ ...good, docType: 'receipt_only' }, NOW);
  expect(other.confidence).toBeLessThanOrEqual(50);
});

test('JSON in fences or surrounded by text can be parsed; garbage is rejected', () => {
  expect(parseJsonLoose('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  expect(parseJsonLoose('here you go {"a":2} thanks')).toEqual({ a: 2 });
  expect(() => parseJsonLoose('no json')).toThrow(OcrError);
});

test('Gemini request carries the key in a header, the image inline and a response schema', async () => {
  const calls = [];
  const f = fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } }], calls);
  const out = await geminiProvider({ base64: 'QUJD', mime: 'image/jpeg' }, { GEMINI_API_KEY: 'k-secret', GEMINI_MODEL: 'm-1' }, f);
  expect(out.raw.billNumber).toBe('OD-1');
  expect(calls[0].url).toContain('/models/m-1:generateContent');
  expect(calls[0].url).not.toContain('k-secret');
  expect(calls[0].init.headers['x-goog-api-key']).toBe('k-secret');
  const parts = calls[0].body.contents[0].parts;
  expect(parts[1].inline_data).toEqual({ mime_type: 'image/jpeg', data: 'QUJD' });
  expect(calls[0].body.generationConfig.responseMimeType).toBe('application/json');
  expect(calls[0].body.generationConfig.responseSchema.properties.items.type).toBe('ARRAY');
  expect(calls[0].body.generationConfig).not.toHaveProperty('temperature');
});

test('Gemini default model is current and temperature is only sent when configured', async () => {
  const calls = [];
  const ok = () => ({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } });
  await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k' }, fakeFetch([ok()], calls));
  expect(calls[0].url).toContain('/models/gemini-flash-lite-latest:generateContent');
  await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', GEMINI_TEMPERATURE: '0.2' }, fakeFetch([ok()], calls));
  expect(calls[1].body.generationConfig.temperature).toBe(0.2);
});

test('Gemini errors become clear Thai messages with the right status', async () => {
  const env = { GEMINI_API_KEY: 'k' };
  await expect(geminiProvider({ base64: 'QQ==', mime: 'image/png' }, {}, fakeFetch([]))).rejects.toMatchObject({ status: 503 });
  await expect(geminiProvider({ base64: 'QQ==', mime: 'image/png' }, env, fakeFetch([{ status: 429 }]))).rejects.toMatchObject({ status: 429, message: expect.stringContaining('โควตา') });
  await expect(geminiProvider({ base64: 'QQ==', mime: 'image/png' }, env, fakeFetch([{ status: 403 }]))).rejects.toThrow('คีย์');
  await expect(geminiProvider({ base64: 'QQ==', mime: 'image/png' }, env, fakeFetch([{ json: { candidates: [] } }]))).rejects.toThrow('ไม่ได้ตอบ');
});

test('Typhoon makes an OCR call with the image, then a structuring call with the OCR text', async () => {
  const calls = [];
  const f = fakeFetch([{ json: { choices: [{ message: { content: 'บิล OD-1 ...' } }] } }, { json: { choices: [{ message: { content: JSON.stringify(good) } }] } }], calls);
  const out = await typhoonProvider({ dataUrl: png }, { TYPHOON_API_KEY: 'tk' }, f);
  expect(out.raw.customerName).toBe('ทดสอบ หนึ่ง');
  expect(out.rawText).toBe('บิล OD-1 ...');
  expect(calls[0].init.headers.authorization).toBe('Bearer tk');
  expect(calls[0].body.messages[0].content[1].image_url.url).toBe(png);
  expect(calls[1].body.messages[1].content).toContain('บิล OD-1 ...');
});

test('runOcr validates the image, picks the provider and never leaks the key or the image', async () => {
  const f = fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } }]);
  const env = { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k-secret' };
  const out = await runOcr({ image: png }, env, f, NOW);
  expect(out.provider).toBe('gemini');
  expect(out.demo).toBe(false);
  expect(out.orderDate).toBe('2026-11-24');
  expect(JSON.stringify(out)).not.toContain('k-secret');
  expect(JSON.stringify(out)).not.toContain('iVBOR');
  await expect(runOcr({ image: 'data:text/plain;base64,QUJD' }, env, f)).rejects.toMatchObject({ status: 400 });
  await expect(runOcr({}, env, f)).rejects.toMatchObject({ status: 400 });
  await expect(runOcr({ image: `data:image/png;base64,${'A'.repeat(12 * 1024 * 1024)}` }, env, f)).rejects.toMatchObject({ status: 413 });
  await expect(runOcr({ image: png }, { OCR_PROVIDER: 'nope' }, f)).rejects.toMatchObject({ status: 500 });
});

test('status reports whether the selected provider has its key; no provider means OCR is off', () => {
  expect(ocrStatus({})).toMatchObject({ provider: 'none', demo: false, configured: false, known: true });
  expect(ocrStatus({ OCR_PROVIDER: 'mock' })).toMatchObject({ demo: true, configured: true });
  expect(ocrStatus({ OCR_PROVIDER: 'gemini' })).toMatchObject({ configured: false });
  expect(ocrStatus({ OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'x' })).toMatchObject({ configured: true, demo: false });
});

test('Gemini skips a busy/missing model to the next one right away, and gives the busy pass one more try', async () => {
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const env = { GEMINI_API_KEY: 'k', OCR_RETRY_DELAY_MS: '0' };
  let calls = [];
  // รุ่นเดียว: ไม่ว่าง → รออีกรอบ → สำเร็จ
  let out = await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, env, fakeFetch([{ status: 503 }, ok], calls));
  expect(out.raw.billNumber).toBe('OD-1');
  expect(calls).toHaveLength(2);
  // ไม่ว่างทั้งสองรอบ → ข้อความบอกว่าไม่ว่าง (ไม่ใช่ "ตอบช้า")
  calls = [];
  await expect(geminiProvider({ base64: 'QUJD', mime: 'image/png' }, env, fakeFetch([{ status: 503 }, { status: 503 }], calls))).rejects.toMatchObject({ status: 503, message: expect.stringContaining('ไม่ว่าง') });
  expect(calls).toHaveLength(2);
  // หลายรุ่น: รุ่นแรกไม่ว่าง/ไม่มี → ไปรุ่นถัดไปทันที ไม่ลองรุ่นเดิมซ้ำ · ผลบอกรุ่นที่ตอบจริง
  for (const first of [503, 404, 429]) {
    calls = [];
    out = await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { ...env, GEMINI_MODELS: 'big-m, lite-m' }, fakeFetch([{ status: first }, ok], calls));
    expect(calls.map(c => c.url.match(/models\/([^:]+)/)[1])).toEqual(['big-m', 'lite-m']);
    expect(out.model).toBe('lite-m');
  }
  // ไม่ตั้ง GEMINI_MODELS = GEMINI_MODEL แล้ว GEMINI_FALLBACK_MODEL (ไม่ซ้ำ)
  expect(geminiModels({ GEMINI_MODEL: 'a', GEMINI_FALLBACK_MODEL: 'b' })).toEqual(['a', 'b']);
  expect(geminiModels({ GEMINI_MODEL: 'a', GEMINI_FALLBACK_MODEL: 'a' })).toEqual(['a']);
  expect(geminiModels({ GEMINI_MODELS: ' x , y ,,x', GEMINI_MODEL: 'a' })).toEqual(['x', 'y']);
  expect(geminiModels({})).toEqual(['gemini-flash-lite-latest']);
});

test('an answer from the backup model highlights every handwritten field for checking', async () => {
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const env = { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', GEMINI_MODELS: 'big-m,lite-m', OCR_RETRY_DELAY_MS: '0' };
  const viaBackup = await runOcr({ image: png }, env, fakeFetch([{ status: 503 }, ok]), NOW);
  expect(viaBackup).toMatchObject({ model: 'lite-m', fallback: true });
  expect(viaBackup.uncertain).toEqual(expect.arrayContaining(['customerName', 'phone', 'address', 'items', 'total']));
  expect(viaBackup.confidence).toBeLessThan(80);
  const viaFirst = await runOcr({ image: png }, env, fakeFetch([ok]), NOW);
  expect(viaFirst).toMatchObject({ model: 'big-m', fallback: false, uncertain: [] });
});

test('a slow first model is cut off early enough that the backup still gets its turn', async () => {
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const seen = [];
  const f = (url, init) => {
    seen.push(url);
    if (url.includes('slow-m')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    return Promise.resolve({ ok: true, status: 200, json: async () => ok.json });
  };
  const t0 = Date.now();
  const out = await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', GEMINI_MODELS: 'slow-m,lite-m', OCR_BUDGET_MS: '2500', OCR_FALLBACK_RESERVE_MS: '1500' }, f);
  expect(out.model).toBe('lite-m');
  expect(Date.now() - t0).toBeLessThan(2000);
});

test('Gemini does not retry on errors that retrying cannot fix', async () => {
  const calls = [];
  await expect(geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', OCR_RETRY_DELAY_MS: '0' }, fakeFetch([{ status: 403 }], calls))).rejects.toMatchObject({ status: 502 });
  expect(calls).toHaveLength(1);
});

test('Gemini asks for low thinking by default (fast enough for extraction) and drops it if the model rejects it', async () => {
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const cfg = call => JSON.parse(call.init.body).generationConfig;
  let calls = [];
  await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k' }, fakeFetch([ok], calls));
  expect(cfg(calls[0]).thinkingConfig).toEqual({ thinkingLevel: 'low' });
  calls = [];
  await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', GEMINI_THINKING_LEVEL: 'default' }, fakeFetch([ok], calls));
  expect(cfg(calls[0]).thinkingConfig).toBeUndefined();
  calls = [];
  const out = await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k' }, fakeFetch([{ status: 400 }, ok], calls));
  expect(out.raw.billNumber).toBe('OD-1');
  expect(calls).toHaveLength(2);
  expect(cfg(calls[1]).thinkingConfig).toBeUndefined();
  calls = [];
  await expect(geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k' }, fakeFetch([{ status: 400 }, { status: 400 }], calls))).rejects.toMatchObject({ status: 502 });
  expect(calls).toHaveLength(2);
});

test('without OCR_TIMEOUT_MS one Gemini call may use the whole budget (real reads take 25–35s, more than the old 20s cap)', async () => {
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const slowOk = (url, init) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve({ ok: true, status: 200, json: async () => ok.json }), 300);
    init.signal.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); });
  });
  const out = await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', OCR_BUDGET_MS: '2000' }, slowOk);
  expect(out.raw.billNumber).toBe('OD-1');
  await expect(geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', OCR_BUDGET_MS: '2000', OCR_TIMEOUT_MS: '100' }, slowOk)).rejects.toMatchObject({ status: 504 });
});

test('Gemini gives up within the time budget instead of hanging past the Vercel limit; the request carries an abort signal', async () => {
  const hang = calls => (url, init) => new Promise((_, reject) => { calls.push({ url }); init.signal.addEventListener('abort', () => reject(init.signal.reason)); });
  let calls = [];
  const t0 = Date.now();
  await expect(geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k', OCR_TIMEOUT_MS: '30', OCR_BUDGET_MS: '1200', GEMINI_FALLBACK_MODEL: 'backup-m' }, hang(calls)))
    .rejects.toMatchObject({ status: 504, message: expect.stringContaining('ช้าเกินไป') });
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(calls.length).toBeGreaterThanOrEqual(1);
  const ok = { json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } };
  const seen = [];
  await geminiProvider({ base64: 'QUJD', mime: 'image/png' }, { GEMINI_API_KEY: 'k' }, fakeFetch([ok], seen));
  expect(seen[0].init.signal).toBeInstanceOf(AbortSignal);
});

test('an OCR timeout still saves the order with the photo and reports the reason', async () => {
  const { handle } = await import('../server/router.js');
  const { fakeSupabase, URL_, ANON, NOW: now } = await import('./helpers/fakeSupabase.js');
  const sb = fakeSupabase();
  const slowGemini = async (url, init) => {
    if (String(url).includes('generativelanguage')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    return sb.fetchImpl(url, init);
  };
  const env = { SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON, OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', OCR_TIMEOUT_MS: '20', OCR_BUDGET_MS: '200', OCR_RETRY_DELAY_MS: '0' };
  const headers = { 'content-type': 'application/json', host: 'app.test' };
  const login = await handle({ method: 'POST', path: '/api/auth/login', headers, body: { email: 'staff@example.com', password: 'pw' }, env, fetchImpl: slowGemini, now });
  const cookie = login.cookies[0].split(';')[0];
  const out = await handle({ method: 'POST', path: '/api/orders', headers: { ...headers, cookie }, body: { image: png, branch: 'สยาม' }, env, fetchImpl: slowGemini, now });
  expect(out.status).toBe(201);
  expect(out.body.order.ocrStatus).toBe('failed');
  expect(out.body.ocrError).toContain('ช้าเกินไป');
  expect(sb.db.runs[0]).toMatchObject({ ok: false, http_status: 504 });
});

test('retry OCR fills only the blank fields of a failed order, keeps what staff typed, and logs the run', async () => {
  const { handle } = await import('../server/router.js');
  const { fakeSupabase, URL_, ANON, NOW: now } = await import('./helpers/fakeSupabase.js');
  const sb = fakeSupabase();
  let geminiUp = false;
  const ok = { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] };
  const f = async (url, init) => {
    if (String(url).includes('generativelanguage')) return geminiUp ? { ok: true, status: 200, json: async () => ok } : { ok: false, status: 503, json: async () => ({}) };
    return sb.fetchImpl(url, init);
  };
  const env = { SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON, OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', OCR_RETRY_DELAY_MS: '0' };
  const headers = { 'content-type': 'application/json', host: 'app.test' };
  const login = await handle({ method: 'POST', path: '/api/auth/login', headers, body: { email: 'staff@example.com', password: 'pw' }, env, fetchImpl: f, now });
  const h = { ...headers, cookie: login.cookies[0].split(';')[0] };
  const call = (method, path, body) => handle({ method, path, headers: h, body, env, fetchImpl: f, now });

  const created = await call('POST', '/api/orders', { image: png, branch: 'สยาม' });
  expect(created.body.order.ocrStatus).toBe('failed');
  expect(created.body.ocrError).toContain('ไม่ว่าง');
  const id = created.body.order.id;
  const saved = await call('PATCH', `/api/orders/${id}`, { version: created.body.order.version, fields: { customerName: 'พิมพ์เอง' } });

  // Gemini ยังไม่ว่าง → บอกเหตุผล ใบไม่เปลี่ยน
  let r = await call('POST', `/api/orders/${id}/ocr`, { version: saved.body.version });
  expect(r.status).toBe(200);
  expect(r.body.ocrError).toContain('ไม่ว่าง');
  expect(r.body.order.ocrStatus).toBe('failed');

  geminiUp = true;
  r = await call('POST', `/api/orders/${id}/ocr`, { version: saved.body.version });
  expect(r.status).toBe(200);
  expect(r.body.ocrError).toBe('');
  expect(r.body.order).toMatchObject({ ocrStatus: 'done', customerName: 'พิมพ์เอง', billNumber: good.billNumber, phone: '0812345678' });
  expect(r.body.order.items.length).toBe(good.items.length);
  expect(sb.db.runs.map(x => x.ok)).toEqual([false, false, true]);
  expect(sb.db.events.filter(e => e.action === 'ocr_retried').map(e => e.details.ok)).toEqual([false, true]);

  // อ่านสำเร็จแล้วกดซ้ำไม่ได้ · เวอร์ชันเก่าถูกปฏิเสธ
  expect((await call('POST', `/api/orders/${id}/ocr`, { version: r.body.order.version })).status).toBe(409);
  expect((await call('POST', `/api/orders/${id}/ocr`, { version: 1 })).status).toBe(409);
});

test('demo provider is refused unless explicitly allowed, and OCR can be switched off', async () => {
  await expect(runOcr({ image: png }, { OCR_PROVIDER: 'mock' }, fakeFetch([]))).rejects.toMatchObject({ status: 503, message: expect.stringContaining('สาธิต') });
  const out = await runOcr({ image: png }, { OCR_PROVIDER: 'mock', OCR_ALLOW_MOCK: '1' }, fakeFetch([]), NOW);
  expect(out.demo).toBe(true);
  expect(out.model).toBe('mock');
  await expect(runOcr({ image: png }, {}, fakeFetch([]))).rejects.toMatchObject({ status: 503 });
});

test('several photos of one order go to Gemini in one request; Typhoon reads each and joins the text', async () => {
  const gCalls = [];
  const g = await runOcr({ images: [png, png] }, { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', OCR_BACKUP: 'none' }, fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } }], gCalls), NOW);
  expect(g.customerName).toBe(good.customerName);
  expect(gCalls[0].body.contents[0].parts.filter(p => p.inline_data)).toHaveLength(2);
  const tCalls = [];
  const t = await typhoonProvider({ dataUrl: png, images: [{ dataUrl: png }, { dataUrl: png }] }, { TYPHOON_API_KEY: 'tk' }, fakeFetch([
    { json: { choices: [{ message: { content: 'CENTRAL Rcpt 222 - 118151' } }] } },
    { json: { choices: [{ message: { content: 'ใบรับรายการสั่งซื้อ Central x Bebeplay' } }] } },
    { json: { choices: [{ message: { content: JSON.stringify({ ...good, docType: 'other', formTitle: '' }) } }] } },
  ], tCalls));
  expect(tCalls).toHaveLength(3);
  expect(t.rawText).toContain('=== PHOTO 2 ===');
  expect(t.raw).toMatchObject({ docType: 'order_form', formTitle: 'ใบรับรายการสั่งซื้อ Bebeplay' }); // หัวตารางอยู่ในรูปที่ 2
  await expect(runOcr({ images: [png, png, png, png, png] }, { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' }, fakeFetch([]))).rejects.toMatchObject({ status: 400 });
});

test('item quantity comes from the POS receipt; missing or odd values stay blank', () => {
  expect(parseQty('1')).toBe('1');
  expect(parseQty(' 2 x ')).toBe('2');
  expect(parseQty('๓')).toBe('3');
  expect(parseQty('')).toBe('');
  expect(parseQty('0')).toBe('');
  expect(parseQty('1.5')).toBe('');
  expect(parseQty(undefined)).toBe('');
  const x = normalizeExtraction({ ...good, items: [{ product: 'ของเล่น สไลเดอร์', size: '', color: 'เทา ขาว', qty: '1' }, { product: 'แผ่นเสริมสไลเดอร์', size: '', color: '' }] }, NOW);
  expect(x.items.map(i => i.qty)).toEqual(['1', '']);
});

test('a flyer with nothing written on it has no order content', () => {
  const empty = normalizeExtraction({ docType: 'order_form', formTitle: 'ใบส่งซื้อสินค้า Bebeplay', items: [] }, NOW);
  expect(hasOrderContent(empty)).toBe(false);
  expect(hasOrderContent(normalizeExtraction(good, NOW))).toBe(true);
  expect(hasOrderContent(null)).toBe(false);
});

test('Typhoon: the old form heading "ใบรับรายการสั่งซื้อ Central x Bebeplay" counts as an order form', () => {
  const r = fixTyphoonFields({ docType: 'อื่นๆ', formTitle: '' }, 'สแกนเพื่อกรอก ชื่อ-ที่อยู่ในการจัดส่ง วันที่สั่งซื้อ 6/5/69 เลขที่บิล RCPT 222-118151 ตัวอย่าง ใบรับรายการสั่งซื้อ Central x Bebeplay');
  expect(r.docType).toBe('order_form');
  expect(r.formTitle).toBe('ใบรับรายการสั่งซื้อ Bebeplay');
});

test('only a Bebeplay order-form header counts for LINE intake', async () => {
  const { isBebeplayOrderForm } = await import('../server/ocr/normalize.js');
  const f = (formTitle, docType = 'order_form') => isBebeplayOrderForm({ docType, formTitle });
  expect(f('ใบส่งซื้อสินค้า Bebeplay')).toBe(true);
  expect(f('ใบสั่งซื้อสินค้า  BEBE PLAY')).toBe(true);
  expect(f('Central x Bebeplay ใบส่งซื้อสินค้า')).toBe(true);
  expect(f('ตัวอย่าง ใบรับรายการสั่งซื้อ Central x Bebeplay')).toBe(true);
  expect(f('ใบรับรายการสั่งซื้อ Central x Bebeplay')).toBe(true);
  expect(f('ใบส่งซื้อสินค้า')).toBe(false);
  expect(f('CENTRAL เก้าอี้ทานข้าวเปลไกว รุ่น 2IN1')).toBe(false);
  expect(f('ใบเสร็จรับเงิน Bebeplay')).toBe(false);
  expect(f('ใบสั่งซื้อสินค้า ร้านอื่น')).toBe(false);
  expect(f('ใบส่งซื้อสินค้า Bebeplay', 'receipt_only')).toBe(false);
  expect(isBebeplayOrderForm(null)).toBe(false);
});

test('Typhoon structuring asks for JSON; Thai docType and a dropped brand are fixed from the OCR text', async () => {
  const calls = [];
  const ocr = '<p>ใบส่งซื้อสินค้า</p><p>bebeplay</p> เลขที่ OD-1 ...';
  const f = fakeFetch([{ json: { choices: [{ message: { content: ocr } }] } }, { json: { choices: [{ message: { content: JSON.stringify({ ...good, docType: 'ใบส่งซื้อสินค้า', formTitle: 'ใบส่งซื้อสินค้า' }) } }] } }], calls);
  const out = await typhoonProvider({ dataUrl: png }, { TYPHOON_API_KEY: 'tk' }, f);
  expect(calls[1].body.response_format).toEqual({ type: 'json_object' });
  expect(out.raw.docType).toBe('order_form');
  expect(out.raw.formTitle).toBe('ใบส่งซื้อสินค้า Bebeplay');
  const { isBebeplayOrderForm } = await import('../server/ocr/normalize.js');
  expect(isBebeplayOrderForm(normalizeExtraction(out.raw, NOW))).toBe(true);
  // ไม่มีชื่อแบรนด์บนหัวกระดาษ = ไม่เติมให้ (ตัวกรอง LINE ต้องทิ้งได้เหมือนเดิม)
  expect(fixTyphoonFields({ docType: 'order_form', formTitle: 'ใบสั่งซื้อสินค้า' }, 'ใบสั่งซื้อสินค้า ร้านอื่น').formTitle).toBe('ใบสั่งซื้อสินค้า');
  expect(fixTyphoonFields({ docType: 'ใบเสร็จรับเงิน' }, 'ใบเสร็จรับเงิน 7-11').docType).toBe('receipt_only');
  expect(fixTyphoonFields({ docType: 'something' }, 'hello').docType).toBe('other');
  expect(fixTyphoonFields({ docType: 'order_form', formTitle: 'Central x Bebeplay ใบส่งซื้อสินค้า' }, 'ใบส่งซื้อสินค้า bebeplay').formTitle).toBe('Central x Bebeplay ใบส่งซื้อสินค้า');
});

test('when Gemini fails, Typhoon answers in the same request and handwriting is flagged for checking', async () => {
  const typhoonOk = [{ json: { choices: [{ message: { content: 'ใบส่งซื้อสินค้า Bebeplay OD-1' } }] } }, { json: { choices: [{ message: { content: JSON.stringify(good) } }] } }];
  const env = { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', TYPHOON_API_KEY: 't', OCR_RETRY_DELAY_MS: '0' };
  expect(ocrStatus(env).backup).toBe('typhoon');
  expect(ocrStatus({ ...env, OCR_BACKUP: 'none' }).backup).toBe(null);
  expect(ocrStatus({ OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' }).backup).toBe(null);
  const calls = [];
  const out = await runOcr({ image: png }, env, fakeFetch([{ status: 429 }, ...typhoonOk], calls), NOW);
  expect(calls.map(c => new URL(c.url).hostname)).toEqual(['generativelanguage.googleapis.com', 'api.opentyphoon.ai', 'api.opentyphoon.ai']);
  expect(out).toMatchObject({ provider: 'typhoon', fallback: true, billNumber: 'OD-1' });
  expect(out.uncertain).toEqual(expect.arrayContaining(['customerName', 'phone']));
  // Gemini ตอบได้ = ไม่แตะ Typhoon
  const calls2 = [];
  const viaGemini = await runOcr({ image: png }, env, fakeFetch([{ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] } }], calls2), NOW);
  expect(viaGemini.provider).toBe('gemini');
  expect(calls2).toHaveLength(1);
  // ทั้งคู่ล้ม = บอกสาเหตุของ Gemini
  await expect(runOcr({ image: png }, env, fakeFetch([{ status: 429 }, { status: 503 }]), NOW)).rejects.toMatchObject({ status: 429 });
  // รูปผิดประเภทไม่ถูกส่งต่อ
  await expect(runOcr({ image: 'data:text/plain;base64,QUJD' }, env, fakeFetch([]), NOW)).rejects.toMatchObject({ status: 400 });
});

test('a slow Gemini still leaves time for Typhoon inside the shared budget', async () => {
  const f = (url, init) => {
    if (url.includes('googleapis')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    const content = url && init.body.includes('image_url') ? 'ใบส่งซื้อสินค้า Bebeplay' : JSON.stringify(good);
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
  };
  const t0 = Date.now();
  const out = await runOcr({ image: png }, { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', TYPHOON_API_KEY: 't', OCR_BUDGET_MS: '8000', OCR_BACKUP_RESERVE_MS: '6000' }, f, NOW);
  expect(out.provider).toBe('typhoon');
  expect(Date.now() - t0).toBeLessThan(4000);
});

test('the admin-picked reader overrides OCR_PROVIDER; unknown, keyless or missing settings fall back to the env', async () => {
  const { loadOcrChoice, applyOcrSetting } = await import('../server/ocrSetting.js');
  const env = { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'g', TYPHOON_API_KEY: 't' };
  const dbWith = value => ({ rest: async () => (value === undefined ? [] : [{ value }]) });
  expect(await loadOcrChoice(dbWith('typhoon'), 'tk', env)).toBe('typhoon');
  expect(await loadOcrChoice(dbWith('mock'), 'tk', env)).toBe(null);
  expect(await loadOcrChoice(dbWith('typhoon'), 'tk', { OCR_PROVIDER: 'gemini', GEMINI_API_KEY: 'g' })).toBe(null);
  expect(await loadOcrChoice(dbWith(undefined), 'tk', env)).toBe(null);
  const missing = { rest: async () => { throw Object.assign(new Error('x'), { code: 'PGRST205', status: 404 }); } };
  expect(await loadOcrChoice(missing, 'tk', env)).toBe(null);
  const ctx = { db: dbWith('typhoon'), env, auth: { token: 'tk' } };
  await applyOcrSetting(ctx);
  expect(ocrStatus(ctx.env)).toMatchObject({ provider: 'typhoon', backup: 'gemini', configured: true });
  expect(ocrStatus(env)).toMatchObject({ provider: 'gemini', backup: 'typhoon', available: { gemini: true, typhoon: true } });
});

// ---------- ที่อยู่: ยึดรหัสไปรษณีย์เป็นหลัก ----------
const addr = (subDistrict, district, province, postcode) => resolveThaiAddress({ subDistrict, district, province, postcode });

test('the postcode narrows the area, so misread handwriting snaps to the real place names', () => {
  // สะกดเพี้ยนเล็กน้อย + คำนำหน้า + ชื่อย่อจังหวัด → ชื่อจริงในพื้นที่ของรหัส โดยไม่ต้องไฮไลต์
  expect(addr('บางนาเหนิอ', 'บางบา', 'กทม.', '10260')).toEqual({ subDistrict: 'บางนาเหนือ', district: 'บางนา', province: 'กรุงเทพมหานคร', postcode: '10260', uncertain: [] });
  expect(addr('ต.บางพลีใหย่', 'อ.บางพลี', 'จ.สมุทรปรากาน', '10540')).toMatchObject({ subDistrict: 'บางพลีใหญ่', district: 'บางพลี', province: 'สมุทรปราการ', uncertain: [] });
  // "อ.เมือง" และชื่อจังหวัดแบบย่อ ถูกเติมให้เต็มจากรหัส
  expect(addr('สวนใหญ่', 'เมือง', 'นนทบุรี', '11000')).toMatchObject({ district: 'เมืองนนทบุรี', province: 'นนทบุรี', uncertain: [] });
  expect(addr('ประตูชัย', 'พระนครศรีอยุธยา', 'อยุธยา', '13000')).toMatchObject({ province: 'พระนครศรีอยุธยา', uncertain: [] });
  // อ่านอำเภอ/จังหวัดไม่ออกเลย → เดาจากรหัส (รหัสนี้มีอำเภอเดียว จังหวัดเดียว)
  expect(addr('', '', '', '11000')).toMatchObject({ district: 'เมืองนนทบุรี', province: 'นนทบุรี', uncertain: [] });
});

test('a correct address is never changed or flagged, including old sub-district names that were later split', () => {
  expect(addr('บางจาก', 'พระโขนง', 'กรุงเทพมหานคร', '10260').uncertain).toEqual([]);
  // ตำบลชื่อเกือบเหมือนกันในรหัสเดียวกัน: สะกดตรงตัวไหนใช้ตัวนั้น
  expect(addr('ห้วยราช', 'ห้วยราช', 'บุรีรัมย์', '31000')).toMatchObject({ subDistrict: 'ห้วยราช', uncertain: [] });
  expect(addr('ห้วยราชา', 'ห้วยราช', 'บุรีรัมย์', '31000')).toMatchObject({ subDistrict: 'ห้วยราชา', uncertain: [] });
  // "แขวงบางนา" ถูกแบ่งเป็น บางนาเหนือ/บางนาใต้ — เลือกแทนไม่ได้ คงตามที่เขียน ไม่ไฮไลต์
  expect(addr('บางนา', 'บางนา', 'กรุงเทพมหานคร', '10260')).toEqual({ subDistrict: 'บางนา', district: 'บางนา', province: 'กรุงเทพมหานคร', postcode: '10260', uncertain: [] });
});

test('when the words cannot be matched inside the postcode area they are kept and highlighted, never silently guessed', () => {
  const junk = addr('กขคงจ', '', '', '10260');
  expect(junk).toMatchObject({ subDistrict: 'กขคงจ', province: 'กรุงเทพมหานคร' }); // จังหวัดยังเดาจากรหัสได้ · เขตมีสองตัวเลือก จึงไม่เดา
  expect(junk.district).toBe('');
  expect(junk.uncertain).toEqual(['subDistrict']);
  // แก้ได้แต่เหมือนไม่มาก → แก้ให้และไฮไลต์ไว้ตรวจ
  const weak = addr('พระขนต', 'พระโขนง', 'กรุงเทพมหานคร', '10260');
  expect(weak.subDistrict).toBe('พระโขนงใต้');
  expect(weak.uncertain).toEqual(['subDistrict']);
});

test('a postcode that disagrees with clearly written names is treated as the misread part, and always highlighted', () => {
  // รหัสผิดหลักเดียว (10250 ↔ 10260) และชื่อตรงกับพื้นที่จริง → แก้รหัสตามชื่อ
  expect(addr('บางจาก', 'พระโขนง', 'กรุงเทพฯ', '10250')).toEqual({ subDistrict: 'บางจาก', district: 'พระโขนง', province: 'กรุงเทพมหานคร', postcode: '10260', uncertain: ['postcode'] });
  // รหัสขาดหนึ่งหลัก → เติมจากชื่อ
  expect(addr('ลาดพร้าว', 'ลาดพร้าว', 'กรุงเทพมหานคร', '1023')).toMatchObject({ postcode: '10230', uncertain: ['postcode'] });
  // รหัสห่างจากชื่อมาก → ไม่แตะรหัส ไม่ทับชื่อด้วยพื้นที่ของรหัส
  expect(addr('ศรีราชา', 'ศรีราชา', 'ชลบุรี', '10260')).toEqual({ subDistrict: 'ศรีราชา', district: 'ศรีราชา', province: 'ชลบุรี', postcode: '10260', uncertain: ['postcode'] });
  // จังหวัดชัดว่าเป็นที่อื่น แต่ตำบล/อำเภออ่านไม่ออก → ไม่เดา ให้ตรวจทั้งจังหวัดและรหัส
  expect(addr('', '', 'เชียงใหม่', '10260')).toEqual({ subDistrict: '', district: '', province: 'เชียงใหม่', postcode: '10260', uncertain: ['province', 'postcode'] });
  // รหัส 5 หลักที่ไม่มีในประเทศ
  expect(addr('บางนา', 'บางนา', 'กรุงเทพมหานคร', '99999').uncertain).toEqual(['postcode']);
  // ไม่มีรหัสเลย → ไม่เติมรหัสเอง (ช่องว่างถูกจับโดยกฎตรวจอยู่แล้ว)
  expect(addr('บางจาก', 'พระโขนง', 'กรุงเทพมหานคร', '')).toMatchObject({ postcode: '', uncertain: [] });
});

test('every real sub-district passes through unchanged with its own postcode', () => {
  let checked = 0;
  for (const row of THAI_POSTCODES) {
    const [province, district, tambons] = row.split('|');
    for (const part of tambons.split(',')) {
      const [subDistrict, zips] = part.split('=');
      for (const postcode of zips.split('/')) {
        expect(resolveThaiAddress({ subDistrict, district, province, postcode })).toEqual({ subDistrict, district, province, postcode, uncertain: [] });
        checked += 1;
      }
    }
  }
  expect(checked).toBeGreaterThan(7400);
});

test('OCR results come back with the address corrected from the postcode and the doubtful parts marked', () => {
  const fixed = normalizeExtraction({ ...good, subDistrict: 'แขวงบางจาค', district: 'เขตพระโขนง', province: 'กทม', postcode: '๑๐๒๖๐' }, NOW);
  expect(fixed).toMatchObject({ subDistrict: 'บางจาก', district: 'พระโขนง', province: 'กรุงเทพมหานคร', postcode: '10260', uncertain: [], confidence: 98 });
  const doubt = normalizeExtraction({ ...good, subDistrict: 'อ่านไม่ออก', district: '', province: '' }, NOW);
  expect(doubt).toMatchObject({ subDistrict: 'อ่านไม่ออก', district: '', province: 'กรุงเทพมหานคร' });
  expect(doubt.uncertain.sort()).toEqual(['district', 'subDistrict']);
  // สิ่งที่โมเดลบอกว่าไม่แน่ใจยังถูกไฮไลต์เหมือนเดิม แม้ที่อยู่จะตรงกับรหัส
  expect(normalizeExtraction({ ...good, uncertain: ['subDistrict'] }, NOW).uncertain).toEqual(['subDistrict']);
});
