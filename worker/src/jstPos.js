// ขับหน้า POS ของ JST (asia-web.jsterp.com) ด้วย Playwright — แนวทางล็อกอิน/ปิด popup เดียวกับ dashboard/automation/src/jst.js
const POS_FRAME = /\/MiniShop\/EasyOrder\/order\/Edit/i;
const LOGIN_URL ='https://asia-web.jsterp.com/Org/Account/Login/index?ReturnUrl=https%3a%2f%2fasia-web.jsterp.com%2f';

export class JstError extends Error {
  constructor(message, { manual = false } = {}) { super(message); this.name = 'JstError'; this.manual = manual; }
}

// เซสชัน JST หลุด (ถูกพาไปหน้าล็อกอิน) ก่อนถึงขั้นกดยืนยัน — ไม่ใช่ความผิดของใบ: คืนเข้าคิวแล้วล็อกอินใหม่
export class SessionLostError extends Error {
  constructor() { super('เซสชัน JST หลุด — บอทจะล็อกอินใหม่แล้วลองอีกครั้ง'); this.name = 'SessionLostError'; }
}
const onLoginPage = page => page.url().includes('/Account/Login');
function assertSession(page) { if (onLoginPage(page)) throw new SessionLostError(); }

export async function loginJst(page, env) {
  if (!env.JST_USERNAME || !env.JST_PASSWORD) throw new Error('ยังไม่ได้ตั้ง JST_USERNAME / JST_PASSWORD ใน worker/.env');
  await page.goto(LOGIN_URL, { waitUntil: 'networkidle' });
  try {
    const cb = page.locator('input[type=checkbox]').first();
    if (!(await cb.isChecked())) await cb.check({ force: true });
  } catch { /* ติ๊กไว้แล้ว */ }
  await page.fill('input[placeholder="Email address"]', env.JST_USERNAME);
  await page.fill('input[placeholder="login password"]', env.JST_PASSWORD);
  await page.click('button:has-text("log in immediately")');
  await page.waitForURL(u => !u.toString().includes('/Account/Login'), { timeout: 40_000 });
  // หน้าจอภาษาไทยเหมือนที่ทีมใช้ (ตั้งหลังล็อกอิน เพราะหน้าล็อกอินภาษาไทยเปลี่ยน placeholder ของช่องกรอก)
  await page.context().addCookies([{ name: 'LanguageId', value: 'th', domain: '.jsterp.com', path: '/' }]);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
}

export async function dismissPopups(page) {
  try {
    const g = page.locator('.guid-box .iconguanbi2, .guid-box .iconfont').first();
    if (await g.isVisible({ timeout: 2500 })) { await g.click(); await page.waitForTimeout(600); }
  } catch { /* ไม่มี */ }
  for (let i = 0; i < 4; i++) {
    const n = await page.evaluate(() => {
      let c = 0;
      for (const el of document.querySelectorAll('.el-dialog__headerbtn, .el-dialog__close, .el-message-box__headerbtn')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { el.click(); c++; }
      }
      return c;
    });
    if (!n) break;
    await page.waitForTimeout(600);
  }
}

export async function isLoggedIn(page) {
  return !onLoginPage(page) && page.url().startsWith('https://asia-web.jsterp.com');
}

// เมนูซ้าย → POS (เมนูย่อยซ่อนอยู่จนกว่าจะชี้เมาส์ — คลิกด้วย DOM ตรง ๆ) → คืน frame ของหน้า POS
export async function openPos(page) {
  const ok = await page.evaluate(() => {
    const p = [...document.querySelectorAll('.side-menu-list p, .side-menu-list li')].find(e => (e.innerText || e.textContent || '').trim() === 'POS');
    if (!p) return false;
    (p.closest('li') || p).click();
    return true;
  });
  if (!ok) { assertSession(page); throw new JstError('ไม่พบเมนู POS ใน JST (บัญชีนี้อาจไม่มีสิทธิ์ POS)', { manual: true }); }
  const frame = await waitForFrame(page, f => POS_FRAME.test(f.url()), 30_000);
  if (!frame) throw new JstError('เปิดหน้า POS ไม่สำเร็จ');
  await frame.waitForLoadState('domcontentloaded').catch(() => {});
  return frame;
}

async function waitForFrame(page, test, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const f = page.frames().find(test);
    if (f) return f;
    await page.waitForTimeout(500);
  }
  return null;
}

// ---- หน้า POS (สำรวจเมื่อ 2026-12-01 ด้วยบัญชีจริง โดยไม่กดยืนยัน) ----
// เลือกลูกค้า: #buyer_search + ปุ่ม "ค้นหา" (button.search-btn ที่มองเห็น) → ผลเป็นตาราง td.j-table-td → คลิกชื่อ = เลือก → ปุ่มขั้น "เลือกสินค้า"
//   (แผง "เพิ่มตัวแทนใหม่" ทางขวาเปิดค้างและมีปุ่ม "ยืนยัน" ของตัวเอง — ห้ามแตะ)
// เลือกสินค้า: #goods_search พิมพ์ SKU + Enter → เพิ่มลงตะกร้า · SKU ไม่มี = ข้อความ "ไม่พบข้อมูล sku" · ท้ายตะกร้ามี "จำนวน:N ยอดเงิน:X"
// คำนวณยอด: #payBtn (disabled จนกว่าตะกร้ามีของ) → ฟอร์มจัดส่ง: radio DeliveryHome = จัดส่งโดยขนส่ง (ค่าเริ่ม),
//   ช่องในฟอร์มหาได้จาก .j-form-item ตามป้าย (ชื่อผู้รับ / เบอร์โทรศัพท์ / รหัสไปรษณีย์ / ยอดรวมคำสั่งซื้อ),
//   จังหวัดและเขตเมือง = input[placeholder*="จังหวัด/เมือง/เขต"] รับ "จังหวัด/อำเภอ/ตำบล" แล้วจัดรูปเป็น "จังหวัด / อำเภอ / ตำบล",
//   รายละเอียดที่อยู่ = #rAddress (ไม่กดปุ่ม "กรอง"), รอชำระเงิน = #cbx_PayType_รอชำระเงิน, ประเภท = radio OrderOnly (เปิดบิล),
//   พนักงานขาย = input.j-select ที่มีค่าเป็นอีเมล → เลือกจาก .j-option (ค่าเริ่ม = ผู้ที่ล็อกอิน), "เพิ่มหมายเหตุ" แล้วจึงมี textarea,
//   ยืนยัน = #submitBtn "ยืนยัน(F1)"
const HOME_URL = 'https://asia-web.jsterp.com/';
const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
const num = s => Number(String(s || '').replace(/[^\d.]/g, '')) || 0;

// ข้อความเตือนของ JST ขึ้นที่หน้าหลัก (ไม่ใช่ใน frame POS): <div class="j-message j-message--error"><p class="j-message__content">ไม่พบข้อมูล sku</p>
async function errorToast(page, f) {
  for (const fr of [page.mainFrame(), f]) {
    const msg = await fr.evaluate(() => [...document.querySelectorAll('.j-message--error, .j-message--warning, .el-message--error, .el-message--warning')]
      .filter(e => e.getBoundingClientRect().height > 0).map(e => (e.innerText || '').trim()).filter(Boolean)[0] || '').catch(() => '');
    if (msg) return msg;
  }
  return '';
}
// ข้อความใด ๆ ของ JST ที่มองเห็นอยู่ (สำเร็จ/เตือน/ผิดพลาด)
async function anyToast(page, f) {
  for (const fr of [page.mainFrame(), f]) {
    const msg = await fr.evaluate(() => [...document.querySelectorAll('.j-message, .el-message')]
      .filter(e => e.getBoundingClientRect().height > 0).map(e => (e.innerText || '').trim()).filter(Boolean)[0] || '').catch(() => '');
    if (msg) return msg;
  }
  return '';
}

// ข้อความหลังกดยืนยัน: "ส่งสําเร็จ หมายเลขจอง:304720" (JST เขียน "ํา" แยกตัว) → สำเร็จ + เลขจอง
export function readSubmitMessage(text) {
  const t = String(text || '');
  const ok = /ส(?:ำ|ํา)เร็จ/.test(t);
  const m = /หมายเลขจอง\s*[:：]\s*(\d+)/.exec(t);
  return { ok, orderNo: ok && m ? m[1] : '' };
}

async function closeToasts(page) {
  await page.evaluate(() => document.querySelectorAll('.j-message').forEach(e => e.remove())).catch(() => {});
}

async function cartQty(f) {
  // ท้ายตะกร้า: <div class="f-big">จำนวน:<span class="red-light">1</span><span>ยอดเงิน:</span>...</div>
  return f.evaluate(() => {
    const el = [...document.querySelectorAll('div.f-big')].find(e => e.getBoundingClientRect().height > 0 && /จำนวน\s*[:：]/.test(e.textContent || ''));
    const m = el ? /จำนวน\s*[:：]\s*([\d,]+)/.exec((el.textContent || '').replace(/\s+/g, ' ')) : null;
    return m ? Number(m[1].replace(/,/g, '')) : 0;
  });
}

// ป้ายของช่องเป็น <span class="checkbox-label">ชื่อผู้รับ</span> หรือ <label><span>ยอดรวมคำสั่งซื้อ</span></label>
// (j-form-item ซ้อนกันได้ — ใช้ j-form-item ที่ใกล้ป้ายที่สุด)
const formInput = (f, label) => f.locator('span:visible', { hasText: new RegExp(`^\\s*${label}\\s*$`) }).first()
  .locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " j-form-item ")][1]').locator('input:visible').first();

// เลือกลูกค้าที่ชื่อตรงเป๊ะเท่านั้น (ชื่อคล้าย เช่น "…(สาขาขอนแก่น) 2" ห้ามโดน) — ไม่เจอ/เจอหลายราย = ให้คนจัดการ
export async function clickExactCustomer(f, name) {
  const want = name.replace(/\s+/g, ' ').trim();
  const idx = await f.evaluate(w => [...document.querySelectorAll('td.j-table-td')]
    .map((td, i) => (td.getBoundingClientRect().height > 0 && (td.innerText || '').replace(/\s+/g, ' ').trim() === w ? i : -1))
    .filter(i => i >= 0), want);
  if (!idx.length) throw new JstError(`ไม่พบลูกค้า JST ชื่อ "${name}" — ตั้งชื่อลูกค้า JST ของสาขาในหน้า "กลุ่ม LINE"`, { manual: true });
  if (idx.length > 1) throw new JstError(`พบลูกค้า JST ชื่อ "${name}" มากกว่า 1 ราย`, { manual: true });
  const cell = f.locator('td.j-table-td').nth(idx[0]);
  if ((await cell.innerText()).replace(/\s+/g, ' ').trim() !== want) throw new JstError('รายชื่อลูกค้าใน JST เปลี่ยนระหว่างเลือก');
  await cell.dblclick(); // คลิกครั้งเดียวแค่ไฮไลต์แถว — ดับเบิลคลิกจึงเลือกลูกค้าจริง (ชื่อขึ้นบนแถบด้านบน แล้วไปหน้าเลือกสินค้า)
}

// เลือกลูกค้าแล้ว = แถบด้านบน (ปุ่มขั้นตอน) แสดงชื่อลูกค้าแทนคำว่า "เลือกลูกค้า" — ถ้าไม่ขึ้น JST จะไม่ยอมบันทึก ("กรุณาเลือกลูกค้าก่อน")
export async function customerChosen(f, name) {
  const want = name.replace(/\s+/g, ' ').trim();
  // <div class="breadcrumb"><button> Moderntrade </button> <button> ชื่อลูกค้า </button> ...</div>
  return f.evaluate(w => [...document.querySelectorAll('.breadcrumb button')]
    .some(b => b.getBoundingClientRect().height > 0 && (b.innerText || '').replace(/\s+/g, ' ').trim() === w), want).catch(() => false);
}

// แถวในตะกร้ามีช่องจำนวน (input) — แถวรายการสินค้าทางซ้ายไม่มี · SKU ต้องเป็นรหัสทั้งตัว (ABC-1 ไม่นับ ABC-12)
export async function cartHasSku(f, sku) {
  return f.evaluate(code => {
    const esc = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^A-Za-z0-9-])${esc}($|[^A-Za-z0-9-])`, 'i');
    return [...document.querySelectorAll('tr')].some(r => r.getBoundingClientRect().height > 0 && r.querySelector('input') && re.test(r.innerText || ''));
  }, sku);
}

async function pickCustomer(page, f, name) {
  await f.locator('#buyer_search').fill(name);
  await f.locator('button.search-btn:visible').first().click();
  await page.waitForTimeout(2500);
  await clickExactCustomer(f, name);
  const end = Date.now() + 10_000;
  while (!(await customerChosen(f, name))) {
    if (Date.now() > end) throw new JstError(`เลือกลูกค้า "${name}" ใน JST ไม่สำเร็จ (ชื่อไม่ขึ้นบนแถบด้านบน)`);
    await page.waitForTimeout(500);
  }
  if (!(await f.locator('#goods_search').isVisible().catch(() => false))) await f.getByRole('button', { name: 'เลือกสินค้า', exact: true }).first().click();
  await f.locator('#goods_search').waitFor({ state: 'visible', timeout: 15_000 });
}

// สแกน SKU ซ้ำตามจำนวนชิ้น — ทุกครั้งต้องเห็นจำนวนรวมในตะกร้าเพิ่ม 1 (สแกนสินค้าเดิมซ้ำ = JST บวกจำนวนในแถวเดิม)
export async function addSkus(page, f, skus, qtys = skus.map(() => 1)) {
  for (const [n, sku] of skus.entries()) {
    for (let k = 0; k < qtys[n]; k += 1) {
      await closeToasts(page);
      const before = await cartQty(f);
      await f.locator('#goods_search').fill(sku);
      await f.locator('#goods_search').press('Enter');
      const end = Date.now() + 10_000;
      for (;;) {
        await page.waitForTimeout(500);
        if (await cartQty(f) === before + 1) {
          if (!(await cartHasSku(f, sku))) throw new JstError(`JST ใส่สินค้าอื่นแทน SKU ${sku} — ตรวจรหัสสินค้า`, { manual: true });
          break;
        }
        const err = await errorToast(page, f);
        if (/sku/i.test(err) || /ไม่พบ/.test(err)) throw new JstError(`ไม่พบ SKU ${sku} ใน JST`, { manual: true });
        if (Date.now() > end) {
          // ชิ้นที่ 2 ขึ้นไปไม่เพิ่ม = JST ไม่บวกจำนวนเมื่อสแกนซ้ำ — ลองใหม่ก็ไม่ช่วย ให้คนลงจำนวนเอง
          if (k > 0) throw new JstError(`JST ไม่เพิ่มจำนวน SKU ${sku} เมื่อสแกนซ้ำ (ต้องการ ${qtys[n]} ชิ้น) — ลงจำนวนเอง`, { manual: true });
          throw new JstError(`ใส่ SKU ${sku} แล้วตะกร้าไม่เปลี่ยน`);
        }
      }
    }
  }
  const want = qtys.reduce((a, b) => a + b, 0);
  const qty = await cartQty(f);
  if (qty !== want) throw new JstError(`จำนวนสินค้าในตะกร้าไม่ตรง (ได้ ${qty} ต้องการ ${want})`, { manual: true });
}

async function chooseSalesperson(page, f, who) {
  const idx = await f.evaluate(() => [...document.querySelectorAll('input.j-select')].findIndex(e => e.getBoundingClientRect().height > 0 && (e.value || '').includes('@')));
  if (idx < 0) throw new JstError('ไม่พบช่องพนักงานขายในหน้า JST');
  const box = f.locator('input.j-select').nth(idx);
  if (norm(await box.inputValue()) === norm(who)) return;
  await box.click();
  await page.waitForTimeout(800);
  const opt = f.locator('.j-option:visible').filter({ hasText: new RegExp(`^\\s*${who.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') }).first();
  if (!(await opt.count())) throw new JstError(`ไม่พบพนักงานขาย ${who} ใน JST — แก้ที่ปุ่มตั้งค่าในหน้าเว็บ`, { manual: true });
  await opt.click();
  await page.waitForTimeout(500);
  if (norm(await box.inputValue()) !== norm(who)) throw new JstError(`เลือกพนักงานขาย ${who} ไม่สำเร็จ`);
}

async function fillShipping(page, f, order) {
  await f.locator('input[type=radio][value=DeliveryHome]').check({ force: true });
  await f.locator('input[type=radio][value=OrderOnly]').check({ force: true });
  await formInput(f, 'ชื่อผู้รับ').fill(order.receiver);
  const region = f.locator('input[placeholder*="จังหวัด/เมือง/เขต"]');
  await region.fill(`${order.region.province}/${order.region.district}/${order.region.subDistrict}`);
  await region.press('Tab');
  await page.waitForTimeout(800);
  await f.locator('#rAddress').fill(order.addressLine);
  await formInput(f, 'เบอร์โทรศัพท์').fill(order.phone);
  await formInput(f, 'รหัสไปรษณีย์').fill(order.postcode);
  await f.locator('[id="cbx_PayType_รอชำระเงิน"]').check({ force: true });
  await chooseSalesperson(page, f, order.salesperson);
  const addNote = f.getByRole('button', { name: 'เพิ่มหมายเหตุ' });
  if (await addNote.isVisible().catch(() => false)) { await addNote.click(); await page.waitForTimeout(600); }
  // ช่องหมายเหตุ = textarea ใต้ปุ่ม "ซ่อนโน้ต" (ลูกค้าที่เปิดใบแจ้งหนี้มี textarea ที่อยู่ใบแจ้งหนี้เพิ่มอีกช่องในฟอร์มซ้าย)
  const note = f.locator('xpath=(//button[contains(normalize-space(.), "ซ่อนโน้ต")])[1]/following::textarea[1]');
  if (!(await note.isVisible().catch(() => false))) throw new JstError('หาช่องหมายเหตุในหน้า JST ไม่เจอ');
  await note.fill(order.remark);
  // ตรวจค่าที่กรอกอ่านกลับได้ตรง ก่อนถึงขั้นกดยืนยัน
  const regionNow = norm(await region.inputValue());
  for (const part of [order.region.province, order.region.district, order.region.subDistrict]) {
    if (!regionNow.includes(norm(part))) throw new JstError(`JST ไม่รับพื้นที่ "${order.region.province}/${order.region.district}/${order.region.subDistrict}"`, { manual: true });
  }
  const checks = [[note, order.remark, 'หมายเหตุ'], [formInput(f, 'ชื่อผู้รับ'), order.receiver, 'ชื่อผู้รับ'], [f.locator('#rAddress'), order.addressLine, 'ที่อยู่'], [formInput(f, 'เบอร์โทรศัพท์'), order.phone, 'เบอร์โทร'], [formInput(f, 'รหัสไปรษณีย์'), order.postcode, 'รหัสไปรษณีย์']];
  for (const [loc, want, label] of checks) if (norm(await loc.inputValue()) !== norm(want)) throw new JstError(`ช่อง${label}ใน JST ไม่ตรงกับใบ`);
  if (!(await f.locator('[id="cbx_PayType_รอชำระเงิน"]').isChecked())) throw new JstError('ติ๊ก "รอชำระเงิน" ไม่สำเร็จ');
  return num(await formInput(f, 'ยอดรวมคำสั่งซื้อ').inputValue());
}

// เลขออเดอร์จากคำตอบของ JST ตอนกดยืนยัน (ชื่อฟิลด์ยังไม่เคยเห็นจริง — หาแบบกว้าง ๆ แล้วจดชื่อฟิลด์ลง log)
function orderNoFrom(json) {
  let found = '';
  const walk = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 4 || found) return;
    for (const [k, v] of Object.entries(o)) {
      if (/^(o_?id|order_?id|so_?id|orderno|order_?no|io_?id)$/i.test(k) && (typeof v === 'number' || /^\w{4,}$/.test(String(v)))) { found = String(v); return; }
      walk(v, depth + 1);
    }
  };
  walk(json);
  return found;
}

// กรอกใบเดียวในหน้า POS — onStep(step) ถูกเรียกก่อนแต่ละขั้น และ onStep('submitting') ก่อนกดยืนยันเสมอ
// dryRun: ทำทุกขั้นแต่ไม่กดยืนยัน (เก็บภาพหน้าจอไว้ที่ shotPath ถ้าให้มา)
export async function enterOrder(page, order, { onStep, dryRun = false, shotPath = '', log = () => {} }) {
  if (!order.skus.length || order.skus.some(s => !s)) throw new JstError('ใบนี้มีรายการที่ไม่มี SKU', { manual: true });
  const qtys = order.skus.map((_, n) => (Number.isInteger(order.qtys?.[n]) && order.qtys[n] > 0 ? order.qtys[n] : 1));
  if (qtys.some(q => q > 99)) throw new JstError('จำนวนสินค้าเกิน 99 ชิ้นต่อรายการ — ตรวจช่องจำนวน', { manual: true });
  await page.goto(HOME_URL, { waitUntil: 'networkidle' }); // เริ่มหน้า POS ใหม่ทุกใบ (ตะกร้าว่าง)
  assertSession(page);
  await dismissPopups(page);
  const f = await openPos(page);
  await f.locator('#buyer_search').waitFor({ state: 'visible', timeout: 20_000 });

  await onStep('customer');
  await pickCustomer(page, f, order.customer);
  await onStep('items');
  await addSkus(page, f, order.skus, qtys);

  await onStep('calculate');
  await f.locator('#payBtn').click();
  await f.locator('#submitBtn').waitFor({ state: 'visible', timeout: 15_000 });

  await onStep('shipping');
  const total = await fillShipping(page, f, order);
  if (dryRun) {
    if (shotPath) await page.screenshot({ path: shotPath, fullPage: true });
    await page.goto(HOME_URL, { waitUntil: 'networkidle' }).catch(() => {});
    return { orderNo: '', total };
  }

  assertSession(page); // ตรวจซ้ำก่อนเขียน submitting — หลุดก่อนจุดนี้ = ลองใหม่ได้อย่างปลอดภัย
  if (!(await customerChosen(f, order.customer))) throw new JstError('ลูกค้าหลุดจากใบใน JST ก่อนกดยืนยัน');
  await onStep('submitting');
  const answers = [];
  const onResponse = async r => {
    if (r.request().method() !== 'POST' || r.frame() !== f) return;
    try { answers.push(await r.json()); } catch { /* ไม่ใช่ JSON */ }
  };
  await closeToasts(page);
  let toastNo = '';
  page.on('response', onResponse);
  try {
    await f.locator('#submitBtn').click();
    const end = Date.now() + 30_000;
    for (;;) {
      await page.waitForTimeout(1000);
      // JST ตอบด้วยกล่องข้อความเดียวกันทั้งสำเร็จและผิดพลาด เช่น "ส่งสําเร็จ หมายเลขจอง:304720" (เห็นจริงกับใบแรก 2026-12-01)
      const msg = await anyToast(page, f);
      if (msg) {
        const r = readSubmitMessage(msg);
        if (r.ok) { toastNo = r.orderNo; break; }
        throw new JstError(`JST แจ้งหลังกดยืนยัน: ${msg.slice(0, 120)}`);
      }
      if (!(await f.locator('#submitBtn').isVisible().catch(() => false))) break; // ฟอร์มปิด = บันทึกแล้ว
      if (Date.now() > end) throw new JstError('กดยืนยันแล้ว JST ไม่ตอบภายใน 30 วินาที');
    }
  } finally { page.off('response', onResponse); }
  const orderNo = toastNo || answers.map(orderNoFrom).find(Boolean) || '';
  log(`submit answers: ${answers.length} · keys ${JSON.stringify(answers.map(a => Object.keys(a?.data || a || {}).slice(0, 12)))}`);
  return { orderNo, total };
}
