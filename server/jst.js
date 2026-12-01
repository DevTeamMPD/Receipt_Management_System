import { ApiError } from './supabase.js';
import { ORDER_SELECT, jstSendable, jstUnsure } from './orders.js';
import { logEvent } from './orderCreate.js';

// ส่งใบที่ยืนยันแล้วเข้าคิว JST (ทีละใบหรือเป็นชุด) — บอทบนเครื่องออฟฟิศ (worker/) ไล่ทำทีละใบ
// แต่ละใบเปลี่ยนสถานะด้วย PATCH ที่มีเงื่อนไข (id + version + สถานะเดิม) จึงไม่มีใบไหนเข้าคิวซ้ำ
// ใบที่ส่งไม่ได้ถูกข้ามพร้อมเหตุผล ใบอื่นในชุดยังส่งต่อได้

export const SEND_MAX = 100;
const SENDABLE_FROM = 'review_status=eq.confirmed&jst_status=in.(none,manual_required,failed)';
const REASON = {
  notFound: 'ไม่พบใบนี้',
  notConfirmed: 'ใบนี้ยังไม่ได้ยืนยัน',
  inQueue: 'ใบนี้อยู่ในคิวหรือส่งไปแล้ว',
  stale: 'ใบนี้ถูกแก้หรือเปลี่ยนสถานะไปแล้ว',
  unsure: 'ต้องตรวจใน JST ก่อนว่ายังไม่มีบิลนี้',
  noItems: 'ไม่มีรายการสินค้า',
  noSku: 'ยังมีรายการที่ไม่มี SKU',
};

function whyNot(cur, version, checked) {
  if (!cur) return REASON.notFound;
  if (cur.review_status !== 'confirmed') return REASON.notConfirmed;
  if (!jstSendable(cur)) return REASON.inQueue;
  if (cur.version !== version) return REASON.stale;
  if (jstUnsure(cur) && !checked) return REASON.unsure;
  const items = cur.receipt_order_items || [];
  if (!items.length) return REASON.noItems;
  if (items.some(i => !String(i.sku || '').trim())) return REASON.noSku;
  return '';
}

export async function sendToJst(ctx) {
  const list = ctx.body?.orders;
  if (!Array.isArray(list) || !list.length) throw new ApiError(422, 'เลือกใบที่จะส่งอย่างน้อย 1 ใบ');
  if (list.length > SEND_MAX) throw new ApiError(422, `ส่งได้ครั้งละไม่เกิน ${SEND_MAX} ใบ`);
  // ติ๊ก "ตรวจใน JST แล้ว" ใช้ได้เฉพาะตอนส่งใบเดียว — ใบที่ไม่แน่ใจส่งเป็นชุดไม่ได้
  const checked = ctx.body.checked === true && list.length === 1;
  const sent = [];
  const skipped = [];
  for (const entry of list) {
    const id = typeof entry?.id === 'string' && /^[0-9a-f-]{36}$/i.test(entry.id) ? entry.id : null;
    const cur = id ? (await ctx.db.rest(ctx.auth.token, 'GET', `receipt_orders?${ORDER_SELECT}&id=eq.${id}&limit=1`))?.[0] : null;
    const skip = reason => skipped.push({ id: entry?.id ?? null, code: cur?.code || '', reason });
    const reason = whyNot(cur, entry?.version, checked);
    if (reason) { skip(reason); continue; }
    const unsure = jstUnsure(cur);
    let rows;
    try {
      rows = await ctx.db.rest(ctx.auth.token, 'PATCH', `receipt_orders?id=eq.${id}&version=eq.${cur.version}&${SENDABLE_FROM}`, {
        body: { jst_status: 'queued', jst_step: null, jst_error: null, jst_attempts: 0, jst_queued_at: ctx.now.toISOString(), jst_order_no: null, jst_total: null },
        prefer: 'return=representation',
      });
    } catch (e) {
      if (e.code === 'needs_sku') { skip(REASON.noSku); continue; }
      throw e;
    }
    if (!rows?.length) { skip(REASON.stale); continue; }
    await logEvent(ctx, id, 'jst_queued', unsure ? { checked_jst: true } : {});
    sent.push({ id, code: cur.code, status: 'queued', version: rows[0].version });
  }
  console.info('jst send', JSON.stringify({ sent: sent.length, skipped: skipped.length }));
  return { status: 200, body: { sent, skipped } };
}

// เลขออเดอร์ JST ที่คนใส่เองตอน "ลงเองแล้ว" — ไม่บังคับ
export function jstOrderNoFrom(body) {
  const v = typeof body?.jstOrderNo === 'string' ? body.jstOrderNo.trim() : '';
  if (v.length > 50) throw new ApiError(422, 'เลขออเดอร์ JST ยาวเกิน 50 ตัวอักษร');
  return v || null;
}

// ---- ค่าตั้ง JST (ตาราง receipt_settings) — ยังไม่มีตาราง/ยังไม่มีแถว = ใช้ค่าเริ่มต้น
export const DEFAULT_SALESPERSON = 'Noppamat.b@mpdgroup.co';
export const BOT_OFFLINE_MS = 5 * 60 * 1000;

async function readSetting(ctx, token, key) {
  try {
    return (await ctx.db.rest(token, 'GET', `receipt_settings?select=value&key=eq.${key}&limit=1`))?.[0]?.value ?? null;
  } catch (e) {
    if (e.status === 401) throw e;
    if (e.code !== 'PGRST205' && e.code !== '42P01') console.warn('setting load failed', key, e.code || e.status);
    return null;
  }
}

export async function loadJstSettings(ctx, token = ctx.auth.token) {
  return { salesperson: (await readSetting(ctx, token, 'jst_salesperson')) || DEFAULT_SALESPERSON };
}

// บอทเขียนเวลาล่าสุดทุกรอบ (jst_bot_heartbeat) — เงียบเกิน 5 นาที = ออฟไลน์ (เครื่องออฟฟิศปิด/บอทหยุด)
export async function jstBotStatus(ctx) {
  const lastSeen = await readSetting(ctx, ctx.auth.token, 'jst_bot_heartbeat');
  const t = lastSeen ? Date.parse(lastSeen) : NaN;
  return { lastSeen: lastSeen || null, online: Number.isFinite(t) && ctx.now.getTime() - t <= BOT_OFFLINE_MS };
}

export async function setJstSettings(ctx) {
  if (ctx.auth.user.role !== 'admin') throw new ApiError(403, 'ตั้งพนักงานขาย JST ได้เฉพาะผู้ดูแล (admin)');
  const salesperson = typeof ctx.body?.salesperson === 'string' ? ctx.body.salesperson.trim() : '';
  if (salesperson.length < 3 || salesperson.length > 200 || !salesperson.includes('@')) throw new ApiError(422, 'ใส่อีเมลพนักงานขายใน JST ให้ถูกต้อง');
  try {
    await ctx.db.rest(ctx.auth.token, 'POST', 'receipt_settings?on_conflict=key', { body: { key: 'jst_salesperson', value: salesperson }, prefer: 'resolution=merge-duplicates,return=minimal' });
  } catch (e) {
    if (e.code === 'PGRST205' || e.code === '42P01') throw new ApiError(503, 'ยังตั้งค่าไม่ได้ ต้องอัปเดตฐานข้อมูลก่อน (receipt_desk_jst_v1.sql)');
    throw e;
  }
  return { status: 200, body: { jst: { salesperson } } };
}
