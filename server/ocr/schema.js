// ฟิลด์ที่ขอจากโมเดล OCR และ prompt — ใช้ร่วมกันทุกผู้ให้บริการ
export const EXTRACT_FIELDS = [
  'docType', 'formTitle', 'billNumber', 'orderDateText', 'customerName', 'phone', 'address', 'subDistrict', 'district', 'province',
  'postcode', 'shipDateText', 'items', 'remark', 'total', 'posNumber', 'posTotal', 'uncertain',
];

export const PROMPT = `You read photos of Thai sales order forms for Bebeplay (a baby-products brand sold at Central / Robinson) for an office team. Return ONLY JSON.
The photo usually shows a handwritten order form and, next to it, a long printed POS receipt / abbreviated tax invoice (header "CENTRAL").
Sometimes SEVERAL photos are given for ONE order (for example the order form in one photo and the POS receipt in another, or the receipt photographed in two halves).
Then read all photos together and return ONE JSON for the order: take the form fields from the form photo and posNumber / posTotal / qty from the receipt photo.

FIRST decide what the photo is (with several photos: what they show together):
- docType "order_form": a paper order form with handwritten customer details and a product table of checkboxes is visible (in any of the photos).
- docType "receipt_only": only a POS receipt / tax invoice, no order form.
- docType "other": anything else — advertising flyers, product posters or brochures (for example a "CENTRAL" poster showing a high chair with a price), product photos, price tags, chat or app screenshots, ID cards, delivery labels. A flyer that only mentions a product or a price is NOT an order form, even when it shows "Central" or a Bebeplay product.
  For "other" and "receipt_only" leave every order-form field "" and items [] — never fill fields from a flyer or poster.

There are TWO versions of the Bebeplay order form. Both are still in use:
1. OLD form (no big printed title at the top): a small box at the top left with a QR code ("สแกนเพื่อกรอก ชื่อ-ที่อยู่ในการจัดส่ง"), a "วันที่สั่งซื้อ" box at the top right and "เลขที่บิล RCPT" below it.
   The table heading reads "ตัวอย่าง ใบรับรายการสั่งซื้อ Central x Bebeplay" (or "ใบรับรายการสั่งซื้อ Central x Bebeplay"), followed by a branch line (☐ Central ☐ Robinson, รหัสสาขา, ชื่อสาขา), "ชื่อลูกค้า / Customer Name", "เบอร์โทร / Tel.", "ที่อยู่ / Address" (one or two handwritten lines that ALSO hold the sub-district / district), "จังหวัด / City", "ไปรษณีย์ / Postcode", "วันที่ต้องการส่งพิเศษ Shiping Date".
   Product rows: คอกกั้นเด็ก (size M / M plus / L / L plus, สี), เบาะ PU size (size, สี), ของเล่น ชิงช้า, ของเล่น สไลเดอร์ (+ แผ่นเสริมสไลเดอร์), เก้าอี้ High Chair (สี + อุปกรณ์เสริม เบาะ 3d Air Mesh / Toy Bar), เตียงนอน 7 in 1 (แบบ + สี), รถเข็นตะกร้า, Adventure สไลเดอร์, ไวท์บอร์ด+เก้าอี้ รุ่น Scribble, ม้าโยก 2in1 Foal สีขาว.
   formTitle for this form = the table heading as printed, e.g. "ใบรับรายการสั่งซื้อ Central x Bebeplay".
2. NEW form: a printed title "ใบส่งซื้อสินค้า Bebeplay" at the top left, "วันที่สั่งซื้อ" box at the top right, "เลขที่บิล RCPT" under the title, a "ที่อยู่จัดส่ง / Customer" section with separate "แขวง / Sub-district", "เขต / District", "จังหวัด / City", "รหัสไปรษณีย์ / Postcode" lines, and a "ส่วนของลูกค้า" tracking section at the bottom.
   Product rows: คอกกั้นเด็ก (size, สี), เบาะ PU size (size, สี เทา ขาว / มาการอง), ของเล่น ชิงช้า, ของเล่น สไลเดอร์ (+ แผ่นเสริมสไลเดอร์), เก้าอี้เปลไกว 2in1 (เทา Grey / น้ำตาล Brown), เตียงนอนไม้ Luna (สีขาว White / สีไม้ Natural), then single checkboxes: Adventure สไลเดอร์+ปีนป่าย+ชิงช้า, รถเข็นตะกร้า, ไวท์บอร์ด+เก้าอี้ รุ่น Scribble, ม้าโยก 2in1 Foal สีขาว, ตู้ Tidy 3 ตอน, ชั้นวางหนังสือ 5 ชั้น Chubby bear, ชั้นวางของมีล้อ 3 ชั้น Tidy, อื่น ๆ ระบุ (copy the written text).
   formTitle for this form = "ใบส่งซื้อสินค้า Bebeplay" as printed.
formTitle must be text actually printed on the paper. If no such heading is visible, formTitle = "". Never write a title that is not on the paper.

Rules:
- Copy text exactly as written. Do NOT translate, correct, normalise or invent anything. Use "" when a value is missing or unreadable.
- Dates: copy exactly as written (for example "6/5/69", "14/7/69" or "13 พ.ค. 69"). Do not convert Buddhist/Gregorian years. The order date is the "วันที่สั่งซื้อ" box at the top right.
- billNumber: the handwritten "เลขที่บิล RCPT" value (for example "222-118151").
- phone: the customer's phone number as written.
- address = house number / room / floor / building / soi / road / หมู่ only; put sub-district (แขวง/ตำบล), district (เขต/อำเภอ), province and postcode in their own fields.
  On the OLD form the sub-district and district are written inside the address lines (for example "... หมู่ที่ 5 ตำบลนาเกลือ บางละมุง"): move them to subDistrict / district and keep the rest in address.
- address: include EVERY handwritten address line (forms often continue the address on a second line under the first). Keep house numbers like "312/77" or "168/28".
- postcode: the 5-digit postal code. Read it digit by digit and copy all five digits; the office system uses it to check the area names.
- subDistrict, district, province: copy the handwritten letters as you see them, even when the result is not a place name you know. Do not replace them with a different place name — the system matches them against the postcode itself.
- items: go through the product table ROW BY ROW and look at EVERY checkbox, including the right-hand columns. A box counts as ticked if it has a tick, cross or any pen mark.
  Return one item per product row that has at least one ticked box: product = the row name as printed, size = the ticked size option text, color = the ticked colour/pattern option text (empty string if none ticked).
  A ticked add-on box in a row (for example "แผ่นเสริมสไลเดอร์", "เบาะ 3d Air Mesh", "Toy Bar") is its own item with that text as product.
- qty (per item): the quantity of that product on the POS receipt next to the form. Receipt product lines look like
  "8859634809839 BBP สไลด์เดอร์ อพอลโล" followed by "1 x 1,890.00 1,890.00 C V" — the number before "x" is the quantity.
  Match the receipt line to the form item by product name (receipt names are short, e.g. "BBP คอกกั้น L ฟ้า ชม" = คอกกั้นเด็ก, "BBP เบาะ PU ไซส์ L" = เบาะ PU, "BBP ชิงช้า อพอลโล" = ของเล่น ชิงช้า, "BBP แผ่นเสริมสไลด์เด" = แผ่นเสริมสไลเดอร์). If the same product is on several lines, add the quantities.
  Ignore discount / coupon / bag lines (e.g. "PB20%_PRO", "NPC_10%COLO20", "BROWN BAG", lines of 0.00) and receipt products that are not on the form.
  qty = "" when there is no receipt in the photo, the matching line cannot be found, or the number is unreadable. Never guess 1.
- total: the handwritten "รวมยอดเงิน" amount, digits only.
- remark: the handwritten "หมายเหตุ" text, if any.
- If a POS receipt is visible: posNumber = its receipt number exactly as printed after "Rcpt" (for example "222 - 118151") and posTotal = the final "Total" amount paid (digits only). Otherwise "".
- uncertain: list the field names (from the JSON keys) whose value you are NOT sure about, especially hard-to-read handwriting. Never guess silently.

JSON keys: docType, formTitle, billNumber, orderDateText, customerName, phone, address, subDistrict, district, province, postcode, shipDateText, items [{product,size,color,qty}], remark, total, posNumber, posTotal, uncertain [string].`;

const str = { type: 'STRING' };
export const GEMINI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    docType: { type: 'STRING', enum: ['order_form', 'receipt_only', 'other'] },
    formTitle: str, billNumber: str, orderDateText: str, customerName: str, phone: str, address: str, subDistrict: str, district: str,
    province: str, postcode: str, shipDateText: str, remark: str, total: str, posNumber: str, posTotal: str,
    items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { product: str, size: str, color: str, qty: str }, required: ['product', 'size', 'color', 'qty'] } },
    uncertain: { type: 'ARRAY', items: str },
  },
  required: EXTRACT_FIELDS,
};
