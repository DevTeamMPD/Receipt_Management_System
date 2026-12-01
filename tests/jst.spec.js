import { test, expect } from '@playwright/test';
import { installApi } from './helpers/installApi.js';
import { NOW, makeRow } from './helpers/fakeSupabase.js';

const row = (page, name) => page.locator('.order-row').filter({ hasText: name });
const SKU_ITEM = { product: 'เตียงนอน 7 in 1', size: '', color: 'พื้นไม้', sku: 'FDBBPWB01-DS-G' };

// เปิดหน้าเว็บโดยเพิ่มใบในฐานข้อมูลจำลองก่อน — add(over, items) คืนแถวที่เพิ่ม
async function openWith(page, setup = () => {}) {
  const api = await installApi(page);
  const add = (over = {}, items = [SKU_ITEM]) => {
    const r = makeRow({ review_status: 'confirmed', ...over });
    api.sb.db.orders.unshift(r);
    items.forEach((it, i) => api.sb.db.items.push({ order_id: r.id, position: i, ...it }));
    return r;
  };
  api.sb.db.items.push({ order_id: api.rows.confirmed.id, position: 0, ...SKU_ITEM });
  const extra = setup(add, api) || {};
  await page.goto('/');
  await page.getByRole('tab', { name: /รอลง JST/ }).click();
  return { api, ...extra };
}
const dbRow = (api, r) => api.sb.db.orders.find(o => o.id === r.id);

test('a confirmed order is sent to JST from its page and shows as waiting', async ({ page }) => {
  const { api } = await openWith(page);
  await row(page, 'อรทัย').getByRole('button', { name: /อรทัย/ }).click();
  await page.getByRole('button', { name: 'ส่ง JST', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: `ส่ง ${api.rows.confirmed.code} เข้าคิว JST แล้ว` })).toBeVisible();
  await expect(row(page, 'อรทัย').getByText('รอส่ง JST')).toBeVisible();
  await expect(page.getByText('รอบอทส่งเข้า JST')).toBeVisible();
  expect(dbRow(api, api.rows.confirmed).jst_status).toBe('queued');
});

test('sending an order without SKUs explains why and leaves it waiting', async ({ page }) => {
  const { api, r } = await openWith(page, add => ({ r: add({ customer_name: 'ไม่มี SKU' }, [{ ...SKU_ITEM, sku: '' }]) }));
  await row(page, 'ไม่มี SKU').getByRole('button', { name: /ไม่มี SKU/ }).click();
  await page.getByRole('button', { name: 'ส่ง JST', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'ยังมีรายการที่ไม่มี SKU' })).toBeVisible();
  expect(dbRow(api, r).jst_status).toBe('none');
});

test('a queued order can be cancelled', async ({ page }) => {
  const { api, r } = await openWith(page, add => ({ r: add({ customer_name: 'คิวรอ', jst_status: 'queued', jst_error: 'หมดเวลารอหน้า POS', jst_attempts: 1 }) }));
  await row(page, 'คิวรอ').getByRole('button', { name: /คิวรอ/ }).click();
  await expect(page.getByText('ครั้งก่อนไม่สำเร็จ: หมดเวลารอหน้า POS')).toBeVisible();
  await page.getByRole('button', { name: 'ยกเลิกการส่ง' }).click();
  await expect(row(page, 'คิวรอ').getByText('ยืนยันแล้ว · รอส่ง JST')).toBeVisible();
  expect(dbRow(api, r).jst_status).toBe('none');
});

test('an unsure order needs the JST check before it can be resent', async ({ page }) => {
  const { api, r } = await openWith(page, add => ({ r: add({ customer_name: 'ไม่แน่ใจ', jst_status: 'manual_required', jst_step: 'submitting', jst_error: 'บอทหยุดระหว่างกดยืนยันใน JST' }) }));
  await row(page, 'ไม่แน่ใจ').getByRole('button', { name: /ไม่แน่ใจ/ }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'บอทหยุดระหว่างกดยืนยันใน JST' })).toBeVisible();
  const resend = page.getByRole('button', { name: 'ส่งใหม่' });
  await expect(resend).toBeDisabled();
  await page.getByLabel(`ตรวจใน JST แล้ว ไม่มีบิล ${r.code}`).check();
  await resend.click();
  await expect(row(page, 'ไม่แน่ใจ').getByText('รอส่ง JST')).toBeVisible();
  expect(dbRow(api, r).jst_status).toBe('queued');
  expect(api.sb.db.events.find(e => e.order_id === r.id && e.action === 'jst_queued').details).toEqual({ checked_jst: true });
});

test('marking a manual order done stores the JST order number', async ({ page }) => {
  const { api, r } = await openWith(page, add => ({ r: add({ customer_name: 'ลงเอง', jst_status: 'manual_required', jst_step: 'items', jst_error: 'ไม่พบ SKU X ใน JST' }) }));
  await row(page, 'ลงเอง').getByRole('button', { name: /ลงเอง/ }).click();
  await page.getByRole('button', { name: 'ลงเองแล้ว' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('เลขออเดอร์ JST (ถ้ามี)').fill('SO-777');
  await dialog.getByRole('button', { name: 'บันทึก' }).click();
  expect(dbRow(api, r)).toMatchObject({ jst_status: 'succeeded', jst_order_no: 'SO-777' });
  await page.getByRole('tab', { name: /เสร็จสิ้น/ }).click();
  await row(page, 'ลงเอง').getByRole('button', { name: /ลงเอง/ }).click();
  await expect(page.getByText('ลง JST แล้ว · SO-777')).toBeVisible();
});

test('the JST tab lists orders needing manual entry first; a running order has no actions', async ({ page }) => {
  await openWith(page, add => { add({ customer_name: 'กำลังลง', jst_status: 'running' }); add({ customer_name: 'ต้องทำเอง', jst_status: 'manual_required', jst_error: 'ไม่พบลูกค้า JST' }); });
  await expect(page.locator('.order-row').first()).toContainText('ต้องทำเอง');
  await expect(page.locator('.order-row').first()).toContainText('ต้องลงเอง');
  await row(page, 'กำลังลง').getByRole('button', { name: /กำลังลง/ }).click();
  await expect(page.getByText('บอทกำลังลง JST…')).toBeVisible();
  await expect(page.locator('.ab-buttons button')).toHaveCount(0);
});

test('a done order whose JST total differs is flagged but not blocked', async ({ page }) => {
  await openWith(page, add => { add({ customer_name: 'ยอดต่าง', total: 5790, jst_status: 'succeeded', jst_order_no: 'SO-9', jst_total: 4053 }); });
  await page.getByRole('tab', { name: /เสร็จสิ้น/ }).click();
  await expect(row(page, 'ยอดต่าง').getByText('ยอด JST ไม่ตรง')).toBeVisible();
  await row(page, 'ยอดต่าง').getByRole('button', { name: /ยอดต่าง/ }).click();
  await expect(page.getByText(/ยอดใน JST ฿4,053\.00 ต่างจากใบ ฿5,790\.00/)).toBeVisible();
});

test('the offline banner shows only when the bot is silent and something is queued', async ({ page }) => {
  const banner = page.getByText(/บอท JST ออฟไลน์/);
  const { api } = await openWith(page);
  await expect(banner).toHaveCount(0);
  api.sb.db.orders.unshift(makeRow({ customer_name: 'รอบอท', review_status: 'confirmed', jst_status: 'queued' }));
  await page.getByRole('button', { name: 'รีเฟรชรายการ' }).click();
  await expect(banner).toBeVisible();
  api.sb.db.receipt_settings = [{ key: 'jst_bot_heartbeat', value: new Date(NOW.getTime() - 60_000).toISOString() }];
  await page.getByRole('button', { name: 'รีเฟรชรายการ' }).click();
  await expect(banner).toHaveCount(0);
});

// ---- ติ๊กหลายใบแล้วส่งพร้อมกัน
const tick = (page, r) => page.getByRole('checkbox', { name: `เลือก ${r.code}` });

test('select all ticks only sendable orders in the current branch filter', async ({ page }) => {
  const { a, b, c, d } = await openWith(page, add => ({
    a: add({ customer_name: 'สยามหนึ่ง', branch: 'สยาม' }),
    b: add({ customer_name: 'สยามคิว', branch: 'สยาม', jst_status: 'queued' }),
    c: add({ customer_name: 'สยามลงเอง', branch: 'สยาม', jst_status: 'manual_required', jst_step: 'items' }),
    d: add({ customer_name: 'สยามไม่แน่ใจ', branch: 'สยาม', jst_status: 'manual_required', jst_step: 'submitting' }),
  }));
  await page.getByLabel('กรองสาขา').selectOption('สยาม');
  const all = page.getByRole('checkbox', { name: 'เลือกทั้งหมด (2)' });
  await all.check();
  await expect(tick(page, a)).toBeChecked();
  await expect(tick(page, c)).toBeChecked();
  await expect(tick(page, b)).toHaveCount(0);
  await expect(tick(page, d)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'ส่ง JST (2 ใบ)' })).toBeVisible();
  await tick(page, a).uncheck();
  await expect(all).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'ส่ง JST (1 ใบ)' })).toBeVisible();
});

test('sending three orders queues them and reports one skipped with its reason', async ({ page }) => {
  const { api, a, e, f } = await openWith(page, add => ({
    a: add({ customer_name: 'ใบเอ' }), e: add({ customer_name: 'ใบอี' }), f: add({ customer_name: 'ใบเอฟ' }, [{ ...SKU_ITEM, sku: '' }]),
  }));
  for (const r of [a, e, f]) await tick(page, r).check();
  await page.getByRole('button', { name: 'ส่ง JST (3 ใบ)' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'ส่ง 3 ใบเข้า JST?' })).toBeVisible();
  await expect(dialog).toContainText(f.code);
  await dialog.getByRole('button', { name: 'ส่ง', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'ส่งแล้ว 2 ใบ · ข้าม 1 ใบ' })).toBeVisible();
  await expect(page.locator('.jst-skipped')).toContainText(`${f.code}: ยังมีรายการที่ไม่มี SKU`);
  expect([a, e, f].map(r => dbRow(api, r).jst_status)).toEqual(['queued', 'queued', 'none']);
  await expect(page.getByRole('button', { name: /^ส่ง JST \(/ })).toHaveCount(0);
  await expect(tick(page, f)).not.toBeChecked();
});

test('ticks are cleared when switching tabs', async ({ page }) => {
  const { a } = await openWith(page, add => ({ a: add({ customer_name: 'ใบเอ' }) }));
  await tick(page, a).check();
  await page.getByRole('tab', { name: /รอตรวจ/ }).click();
  await page.getByRole('tab', { name: /รอลง JST/ }).click();
  await expect(tick(page, a)).not.toBeChecked();
  await expect(page.getByRole('button', { name: /^ส่ง JST \(/ })).toHaveCount(0);
});

test('phone layout shows the send bar without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { a } = await openWith(page, add => ({ a: add({ customer_name: 'ใบเอ' }) }));
  await tick(page, a).check();
  const bar = page.getByRole('button', { name: 'ส่ง JST (1 ใบ)' });
  await expect(bar).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// ---- ค่าตั้งของผู้ดูแล
test('an admin changes the JST salesperson', async ({ page }) => {
  const { api } = await openWith(page, (add, a) => { a.sb.users['staff@example.com'].role = 'admin'; a.sb.db.receipt_settings = []; });
  await page.getByRole('button', { name: 'ตั้งค่า', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const field = dialog.getByLabel('พนักงานขายใน JST');
  await expect(field).toHaveValue('Noppamat.b@mpdgroup.co');
  await field.fill('Somchai.k@mpdgroup.co');
  await dialog.getByRole('button', { name: 'บันทึกพนักงานขาย' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'บันทึกพนักงานขายแล้ว' })).toBeVisible();
  expect(api.sb.db.receipt_settings).toContainEqual({ key: 'jst_salesperson', value: 'Somchai.k@mpdgroup.co' });
});

test('an admin sets a branch JST customer name and sees the default until then', async ({ page }) => {
  const { api } = await openWith(page, (add, a) => { a.sb.users['staff@example.com'].role = 'admin'; a.sb.db.receipt_branches = [{ name: 'ขอนแก่น', active: true }]; });
  await page.getByRole('button', { name: 'กลุ่ม LINE' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('ชื่อลูกค้าใน JST ของแต่ละสาขา').click();
  const field = dialog.getByLabel('ชื่อลูกค้า JST ของสาขา ขอนแก่น', { exact: true });
  await expect(field).toHaveAttribute('placeholder', 'สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)');
  await expect(dialog.getByText('(ค่าเดา)')).toBeVisible();
  await field.fill('Central Khonkaen');
  await dialog.getByRole('button', { name: 'บันทึกชื่อลูกค้า JST ของสาขา ขอนแก่น' }).click();
  await expect(dialog.getByText('(ค่าเดา)')).toHaveCount(0);
  expect(api.sb.db.receipt_branches[0].jst_customer).toBe('Central Khonkaen');
});

test('staff do not see either JST setting', async ({ page }) => {
  await openWith(page, (add, a) => { a.sb.db.receipt_branches = [{ name: 'ขอนแก่น', active: true }]; });
  await expect(page.getByRole('button', { name: 'ตั้งค่า', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'กลุ่ม LINE' }).click();
  await expect(page.getByRole('dialog').getByText('LINE')).not.toHaveCount(0);
  await expect(page.getByRole('dialog').getByText('ชื่อลูกค้าใน JST ของแต่ละสาขา')).toHaveCount(0);
});

test('an unsure order can be reopened only after the JST check', async ({ page }) => {
  const { api, r } = await openWith(page, add => ({ r: add({ customer_name: 'ไม่แน่ใจแก้', jst_status: 'manual_required', jst_step: 'submitting', jst_error: 'บอทหยุดระหว่างกดยืนยันใน JST' }) }));
  await row(page, 'ไม่แน่ใจแก้').getByRole('button', { name: /ไม่แน่ใจแก้/ }).click();
  const reopen = page.getByRole('button', { name: 'ย้อนกลับไปแก้ไข' });
  await expect(reopen).toBeDisabled();
  await page.getByLabel(`ตรวจใน JST แล้ว ไม่มีบิล ${r.code}`).check();
  await reopen.click();
  await expect(page.getByRole('status').filter({ hasText: 'ย้อนกลับมาแก้ไขได้แล้ว' })).toBeVisible();
  expect(dbRow(api, r)).toMatchObject({ review_status: 'needs_review', jst_status: 'none' });
});
