import { test, expect } from '@playwright/test';
import { supabase } from '../server/supabase.js';
import { handle } from '../server/router.js';
import { ANON, NOW, URL_, fakeSupabase, makeRow } from './helpers/fakeSupabase.js';

const env = { SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON, OCR_PROVIDER: 'mock', OCR_ALLOW_MOCK: '1' };

async function client({ admin = false } = {}) {
  const sb = fakeSupabase();
  if (admin) sb.users['staff@example.com'].role = 'admin';
  let cookie = '';
  const call = async (method, path, body) => {
    const out = await handle({ method, path, headers: { 'content-type': 'application/json', host: 'app.test', ...(cookie ? { cookie } : {}) }, body, env, fetchImpl: sb.fetchImpl, now: NOW });
    const set = out.cookies.find(c => c.startsWith('rd_session='));
    if (set) cookie = set.split(';')[0];
    return out;
  };
  await call('POST', '/api/auth/login', { email: 'staff@example.com', password: 'pw' });
  return { sb, call };
}

// ใบที่ยืนยันแล้ว พร้อมรายการสินค้า (ค่าเริ่ม: มี SKU ครบ 1 รายการ)
function seed(sb, over = {}, items = [{ product: 'เตียงนอน 7 in 1', size: '', color: 'พื้นไม้', sku: 'FDBBPWB01-DS-G' }]) {
  const row = makeRow({ review_status: 'confirmed', ...over });
  sb.db.orders.push(row);
  items.forEach((it, i) => sb.db.items.push({ order_id: row.id, position: i, ...it }));
  return row;
}
const send = (c, rows, extra = {}) => c.call('POST', '/api/jst/send', { orders: rows.map(r => ({ id: r.id, version: r.version })), ...extra });
const CUSTOMER_FIELDS = ['customer_name', 'phone', 'address', 'customerName'];

test('confirmed orders with SKUs are queued and logged', async () => {
  const c = await client();
  const a = seed(c.sb);
  const b = seed(c.sb);
  const out = await send(c, [a, b]);
  expect(out.status).toBe(200);
  expect(out.body.sent.map(s => s.id)).toEqual([a.id, b.id]);
  expect(out.body.sent[0]).toMatchObject({ code: a.code, status: 'queued', version: 2 });
  expect(out.body.skipped).toEqual([]);
  for (const r of [a, b]) expect(r).toMatchObject({ jst_status: 'queued', jst_attempts: 0, jst_step: null, jst_error: null, jst_queued_at: NOW.toISOString() });
  const events = c.sb.db.events.filter(e => e.action === 'jst_queued');
  expect(events).toHaveLength(2);
  for (const e of events) for (const k of CUSTOMER_FIELDS) expect(JSON.stringify(e.details)).not.toContain(k);
});

test('orders with a missing SKU are skipped', async () => {
  const c = await client();
  const noSku = seed(c.sb, {}, [{ product: 'คอก', size: 'L', color: 'ฟ้า', sku: 'A1' }, { product: 'เบาะ', size: '', color: 'ขาว', sku: '' }]);
  const noItems = seed(c.sb, {}, []);
  const out = await send(c, [noSku, noItems]);
  expect(out.body.sent).toEqual([]);
  expect(out.body.skipped).toEqual([
    { id: noSku.id, code: noSku.code, reason: 'ยังมีรายการที่ไม่มี SKU' },
    { id: noItems.id, code: noItems.code, reason: 'ไม่มีรายการสินค้า' },
  ]);
  expect(noSku.jst_status).toBe('none');
});

test('a stale version is skipped, the rest are queued', async () => {
  const c = await client();
  const a = seed(c.sb);
  const b = seed(c.sb);
  const out = await c.call('POST', '/api/jst/send', { orders: [{ id: a.id, version: a.version + 5 }, { id: b.id, version: b.version }] });
  expect(out.body.skipped).toEqual([{ id: a.id, code: a.code, reason: 'ใบนี้ถูกแก้หรือเปลี่ยนสถานะไปแล้ว' }]);
  expect(out.body.sent.map(s => s.id)).toEqual([b.id]);
});

test('a second send of the same order is skipped', async () => {
  const c = await client();
  const a = seed(c.sb);
  await send(c, [a]);
  const again = await c.call('POST', '/api/jst/send', { orders: [{ id: a.id, version: a.version }] });
  expect(again.body.sent).toEqual([]);
  expect(again.body.skipped).toEqual([{ id: a.id, code: a.code, reason: 'ใบนี้อยู่ในคิวหรือส่งไปแล้ว' }]);
});

test('an unsure order needs the checked flag and cannot go in a batch', async () => {
  const c = await client();
  const unsure = seed(c.sb, { jst_status: 'manual_required', jst_step: 'submitting', jst_error: 'บอทหยุดระหว่างกดยืนยัน' });
  const other = seed(c.sb);
  expect((await send(c, [unsure])).body.skipped[0].reason).toBe('ต้องตรวจใน JST ก่อนว่ายังไม่มีบิลนี้');
  const batch = await send(c, [unsure, other], { checked: true });
  expect(batch.body.skipped).toEqual([{ id: unsure.id, code: unsure.code, reason: 'ต้องตรวจใน JST ก่อนว่ายังไม่มีบิลนี้' }]);
  expect(batch.body.sent.map(s => s.id)).toEqual([other.id]);
  const alone = await send(c, [unsure], { checked: true });
  expect(alone.body.sent.map(s => s.id)).toEqual([unsure.id]);
  expect(unsure).toMatchObject({ jst_status: 'queued', jst_step: null, jst_error: null });
  expect(c.sb.db.events.filter(e => e.order_id === unsure.id && e.action === 'jst_queued')[0].details).toEqual({ checked_jst: true });
});

test('a sure manual order is resent without the check', async () => {
  const c = await client();
  const sure = seed(c.sb, { jst_status: 'manual_required', jst_step: 'items', jst_error: 'ไม่พบ SKU X ใน JST', jst_attempts: 1 });
  const out = await send(c, [sure]);
  expect(out.body.sent.map(s => s.id)).toEqual([sure.id]);
  expect(sure).toMatchObject({ jst_status: 'queued', jst_attempts: 0, jst_error: null });
});

test('pending, rejected and done orders are skipped', async () => {
  const c = await client();
  const pending = seed(c.sb, { review_status: 'needs_review' });
  const rejected = seed(c.sb, { review_status: 'rejected', reject_reason: 'x' });
  const done = seed(c.sb, { jst_status: 'succeeded' });
  const out = await send(c, [pending, rejected, done]);
  expect(out.body.sent).toEqual([]);
  expect(out.body.skipped.map(s => s.reason)).toEqual(['ใบนี้ยังไม่ได้ยืนยัน', 'ใบนี้ยังไม่ได้ยืนยัน', 'ใบนี้อยู่ในคิวหรือส่งไปแล้ว']);
});

test('more than 100 orders or an empty list is a 422, unknown orders are skipped', async () => {
  const c = await client();
  const many = Array.from({ length: 101 }, (_, i) => ({ id: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`, version: 1 }));
  expect((await c.call('POST', '/api/jst/send', { orders: many })).status).toBe(422);
  expect((await c.call('POST', '/api/jst/send', { orders: [] })).status).toBe(422);
  expect((await c.call('POST', '/api/jst/send', {})).status).toBe(422);
  const out = await c.call('POST', '/api/jst/send', { orders: [many[0]] });
  expect(out.body.skipped).toEqual([{ id: many[0].id, code: '', reason: 'ไม่พบใบนี้' }]);
});

test('reopen works from queued and manual, not from running or succeeded', async () => {
  const c = await client();
  const act = (r, a, extra = {}) => c.call('POST', `/api/orders/${r.id}/${a}`, { version: r.version, ...extra });
  const queued = seed(c.sb, { jst_status: 'queued', jst_attempts: 1, jst_error: 'x' });
  const manual = seed(c.sb, { jst_status: 'manual_required', jst_step: 'customer' });
  const running = seed(c.sb, { jst_status: 'running' });
  const done = seed(c.sb, { jst_status: 'succeeded' });
  const r1 = await act(queued, 'reopen');
  expect(r1.status).toBe(200);
  expect(queued).toMatchObject({ review_status: 'needs_review', jst_status: 'none', jst_step: null, jst_error: null, jst_attempts: 0 });
  expect((await act(manual, 'reopen')).status).toBe(200);
  expect((await act(running, 'reopen')).status).toBe(409);
  expect((await act(done, 'reopen')).status).toBe(409);
});

test('jst-done stores an optional JST order number', async () => {
  const c = await client();
  const act = (r, extra = {}) => c.call('POST', `/api/orders/${r.id}/jst-done`, { version: r.version, ...extra });
  const manual = seed(c.sb, { jst_status: 'manual_required' });
  expect((await act(manual, { jstOrderNo: 'x'.repeat(51) })).status).toBe(422);
  const out = await act(manual, { jstOrderNo: '  SO-12345 ' });
  expect(out.status).toBe(200);
  expect(out.body.order).toMatchObject({ status: 'done', jstStatus: 'succeeded' });
  expect(manual).toMatchObject({ jst_status: 'succeeded', jst_order_no: 'SO-12345', jst_finished_at: NOW.toISOString() });
  const plain = seed(c.sb);
  expect((await act(plain)).status).toBe(200);
  expect(plain.jst_order_no).toBeNull();
  const queued = seed(c.sb, { jst_status: 'queued' });
  expect((await act(queued)).status).toBe(409);
});

test('jst-cancel returns a queued order to waiting', async () => {
  const c = await client();
  const queued = seed(c.sb, { jst_status: 'queued' });
  const running = seed(c.sb, { jst_status: 'running' });
  const out = await c.call('POST', `/api/orders/${queued.id}/jst-cancel`, { version: queued.version });
  expect(out.status).toBe(200);
  expect(out.body.order).toMatchObject({ status: 'confirmed', jstStatus: 'none' });
  expect(c.sb.db.events.at(-1).action).toBe('jst_cancelled');
  expect((await c.call('POST', `/api/orders/${running.id}/jst-cancel`, { version: running.version })).status).toBe(409);
});

test('the order list carries JST fields and the new statuses', async () => {
  const c = await client();
  seed(c.sb, { jst_status: 'queued', jst_error: 'ครั้งก่อนหมดเวลา', jst_attempts: 1 });
  seed(c.sb, { jst_status: 'running' });
  seed(c.sb, { jst_status: 'manual_required', jst_step: 'submitting' });
  seed(c.sb, { jst_status: 'failed', jst_step: 'items' });
  seed(c.sb, { jst_status: 'succeeded', jst_order_no: 'SO-1', jst_total: 4053 });
  const { orders } = (await c.call('GET', '/api/orders')).body;
  const byStatus = Object.fromEntries(orders.map(o => [o.jstStatus, o]));
  expect(byStatus.queued).toMatchObject({ status: 'queued', jstError: 'ครั้งก่อนหมดเวลา', jstAttempts: 1, jstUnsure: false });
  expect(byStatus.running.status).toBe('running');
  expect(byStatus.manual_required).toMatchObject({ status: 'manual', jstUnsure: true, jstStep: 'submitting' });
  expect(byStatus.failed).toMatchObject({ status: 'manual', jstUnsure: false });
  expect(byStatus.succeeded).toMatchObject({ status: 'done', jstOrderNo: 'SO-1', jstTotal: '4053' });
});

test('the database SKU guard comes back as a needs_sku error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 'P0001', message: 'jst_needs_sku' }) });
  const db = supabase({ SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON }, fetchImpl);
  const err = await db.rest('t', 'PATCH', 'receipt_orders?id=eq.x', { body: {} }).catch(e => e);
  expect(err.status).toBe(422);
  expect(err.code).toBe('needs_sku');
  expect(err.message).toBe('ทุกรายการต้องมี SKU ก่อนส่ง JST');
});

test('salesperson defaults to Noppamat and an admin can change it', async () => {
  const staff = await client();
  expect((await staff.call('GET', '/api/auth/me')).body.jst).toEqual({ salesperson: 'Noppamat.b@mpdgroup.co' });
  expect((await staff.call('PUT', '/api/settings/jst', { salesperson: 'a@mpdgroup.co' })).status).toBe(403);
  const admin = await client({ admin: true });
  admin.sb.db.receipt_settings = [];
  expect((await admin.call('PUT', '/api/settings/jst', { salesperson: 'no-at-sign' })).status).toBe(422);
  const out = await admin.call('PUT', '/api/settings/jst', { salesperson: '  Somchai.k@mpdgroup.co ' });
  expect(out.status).toBe(200);
  expect(out.body.jst).toEqual({ salesperson: 'Somchai.k@mpdgroup.co' });
  expect((await admin.call('GET', '/api/auth/me')).body.jst.salesperson).toBe('Somchai.k@mpdgroup.co');
});

test('bot is offline without a heartbeat and online within five minutes', async () => {
  const c = await client();
  expect((await c.call('GET', '/api/orders')).body.jstBot).toEqual({ lastSeen: null, online: false });
  const at = iso => [{ key: 'jst_bot_heartbeat', value: iso }];
  c.sb.db.receipt_settings = at(new Date(NOW.getTime() - 4 * 60_000).toISOString());
  expect((await c.call('GET', '/api/orders')).body.jstBot.online).toBe(true);
  c.sb.db.receipt_settings = at(new Date(NOW.getTime() - 6 * 60_000).toISOString());
  const off = (await c.call('GET', '/api/orders')).body.jstBot;
  expect(off).toEqual({ lastSeen: new Date(NOW.getTime() - 6 * 60_000).toISOString(), online: false });
});

test('an admin sets and clears a branch JST customer name; staff cannot', async () => {
  const admin = await client({ admin: true });
  admin.sb.db.receipt_branches = [{ name: 'ขอนแก่น', active: true }, { name: 'บางนา', active: true, jst_customer: 'Central Bangna' }];
  const info = (await admin.call('GET', '/api/line/groups')).body.branchInfo;
  expect(info).toEqual([
    { name: 'ขอนแก่น', jstCustomer: '', jstCustomerDefault: 'สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)' },
    { name: 'บางนา', jstCustomer: 'Central Bangna', jstCustomerDefault: 'สรรพสินค้าเซ็นทรัล (สาขาบางนา)' },
  ]);
  const path = `/api/branches/${encodeURIComponent('ขอนแก่น')}`;
  expect((await admin.call('PATCH', path, { jstCustomer: 'x'.repeat(121) })).status).toBe(422);
  expect((await admin.call('PATCH', path, {})).status).toBe(422);
  const set = await admin.call('PATCH', path, { jstCustomer: ' สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น) ' });
  expect(set.status).toBe(200);
  expect(set.body.branchInfo[0].jstCustomer).toBe('สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)');
  const cleared = await admin.call('PATCH', path, { jstCustomer: '' });
  expect(cleared.body.branchInfo[0].jstCustomer).toBe('');
  expect(admin.sb.db.receipt_branches[0].jst_customer).toBeNull();
  expect((await admin.call('PATCH', path, { active: false })).body.branches).toEqual(['บางนา']);
  const staff = await client();
  staff.sb.db.receipt_branches = [{ name: 'ขอนแก่น', active: true }];
  expect((await staff.call('PATCH', path, { jstCustomer: 'x' })).status).toBe(403);
});

test('jstCustomerFor falls back to the Central branch name', async () => {
  const { jstCustomerFor } = await import('../server/orders.js');
  expect(jstCustomerFor('ขอนแก่น', '')).toBe('สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)');
  expect(jstCustomerFor('ขอนแก่น', null)).toBe('สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)');
  expect(jstCustomerFor('บางนา', 'Central Bangna')).toBe('Central Bangna');
});

test('an unsure order can only be reopened after the JST check, and the check is logged', async () => {
  const c = await client();
  const unsure = seed(c.sb, { jst_status: 'manual_required', jst_step: 'submitting', jst_error: 'x' });
  const refused = await c.call('POST', `/api/orders/${unsure.id}/reopen`, { version: unsure.version });
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('unsure');
  expect(unsure.review_status).toBe('confirmed');
  const ok = await c.call('POST', `/api/orders/${unsure.id}/reopen`, { version: unsure.version, checked: true });
  expect(ok.status).toBe(200);
  expect(unsure).toMatchObject({ review_status: 'needs_review', jst_status: 'none', jst_step: null });
  expect(c.sb.db.events.at(-1)).toMatchObject({ action: 'reopened', details: { checked_jst: true } });
});

test('a branch already named like the JST customer is used as-is, not wrapped twice', async () => {
  const { jstCustomerFor } = await import('../server/orders.js');
  const full = 'สรรพสินค้าเซ็นทรัล (สาขาเซ็นทรัลเฟสติวัลหาดใหญ่)';
  expect(jstCustomerFor(full, '')).toBe(full);
  expect(jstCustomerFor('บมจ.สรรพสินค้าเซ็นทรัล (สาขาบางรัก)', null)).toBe('บมจ.สรรพสินค้าเซ็นทรัล (สาขาบางรัก)');
  expect(jstCustomerFor('ขอนแก่น', '')).toBe('สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)');
});
