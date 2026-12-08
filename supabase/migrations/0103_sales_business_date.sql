-- A sale belongs to the sales day of the shift it was rung up in, not the calendar day. A shift
-- that runs past midnight keeps adding to the day it was opened; the next sales day only starts
-- when that shift is closed and a new one is opened. business_date is the shift's opened_at date
-- in the tenant's timezone, stamped on insert and never changed afterwards.

alter table public.sales add column business_date date;

-- Existing sales keep the calendar day they were already reported under (owner's decision, so
-- reports already submitted don't change); the shift rule applies to new sales only.
update public.sales s
set business_date = (s.created_at at time zone coalesce(
  (select st.timezone from public.settings st where st.tenant_id = s.tenant_id), 'Asia/Manila'))::date;

create or replace function public.set_sale_business_date()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tz text;
begin
  select coalesce(st.timezone, 'Asia/Manila') into v_tz from public.settings st where st.tenant_id = new.tenant_id;
  v_tz := coalesce(v_tz, 'Asia/Manila');

  select (cs.opened_at at time zone v_tz)::date into new.business_date
  from public.cashier_shifts cs
  where cs.id = new.shift_id;

  if new.business_date is null then
    new.business_date := (coalesce(new.created_at, now()) at time zone v_tz)::date;
  end if;

  return new;
end;
$$;

create trigger sales_set_business_date
before insert on public.sales
for each row execute function public.set_sale_business_date();

alter table public.sales alter column business_date set not null;

create index if not exists sales_tenant_business_date_idx on public.sales(tenant_id, business_date);
