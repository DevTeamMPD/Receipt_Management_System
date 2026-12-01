-- Receipt Desk — ส่งใบสั่งซื้อเข้า JST อัตโนมัติ (รันหลัง receipt_desk_sku_v1.sql)
-- คิวอยู่ในตาราง receipt_orders เอง (jst_status: none → queued → running → succeeded | manual_required)
-- บอทบนเครื่องออฟฟิศ (worker/) เข้าฐานข้อมูลด้วยบัญชีระบบผ่าน RLS เหมือนผู้ใช้ทั่วไป ไม่ใช้คีย์ service role
-- jst_step = ขั้นล่าสุดที่บอทไปถึง — 'submitting' ถูกเขียนก่อนกดยืนยันใน JST: ล้มหลังจากนี้ = ไม่แน่ใจว่าบิลเข้าแล้ว ห้ามลองใหม่เอง
-- jst_error = เหตุผลสั้น ๆ ให้คนอ่าน ห้ามมีข้อมูลลูกค้า

alter table public.receipt_orders
  add column if not exists jst_order_no text check (jst_order_no is null or length(jst_order_no) <= 50),
  add column if not exists jst_total numeric(14,2) check (jst_total is null or jst_total >= 0),
  add column if not exists jst_step text check (jst_step is null or jst_step in ('customer', 'items', 'calculate', 'shipping', 'submitting', 'done')),
  add column if not exists jst_error text check (jst_error is null or length(jst_error) <= 300),
  add column if not exists jst_attempts smallint not null default 0 check (jst_attempts >= 0),
  add column if not exists jst_queued_at timestamptz,
  add column if not exists jst_started_at timestamptz,
  add column if not exists jst_finished_at timestamptz;

create index if not exists receipt_orders_jst_status_idx on public.receipt_orders (jst_status, jst_queued_at)
  where jst_status in ('queued', 'running');

-- ส่งเข้าคิวได้ต่อเมื่อมีรายการสินค้า และทุกรายการมี SKU (แอปตรวจก่อนแล้ว — ตรงนี้กันซ้ำในฐานข้อมูล)
create or replace function public.receipt_orders_jst_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.jst_status = 'queued' and old.jst_status is distinct from 'queued' then
    if not exists (select 1 from public.receipt_order_items i where i.order_id = new.id)
       or exists (select 1 from public.receipt_order_items i where i.order_id = new.id and coalesce(btrim(i.sku), '') = '') then
      raise exception 'jst_needs_sku';
    end if;
  end if;
  return new;
end
$$;
drop trigger if exists receipt_orders_jst_guard on public.receipt_orders;
create trigger receipt_orders_jst_guard before update on public.receipt_orders
  for each row execute function public.receipt_orders_jst_guard();

-- ชื่อลูกค้าใน JST ของแต่ละสาขา — ว่าง = ใช้ค่าเดา "สรรพสินค้าเซ็นทรัล (สาขา<ชื่อสาขา>)"
alter table public.receipt_branches
  add column if not exists jst_customer text check (jst_customer is null or length(btrim(jst_customer)) between 1 and 120);

-- ค่าตั้งเพิ่ม: jst_salesperson (ผู้ดูแลแก้) · jst_bot_heartbeat (บอทเขียนทุกรอบ — บัญชีบอทไม่ใช่ admin)
alter table public.receipt_settings drop constraint if exists receipt_settings_key_check;
alter table public.receipt_settings add constraint receipt_settings_key_check check (key in ('ocr_provider', 'jst_salesperson', 'jst_bot_heartbeat'));
alter table public.receipt_settings drop constraint if exists receipt_settings_value_check;
alter table public.receipt_settings add constraint receipt_settings_value_check check (length(value) between 1 and 200);

drop policy if exists receipt_settings_heartbeat_insert on public.receipt_settings;
create policy receipt_settings_heartbeat_insert on public.receipt_settings for insert to authenticated
  with check (key = 'jst_bot_heartbeat' and (select receipt_private.is_active_user()));
drop policy if exists receipt_settings_heartbeat_update on public.receipt_settings;
create policy receipt_settings_heartbeat_update on public.receipt_settings for update to authenticated
  using (key = 'jst_bot_heartbeat' and (select receipt_private.is_active_user()))
  with check (key = 'jst_bot_heartbeat' and (select receipt_private.is_active_user()));

insert into public.receipt_settings (key, value, updated_by)
values ('jst_salesperson', 'Noppamat.b@mpdgroup.co', null)
on conflict (key) do nothing;

comment on column public.receipt_orders.jst_step is 'ขั้นล่าสุดที่บอท JST ไปถึง · submitting = กำลังกดยืนยันใน JST (ล้มหลังจากนี้ ห้ามลองใหม่อัตโนมัติ)';
comment on column public.receipt_orders.jst_error is 'เหตุผลที่บอทลง JST ไม่สำเร็จ (ภาษาไทย ไม่มีข้อมูลลูกค้า)';
comment on column public.receipt_branches.jst_customer is 'ชื่อลูกค้าใน JST ของสาขานี้ · ว่าง = สรรพสินค้าเซ็นทรัล (สาขา<ชื่อสาขา>)';

-- บัญชีระบบของบอท JST (สร้างที่ Authentication → Users ก่อน แล้วรันบรรทัดนี้):
--   insert into public.receipt_users (user_id, email, display_name, role)
--   select id, email, 'บอท JST', 'office_sales' from auth.users where email = '<อีเมลบัญชีบอท>';
