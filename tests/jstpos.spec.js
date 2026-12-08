import { test, expect } from '@playwright/test';
import { JstError, addSkus, cartHasSku, clickExactCustomer } from '../worker/src/jstPos.js';

// ทดสอบตัวช่วยของบอทกับหน้า HTML จำลองที่มีโครงสร้างเหมือนหน้า POS ของ JST (ไม่แตะ JST จริง)
const NAME = 'สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)';
const customers = names => `<table>${names.map(n => `<tr><td class="j-table-td" onclick="window.picked = this.textContent">${n}</td></tr>`).join('')}</table>`;

test('the bot clicks only the customer whose name matches exactly, even when a longer name is listed first', async ({ page }) => {
  await page.setContent(customers([`${NAME} 2`, `บจก. ${NAME}`, NAME]));
  await clickExactCustomer(page.mainFrame(), NAME);
  expect(await page.evaluate(() => window.picked)).toBe(NAME);
});

test('no exact customer, or more than one, is a manual error and clicks nothing', async ({ page }) => {
  await page.setContent(customers([`${NAME} 2`]));
  const none = await clickExactCustomer(page.mainFrame(), NAME).catch(e => e);
  expect(none).toBeInstanceOf(JstError);
  expect(none.manual).toBe(true);
  await page.setContent(customers([NAME, NAME]));
  const two = await clickExactCustomer(page.mainFrame(), NAME).catch(e => e);
  expect(two.message).toContain('มากกว่า 1 ราย');
  expect(await page.evaluate(() => window.picked)).toBeUndefined();
});

test('the cart check finds the scanned SKU only in cart rows and only as a whole code', async ({ page }) => {
  await page.setContent(`
    <table><tr><td>[SET] สินค้าในรายการซ้าย ABC-1</td><td><button>+</button></td></tr></table>
    <table><tr><td>1</td><td>เตียงนอน FBDBBPWB01-DS-Gสี พื้นไม้</td><td><input value="1"></td></tr>
           <tr><td>2</td><td>เบาะ ABC-12</td><td><input value="1"></td></tr></table>`);
  const f = page.mainFrame();
  expect(await cartHasSku(f, 'FBDBBPWB01-DS-G')).toBe(true);
  expect(await cartHasSku(f, 'fbdbbpwb01-ds-g')).toBe(true);
  expect(await cartHasSku(f, 'ABC-1')).toBe(false);
  expect(await cartHasSku(f, 'ABC-12')).toBe(true);
});

test('the customer is chosen with a double-click (a single click only highlights the row in JST)', async ({ page }) => {
  await page.setContent(`<table>${[`${NAME} 2`, NAME].map(n => `<tr><td class="j-table-td" ondblclick="window.chosen = this.textContent">${n}</td></tr>`).join('')}</table>`);
  await clickExactCustomer(page.mainFrame(), NAME);
  expect(await page.evaluate(() => window.chosen)).toBe(NAME);
});

test('customerChosen reads the JST breadcrumb', async ({ page }) => {
  const { customerChosen } = await import('../worker/src/jstPos.js');
  await page.setContent('<div class="breadcrumb"><button> Moderntrade </button><button> เลือกลูกค้า </button></div><button>' + NAME + '</button>');
  expect(await customerChosen(page.mainFrame(), NAME)).toBe(false);
  await page.setContent(`<div class="breadcrumb"><button> Moderntrade </button><button> ${NAME} </button><button> เลือกสินค้า </button></div>`);
  expect(await customerChosen(page.mainFrame(), NAME)).toBe(true);
});

test('JST success message after confirm is read as success with the booking number', async () => {
  const { readSubmitMessage } = await import('../worker/src/jstPos.js');
  // JST ใช้ "ํา" (นิคหิต+สระอา) ในข้อความจริง — ต้องรับทั้งสองแบบ
  expect(readSubmitMessage('ส่งสําเร็จ หมายเลขจอง:304720')).toEqual({ ok: true, orderNo: '304720' });
  expect(readSubmitMessage('ส่งสำเร็จ หมายเลขจอง : 1234567')).toEqual({ ok: true, orderNo: '1234567' });
  expect(readSubmitMessage('บันทึกสำเร็จ')).toEqual({ ok: true, orderNo: '' });
  expect(readSubmitMessage('กรุณาเลือกลูกค้าก่อน')).toEqual({ ok: false, orderNo: '' });
  expect(readSubmitMessage('')).toEqual({ ok: false, orderNo: '' });
});

// ตะกร้าจำลอง: สแกน SKU = เพิ่มแถวใหม่ หรือบวกจำนวนในแถวเดิม (stack=false จำลอง JST ที่ไม่บวกจำนวนเมื่อสแกนซ้ำ)
const cartPage = (stack = true) => `
  <input id="goods_search"><table id="cart"></table><div class="f-big">จำนวน:<span id="n">0</span></div>
  <script>
    const rows = {};
    document.getElementById('goods_search').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      const sku = e.target.value;
      if (rows[sku] && !${stack}) return;
      if (!rows[sku]) { const tr = document.createElement('tr'); tr.innerHTML = '<td>' + sku + '</td><td><input value="0"></td>'; document.getElementById('cart').append(tr); rows[sku] = tr; }
      const q = rows[sku].querySelector('input'); q.value = String(Number(q.value) + 1);
      document.getElementById('n').textContent = [...document.querySelectorAll('#cart input')].reduce((a, i) => a + Number(i.value), 0);
    });
  </script>`;

test('each SKU is scanned as many times as its quantity and the cart total is checked', async ({ page }) => {
  await page.setContent(cartPage());
  await addSkus(page, page.mainFrame(), ['A-1', 'B-2'], [2, 1]);
  expect(await page.locator('#n').textContent()).toBe('3');
  expect(await page.locator('#cart input').evaluateAll(es => es.map(e => e.value))).toEqual(['2', '1']);
});

test('when JST does not add up a repeated scan, the order is left for a person to enter the quantity', async ({ page }) => {
  test.setTimeout(30_000);
  await page.setContent(cartPage(false));
  const e = await addSkus(page, page.mainFrame(), ['A-1'], [2]).catch(x => x);
  expect(e).toBeInstanceOf(JstError);
  expect(e.manual).toBe(true);
  expect(e.message).toContain('ลงจำนวนเอง');
});
