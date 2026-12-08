import { ApiError, supabase } from './supabase.js';
import { tokenExpiry } from './session.js';
import { loadBranches } from './orders.js';
import { BUCKET, EXT, insertOrder, logOcrRun, readImage } from './orderCreate.js';
import { branchFromGroupName, lineClient, lineConfigured, verifyLineSignature } from './line.js';
import { ocrStatus } from './ocr/handler.js';
import { applyOcrSetting } from './ocrSetting.js';
import { hasOrderContent, isBebeplayOrderForm } from './ocr/normalize.js';

// รับรูปใบสั่งซื้อจากกลุ่ม LINE (บอทเงียบ ไม่ตอบในกลุ่ม)
// webhook: ตรวจลายเซ็น → จดรูปลงกล่องรับรูป → ตอบ 200 ทันที → งานเบื้องหลังโหลดรูป + OCR
// OCR บอกว่าเป็นใบส่งซื้อสินค้า Bebeplay (ดูหัวกระดาษ) → สร้างใบ · ไม่ใช่ → ทิ้งรูป · OCR ล้ม → ลองใหม่ (cron) ครบ MAX_ATTEMPTS แล้วสร้างใบแบบ "อ่านไม่สำเร็จ" กันใบจริงหาย

export const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 2 * 60 * 1000;
const STUCK_AFTER_MS = 5 * 60 * 1000;

// บัญชีระบบของ LINE ล็อกอินด้วยรหัสผ่าน (ไม่ใช้คีย์ service role) — เก็บ token ไว้ใช้ซ้ำระหว่างคำขอบนเครื่องเดิม
let cached = null;
// กลุ่มที่เพิ่งจดไว้บนเครื่องนี้ — ข้อความทั่วไปในกลุ่มไม่ต้องเช็คฐานข้อมูลทุกข้อความ
const seenGroups = new Map();
const SEEN_MS = 10 * 60 * 1000;
export const resetLineServiceSession = () => { cached = null; seenGroups.clear(); };
async function serviceAuth(env, db, now) {
  if (!env.LINE_SERVICE_EMAIL || !env.LINE_SERVICE_PASSWORD) throw new ApiError(503, 'ยังไม่ได้ตั้งค่า LINE_SERVICE_EMAIL / LINE_SERVICE_PASSWORD');
  if (cached && cached.email === env.LINE_SERVICE_EMAIL && cached.exp - now.getTime() > 120_000) return cached.auth;
  const d = await db.passwordLogin(env.LINE_SERVICE_EMAIL, env.LINE_SERVICE_PASSWORD);
  const p = (await db.rest(d.access_token, 'GET', 'receipt_users?select=user_id,email,display_name,role,active&limit=1'))?.[0];
  if (!p || !p.active) throw new ApiError(503, 'บัญชีระบบของ LINE ยังไม่อยู่ในรายชื่อผู้ใช้ระบบ (receipt_users)');
  const auth = { token: d.access_token, user: { id: p.user_id, email: p.email, name: p.display_name || 'LINE OA', role: p.role } };
  cached = { email: env.LINE_SERVICE_EMAIL, exp: tokenExpiry(d.access_token), auth };
  return auth;
}

export async function serviceContext({ env, fetchImpl, now }) {
  const db = supabase(env, fetchImpl);
  return { env, fetchImpl, now, db, auth: await serviceAuth(env, db, now), line: lineClient(env, fetchImpl) };
}

async function ensureGroup(ctx, groupId) {
  const { db, auth, line, env } = ctx;
  const found = (await db.rest(auth.token, 'GET', `receipt_line_groups?select=*&group_id=eq.${encodeURIComponent(groupId)}&limit=1`))?.[0];
  if (found) return found;
  const name = await line.groupName(groupId);
  const row = { group_id: groupId, group_name: name, branch: branchFromGroupName(name, await loadBranches(db, auth.token, env)) };
  const saved = await db.rest(auth.token, 'POST', 'receipt_line_groups', { body: row, prefer: 'resolution=ignore-duplicates,return=representation' });
  if (!row.branch) console.warn('line group not mapped to a branch', JSON.stringify({ group: groupId.slice(-6) }));
  return saved?.[0] || row;
}

export async function handleLineWebhook({ rawBody, headers = {}, env, fetchImpl = fetch, now = new Date(), defer = p => p }) {
  if (!lineConfigured(env)) return { status: 503, body: { error: 'ยังไม่ได้ตั้งค่า LINE' } };
  if (!verifyLineSignature(rawBody, headers['x-line-signature'], env.LINE_CHANNEL_SECRET)) return { status: 401, body: { error: 'ลายเซ็นไม่ถูกต้อง' } };
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: 'ข้อมูลไม่ถูกต้อง' } }; }
  const events = Array.isArray(payload?.events) ? payload.events : [];
  if (!events.length) return { status: 200, body: { ok: true } }; // ปุ่ม Verify ใน LINE Developers ส่งรายการว่าง

  const ctx = await serviceContext({ env, fetchImpl, now });
  const queued = [];
  for (const ev of events) {
    const groupId = ev?.source?.type === 'group' ? ev.source.groupId : null;
    if (!groupId) continue;
    try {
      const byId = `receipt_line_groups?group_id=eq.${encodeURIComponent(groupId)}`;
      if (ev.type === 'leave') { seenGroups.delete(groupId); await ctx.db.rest(ctx.auth.token, 'PATCH', byId, { body: { active: false } }); continue; }
      if (ev.type === 'join') {
        const g = await ensureGroup(ctx, groupId);
        if (g.active === false) await ctx.db.rest(ctx.auth.token, 'PATCH', byId, { body: { active: true } }); // เชิญบอทกลับเข้ากลุ่มเดิม
        seenGroups.set(groupId, now.getTime());
        continue;
      }
      const m = ev.message;
      const isPhoto = ev.type === 'message' && m?.type === 'image' && (!m.contentProvider?.type || m.contentProvider.type === 'line');
      if (!isPhoto) {
        // บอทที่อยู่ในกลุ่มก่อนต่อ webhook ไม่เคยได้ event "join" — จดกลุ่มเมื่อมีความเคลื่อนไหวใด ๆ (เช่นข้อความ) ให้ขึ้นในหน้า "กลุ่ม LINE"
        if (now.getTime() - (seenGroups.get(groupId) || 0) > SEEN_MS) { await ensureGroup(ctx, groupId); seenGroups.set(groupId, now.getTime()); }
        continue;
      }
      const group = await ensureGroup(ctx, groupId);
      if (!group.active) continue;
      // ยังไม่ผูกสาขา: จดไว้แค่รหัสข้อความ (ยังไม่โหลดรูปลูกค้า) — ผูกสาขาเมื่อไหร่ค่อยดึงรูปจาก LINE (claimWaitingForGroup)
      const inserted = await insertInbox(ctx, {
        message_id: String(m.id), group_id: groupId, branch: group.branch || null, sender_user_id: ev.source.userId || null, sent_at: Number.isFinite(ev.timestamp) ? new Date(ev.timestamp).toISOString() : null,
      }, m.imageSet);
      if (inserted?.[0] && group.branch) queued.push(inserted[0].id); // ไม่มีแถว = LINE ส่ง webhook ซ้ำ รับไปแล้ว
    } catch (e) { console.error('line event failed', ev?.type, e.code || e.status || e.message); }
  }
  if (queued.length) defer(Promise.allSettled(queued.map(id => processInboxItem(ctx, id))));
  return { status: 200, body: { ok: true, queued: queued.length } };
}

// เซลส่งหลายรูปในข้อความเดียว (เช่น รูปใบสั่งซื้อ + รูปใบเสร็จ) — LINE ใส่ imageSet { id, index, total } ให้ทุกรูปในชุด
// ยังไม่รัน db/receipt_desk_line_v3.sql (ไม่มีคอลัมน์ image_set_*) = จดแบบรูปเดี่ยวเหมือนเดิม ไม่ทิ้งรูป
async function insertInbox(ctx, body, imageSet) {
  const opts = { prefer: 'resolution=ignore-duplicates,return=representation' };
  const set = imageSet?.id && Number(imageSet.total) > 1
    ? { image_set_id: String(imageSet.id), image_set_index: Number(imageSet.index) || null, image_set_total: Number(imageSet.total) } : null;
  if (!set) return ctx.db.rest(ctx.auth.token, 'POST', 'receipt_line_inbox', { body, ...opts });
  try { return await ctx.db.rest(ctx.auth.token, 'POST', 'receipt_line_inbox', { body: { ...body, ...set }, ...opts }); } catch (e) {
    if (e.code !== 'PGRST204' && e.code !== '42703') throw e;
    console.warn('line inbox: image set columns missing — run db/receipt_desk_line_v3.sql');
    return ctx.db.rest(ctx.auth.token, 'POST', 'receipt_line_inbox', { body, ...opts });
  }
}

const mimeOf = path => ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' })[String(path).split('.').pop().toLowerCase()] || 'image/jpeg';

// รอรูปที่เหลือในชุดไม่เกินเท่านี้ (นับจากรูปแรกของชุด) แล้วอ่านเท่าที่มี — LINE ส่งรูปในชุดมาติด ๆ กันภายในไม่กี่วินาที
export const SET_WAIT_MS = 2 * 60 * 1000;
const DONE = ['order', 'ignored'];
const ageOf = (row, now) => now.getTime() - new Date(row.created_at || now).getTime();

// ทำงานกับรูปหนึ่งรูปในกล่องรับรูป — เรียกได้ซ้ำอย่างปลอดภัย (จองแถวด้วยเงื่อนไขสถานะ/จำนวนครั้ง)
// รูปที่มาเป็นชุด: แถวแรกของชุด (leader) เป็นตัวจองและทำงานแทนทั้งชุด รูปทุกใบในชุดกลายเป็นใบสั่งซื้อใบเดียว
export async function processInboxItem(ctx, id) {
  const { db, auth, now } = ctx;
  const row = (await db.rest(auth.token, 'GET', `receipt_line_inbox?select=*&id=eq.${id}&limit=1`))?.[0];
  if (!row) return 'missing';
  if (!row.branch) return 'waiting'; // กลุ่มยังไม่ผูกสาขา
  if (!(row.image_set_id && row.image_set_total > 1)) return processGroup(ctx, row, [row]);

  const sibs = (await db.rest(auth.token, 'GET', `receipt_line_inbox?select=*&group_id=eq.${encodeURIComponent(row.group_id)}&image_set_id=eq.${encodeURIComponent(row.image_set_id)}`) || [])
    .filter(r => r.branch)
    .sort((a, b) => (a.image_set_index ?? 99) - (b.image_set_index ?? 99) || String(a.created_at).localeCompare(String(b.created_at)));
  if (!sibs.some(r => r.id === row.id)) sibs.push(row);
  const leader = sibs[0];
  if (DONE.includes(leader.status)) {
    // รูปมาช้ากว่าที่รอไว้ — ใบของชุดนี้สร้าง/ทิ้งไปแล้ว
    if (row.id !== leader.id && !DONE.includes(row.status)) await db.rest(auth.token, 'PATCH', `receipt_line_inbox?id=eq.${row.id}&status=in.(pending,failed)`, { body: { status: 'ignored', last_error: 'รูปในชุดมาถึงหลังอ่านชุดนี้ไปแล้ว' } });
    return 'skipped';
  }
  const oldest = Math.max(...sibs.map(r => ageOf(r, now)));
  if (sibs.length < row.image_set_total && oldest < SET_WAIT_MS) return 'set-waiting'; // cron อ่านเท่าที่มีเมื่อครบเวลารอ
  return processGroup(ctx, leader, sibs.filter(r => r.id === leader.id || !DONE.includes(r.status)));
}

// leader = แถวที่จอง · members = ทุกรูปของใบนี้ (รวม leader) เรียงตามลำดับในชุด
async function processGroup(ctx, leader, members) {
  const { db, auth, line, now } = ctx;
  const age = now.getTime() - new Date(leader.updated_at || leader.created_at || now).getTime();
  const eligible = (leader.status === 'pending') || (leader.status === 'failed' && leader.attempts < MAX_ATTEMPTS) || (leader.status === 'processing' && age > STUCK_AFTER_MS);
  if (!eligible) return 'skipped';
  const attempt = leader.attempts + 1;
  const claimed = await db.rest(auth.token, 'PATCH', `receipt_line_inbox?id=eq.${leader.id}&status=eq.${leader.status}&attempts=eq.${leader.attempts}`, { body: { status: 'processing', attempts: attempt }, prefer: 'return=representation' });
  if (!claimed?.length) return 'busy';
  const patchRow = (rowId, body) => db.rest(auth.token, 'PATCH', `receipt_line_inbox?id=eq.${rowId}`, { body });

  try {
    let senderName = leader.sender_name;
    if (!senderName && leader.sender_user_id) senderName = await line.memberName(leader.group_id, leader.sender_user_id);
    // โหลดรูปทุกใบในชุด (เก็บลง storage ครั้งแรก) — รูปที่ LINE ลบไปแล้วข้ามไป ถ้าไม่เหลือสักรูปถือว่าล้มถาวร
    const photos = [];
    for (const r of members) {
      if (r.image_path) { photos.push({ row: r, path: r.image_path, mime: mimeOf(r.image_path), bytes: await db.download(auth.token, BUCKET, r.image_path) }); continue; }
      let content;
      try { content = await line.content(r.message_id); } catch (e) {
        const msg = `ดาวน์โหลดรูปจาก LINE ไม่ได้ (${e.status || 'network'})`;
        if (r.id === leader.id && members.length === 1) { await patchRow(r.id, { status: 'failed', attempts: MAX_ATTEMPTS, last_error: msg }); return 'failed'; }
        if (r.id !== leader.id) await patchRow(r.id, { status: 'failed', attempts: MAX_ATTEMPTS, last_error: msg });
        continue;
      }
      const mime = EXT[content.mime] ? content.mime : 'image/jpeg';
      const path = `line/${r.id}.${EXT[mime]}`;
      await db.upload(auth.token, BUCKET, path, content.bytes, mime);
      await patchRow(r.id, { image_path: path, sender_name: senderName || null });
      photos.push({ row: r, path, mime, bytes: content.bytes });
    }
    if (!photos.length) { await patchRow(leader.id, { status: 'failed', attempts: MAX_ATTEMPTS, last_error: 'ดาวน์โหลดรูปจาก LINE ไม่ได้' }); return 'failed'; }
    const used = photos.map(p => p.row);
    const usedOthers = used.filter(r => r.id !== leader.id);

    await applyOcrSetting(ctx);
    const dataUrls = photos.map(p => `data:${p.mime};base64,${p.bytes.toString('base64')}`);
    const run = ocrStatus(ctx.env).configured ? await readImage(ctx, dataUrls.length > 1 ? dataUrls : dataUrls[0]) : null;
    const x = run?.x;
    if (x && !(isBebeplayOrderForm(x) && hasOrderContent(x))) {
      await logOcrRun(ctx, null, ocrStatus(ctx.env).provider, run);
      try { await db.remove(auth.token, BUCKET, photos.map(p => p.path)); } catch (e) { console.error('line image cleanup failed', e.code || e.status); }
      const why = x.docType !== 'order_form' ? `ไม่ใช่ใบสั่งซื้อ (${x.docType})`
        : !isBebeplayOrderForm(x) ? `หัวกระดาษไม่ใช่ใบสั่งซื้อ Bebeplay ("${x.formTitle || 'ไม่มีหัวกระดาษ'}")`
          : 'ไม่พบข้อมูลลูกค้า/สินค้าบนรูป (อาจเป็นใบปลิวหรือรูปสินค้า)';
      await Promise.all([patchRow(leader.id, { status: 'ignored', image_path: null, last_error: why.slice(0, 300) }), ...usedOthers.map(r => patchRow(r.id, { status: 'ignored', image_path: null, last_error: why.slice(0, 300) }))]);
      return 'ignored';
    }
    if (run && !x && attempt < MAX_ATTEMPTS) {
      await logOcrRun(ctx, null, ocrStatus(ctx.env).provider, run);
      await patchRow(leader.id, { status: 'failed', last_error: String(run.ocrError || 'อ่านรูปไม่สำเร็จ').slice(0, 300) });
      return 'retry';
    }
    // เป็นใบสั่งซื้อ หรือ OCR ล้มครบจำนวนครั้ง (สร้างใบให้คนตรวจเอง ไม่ทิ้งใบจริง)
    const { id: orderId } = await insertOrder(ctx, {
      imagePath: photos[0].path, extraImagePaths: photos.slice(1).map(p => p.path), mime: photos[0].mime, branch: leader.branch, source: 'line', senderName: senderName || 'LINE', run,
    });
    const done = { status: 'order', order_id: orderId, last_error: x ? null : String(run?.ocrError || '').slice(0, 300) || null };
    await Promise.all([patchRow(leader.id, done), ...usedOthers.map(r => patchRow(r.id, done))]);
    return 'order';
  } catch (e) {
    console.error('line inbox item failed', e.code || e.status || e.message);
    await patchRow(leader.id, { status: 'failed', last_error: String(e.message || 'error').slice(0, 300) }).catch(() => {});
    return 'failed';
  }
}

// cron: เก็บตกรูปที่ OCR ล้ม/ค้าง — ทีละไม่กี่รูปให้จบใน 60 วินาที
export async function processDueInbox({ env, fetchImpl = fetch, now = new Date(), limit = 2 }) {
  if (!lineConfigured(env)) return { processed: 0 };
  const ctx = await serviceContext({ env, fetchImpl, now });
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS).toISOString();
  const stuckBefore = new Date(now.getTime() - STUCK_AFTER_MS).toISOString();
  const filter = `or=(and(status.in.(pending,failed),attempts.lt.${MAX_ATTEMPTS},updated_at.lt.${retryBefore}),and(status.eq.processing,updated_at.lt.${stuckBefore}))`;
  const rows = await ctx.db.rest(ctx.auth.token, 'GET', `receipt_line_inbox?select=id&branch=not.is.null&${filter}&order=created_at.asc&limit=${limit}`);
  const results = await Promise.all((rows || []).map(r => processInboxItem(ctx, r.id)));
  return { processed: results.length, results };
}

// ผูกกลุ่มกับสาขาแล้ว: รูปที่ส่งมาตอนยังไม่ผูก (จดไว้แค่รหัสข้อความ) ย้ายเข้าสาขานั้น — คืน id ของแถวที่พร้อมดึง
export async function claimWaitingForGroup(ctx, groupId, branch) {
  const rows = await ctx.db.rest(ctx.auth.token, 'PATCH', `receipt_line_inbox?group_id=eq.${encodeURIComponent(groupId)}&branch=is.null&status=eq.pending`, { body: { branch }, prefer: 'return=representation' });
  return (rows || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map(r => r.id);
}

// ดึงรูปที่ค้างทันทีด้วยบัญชีระบบของ LINE (ที่เหลือ cron เก็บต่อทีละ 2 รูป/5 นาที)
export async function processNow({ env, fetchImpl = fetch, now = new Date(), ids }) {
  if (!ids.length || !lineConfigured(env)) return [];
  const ctx = await serviceContext({ env, fetchImpl, now });
  return Promise.all(ids.map(id => processInboxItem(ctx, id)));
}
