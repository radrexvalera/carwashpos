-- A job with a Repaint or Tint & PPF line used to switch its WHOLE commission to manual entry at
-- Collect Payment, so e.g. an Otokwikk Special on the same job lost its automatic 40%. Now only the
-- Repaint / Tint & PPF lines themselves are entered by hand; every other line earns its normal
-- automatic commission (rate, crew split, discount and card-fee adjustments all unchanged).
--
-- jobs.manual_commission_lines_only marks which rule a job follows. Jobs already completed keep the
-- old whole-job rule (false), so recompute/Edit Crew can never add automatic commission on top of
-- amounts a cashier already entered by hand for the whole job. Every open job and every new job
-- uses the new per-line rule (true).

alter table public.jobs add column manual_commission_lines_only boolean not null default false;
update public.jobs set manual_commission_lines_only = true where status <> 'completed';
alter table public.jobs alter column manual_commission_lines_only set default true;

-- Per-line version of job_has_manual_commission_line(): is this one service in a manually
-- commissioned category group the tenant has enabled?
create or replace function public.job_service_is_manual_commission(p_tenant_id uuid, p_service_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1
    from (values ('repaint', 'Repaint'), ('tint_ppf', 'Tint & PPF')) as groups(feature_key, category_name)
    join public.services s on s.id = p_service_id and s.tenant_id = p_tenant_id
    join public.service_categories sc on sc.id = s.category_id and sc.name = groups.category_name
    where coalesce((select (settings.features ->> groups.feature_key)::boolean from public.settings where settings.tenant_id = p_tenant_id), false)
  );
$$;

create or replace function public.complete_job(p_job_id uuid)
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
  v_commission_count int := 0;
  v_carwash_rate numeric(5, 2);
  v_other_rate numeric(5, 2);
  v_rate numeric(5, 2);
  v_line_pool numeric(12, 2);
  v_line_crew_count int;
  v_line_crew_share numeric(12, 2);
  v_crew record;
  v_is_manual_commission_job boolean;
begin
  if v_tenant_id is null then
    raise exception 'No active tenant for the current user';
  end if;

  if not public.has_permission('can_manage_jobs') then
    raise exception 'Not authorized to complete jobs';
  end if;

  select * into v_job from public.jobs where id = p_job_id and tenant_id = v_tenant_id;
  if v_job.id is null then
    raise exception 'Job not found';
  end if;

  if v_job.status = 'completed' then
    return jsonb_build_object('id', v_job.id, 'status', 'completed', 'commission_entries_created', 0);
  end if;

  v_is_manual_commission_job := public.job_has_manual_commission_line(v_tenant_id, p_job_id);

  v_carwash_rate := public.resolve_carwash_rate_for_location(v_tenant_id, v_job.location_id);
  select other_commission_rate into v_other_rate from public.settings where tenant_id = v_tenant_id;
  v_other_rate := coalesce(v_other_rate, 40);

  for v_js in
    select js.*, coalesce(sc.is_carwash, false) as is_carwash
    from public.job_services js
    left join public.services s on s.id = js.service_id
    left join public.service_categories sc on sc.id = s.category_id
    where js.job_id = p_job_id and js.status not in ('completed', 'cancelled')
  loop
    -- Only the Repaint / Tint & PPF line itself is commissioned by hand; every other line on the
    -- job earns its normal automatic commission. Jobs from before 0104 keep the old whole-job rule.
    if (v_job.manual_commission_lines_only and not public.job_service_is_manual_commission(v_tenant_id, v_js.service_id))
       or (not v_job.manual_commission_lines_only and not v_is_manual_commission_job) then
      if not public.job_service_uses_fixed_by_size(v_tenant_id, v_js.service_id) then
        v_rate := public.resolve_service_commission_rate(v_tenant_id, v_js.service_id, v_js.is_carwash, v_carwash_rate, v_other_rate);
        v_line_pool := round(v_js.line_total * v_rate / 100, 2);

        if v_line_pool > 0 then
          select count(*) into v_line_crew_count from public.job_service_commission_crew(v_js.id);

          if v_line_crew_count > 0 then
            v_line_crew_share := round(v_line_pool / v_line_crew_count, 2);

            for v_crew in select employee_id from public.job_service_commission_crew(v_js.id)
            loop
              insert into public.commission_ledger (
                tenant_id, employee_id, job_id, job_service_id, service_id,
                gross_service_amount, commission_type, commission_rate, commission_amount, points,
                created_by
              ) values (
                v_tenant_id, v_crew.employee_id, p_job_id, v_js.id, null,
                v_js.line_total, 'job_percentage', v_rate, v_line_crew_share, null,
                v_created_by
              );

              v_commission_count := v_commission_count + 1;
            end loop;
          end if;
        end if;
      end if;

      v_commission_count := v_commission_count + public.apply_job_service_bonus_commission(
        v_tenant_id, p_job_id, v_js.id, v_js.service_id, v_js.unit_price, v_js.quantity, v_js.line_total,
        v_job.vehicle_size_id, v_created_by
      );
    end if;

    update public.job_services set status = 'completed', completed_at = now() where id = v_js.id;
  end loop;

  update public.jobs set status = 'completed', completed_at = now(), bay_id = null, bay_entered_at = null where id = p_job_id;

  perform public.apply_discount_commission_adjustment(v_tenant_id, p_job_id, v_created_by);
  perform public.apply_card_fee_commission_adjustment(v_tenant_id, p_job_id, v_created_by);

  return jsonb_build_object('id', p_job_id, 'status', 'completed', 'commission_entries_created', v_commission_count);
end;
$function$;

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
  v_is_manual_line boolean;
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

  if not v_job.manual_commission_lines_only and public.job_has_manual_commission_line(v_tenant_id, p_job_id) then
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
    v_is_manual_line := public.job_service_is_manual_commission(v_tenant_id, v_js.service_id);

    if v_js.status != 'cancelled' then
      v_job_total := v_job_total + v_js.line_total;

      if not v_is_manual_line and not public.job_service_uses_fixed_by_size(v_tenant_id, v_js.service_id) then
        v_rate := public.resolve_service_commission_rate(v_tenant_id, v_js.service_id, v_js.is_carwash, v_carwash_rate, v_other_rate);
        v_line_pool := round(v_js.line_total * v_rate / 100, 2);
        v_job_pool := v_job_pool + v_line_pool;
      end if;

      if not v_is_manual_line and not exists (select 1 from public.commission_ledger where job_service_id = v_js.id) then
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

revoke execute on function public.job_service_is_manual_commission(uuid, uuid) from public, anon;
grant execute on function public.job_service_is_manual_commission(uuid, uuid) to authenticated;
