export const statusLabels = {
  review: 'รอตรวจ',
  check: 'ต้องตรวจเพิ่ม',
  confirmed: 'ยืนยันแล้ว · รอส่ง JST',
  queued: 'รอส่ง JST',
  running: 'บอทกำลังลง JST',
  manual: 'ต้องลงเอง',
  done: 'ลง JST แล้ว',
  rejected: 'ปฏิเสธ',
};

export const isPending = status => status === 'review' || status === 'check';
// ใบในแท็บ "รอลง JST": ยืนยันแล้วแต่ยังไม่ลง JST (รอส่ง / ในคิว / บอทกำลังลง / ต้องลงเอง)
export const isJstOpen = status => status === 'confirmed' || status === 'queued' || status === 'running' || status === 'manual';
// ติ๊กส่งได้: ยังไม่เคยส่ง หรือ "ต้องลงเอง" แบบแน่ใจว่ายังไม่เข้า JST (แบบไม่แน่ใจต้องส่งใหม่จากหน้าใบพร้อมติ๊กว่าตรวจแล้ว)
export const isSendable = o => o.status === 'confirmed' || (o.status === 'manual' && !o.jstUnsure);
export const jstTotalDiffers = o => o.status === 'done' && o.jstTotal !== '' && o.jstTotal != null && o.total !== '' && Number(o.jstTotal) !== Number(o.total);

export const monthNames = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

export function thaiDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return '';
  return `${Number(m[3])} ${monthNames[Number(m[2]) - 1]} ${Number(m[1]) + 543}`;
}

export const money = n => Number(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// เวลาที่รับ: วันนี้แสดงเฉพาะเวลา วันอื่นแสดงวันที่ด้วย (เขตเวลาไทย)
export function formatReceived(iso, now = new Date()) {
  if (!iso) return '';
  const d = new Date(iso);
  const tz = { timeZone: 'Asia/Bangkok' };
  const time = d.toLocaleTimeString('th-TH', { ...tz, hour: '2-digit', minute: '2-digit' });
  const day = x => x.toLocaleDateString('en-CA', tz);
  return day(d) === day(now) ? time : `${d.toLocaleDateString('th-TH', { ...tz, day: 'numeric', month: 'short' })} ${time}`;
}

// ที่อยู่ที่บอทกรอกในช่อง "รายละเอียดที่อยู่" ของ JST — ใช้ร่วมกันทั้งหน้าเว็บ (แสดงตัวอย่าง) และบอท (worker/src/queue.js)
export function jstAddressLine({ address, subDistrict, district, province, postcode }) {
  const area = province === 'กรุงเทพมหานคร'
    ? `แขวง${subDistrict} เขต${district} ${province}`
    : `ต.${subDistrict} อ.${district} จ.${province}`;
  return `${address} ${area} ${postcode}`;
}
