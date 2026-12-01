-- Commission is now dated by when the job was PAID, not when it was picked up (owner's call: a job
-- picked up Nov 13 but paid Nov 28 belongs in the payroll covering Nov 28). Commission rows are
-- still written at pickup (complete_job), so the effective date is the later of the two -- a job
-- paid before pickup is dated at pickup, since that's when its commission comes into existence and
-- a period generated in between couldn't have claimed it anyway. A job that's picked up but unpaid
-- has no commission date yet: payroll leaves its commission unclaimed until it's paid.
--
-- Dates are taken in the tenant's own timezone (settings.timezone, Asia/Manila) -- the old
-- completed_at::date used the server's UTC date, which put anything between midnight and 8am
-- Manila time on the previous day.
--
-- Also adds refresh_payroll_period(): pulls newly eligible commission into an existing DRAFT
-- period in place. Staff were deleting and regenerating draft periods to pick up late
-- commission, and every delete silently reversed that period's cash advance deductions.
--
-- Existing claimed rows and already-generated periods are untouched; old unclaimed rows dated
-- before a period's range are NOT swept into later periods (some may already have been settled
-- by hand).

create or replace view public.job_commission_dates
with (security_invoker = true) as
select
  j.id as job_id,
  j.tenant_id,
  greatest(j.completed_at, p.paid_at) as commission_at
from public.jobs j
join lateral (
  select min(s.created_at) as paid_at from public.sales s where s.job_id = j.id and s.status != 'voided'
) p on true
where j.completed_at is not null and p.paid_at is not null;

grant select on public.job_commission_dates to authenticated;

create index if not exists sales_job_id_idx on public.sales(job_id);

create or replace function public.job_commission_date(p_job_id uuid)
returns date
language sql
stable
set search_path = public
as $$
  select (d.commission_at at time zone coalesce(st.timezone, 'Asia/Manila'))::date
  from public.job_commission_dates d
  left join public.settings st on st.tenant_id = d.tenant_id
  where d.job_id = p_job_id
$$;

grant execute on function public.job_commission_date(uuid) to authenticated;

create or replace function public.refresh_payroll_period(p_period_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant_id uuid := public.current_tenant_id();
  v_period record;
  v_emp record;
  v_entry_id uuid;
  v_claimed int := 0;
  v_amount numeric(12, 2) := 0;
  v_new_entries int := 0;
begin
  if v_tenant_id is null then
    raise exception 'No active tenant for the current user';
  end if;

  if not public.has_permission('can_approve_commission') then
    raise exception 'Not authorized to refresh payroll';
  end if;

  select * into v_period from public.payroll_periods where id = p_period_id and tenant_id = v_tenant_id for update;
  if v_period.id is null then
    raise exception 'Payroll period not found';
  end if;
  if v_period.status != 'draft' then
    raise exception 'Only a draft period can be refreshed';
  end if;

  for v_emp in
    select cl.employee_id, sum(cl.commission_amount) as total, count(*) as n
    from public.commission_ledger cl
    where cl.tenant_id = v_tenant_id
      and cl.payroll_period_id is null
      and cl.status = 'earned'
      and public.job_commission_date(cl.job_id) between v_period.start_date and v_period.end_date
    group by cl.employee_id
  loop
    v_entry_id := null;
    select id into v_entry_id from public.payroll_entries
    where payroll_period_id = p_period_id and employee_id = v_emp.employee_id;

    if v_entry_id is null then
      insert into public.payroll_entries (tenant_id, payroll_period_id, employee_id, base_pay, commission_total)
      values (v_tenant_id, p_period_id, v_emp.employee_id, 0, v_emp.total);
      v_new_entries := v_new_entries + 1;
    else
      update public.payroll_entries set commission_total = commission_total + v_emp.total where id = v_entry_id;
    end if;

    update public.commission_ledger cl
    set payroll_period_id = p_period_id, status = 'approved'
    where cl.tenant_id = v_tenant_id
      and cl.employee_id = v_emp.employee_id
      and cl.payroll_period_id is null
      and cl.status = 'earned'
      and public.job_commission_date(cl.job_id) between v_period.start_date and v_period.end_date;

    v_claimed := v_claimed + v_emp.n;
    v_amount := v_amount + v_emp.total;
  end loop;

  return jsonb_build_object('id', p_period_id, 'rows_claimed', v_claimed, 'amount_added', v_amount, 'entries_created', v_new_entries);
end;
$$;

grant execute on function public.refresh_payroll_period(uuid) to authenticated;

-- generate_payroll_period(): identical to 0089 except commission is filtered by job_commission_date().
create or replace function public.generate_payroll_period(p_period_type text, p_start_date date, p_end_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant_id uuid := public.current_tenant_id();
  v_created_by uuid := auth.uid();
  v_period_id uuid := gen_random_uuid();
  v_employee record;
  v_entry_count int := 0;
  v_days_in_period int := p_end_date - p_start_date + 1;
begin
  if v_tenant_id is null then
    raise exception 'No active tenant for the current user';
  end if;

  if not public.has_permission('can_approve_commission') then
    raise exception 'Not authorized to generate payroll';
  end if;

  if p_end_date < p_start_date then
    raise exception 'end_date must be on or after start_date';
  end if;

  insert into public.payroll_periods (id, tenant_id, period_type, start_date, end_date, created_by)
  values (v_period_id, v_tenant_id, p_period_type, p_start_date, p_end_date, v_created_by);

  for v_employee in
    select
      e.id as employee_id,
      coalesce(cl.total, 0) as commission_total,
      case
        when e.active and e.salary_rate is not null then
          round(e.salary_rate * v_days_in_period / (case e.salary_rate_type
            when 'daily' then 1
            when 'weekly' then 7
            when 'semi_monthly' then 15
            else 30
          end), 2)
        else 0
      end as base_pay
    from public.employees e
    left join (
      select cl.employee_id, sum(cl.commission_amount) as total
      from public.commission_ledger cl
      join public.jobs j on j.id = cl.job_id
      where cl.tenant_id = v_tenant_id
        and cl.payroll_period_id is null
        and cl.status = 'earned'
        and public.job_commission_date(cl.job_id) between p_start_date and p_end_date
      group by cl.employee_id
    ) cl on cl.employee_id = e.id
    where e.tenant_id = v_tenant_id
      and (cl.total is not null or (e.active and e.salary_rate is not null))
  loop
    insert into public.payroll_entries (tenant_id, payroll_period_id, employee_id, base_pay, commission_total)
    values (v_tenant_id, v_period_id, v_employee.employee_id, v_employee.base_pay, v_employee.commission_total);

    v_entry_count := v_entry_count + 1;
  end loop;

  update public.commission_ledger cl
  set payroll_period_id = v_period_id, status = 'approved'
  from public.jobs j
  where j.id = cl.job_id
    and cl.tenant_id = v_tenant_id
    and cl.payroll_period_id is null
    and cl.status = 'earned'
    and public.job_commission_date(cl.job_id) between p_start_date and p_end_date
    and cl.employee_id in (select employee_id from public.payroll_entries where payroll_period_id = v_period_id);

  return jsonb_build_object('id', v_period_id, 'status', 'draft', 'entries_created', v_entry_count);
end;
$$;

grant execute on function public.generate_payroll_period(text, date, date) to authenticated;

-- recompute_job_commission(): identical to 0100 except the period lookup uses job_commission_date().
create or replace function public.recompute_job_commission(p_job_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_tenant_id uuid := public.current_tenant_id();
  v_created_by uuid := auth.uid();
  v_job record;
  v_js record;
  v_job_total numeric(12, 2) := 0;
  v_job_pool numeric(12, 2) := 0;
  v_carwash_rate numeric(5, 2);
  v_other_rate numeric(5, 2);
  v_rate numeric(5, 2);
  v_line_pool numeric(12, 2);
  v_line_crew_count int;
  v_line_crew_share numeric(12, 2);
  v_emp record;
  v_existing_net numeric(12, 2);
  v_delta numeric(12, 2);
  v_is_current_crew boolean;
  v_period_id uuid;
  v_period_status text;
  v_period_start date;
  v_period_end date;
  v_payroll_entry_id uuid;
  v_latest_ledger_id uuid;
  v_new_status text;
  v_new_payroll_period_id uuid;
  v_entries_written int := 0;
  v_bonus_count int := 0;
begin
  if v_tenant_id is null then
    raise exception 'No active tenant for the current user';
  end if;

  if not public.has_permission('can_manage_jobs') then
    raise exception 'Not authorized to edit crew or recompute commission';
  end if;

  select * into v_job from public.jobs where id = p_job_id and tenant_id = v_tenant_id;
  if v_job.id is null then
    raise exception 'Job not found';
  end if;
  if v_job.status != 'completed' then
    raise exception 'Job is not completed yet -- crew changes are picked up automatically when it is';
  end if;

  if public.job_has_manual_commission_line(v_tenant_id, p_job_id) then
    raise exception 'This job''s commission was entered manually at Collect Payment -- crew changes here can''t recompute it automatically';
  end if;

  if exists (
    select 1 from public.commission_ledger cl
    join public.payroll_periods pp on pp.id = cl.payroll_period_id
    where cl.job_id = p_job_id and cl.commission_type = 'job_percentage' and pp.status = 'paid'
  ) then
    raise exception 'This job''s commission was already paid out -- use a payroll adjustment to correct it instead';
  end if;

  select id, status, start_date, end_date into v_period_id, v_period_status, v_period_start, v_period_end
  from public.payroll_periods
  where tenant_id = v_tenant_id and public.job_commission_date(p_job_id) between start_date and end_date
  order by created_at desc
  limit 1;

  if v_period_status = 'paid' then
    raise exception 'The crew has been updated, but this job falls in payroll period % to %, which is already marked paid -- record this commission as a manual payroll adjustment for that period instead.', v_period_start, v_period_end;
  end if;

  v_carwash_rate := public.resolve_carwash_rate_for_location(v_tenant_id, v_job.location_id);
  select other_commission_rate into v_other_rate from public.settings where tenant_id = v_tenant_id;
  v_other_rate := coalesce(v_other_rate, 40);

  -- Every line, including cancelled ones -- a line cancelled after crew already earned on it must
  -- be reconciled back to zero too.
  for v_js in
    select js.*, coalesce(sc.is_carwash, false) as is_carwash
    from public.job_services js
    left join public.services s on s.id = js.service_id
    left join public.service_categories sc on sc.id = s.category_id
    where js.job_id = p_job_id
  loop
    v_line_pool := 0;
    v_rate := 0;

    if v_js.status != 'cancelled' then
      v_job_total := v_job_total + v_js.line_total;

      if not public.job_service_uses_fixed_by_size(v_tenant_id, v_js.service_id) then
        v_rate := public.resolve_service_commission_rate(v_tenant_id, v_js.service_id, v_js.is_carwash, v_carwash_rate, v_other_rate);
        v_line_pool := round(v_js.line_total * v_rate / 100, 2);
        v_job_pool := v_job_pool + v_line_pool;
      end if;

      if not exists (select 1 from public.commission_ledger where job_service_id = v_js.id) then
        v_bonus_count := v_bonus_count + public.apply_job_service_bonus_commission(
          v_tenant_id, p_job_id, v_js.id, v_js.service_id, v_js.unit_price, v_js.quantity, v_js.line_total,
          v_job.vehicle_size_id, v_created_by
        );
      end if;

      if v_js.status != 'completed' then
        update public.job_services set status = 'completed', completed_at = now() where id = v_js.id;
      end if;
    end if;

    select count(*) into v_line_crew_count from public.job_service_commission_crew(v_js.id);

    v_line_crew_share := case when v_line_crew_count > 0 then round(v_line_pool / v_line_crew_count, 2) else 0 end;

    for v_emp in
      select employee_id from (
        select distinct employee_id from public.commission_ledger
        where job_service_id = v_js.id and commission_type = 'job_percentage'
        union
        select employee_id from public.job_service_commission_crew(v_js.id)
      ) x
    loop
      select coalesce(sum(commission_amount), 0) into v_existing_net
      from public.commission_ledger
      where job_service_id = v_js.id and commission_type = 'job_percentage' and employee_id = v_emp.employee_id;

      select id into v_latest_ledger_id
      from public.commission_ledger
      where job_service_id = v_js.id and commission_type = 'job_percentage' and employee_id = v_emp.employee_id
      order by created_at desc limit 1;

      select exists (
        select 1 from public.job_service_commission_crew(v_js.id) c where c.employee_id = v_emp.employee_id
      ) into v_is_current_crew;

      v_delta := round((case when v_is_current_crew then v_line_crew_share else 0 end) - v_existing_net, 2);
      if abs(v_delta) < 0.01 then
        continue;
      end if;

      v_payroll_entry_id := null;
      v_new_status := 'earned';
      v_new_payroll_period_id := null;

      if v_period_id is not null then
        select id into v_payroll_entry_id from public.payroll_entries
        where payroll_period_id = v_period_id and employee_id = v_emp.employee_id;

        if v_payroll_entry_id is null then
          insert into public.payroll_entries (tenant_id, payroll_period_id, employee_id, base_pay, commission_total)
          values (v_tenant_id, v_period_id, v_emp.employee_id, 0, 0)
          returning id into v_payroll_entry_id;
        end if;

        v_new_status := 'approved';
        v_new_payroll_period_id := v_period_id;
      end if;

      insert into public.commission_ledger (
        tenant_id, employee_id, job_id, job_service_id, service_id,
        gross_service_amount, commission_type, commission_rate, commission_amount,
        status, payroll_period_id, reverses_ledger_id, adjustment_reason, created_by
      ) values (
        v_tenant_id, v_emp.employee_id, p_job_id, v_js.id, null,
        v_js.line_total, 'job_percentage', v_rate, v_delta,
        v_new_status, v_new_payroll_period_id, v_latest_ledger_id,
        'Crew assignment corrected after job completion', v_created_by
      );

      if v_payroll_entry_id is not null then
        if v_period_status = 'draft' then
          update public.payroll_entries set commission_total = commission_total + v_delta where id = v_payroll_entry_id;
        elsif v_period_status = 'locked' then
          insert into public.payroll_adjustments (tenant_id, payroll_entry_id, amount, reason, created_by)
          values (v_tenant_id, v_payroll_entry_id, v_delta, 'Crew assignment corrected after job completion', v_created_by);
        end if;
      end if;

      v_entries_written := v_entries_written + 1;
    end loop;
  end loop;

  perform public.apply_discount_commission_adjustment(v_tenant_id, p_job_id, v_created_by);
  perform public.apply_card_fee_commission_adjustment(v_tenant_id, p_job_id, v_created_by);

  return jsonb_build_object(
    'job_id', p_job_id, 'pool', v_job_pool, 'entries_written', v_entries_written, 'bonus_entries_created', v_bonus_count
  );
end;
$function$;

