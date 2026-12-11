import { test, expect } from '@playwright/test';
import { ANON, NOW, URL_, fakeSupabase, makeRow } from './helpers/fakeSupabase.js';
import { buildJstOrder, claimNext, createQueue, heartbeat, loadSalesperson, peekNext, recoverStale, release, report, setStep, LostClaimError } from '../worker/src/queue.js';

const env = { SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON, JST_BOT_EMAIL: 'bot@example.com', JST_BOT_PASSWORD: 'pw' };
const MIN = 60_000;
const ITEM = { product: 'เตียงนอน 7 in 1', size: '', color: 'พื้นไม้', sku: 'FDBBPWB01-DS-G' };

async function setup(clock = { t: NOW.getTime() }) {
  const sb = fakeSupabase();
  const q = await createQueue({ env, fetchImpl: sb.fetchImpl, now: () => new Date(clock.t) });
  const add = (over = {}, items = [ITEM]) => {
    const r = makeRow({ review_status: 'confirmed', jst_status: 'queued', ...over });
    sb.db.orders.push(r);
    items.forEach((it, i) => sb.db.items.push({ order_id: r.id, position: i, ...it }));
    return r;
  };
  return { sb, q, add, clock };
}
const at = ms => new Date(NOW.getTime() + ms).toISOString();
const PII = ['customer_name', 'phone', 'address', 'ลูกค้า', '0812345678'];

test('claims the oldest queued order once; a second claim gets the next one', async () => {
  const { q, add } = await setup();
  const newer = add({ jst_queued_at: at(-1 * MIN) });
  const older = add({ jst_queued_at: at(-5 * MIN) });
  add({ jst_status: 'none' });
  const first = await claimNext(q);
  expect(first.id).toBe(older.id);
  expect(first.receipt_order_items.map(i => i.sku)).toEqual([ITEM.sku]);
  expect(older).toMatchObject({ jst_status: 'running', jst_started_at: NOW.toISOString(), jst_step: null });
  expect((await claimNext(q)).id).toBe(newer.id);
  expect(await claimNext(q)).toBeNull();
});

test('peek shows the next order without claiming it', async () => {
  const { q, add } = await setup();
  const r = add({ jst_queued_at: at(-MIN) });
  expect((await peekNext(q)).id).toBe(r.id);
  expect(r.jst_status).toBe('queued');
});

test('a stale running order before submitting is requeued with one more attempt', async () => {
  const { q, add } = await setup();
  const stale = add({ jst_status: 'running', jst_step: 'items', jst_started_at: at(-11 * MIN), updated_at: at(-11 * MIN), jst_attempts: 0 });
  const fresh = add({ jst_status: 'running', jst_step: 'items', jst_started_at: at(-2 * MIN), updated_at: at(-2 * MIN) });
  expect(await recoverStale(q)).toEqual({ requeued: 1, manual: 0 });
  expect(stale).toMatchObject({ jst_status: 'queued', jst_attempts: 1, jst_step: null, jst_started_at: null });
  expect(stale.jst_error).toContain('items');
  expect(fresh.jst_status).toBe('running');
});

test('a stale running order past submitting becomes manual_required and is never requeued', async () => {
  const { q, add } = await setup();
  const r = add({ jst_status: 'running', jst_step: 'submitting', jst_started_at: at(-11 * MIN), updated_at: at(-11 * MIN) });
  expect(await recoverStale(q)).toEqual({ requeued: 0, manual: 1 });
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'submitting' });
  expect(r.jst_error).toBe(`บอทหยุดระหว่างกดยืนยันใน JST — ตรวจใน JST โดยค้นหมายเหตุ ${r.code} ก่อน`);
  expect(await claimNext(q)).toBeNull();
});

test('a third failed attempt ends in manual_required', async () => {
  const { q, add } = await setup();
  const r = add({ jst_attempts: 1 });
  let row = await claimNext(q);
  await setStep(q, row, 'customer');
  await report(q, row, { ok: false, manual: false, error: 'หมดเวลารอหน้า POS' });
  expect(r).toMatchObject({ jst_status: 'queued', jst_attempts: 2, jst_error: 'หมดเวลารอหน้า POS', jst_step: null });
  row = await claimNext(q);
  await report(q, row, { ok: false, manual: false, error: 'หมดเวลารอหน้า POS' });
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_attempts: 3, jst_error: 'ลองครบ 3 ครั้งแล้วยังไม่สำเร็จ: หมดเวลารอหน้า POS' });
});

test('a manual JST error (customer or SKU not found) goes straight to manual_required', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  await setStep(q, row, 'items');
  await report(q, row, { ok: false, manual: true, error: 'ไม่พบ SKU X1 ใน JST' });
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'items', jst_error: 'ไม่พบ SKU X1 ใน JST', jst_attempts: 0 });
});

test('a failure after submitting is always reported as unsure manual_required', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  await setStep(q, row, 'submitting');
  await report(q, row, { ok: false, manual: false, error: 'หน้าเว็บค้าง' });
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'submitting' });
  expect(r.jst_error).toContain(`ค้นหมายเหตุ ${r.code}`);
});

test('success stores the JST order number and total', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  await setStep(q, row, 'submitting');
  await report(q, row, { ok: true, orderNo: 'SO-20261201-01', total: 4053 });
  expect(r).toMatchObject({ jst_status: 'succeeded', jst_order_no: 'SO-20261201-01', jst_total: 4053, jst_step: 'done', jst_finished_at: NOW.toISOString(), jst_error: null });
});

test('a step on an order someone else took back throws LostClaimError', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  r.jst_status = 'none';
  await expect(setStep(q, row, 'customer')).rejects.toBeInstanceOf(LostClaimError);
});

test('an expired bot token is refreshed by logging in again', async () => {
  const clock = { t: NOW.getTime() };
  const { sb, q, add } = await setup(clock);
  add();
  const logins = () => sb.calls.filter(c => c.path === '/auth/v1/token').length;
  expect(logins()).toBe(1);
  clock.t += 59 * MIN; // token หมดอายุใน 60 นาที — เหลือไม่ถึง 2 นาทีต้องล็อกอินใหม่
  expect(await claimNext(q)).not.toBeNull();
  expect(logins()).toBeGreaterThan(1); // ฐานจำลองออก token อายุคงที่ จึงล็อกอินใหม่ทุกคำขอหลังเลื่อนเวลา — สำคัญคือไม่ล้ม
});

test('heartbeat and salesperson use the settings table', async () => {
  const { sb, q } = await setup();
  expect(await loadSalesperson(q)).toBe('Noppamat.b@mpdgroup.co');
  sb.db.receipt_settings = [{ key: 'jst_salesperson', value: 'Somchai.k@mpdgroup.co' }];
  expect(await loadSalesperson(q)).toBe('Somchai.k@mpdgroup.co');
  await heartbeat(q);
  expect(sb.db.receipt_settings).toContainEqual({ key: 'jst_bot_heartbeat', value: NOW.toISOString() });
});

test('buildJstOrder formats the remark and the address, with แขวง/เขต for Bangkok, and falls back to the default customer name', () => {
  const base = makeRow({ branch: 'ขอนแก่น', bill_number: 'B-77', remark: '', customer_name: 'สมหญิง ใจดี', phone: '0812345678', address: 'เลขที่ 99 ถนนศรีจันทร์', sub_district: 'ในเมือง', district: 'เมืองขอนแก่น', province: 'ขอนแก่น', postcode: '40000' });
  const items = [{ position: 1, sku: ' B2 ', quantity: 3 }, { position: 0, sku: 'A1', quantity: null }];
  const o = buildJstOrder({ ...base, receipt_order_items: items, branch_jst_customer: null }, 'Noppamat.b@mpdgroup.co');
  expect(o).toEqual({
    customer: 'สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)', skus: ['A1', 'B2'], qtys: [1, 3], receiver: 'สมหญิง ใจดี',
    region: { province: 'ขอนแก่น', district: 'เมืองขอนแก่น', subDistrict: 'ในเมือง' },
    addressLine: 'เลขที่ 99 ถนนศรีจันทร์ ต.ในเมือง อ.เมืองขอนแก่น จ.ขอนแก่น 40000',
    phone: '0812345678', postcode: '40000', remark: `${base.code} · บิล B-77`, salesperson: 'Noppamat.b@mpdgroup.co',
  });
  const bkk = buildJstOrder({ ...base, remark: 'ส่งช่วงบ่าย', province: 'กรุงเทพมหานคร', district: 'บางนา', sub_district: 'บางนาใต้', postcode: '10260', receipt_order_items: items, branch_jst_customer: 'Central Bangna' }, 'x@y');
  expect(bkk.addressLine).toBe('เลขที่ 99 ถนนศรีจันทร์ แขวงบางนาใต้ เขตบางนา กรุงเทพมหานคร 10260');
  expect(bkk.remark).toBe(`${base.code} · บิล B-77 · ส่งช่วงบ่าย`);
  expect(bkk.customer).toBe('Central Bangna');
});

test('events written by the worker contain no customer data', async () => {
  const { sb, q, add } = await setup();
  add();
  const row = await claimNext(q);
  await setStep(q, row, 'submitting');
  await report(q, row, { ok: true, orderNo: 'SO-1', total: 1 });
  const evts = sb.db.events.filter(e => e.action.startsWith('jst_'));
  expect(evts.map(e => e.action)).toEqual(['jst_started', 'jst_succeeded']);
  for (const e of evts) { expect(e.actor).toBe('u-bot'); for (const p of PII) expect(JSON.stringify(e.details)).not.toContain(p); }
});

// ---- รอบการทำงานของบอท (ไม่เปิดเบราว์เซอร์จริง: ฉีด enterOrder/getPage ปลอมเข้าไป)
import { runOnce, isMorningJobRunning } from '../worker/src/main.js';
import { JstError, SessionLostError } from '../worker/src/jstPos.js';

async function loop(over = {}) {
  const s = await setup();
  const logs = [];
  const seen = [];
  const deps = {
    queue: s.q, log: m => logs.push(m), dryRun: false,
    isMorningJobRunning: async () => false,
    getPage: async () => ({ fake: true }),
    enterOrder: async (page, order, { onStep }) => { seen.push(order); for (const st of ['customer', 'items', 'calculate', 'shipping', 'submitting']) await onStep(st); return { orderNo: 'SO-1', total: 4053 }; },
    ...over,
  };
  return { ...s, deps, logs, seen };
}

test('runOnce pauses while the morning JST job runs and claims nothing', async () => {
  const { add, deps } = await loop({ isMorningJobRunning: async () => true });
  const r = add();
  expect(await runOnce(deps)).toBe('paused');
  expect(r.jst_status).toBe('queued');
});

test('runOnce is idle when nothing is queued: heartbeat only, no browser, and the browser is released', async () => {
  let opened = 0, released = 0;
  const { sb, deps } = await loop({ getPage: async () => { opened += 1; return { fake: true }; }, onIdle: async () => { released += 1; } });
  sb.db.receipt_settings = [];
  expect(await runOnce(deps)).toBe('idle');
  expect(sb.db.receipt_settings.map(r => r.key)).toEqual(['jst_bot_heartbeat']);
  expect([opened, released]).toEqual([0, 1]);
});

test('the browser is opened only while something is queued, and released once the queue is empty', async () => {
  let opened = 0, released = 0;
  const { add, deps } = await loop({ getPage: async () => { opened += 1; return { fake: true }; }, onIdle: async () => { released += 1; } });
  add();
  expect(await runOnce(deps)).toBe('done');
  expect([opened, released]).toEqual([1, 0]);
  expect(await runOnce(deps)).toBe('idle');
  expect([opened, released]).toEqual([1, 1]);
});

test('a stale order requeued in this cycle is picked up in the same cycle', async () => {
  const { add, deps } = await loop();
  const r = add({ jst_status: 'running', jst_step: 'items', jst_started_at: at(-11 * MIN), updated_at: at(-11 * MIN), jst_attempts: 0 });
  expect(await runOnce(deps)).toBe('done');
  expect(r).toMatchObject({ jst_status: 'succeeded', jst_attempts: 1 });
});

test('the morning pause releases the browser', async () => {
  let released = 0;
  const { add, deps } = await loop({ isMorningJobRunning: async () => true, onIdle: async () => { released += 1; } });
  add();
  expect(await runOnce(deps)).toBe('paused');
  expect(released).toBe(1);
});

test('runOnce reports success with the built JST order', async () => {
  const { add, deps, seen } = await loop();
  const r = add({ branch: 'ขอนแก่น' });
  expect(await runOnce(deps)).toBe('done');
  expect(r).toMatchObject({ jst_status: 'succeeded', jst_order_no: 'SO-1', jst_total: 4053 });
  expect(seen[0]).toMatchObject({ customer: 'สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)', skus: [ITEM.sku], salesperson: 'Noppamat.b@mpdgroup.co' });
});

test('runOnce turns a JstError(manual) into manual_required', async () => {
  const { add, deps } = await loop({ enterOrder: async (p, o, { onStep }) => { await onStep('items'); throw new JstError('ไม่พบ SKU X1 ใน JST', { manual: true }); } });
  const r = add();
  expect(await runOnce(deps)).toBe('failed');
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'items', jst_error: 'ไม่พบ SKU X1 ใน JST' });
});

test('a crash after submitting is reported as unsure manual_required, without the raw error text', async () => {
  const { add, deps } = await loop({ enterOrder: async (p, o, { onStep }) => { await onStep('submitting'); throw new Error('locator.click: Timeout 30000ms exceeded. value="0812345678"'); } });
  const r = add();
  expect(await runOnce(deps)).toBe('failed');
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'submitting' });
  expect(r.jst_error).toContain(`ค้นหมายเหตุ ${r.code}`);
  expect(r.jst_error).not.toContain('0812345678');
});

test('an unexpected error before submitting is retried later', async () => {
  const { add, deps } = await loop({ enterOrder: async (p, o, { onStep }) => { await onStep('customer'); throw new Error('boom'); } });
  const r = add();
  expect(await runOnce(deps)).toBe('failed');
  expect(r).toMatchObject({ jst_status: 'queued', jst_attempts: 1 });
  expect(r.jst_error).toBe('ขัดข้องระหว่างขั้น customer (Error) — บอทจะลองใหม่');
});

test('a JST login failure claims nothing and does not report the bot online', async () => {
  const { sb, add, deps } = await loop({ getPage: async () => { throw new Error('login failed'); } });
  sb.db.receipt_settings = [];
  const r = add();
  expect(await runOnce(deps)).toBe('login_failed');
  expect(r.jst_status).toBe('queued');
  expect(sb.db.receipt_settings).toEqual([]);
});

test('dry run never writes to the queue', async () => {
  const { add, deps, seen } = await loop({ dryRun: true });
  const r = add();
  expect(await runOnce(deps)).toBe('done');
  expect(seen).toHaveLength(1);
  expect(r).toMatchObject({ jst_status: 'queued', jst_step: null, version: 1 });
});

test('isMorningJobRunning reads the scheduled task status', async () => {
  const exec = out => async () => ({ stdout: out });
  expect(await isMorningJobRunning({ exec: exec('"\JST_DailyDownload","N/A","Running"\r\n') })).toBe(true);
  expect(await isMorningJobRunning({ exec: exec('"\JST_DailyDownload","12/2/2026 6:00:00 AM","Ready"\r\n') })).toBe(false);
  expect(await isMorningJobRunning({ exec: async () => { throw new Error('task not found'); } })).toBe(false);
});

// ---- จากการตรวจโค้ด: กันบอทสองตัว / เซสชันหลุด / ไม่ได้เลขออเดอร์
test('a running order that is still moving is not treated as stale', async () => {
  const { q, add } = await setup();
  const busy = add({ jst_status: 'running', jst_step: 'shipping', jst_started_at: at(-30 * MIN), updated_at: at(-2 * MIN) });
  expect(await recoverStale(q)).toEqual({ requeued: 0, manual: 0 });
  expect(busy.jst_status).toBe('running');
});

test('a step or report from a superseded claim is refused', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  r.jst_started_at = at(5 * MIN); // บอทอีกตัวหยิบใบนี้ไปใหม่แล้ว
  await expect(setStep(q, row, 'submitting')).rejects.toBeInstanceOf(LostClaimError);
  expect(await report(q, row, { ok: true, orderNo: 'SO-1', total: 1 })).toBe(false);
  expect(r.jst_status).toBe('running');
});

test('release puts the order back in the queue without spending an attempt', async () => {
  const { q, add } = await setup();
  const r = add({ jst_attempts: 1 });
  const row = await claimNext(q);
  await setStep(q, row, 'shipping');
  expect(await release(q, row, 'เซสชัน JST หลุด')).toBe(true);
  expect(r).toMatchObject({ jst_status: 'queued', jst_attempts: 1, jst_step: null, jst_started_at: null, jst_error: 'เซสชัน JST หลุด' });
});

test('success without a JST order number is left for a person to check', async () => {
  const { q, add } = await setup();
  const r = add();
  const row = await claimNext(q);
  await setStep(q, row, 'submitting');
  await report(q, row, { ok: true, orderNo: '', total: 5790 });
  expect(r).toMatchObject({ jst_status: 'manual_required', jst_step: 'submitting', jst_total: 5790 });
  expect(r.jst_error).toBe(`JST รับคำสั่งแล้วแต่บอทไม่ได้เลขออเดอร์ — ตรวจใน JST โดยค้นหมายเหตุ ${r.code} แล้วกด "ลงเองแล้ว"`);
});

test('a lost JST session puts the order back without spending an attempt', async () => {
  const { add, deps } = await loop({ enterOrder: async (p, o, { onStep }) => { await onStep('shipping'); throw new SessionLostError(); } });
  const r = add();
  expect(await runOnce(deps)).toBe('session_lost');
  expect(r).toMatchObject({ jst_status: 'queued', jst_attempts: 0, jst_step: null });
});

test('a failure keeps a screenshot named after the order', async () => {
  const shots = [];
  const { add, deps } = await loop({
    getPage: async () => ({ screenshot: async o => { shots.push(o.path); } }),
    enterOrder: async (p, o, { onStep }) => { await onStep('items'); throw new JstError('ไม่พบ SKU X1 ใน JST', { manual: true }); },
  });
  const r = add();
  await runOnce(deps);
  expect(shots).toHaveLength(1);
  expect(shots[0]).toContain(`fail-${r.code}-`);
});
