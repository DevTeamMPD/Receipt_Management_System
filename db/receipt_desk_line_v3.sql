-- Receipt Desk — หลายรูปต่อหนึ่งใบสั่งซื้อ (รันหลัง receipt_desk_qty_v1.sql)
-- เซลบางคนส่งรูปใบสั่งซื้อกับรูปใบเสร็จแยกกันในข้อความเดียวของ LINE (LINE ใส่ imageSet ให้ทุกรูปในชุด)
-- ระบบอ่านทุกรูปในชุดรวมกันเป็นใบเดียว และเก็บรูปที่เหลือไว้ใน extra_image_paths ให้คนตรวจเปิดดูได้
-- ยังไม่รัน = รูปในชุดถูกอ่านทีละรูปเหมือนเดิม (รูปใบเสร็จอย่างเดียวถูกทิ้ง)

alter table public.receipt_line_inbox add column if not exists image_set_id text;
alter table public.receipt_line_inbox add column if not exists image_set_index smallint;
alter table public.receipt_line_inbox add column if not exists image_set_total smallint;
create index if not exists receipt_line_inbox_set_idx on public.receipt_line_inbox (group_id, image_set_id) where image_set_id is not null;
comment on column public.receipt_line_inbox.image_set_id is 'รหัสชุดรูปของ LINE (หลายรูปในข้อความเดียว) — ทุกรูปในชุดกลายเป็นใบสั่งซื้อใบเดียว';

alter table public.receipt_orders add column if not exists extra_image_paths text[] not null default '{}';
alter table public.receipt_orders drop constraint if exists receipt_orders_extra_image_paths_check;
alter table public.receipt_orders add constraint receipt_orders_extra_image_paths_check check (cardinality(extra_image_paths) <= 5);
comment on column public.receipt_orders.extra_image_paths is 'รูปอื่นของใบเดียวกัน (เช่น รูปใบเสร็จที่ส่งแยก) ใน bucket receipt-images · รูปหลักอยู่ที่ image_path';
