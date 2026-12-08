-- Receipt Desk — จำนวนชิ้นของรายการสินค้า (รันหลัง receipt_desk_jst_v1.sql)
-- OCR อ่านจำนวนชิ้นจากใบเสร็จ POS ที่วางข้างใบสั่งซื้อ (เช่น "1 x 1,890.00") · ไม่มีใบเสร็จ/อ่านไม่ได้ = เว้นว่าง (null) ไม่เดาเป็น 1
-- เดิมช่อง quantity บังคับเป็น 1 เสมอ (ไม่เคยมาจากใบจริง) จึงล้างค่าเดิมของใบที่ยังไม่ลง JST ให้เป็นค่าว่าง

alter table public.receipt_order_items alter column quantity drop not null;
alter table public.receipt_order_items alter column quantity drop default;
alter table public.receipt_order_items drop constraint if exists receipt_order_items_quantity_check;
alter table public.receipt_order_items add constraint receipt_order_items_quantity_check check (quantity is null or quantity between 1 and 999);

update public.receipt_order_items i set quantity = null
from public.receipt_orders o
where o.id = i.order_id and i.quantity = 1 and o.jst_status = 'none' and o.review_status in ('needs_review', 'needs_check');

-- บันทึกการแก้ไข: เหมือน receipt_desk_access_v1.sql แต่เก็บจำนวนชิ้นจากหน้าเว็บ (คีย์ qty — ว่าง = null)
create or replace function public.receipt_save_order(p_id uuid, p_version integer, p_fields jsonb, p_items jsonb default null)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_new integer;
begin
  update public.receipt_orders o set
    bill_number   = case when p_fields ? 'bill_number'   then coalesce(p_fields ->> 'bill_number', '')   else o.bill_number end,
    order_date    = case when p_fields ? 'order_date'    then nullif(p_fields ->> 'order_date', '')::date else o.order_date end,
    total         = case when p_fields ? 'total'         then nullif(p_fields ->> 'total', '')::numeric   else o.total end,
    customer_name = case when p_fields ? 'customer_name' then coalesce(p_fields ->> 'customer_name', '') else o.customer_name end,
    phone         = case when p_fields ? 'phone'         then coalesce(p_fields ->> 'phone', '')         else o.phone end,
    address       = case when p_fields ? 'address'       then coalesce(p_fields ->> 'address', '')       else o.address end,
    sub_district  = case when p_fields ? 'sub_district'  then coalesce(p_fields ->> 'sub_district', '')  else o.sub_district end,
    district      = case when p_fields ? 'district'      then coalesce(p_fields ->> 'district', '')      else o.district end,
    province      = case when p_fields ? 'province'      then coalesce(p_fields ->> 'province', '')      else o.province end,
    postcode      = case when p_fields ? 'postcode'      then coalesce(p_fields ->> 'postcode', '')      else o.postcode end,
    ship_date     = case when p_fields ? 'ship_date'     then nullif(p_fields ->> 'ship_date', '')::date else o.ship_date end,
    remark        = case when p_fields ? 'remark'        then coalesce(p_fields ->> 'remark', '')        else o.remark end
  where o.id = p_id and o.version = p_version
    and o.review_status in ('needs_review', 'needs_check') and o.jst_status = 'none'
  returning o.version into v_new;

  if v_new is null then
    if exists (select 1 from public.receipt_orders x where x.id = p_id and x.version = p_version) then
      raise exception 'locked';
    end if;
    raise exception 'version_conflict';
  end if;

  if p_items is not null then
    delete from public.receipt_order_items where order_id = p_id;
    insert into public.receipt_order_items (order_id, position, product, size, color, sku, quantity)
    select p_id, (t.ord - 1)::smallint, coalesce(t.item ->> 'product', ''), coalesce(t.item ->> 'size', ''),
           coalesce(t.item ->> 'color', ''), nullif(t.item ->> 'sku', ''),
           case when coalesce(t.item ->> 'qty', '') ~ '^[0-9]{1,3}$' and (t.item ->> 'qty')::integer > 0 then (t.item ->> 'qty')::integer end
    from jsonb_array_elements(p_items) with ordinality as t (item, ord);
  end if;
  return v_new;
end
$$;
revoke all on function public.receipt_save_order(uuid, integer, jsonb, jsonb) from public, anon;
grant execute on function public.receipt_save_order(uuid, integer, jsonb, jsonb) to authenticated;
