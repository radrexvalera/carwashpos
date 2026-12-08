-- Commission is dated by the SALES DAY (0103), not the calendar day: still the later of "paid" and
-- "picked up" (0102), but each side now counts on the day of the shift it happened in --
--   paid      -> the first non-voided sale's business_date (its shift's opening day);
--   picked up -> the opening day of the shift that was open at the job's location when it was
--                completed (calendar day if no shift was open then).
-- So a job finished and paid after midnight in a shift that opened the day before lands on that
-- day in payroll, same as in the Sales Report.
--
-- Jobs completed before this change keep their pickup counted by calendar day, so no past
-- commission moves (sales before 0103 already carry their calendar day as business_date).

create or replace view public.job_commission_dates with (security_invoker = true) as
select
  j.id as job_id,
  j.tenant_id,
  greatest(j.completed_at, p.paid_at) as commission_at,
  greatest(
    p.paid_business_date,
    case
      when j.completed_at < timestamptz '2026-12-08 05:01:55+00' then null
      else (
        select (cs.opened_at at time zone coalesce(st.timezone, 'Asia/Manila'))::date
        from public.cashier_shifts cs
        where cs.tenant_id = j.tenant_id and cs.location_id = j.location_id
          and cs.opened_at <= j.completed_at
          and (cs.closed_at is null or cs.closed_at >= j.completed_at)
        order by cs.opened_at desc
        limit 1
      )
    end,
    case
      when j.completed_at < timestamptz '2026-12-08 05:01:55+00' then (j.completed_at at time zone coalesce(st.timezone, 'Asia/Manila'))::date
      else null
    end
  ) as commission_date
from public.jobs j
left join public.settings st on st.tenant_id = j.tenant_id
join lateral (
  select min(s.created_at) as paid_at, min(s.business_date) as paid_business_date
  from public.sales s
  where s.job_id = j.id and s.status != 'voided'
) p on true
where j.completed_at is not null and p.paid_at is not null;

create or replace function public.job_commission_date(p_job_id uuid)
returns date
language sql
stable

set search_path = public
as $$
  select d.commission_date from public.job_commission_dates d where d.job_id = p_job_id;
$$;

create index if not exists cashier_shifts_location_opened_idx on public.cashier_shifts(tenant_id, location_id, opened_at);
