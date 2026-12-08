// คิวส่งเข้า JST ฝั่งบอท (ไม่มีเบราว์เซอร์) — อ่าน/เขียน receipt_orders ด้วยบัญชีระบบผ่าน RLS (ไม่ใช้คีย์ service role)
// กติกากันบิลซ้ำ: jst_step = 'submitting' ถูกเขียนก่อนกดยืนยันใน JST — ล้มหลังจากนั้น = ไม่แน่ใจว่าบิลเข้าแล้ว → ต้องให้คนตรวจ ห้ามลองใหม่เอง
// ทุกการเปลี่ยนสถานะเป็น PATCH ที่มีเงื่อนไข jst_status เดิม จึงไม่มีงานไหนถูกหยิบซ้ำ
import { supabase } from '../../server/supabase.js';
import { tokenExpiry } from '../../server/session.js';
import { ORDER_SELECT, jstCustomerFor } from '../../server/orders.js';
import { DEFAULT_SALESPERSON } from '../../server/jst.js';

export const STALE_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
const RELOGIN_BEFORE_MS = 2 * 60 * 1000;
const ERROR_MAX = 300;

export class LostClaimError extends Error {
  constructor(code) { super(`ใบ ${code} ไม่ได้อยู่ในมือบอทแล้ว (ถูกยกเลิก/ย้อนกลับไปแก้)`); this.name = 'LostClaimError'; }
}

const unsureMessage = code => `บอทหยุดระหว่างกดยืนยันใน JST — ตรวจใน JST โดยค้นหมายเหตุ ${code} ก่อน`;
const clip = s => String(s || '').slice(0, ERROR_MAX);
const missingTable = e => e.code === 'PGRST205' || e.code === '42P01';

async function login(ctx) {
  const d = await ctx.db.passwordLogin(ctx.env.JST_BOT_EMAIL, ctx.env.JST_BOT_PASSWORD);
  const p = (await ctx.db.rest(d.access_token, 'GET', 'receipt_users?select=user_id,email,active&limit=1'))?.[0];
  if (!p || !p.active) throw new Error('บัญชีบอท JST ยังไม่อยู่ในรายชื่อผู้ใช้ระบบ (receipt_users)');
  ctx.auth = { token: d.access_token, exp: tokenExpiry(d.access_token), user: { id: p.user_id, email: p.email } };
}

export async function createQueue({ env, fetchImpl = fetch, now = () => new Date() }) {
  if (!env.JST_BOT_EMAIL || !env.JST_BOT_PASSWORD) throw new Error('ยังไม่ได้ตั้ง JST_BOT_EMAIL / JST_BOT_PASSWORD ใน worker/.env');
  const ctx = { env, fetchImpl, now, db: supabase(env, fetchImpl), auth: null };
  await login(ctx);
  return ctx;
}

// เรียก REST ด้วย token ของบอท — ใกล้หมดอายุหรือโดนปฏิเสธ (401) = ล็อกอินใหม่แล้วลองอีกครั้ง
async function rest(ctx, method, path, opts) {
  if (!ctx.auth || ctx.auth.exp - ctx.now().getTime() < RELOGIN_BEFORE_MS) await login(ctx);
  try { return await ctx.db.rest(ctx.auth.token, method, path, opts); } catch (e) {
    if (e.status !== 401) throw e;
    await login(ctx);
    return ctx.db.rest(ctx.auth.token, method, path, opts);
  }
}

async function logEvent(ctx, orderId, action, details) {
  try {
    await rest(ctx, 'POST', 'receipt_events', { body: { order_id: orderId, actor: ctx.auth.user.id, actor_label: ctx.auth.user.email, action, details } });
  } catch (e) { console.error('audit log failed', action, e.code || e.status); }
}

async function readSetting(ctx, key) {
  try { return (await rest(ctx, 'GET', `receipt_settings?select=value&key=eq.${key}&limit=1`))?.[0]?.value ?? null; } catch (e) {
    if (missingTable(e)) return null;
    throw e;
  }
}

export async function loadSalesperson(ctx) {
  return (await readSetting(ctx, 'jst_salesperson')) || DEFAULT_SALESPERSON;
}

// หน้าเว็บใช้บอกว่า "บอทออฟไลน์" — เขียนไม่ได้ไม่ทำให้บอทหยุดทำงาน
export async function heartbeat(ctx) {
  try {
    await rest(ctx, 'POST', 'receipt_settings?on_conflict=key', { body: { key: 'jst_bot_heartbeat', value: ctx.now().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
  } catch (e) { console.warn('heartbeat failed', e.code || e.status); }
}

// เปลี่ยนสถานะใบที่บอทถืออยู่ (running) — 0 แถว = มีคนยกเลิก/ย้อนกลับไปแก้แล้ว หรือบอทตัวอื่นหยิบไปใหม่
// jst_started_at ของการหยิบครั้งนี้เป็นตัวกั้น: บอทที่ถือการหยิบเก่าเขียนทับไม่ได้ (กันสองตัวกดยืนยันใบเดียวกัน)
async function patchRunning(ctx, row, body) {
  const fence = row.jst_started_at ? `&jst_started_at=eq.${encodeURIComponent(row.jst_started_at)}` : '';
  const rows = await rest(ctx, 'PATCH', `receipt_orders?id=eq.${row.id}&jst_status=eq.running${fence}`, { body, prefer: 'return=representation' });
  return rows?.[0] || null;
}

// ไม่สำเร็จ → ตัดสินว่าลองใหม่ได้หรือต้องให้คนจัดการ (ล้มหลัง submitting = ไม่แน่ใจเสมอ)
function failurePatch(row, step, { manual, error }) {
  if (step === 'submitting') return { patch: { jst_status: 'manual_required', jst_step: 'submitting', jst_error: clip(`${unsureMessage(row.code)}${error ? ` (${error})` : ''}`) }, event: 'jst_manual_required' };
  if (manual) return { patch: { jst_status: 'manual_required', jst_step: step || null, jst_error: clip(error) }, event: 'jst_manual_required' };
  const attempts = (row.jst_attempts || 0) + 1;
  if (attempts >= MAX_ATTEMPTS) return { patch: { jst_status: 'manual_required', jst_attempts: attempts, jst_step: step || null, jst_error: clip(`ลองครบ ${MAX_ATTEMPTS} ครั้งแล้วยังไม่สำเร็จ: ${error}`) }, event: 'jst_manual_required' };
  return { patch: { jst_status: 'queued', jst_attempts: attempts, jst_step: null, jst_started_at: null, jst_error: clip(error) }, event: 'jst_retry' };
}

// ใบที่ค้าง running โดยไม่มีความเคลื่อนไหวเกิน 10 นาที (บอทตาย/เครื่องดับกลางทาง) — วัดจาก updated_at ซึ่งขยับทุกครั้งที่บอทเขียนขั้น
export async function recoverStale(ctx) {
  const before = new Date(ctx.now().getTime() - STALE_MS).toISOString();
  const rows = await rest(ctx, 'GET', `receipt_orders?select=id,code,jst_step,jst_attempts,jst_started_at,updated_at&jst_status=eq.running&updated_at=lt.${encodeURIComponent(before)}`);
  const out = { requeued: 0, manual: 0 };
  for (const r of rows || []) {
    const error = r.jst_step === 'submitting' ? '' : `บอทหยุดกลางคันระหว่างขั้น ${r.jst_step || 'เริ่มต้น'}`;
    const { patch, event } = failurePatch(r, r.jst_step, { manual: false, error });
    const done = await patchRunning(ctx, r, patch);
    if (!done) continue;
    out[patch.jst_status === 'queued' ? 'requeued' : 'manual'] += 1;
    await logEvent(ctx, r.id, event, { step: r.jst_step || null, attempt: patch.jst_attempts ?? r.jst_attempts ?? 0, stale: true });
  }
  return out;
}

async function queuedOrders(ctx) {
  const rows = await rest(ctx, 'GET', `receipt_orders?${ORDER_SELECT}&review_status=eq.confirmed&jst_status=eq.queued&order=jst_queued_at.asc&limit=50`);
  return (rows || []).slice().sort((a, b) => String(a.jst_queued_at || '').localeCompare(String(b.jst_queued_at || '')) || (a.seq || 0) - (b.seq || 0));
}

async function branchCustomer(ctx, branch) {
  try { return (await rest(ctx, 'GET', `receipt_branches?select=jst_customer&name=eq.${encodeURIComponent(branch)}&limit=1`))?.[0]?.jst_customer || null; } catch (e) {
    if (missingTable(e)) return null;
    throw e;
  }
}

export async function peekNext(ctx) {
  const next = (await queuedOrders(ctx))[0];
  return next ? { ...next, branch_jst_customer: await branchCustomer(ctx, next.branch) } : null;
}

export async function claimNext(ctx) {
  for (const cur of await queuedOrders(ctx)) {
    const rows = await rest(ctx, 'PATCH', `receipt_orders?id=eq.${cur.id}&jst_status=eq.queued`, {
      body: { jst_status: 'running', jst_started_at: ctx.now().toISOString(), jst_step: null }, prefer: 'return=representation',
    });
    if (!rows?.length) continue; // มีคนยกเลิก/บอทอีกตัวหยิบไปก่อน
    await logEvent(ctx, cur.id, 'jst_started', { attempt: (cur.jst_attempts || 0) + 1 });
    return { ...rows[0], receipt_order_items: cur.receipt_order_items || [], branch_jst_customer: await branchCustomer(ctx, cur.branch) };
  }
  return null;
}

export async function setStep(ctx, row, step) {
  if (!(await patchRunning(ctx, row, { jst_step: step }))) throw new LostClaimError(row.code);
  row.jst_step = step;
}

export async function report(ctx, row, outcome) {
  const step = row.jst_step || null;
  if (outcome.ok && !outcome.orderNo) {
    // ยังไม่เคยยืนยันว่าบอทอ่านผลการกดยืนยันของ JST ถูก — ไม่มีเลขออเดอร์ = ให้คนตรวจ (ดีกว่าขึ้น "ลงแล้ว" ทั้งที่บิลอาจไม่เข้า)
    const done = await patchRunning(ctx, row, { jst_status: 'manual_required', jst_step: 'submitting', jst_total: outcome.total ?? null, jst_error: clip(`JST รับคำสั่งแล้วแต่บอทไม่ได้เลขออเดอร์ — ตรวจใน JST โดยค้นหมายเหตุ ${row.code} แล้วกด "ลงเองแล้ว"`) });
    if (done) await logEvent(ctx, row.id, 'jst_manual_required', { step: 'submitting', attempt: (row.jst_attempts || 0) + 1, no_order_no: true });
    return !!done;
  }
  if (outcome.ok) {
    const done = await patchRunning(ctx, row, { jst_status: 'succeeded', jst_order_no: outcome.orderNo || null, jst_total: outcome.total ?? null, jst_step: 'done', jst_finished_at: ctx.now().toISOString(), jst_error: null });
    if (done) await logEvent(ctx, row.id, 'jst_succeeded', { step: 'done', attempt: (row.jst_attempts || 0) + 1 });
    return !!done;
  }
  const { patch, event } = failurePatch(row, step, outcome);
  const done = await patchRunning(ctx, row, patch);
  if (done) await logEvent(ctx, row.id, event, { step, attempt: patch.jst_attempts ?? (row.jst_attempts || 0) + 1 });
  return !!done;
}

// คืนใบเข้าคิวโดยไม่นับเป็นความพยายาม (เช่น เซสชัน JST หลุดก่อนถึงขั้นกดยืนยัน — ความผิดของบอท ไม่ใช่ของใบ)
export async function release(ctx, row, reason) {
  if (row.jst_step === 'submitting') throw new Error('release: ใบที่ถึงขั้นกดยืนยันแล้วคืนเข้าคิวไม่ได้');
  const done = await patchRunning(ctx, row, { jst_status: 'queued', jst_step: null, jst_started_at: null, jst_error: clip(reason) });
  if (done) await logEvent(ctx, row.id, 'jst_released', { step: row.jst_step || null });
  return !!done;
}

// ข้อมูลที่บอทกรอกในหน้า POS ของ JST
export function buildJstOrder(row, salesperson) {
  const items = (row.receipt_order_items || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const bkk = row.province === 'กรุงเทพมหานคร';
  const area = bkk
    ? `แขวง${row.sub_district} เขต${row.district} ${row.province}`
    : `ต.${row.sub_district} อ.${row.district} จ.${row.province}`;
  return {
    customer: jstCustomerFor(row.branch, row.branch_jst_customer),
    skus: items.map(i => String(i.sku || '').trim()),
    // จำนวนชิ้นต่อรายการ (จากช่อง "จำนวน" ในหน้าเว็บ) — ว่าง = 1 ชิ้น
    qtys: items.map(i => (Number.isInteger(i.quantity) && i.quantity > 0 ? i.quantity : 1)),
    receiver: row.customer_name,
    region: { province: row.province, district: row.district, subDistrict: row.sub_district },
    addressLine: `${row.address} ${area} ${row.postcode}`,
    phone: row.phone,
    postcode: row.postcode,
    remark: `${row.code} · บิล ${row.bill_number}${row.remark ? ` · ${row.remark}` : ''}`,
    salesperson,
  };
}
