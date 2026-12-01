// ทดลองกรอกหน้า POS ของ JST ด้วยข้อมูลสมมติ — ไม่กดยืนยัน ไม่แตะฐานข้อมูล (ใช้ตรวจชื่อลูกค้า JST ของสาขา / SKU / พนักงานขาย)
//   node --env-file=.env src/probe.js --customer="สรรพสินค้าเซ็นทรัล (สาขาขอนแก่น)" --sku=FBDBBPWB01-DS-G [--sku=...] [--salesperson=...] [--headed]
// ผล: พิมพ์ OK/FAIL และเก็บภาพหน้าจอไว้ที่ worker/logs/probe.png (มีแต่ข้อมูลสมมติ)
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { dismissPopups, enterOrder, loginJst } from './jstPos.js';
import { DEFAULT_SALESPERSON } from '../../server/jst.js';

const args = process.argv.slice(2);
const val = name => args.filter(a => a.startsWith(`--${name}=`)).map(a => a.slice(name.length + 3));
const customer = val('customer')[0];
const skus = val('sku');
if (!customer || !skus.length) { console.error('ใช้: node --env-file=.env src/probe.js --customer="ชื่อลูกค้าใน JST" --sku=SKU1 [--sku=SKU2]'); process.exit(2); }
const logs = join(import.meta.dirname, '..', 'logs');
mkdirSync(logs, { recursive: true });

const order = {
  customer, skus, receiver: 'ทดสอบ ระบบบอท', region: { province: 'ขอนแก่น', district: 'เมืองขอนแก่น', subDistrict: 'ในเมือง' },
  addressLine: 'เลขที่ 1 ถนนทดสอบ ต.ในเมือง อ.เมืองขอนแก่น จ.ขอนแก่น 40000', phone: '0800000000', postcode: '40000',
  remark: 'ทดสอบบอท — ห้ามกดยืนยัน', salesperson: val('salesperson')[0] || DEFAULT_SALESPERSON,
};
const browser = await chromium.launch({ headless: !args.includes('--headed') });
const page = await browser.newPage({ viewport: { width: 1920, height: 1000 } });
const steps = [];
try {
  await loginJst(page, process.env);
  await dismissPopups(page);
  const r = await enterOrder(page, order, { dryRun: true, onStep: async s => steps.push(s), shotPath: join(logs, 'probe.png') });
  console.log(`OK ยอดใน JST ${r.total} (${steps.join(' > ')}) — ภาพ: logs/probe.png`);
} catch (e) {
  console.log(`FAIL ที่ขั้น ${steps.at(-1) || 'ล็อกอิน'}: ${e.message}`);
  await page.screenshot({ path: join(logs, 'probe.png') }).catch(() => {});
  process.exitCode = 1;
} finally { await browser.close(); }
