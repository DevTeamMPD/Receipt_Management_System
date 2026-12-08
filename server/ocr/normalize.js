import { validate } from '../../src/validation.js';
import { resolveThaiAddress } from './thaiAddress.js';

const thaiDigits = s => s.replace(/[๐-๙]/g, d => String('๐๑๒๓๔๕๖๗๘๙'.indexOf(d)));
const text = v => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();

// ชื่อเดือนไทยแบบย่อและเต็ม (ฟอร์มมักเขียน "13 พ.ค. 69") — ตัดจุด/ช่องว่างก่อนเทียบ
const THAI_MONTHS = [
  ['มค', 'มกราคม'], ['กพ', 'กุมภาพันธ์'], ['มีค', 'มีนาคม'], ['เมย', 'เมษายน'], ['พค', 'พฤษภาคม'], ['มิย', 'มิถุนายน'],
  ['กค', 'กรกฎาคม'], ['สค', 'สิงหาคม'], ['กย', 'กันยายน'], ['ตค', 'ตุลาคม'], ['พย', 'พฤศจิกายน'], ['ธค', 'ธันวาคม'],
];
function thaiMonth(word) {
  const w = word.replace(/[.\s]/g, '');
  const i = THAI_MONTHS.findIndex(([short, full]) => w === short || w === full);
  return i < 0 ? 0 : i + 1;
}

// อ่านวันที่ที่เขียนบนฟอร์ม (พ.ศ. แบบเต็ม/ย่อ หรือ ค.ศ. · เดือนเป็นตัวเลขหรือชื่อเดือนไทย) แล้วคืนค่า YYYY-MM-DD (ค.ศ.) หรือ '' ถ้าอ่านไม่ได้/ไม่สมเหตุสมผล
export function parseDateText(value, now = new Date()) {
  const t = thaiDigits(text(value));
  let m = /^(\d{1,2})\s*[/\-.]\s*(\d{1,2})\s*[/\-.]\s*(\d{2,4})$/.exec(t);
  let d; let mo; let y;
  const named = /^(\d{1,2})\s*[,/\-]?\s*([ก-๙.\s]+?)\s*[,/\-]?\s*(\d{2,4})$/.exec(t);
  if (m) { d = Number(m[1]); mo = Number(m[2]); y = Number(m[3]); }
  else if (named && thaiMonth(named[2])) { d = Number(named[1]); mo = thaiMonth(named[2]); y = Number(named[3]); }
  else if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); }
  else return '';
  if (y < 100) y += 2500; // ฟอร์มไทยเขียนปีย่อเป็น พ.ศ. เช่น 69 = 2569
  if (y >= 2400) y -= 543;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return '';
  const yr = now.getUTCFullYear();
  if (y < yr - 3 || y > yr + 1) return '';
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseAmount(value) {
  const t = thaiDigits(text(value)).replace(/[,฿\s]|บาท/g, '');
  if (!t || !/^\d+(\.\d+)?$/.test(t)) return '';
  return String(Number(t));
}

// จำนวนชิ้นจากใบเสร็จ POS (เช่น "1 x 1,890.00" → "1") — ไม่มีใบเสร็จ/อ่านไม่ได้ = "" (ไม่เดาเป็น 1)
export function parseQty(value) {
  const t = thaiDigits(text(value)).replace(/\s*(x|×|ชิ้น|pcs?)\s*$/i, '');
  if (!/^\d{1,3}$/.test(t) || Number(t) < 1) return '';
  return String(Number(t));
}

export function parsePhone(value) {
  let d = thaiDigits(text(value)).replace(/\D/g, '');
  if (d.startsWith('66') && d.length === 11) d = `0${d.slice(2)}`;
  return d;
}

const NAME_MAP = { orderDateText: 'orderDate', shipDateText: 'shipDate' };

// แปลงผลดิบจากโมเดลเป็นระเบียนที่แอปใช้ และประเมินความมั่นใจจากกฎตรวจ (ไม่เชื่อค่าความมั่นใจที่โมเดลบอกเอง)
// ช่องที่มาจากลายมือหรือการติ๊ก — ถ้าอ่านด้วยรุ่นสำรอง ให้ไฮไลต์ทุกช่องนี้ไว้ตรวจกับรูป
export const HANDWRITTEN_FIELDS = ['customerName', 'phone', 'address', 'subDistrict', 'district', 'postcode', 'total', 'items'];

export function normalizeExtraction(raw, now = new Date(), { alsoUncertain = [] } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const rec = {
    billNumber: text(r.billNumber),
    orderDate: parseDateText(r.orderDateText, now),
    customerName: text(r.customerName),
    phone: parsePhone(r.phone),
    address: text(r.address),
    subDistrict: text(r.subDistrict),
    district: text(r.district),
    province: text(r.province),
    postcode: thaiDigits(text(r.postcode)).replace(/\D/g, ''),
    shipDate: parseDateText(r.shipDateText, now),
    items: (Array.isArray(r.items) ? r.items : []).map(i => ({ product: text(i?.product), size: text(i?.size), color: text(i?.color), qty: parseQty(i?.qty) })).filter(i => i.product || i.size || i.color),
    remark: text(r.remark),
    total: parseAmount(r.total),
    posNumber: text(r.posNumber),
    posTotal: parseAmount(r.posTotal),
  };
  // ที่อยู่ลายมืออ่านยาก: ใช้รหัสไปรษณีย์จำกัดพื้นที่ แล้วแก้ตำบล/อำเภอ/จังหวัดให้ตรงชื่อจริง — ช่องที่ยังไม่มั่นใจถูกไฮไลต์ให้ตรวจ
  const area = resolveThaiAddress(rec);
  Object.assign(rec, { subDistrict: area.subDistrict, district: area.district, province: area.province, postcode: area.postcode });
  const docType = ['order_form', 'receipt_only', 'other'].includes(r.docType) ? r.docType : 'other';
  const declared = (Array.isArray(r.uncertain) ? r.uncertain : []).map(k => NAME_MAP[text(k)] || text(k));
  const failed = Object.keys(validate(rec));
  // วันที่ที่เขียนไว้แต่แปลงไม่ได้ ถือว่าไม่แน่ใจ (ช่องจัดส่งเว้นว่างได้)
  if (text(r.shipDateText) && !rec.shipDate) failed.push('shipDate');
  const known = new Set(Object.keys(rec));
  const uncertain = [...new Set([...declared, ...failed, ...area.uncertain, ...alsoUncertain])].filter(k => known.has(k));
  let confidence = Math.max(35, 98 - 9 * uncertain.length);
  if (docType !== 'order_form') confidence = Math.min(confidence, 50);
  return { ...rec, docType, formTitle: text(r.formTitle), uncertain, confidence };
}

// ใบที่รับจากกลุ่ม LINE ต้องเป็นใบสั่งซื้อของ Bebeplay เท่านั้น — หัวกระดาษต้องมีทั้งชื่อใบสั่งซื้อและชื่อ Bebeplay
// ใช้ได้ทั้งแบบใหม่ ("ใบส่งซื้อสินค้า Bebeplay") และแบบเก่า ("ใบรับรายการสั่งซื้อ Central x Bebeplay")
// (กันใบเสร็จร้านอื่น/ใบสั่งซื้อของแบรนด์อื่นที่ถูกส่งเข้ากลุ่ม)
const squash = v => String(v || '').toLowerCase().replace(/[\s\u200b.\-_]/g, '');
export const ORDER_TITLE = /ใบ(ส่ง|สั่ง|รับรายการสั่ง|รับรายการส่ง)ซื้อ/;
export function isBebeplayOrderForm(x) {
  if (!x || x.docType !== 'order_form') return false;
  const t = squash(x.formTitle);
  return ORDER_TITLE.test(t) && /(bebeplay|เบเบ้เพลย์|บีบีเพลย์)/.test(t);
}

// ใบสั่งซื้อจริงต้องมีข้อมูลที่เขียนไว้อย่างน้อย 2 อย่าง — กันโมเดลตอบว่า "เป็นใบสั่งซื้อ" กับรูปใบปลิว/โปสเตอร์สินค้า
// (เคยเจอ: ใบปลิว Central เก้าอี้เปลไกว ผ่านตัวกรองเข้ามาเป็นใบเปล่าทุกช่อง)
export function hasOrderContent(x) {
  if (!x) return false;
  const filled = [x.customerName, x.phone, x.address, x.postcode, x.billNumber, x.total, x.items?.length ? 'items' : ''].filter(Boolean).length;
  return filled >= 2;
}
