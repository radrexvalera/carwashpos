import { supabase } from '@/lib/supabase/client'
import { formatMoney } from '@/lib/money'
import { fetchAllRows, fetchRowsIn } from '@/lib/supabase/batch'

export interface CommissionRateJob {
  jobId: string
  jobNumber: string
  plateNumber: string | null
  date: string
  grossAmount: number
  crewCount: number
  commissionAmount: number
}

export interface PayrollJobBreakdownRow {
  jobId: string
  jobNumber: string
  plateNumber: string | null
  date: string
  serviceName: string | null
  vehicleSizeName: string | null
  jobServiceNames: string
  rate: number
  grossAmount: number
  crewCount: number
  // Every discount given on what this row covers: per-line discounts set at job creation, per-line
  // discounts at Collect Payment, and this row's share of a sale-wide discount (percent/amount off,
  // promotion, loyalty) -- plus a membership stamp-card redemption, which zeroes one line.
  discountAmount: number
  // Which services were discounted and how, e.g. "Acid Rain Removal (â‚±200.00 off)", "Premium Carwash (free)".
  discountDetail: string
  // A freebie is a line discounted all the way to zero: it keeps its full commission (0090).
  hasFreebie: boolean
  // commissionAmount = commissionBeforeDiscount - discountCommissionCut
  commissionBeforeDiscount: number
  discountCommissionCut: number
  commissionAmount: number
}

// Same rule as job_service_commission_crew() (0100): a line's crew is its own attendants, or the
// job's crew (everyone on its non-cancelled lines) when nobody was assigned to it. Returns how many
// people shared the commission on the given lines (null = the whole job).
async function loadCrewCounter(jobIds: string[]) {
  const lines: { id: string; job_id: string; status: string }[] = []
  const attendants: { job_service_id: string; employee_id: string }[] = []
  for (let i = 0; i < jobIds.length; i += 100) {
    const { data, error } = await supabase.from('job_services').select('id, job_id, status').in('job_id', jobIds.slice(i, i + 100))
    if (error) throw error
    lines.push(...(data ?? []))
  }
  const lineIds = lines.map((l) => l.id)
  for (let i = 0; i < lineIds.length; i += 100) {
    const { data, error } = await supabase
      .from('job_service_attendants')
      .select('job_service_id, employee_id')
      .in('job_service_id', lineIds.slice(i, i + 100))
    if (error) throw error
    attendants.push(...(data ?? []))
  }

  const crewByLine = new Map<string, Set<string>>()
  for (const a of attendants) {
    if (!crewByLine.has(a.job_service_id)) crewByLine.set(a.job_service_id, new Set())
    crewByLine.get(a.job_service_id)!.add(a.employee_id)
  }
  const jobIdByLine = new Map(lines.map((l) => [l.id, l.job_id]))
  const jobCrew = new Map<string, Set<string>>()
  for (const l of lines) {
    if (l.status === 'cancelled') continue
    if (!jobCrew.has(l.job_id)) jobCrew.set(l.job_id, new Set())
    for (const e of crewByLine.get(l.id) ?? []) jobCrew.get(l.job_id)!.add(e)
  }

  return (jobId: string, jobServiceIds: string[] | null) => {
    if (!jobServiceIds) return jobCrew.get(jobId)?.size ?? 0
    const crew = new Set<string>()
    for (const id of jobServiceIds) {
      const own = crewByLine.get(id)
      for (const e of own && own.size > 0 ? own : jobCrew.get(jobIdByLine.get(id) ?? jobId) ?? []) crew.add(e)
    }
    return crew.size
  }
}

// adjustment_reason apply_discount_commission_adjustment() (0090/0094) stamps on the negative
// ledger rows it inserts when a checkout discount shrinks commission.
const CHECKOUT_DISCOUNT_REASON = 'Checkout discount (excluding freebies)'

// Per-employee, per-payroll-period job breakdown -- commission_ledger rows get stamped with
// payroll_period_id once claimed (generate_payroll_period()/recompute_job_commission()), so this
// is just those rows netted per line item, same (job_service_id ?? job_id, rate) netting key as
// the Commission Report above, for the same reason: a reversal + its correction share a
// payroll_period_id and can share a created_at, so summing nets a superseded line to ~0 instead of
// guessing which row is "current".
export async function getPayrollEntryJobBreakdown(payrollPeriodId: string, employeeId: string): Promise<PayrollJobBreakdownRow[]> {
  const { data: entries, error } = await supabase
    .from('commission_ledger')
    .select('*')
    .eq('payroll_period_id', payrollPeriodId)
    .eq('employee_id', employeeId)
  if (error) throw error

  const jobIds = [...new Set((entries ?? []).map((e) => e.job_id))]
  const serviceIds = [...new Set((entries ?? []).map((e) => e.service_id).filter((id): id is string => !!id))]

  const [{ data: jobs }, { data: services }, { data: jobServices }] = await Promise.all([
    jobIds.length
      ? supabase.from('jobs').select('id, job_number, vehicle_id, vehicle_size_id').in('id', jobIds)
      : Promise.resolve({ data: [] }),
    serviceIds.length ? supabase.from('services').select('id, name').in('id', serviceIds) : Promise.resolve({ data: [] }),
    // Full service list per job -- not just the one line this particular commission entry is for --
    // so the payslip breakdown can show everything that was done on that job, for context. Also
    // carries discount_amount so the breakdown can show how much was discounted off that job.
    jobIds.length
      ? supabase.from('job_services').select('id, job_id, service_id, discount_amount, line_total').in('job_id', jobIds)
      : Promise.resolve({ data: [] }),
  ])

  const vehicleIds = [...new Set((jobs ?? []).map((j) => j.vehicle_id))]
  const vehicleSizeIds = [...new Set((jobs ?? []).map((j) => j.vehicle_size_id).filter((id): id is string => !!id))]
  const allServiceIds = [...new Set((jobServices ?? []).map((js) => js.service_id))]

  const [{ data: vehicles }, { data: vehicleSizes }, { data: allServices }, { data: sales }, crewCount] = await Promise.all([
    vehicleIds.length ? supabase.from('vehicles').select('id, plate_number').in('id', vehicleIds) : Promise.resolve({ data: [] }),
    vehicleSizeIds.length
      ? supabase.from('vehicle_sizes').select('id, name').in('id', vehicleSizeIds)
      : Promise.resolve({ data: [] }),
    allServiceIds.length ? supabase.from('services').select('id, name').in('id', allServiceIds) : Promise.resolve({ data: [] }),
    // Checkout discounts live on the sale, not on job_services -- same one-non-voided-sale-per-job
    // assumption apply_discount_commission_adjustment() makes.
    jobIds.length
      ? supabase
          .from('sales')
          .select(
            'id, job_id, manual_discount_amount, promotion_discount_amount, loyalty_discount_amount, membership_discount_amount, membership_redeemed_job_service_id',
          )
          .in('job_id', jobIds)
          .neq('status', 'voided')
      : Promise.resolve({ data: [] }),
    loadCrewCounter(jobIds),
  ])
  const commissionAtByJobId = await loadCommissionDates(jobIds)

  const saleIds = (sales ?? []).map((s) => s.id)
  const { data: saleItems } = saleIds.length
    ? await supabase.from('sale_items').select('sale_id, job_service_id, discount_amount, line_total').in('sale_id', saleIds)
    : { data: [] }

  const jobNumberById = new Map((jobs ?? []).map((j) => [j.id, j.job_number]))
  const vehicleIdByJobId = new Map((jobs ?? []).map((j) => [j.id, j.vehicle_id]))
  const vehicleSizeIdByJobId = new Map((jobs ?? []).map((j) => [j.id, j.vehicle_size_id]))
  const plateByVehicleId = new Map((vehicles ?? []).map((v) => [v.id, v.plate_number]))
  const vehicleSizeNameById = new Map((vehicleSizes ?? []).map((s) => [s.id, s.name]))
  const serviceNameById = new Map((services ?? []).map((s) => [s.id, s.name]))
  const allServiceNameById = new Map((allServices ?? []).map((s) => [s.id, s.name]))

  const serviceNamesByJobId = new Map<string, string[]>()
  for (const js of jobServices ?? []) {
    const name = allServiceNameById.get(js.service_id) ?? 'Unknown service'
    const list = serviceNamesByJobId.get(js.job_id) ?? []
    list.push(name)
    serviceNamesByJobId.set(js.job_id, list)
  }

  // Per job_service line: total discount and whether it's a freebie. The sale-wide pool (manual +
  // promotion + loyalty) is shared across the sale's non-freebie service lines in proportion to
  // their billed value, the same apportioning apply_discount_commission_adjustment() uses.
  const saleByJobId = new Map((sales ?? []).map((s) => [s.job_id, s]))
  const saleItemByJobServiceId = new Map(
    (saleItems ?? []).filter((si) => si.job_service_id).map((si) => [si.job_service_id as string, si]),
  )
  const jobServiceById = new Map((jobServices ?? []).map((js) => [js.id, js]))
  const isFreebieLine = (jsId: string) => {
    const js = jobServiceById.get(jsId)
    const si = saleItemByJobServiceId.get(jsId)
    if (!js) return false
    const sale = saleByJobId.get(js.job_id)
    return (!!si && si.discount_amount >= js.line_total && js.line_total > 0) || sale?.membership_redeemed_job_service_id === jsId
  }
  const eligibleBaseBySaleId = new Map<string, number>()
  for (const si of saleItems ?? []) {
    if (!si.job_service_id || isFreebieLine(si.job_service_id)) continue
    eligibleBaseBySaleId.set(si.sale_id, (eligibleBaseBySaleId.get(si.sale_id) ?? 0) + si.line_total)
  }
  const lineDiscount = new Map<string, { amount: number; freebie: boolean }>()
  for (const js of jobServices ?? []) {
    const sale = saleByJobId.get(js.job_id)
    const si = saleItemByJobServiceId.get(js.id)
    const freebie = isFreebieLine(js.id)
    let amount = js.discount_amount + (si?.discount_amount ?? 0)
    if (sale && si && !freebie) {
      const pool = sale.manual_discount_amount + sale.promotion_discount_amount + sale.loyalty_discount_amount
      const base = eligibleBaseBySaleId.get(sale.id) ?? 0
      if (pool > 0 && base > 0) amount += Math.round(((pool * si.line_total) / base) * 100) / 100
    }
    if (sale?.membership_redeemed_job_service_id === js.id) amount += sale.membership_discount_amount ?? 0
    lineDiscount.set(js.id, { amount, freebie })
  }
  const describeLine = (jsId: string) => {
    const js = jobServiceById.get(jsId)
    const d = lineDiscount.get(jsId)
    if (!js || !d || d.amount <= 0) return null
    const name = allServiceNameById.get(js.service_id) ?? 'Unknown service'
    return d.freebie ? `${name} (free)` : `${name} (${formatMoney(d.amount)} off)`
  }

  const byKey = new Map<
    string,
    {
      jobId: string
      jobServiceId: string | null
      serviceId: string | null
      rate: number
      netAmount: number
      discountCut: number
      grossAmount: number
      lastCreatedAt: string
    }
  >()
  for (const entry of entries ?? []) {
    const key = `${entry.job_service_id ?? entry.job_id}:${entry.commission_rate}`
    const cut = entry.adjustment_reason === CHECKOUT_DISCOUNT_REASON ? -entry.commission_amount : 0
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        jobId: entry.job_id,
        jobServiceId: entry.job_service_id,
        serviceId: entry.service_id,
        rate: entry.commission_rate,
        netAmount: entry.commission_amount,
        discountCut: cut,
        grossAmount: entry.gross_service_amount,
        lastCreatedAt: entry.created_at,
      })
    } else {
      existing.netAmount += entry.commission_amount
      existing.discountCut += cut
      if (entry.created_at > existing.lastCreatedAt) existing.lastCreatedAt = entry.created_at
    }
  }

  const rows: PayrollJobBreakdownRow[] = []
  for (const row of byKey.values()) {
    if (Math.abs(row.netAmount) < 0.005) continue
    // Job-level row (whole job) -- every line's discount on that job. Service-level row -- just
    // that one line's discount, not the whole job's.
    const lineIds = row.jobServiceId
      ? [row.jobServiceId]
      : (jobServices ?? []).filter((js) => js.job_id === row.jobId).map((js) => js.id)
    const discountAmount = lineIds.reduce((sum, id) => sum + (lineDiscount.get(id)?.amount ?? 0), 0)
    const discountCommissionCut = Math.round(row.discountCut * 100) / 100
    rows.push({
      jobId: row.jobId,
      jobNumber: jobNumberById.get(row.jobId) ?? row.jobId.slice(0, 8),
      plateNumber: plateByVehicleId.get(vehicleIdByJobId.get(row.jobId) ?? '') ?? null,
      date: commissionAtByJobId.get(row.jobId) ?? row.lastCreatedAt,
      serviceName: row.serviceId ? serviceNameById.get(row.serviceId) ?? 'Unknown service' : null,
      vehicleSizeName: vehicleSizeNameById.get(vehicleSizeIdByJobId.get(row.jobId) ?? '') ?? null,
      jobServiceNames: (serviceNamesByJobId.get(row.jobId) ?? []).join(', '),
      rate: row.rate,
      grossAmount: row.grossAmount,
      crewCount: crewCount(row.jobId, row.jobServiceId ? [row.jobServiceId] : null),
      discountAmount,
      discountDetail: lineIds.map(describeLine).filter(Boolean).join(', '),
      hasFreebie: lineIds.some((id) => lineDiscount.get(id)?.freebie && (lineDiscount.get(id)?.amount ?? 0) > 0),
      commissionBeforeDiscount: row.netAmount + discountCommissionCut,
      discountCommissionCut,
      commissionAmount: row.netAmount,
    })
  }
  rows.sort((a, b) => b.date.localeCompare(a.date))
  return rows
}

// When each job's commission is dated: the later of its first (non-voided) payment and pickup, each
// counted by sales day -- the shift's opening day (job_commission_dates, migrations 0102/0105) -- the
// same date payroll uses to place it in a period. Returned as a local-midnight string so
// new Date(...) shows that exact day.
async function loadCommissionDates(jobIds: string[]) {
  const rows = await fetchRowsIn(jobIds, (ids) =>
    supabase.from('job_commission_dates').select('job_id, commission_date').in('job_id', ids).order('job_id'),
  )
  return new Map(rows.map((r) => [r.job_id, `${r.commission_date}T00:00:00`]))
}

// from/to are sales days (YYYY-MM-DD).
export async function getCommissionReport(from: string, to: string) {
  // Scoped by the JOB's own completed_at, not commission_ledger's created_at -- a correction
  // (crew recomputed, a checkout discount applied, a card fee adjusted) is inserted whenever that
  // correction happens, which can be days after the job itself. Filtering by the ledger row's own
  // timestamp would silently exclude a correction from the very report covering the job it
  // corrects, while still showing the original (now-wrong) entry -- same class of bug fixed in
  // generate_payroll_period() (migration 0089), just in this report's own query instead of a
  // database function.
  // Dated by payment (later of paid and picked up), matching payroll -- see loadCommissionDates().
  const jobsInRange = await fetchAllRows(() =>
    supabase.from('job_commission_dates').select('job_id, commission_date').gte('commission_date', from).lte('commission_date', to).order('job_id'),
  )
  const jobIdsInRange = jobsInRange.map((j) => j.job_id)
  const commissionAtByJobId = new Map(jobsInRange.map((j) => [j.job_id, `${j.commission_date}T00:00:00`]))
  if (jobIdsInRange.length === 0) return { grandTotal: 0, employees: [] }

  // No status filter -- a reversal row (negative commission_amount) must be summed in, not
  // excluded, or its original mistaken entry stays fully counted with nothing left to cancel it
  // out. Status here is about payroll-claiming (earned/approved/paid), not report inclusion.
  const entries = await fetchRowsIn(jobIdsInRange, (ids) => supabase.from('commission_ledger').select('*').in('job_id', ids).order('id'))

  const employeeIds = [...new Set((entries ?? []).map((e) => e.employee_id))]
  const serviceIds = [...new Set((entries ?? []).map((e) => e.service_id).filter((id): id is string => !!id))]
  // Job-level commission (commission_type 'job_percentage') has no service_id -- grouped per job
  // instead of merging with every other job's job-level commission under one bucket.
  const jobIds = [...new Set((entries ?? []).filter((e) => !e.service_id).map((e) => e.job_id))]

  const [employees, services, jobs] = await Promise.all([
    fetchRowsIn(employeeIds, (ids) => supabase.from('employees').select('id, full_name').in('id', ids).order('id')),
    fetchRowsIn(serviceIds, (ids) => supabase.from('services').select('id, name').in('id', ids).order('id')),
    fetchRowsIn(jobIds, (ids) => supabase.from('jobs').select('id, job_number, vehicle_id').in('id', ids).order('id')),
  ])
  const crewCount = await loadCrewCounter(jobIds)

  const vehicleIds = [...new Set((jobs ?? []).map((j) => j.vehicle_id))]
  const vehicles = await fetchRowsIn(vehicleIds, (ids) => supabase.from('vehicles').select('id, plate_number').in('id', ids).order('id'))

  const employeeNameById = new Map((employees ?? []).map((e) => [e.id, e.full_name]))
  const serviceNameById = new Map((services ?? []).map((s) => [s.id, s.name]))
  const jobNumberById = new Map((jobs ?? []).map((j) => [j.id, j.job_number]))
  const plateByVehicleId = new Map((vehicles ?? []).map((v) => [v.id, v.plate_number]))
  const vehicleIdByJobId = new Map((jobs ?? []).map((j) => [j.id, j.vehicle_id]))
  const plateByJobId = (jobId: string) => plateByVehicleId.get(vehicleIdByJobId.get(jobId) ?? '') ?? null

  const byEmployee = new Map<
    string,
    {
      employeeId: string
      employeeName: string
      total: number
      count: number
      byService: Map<string, { name: string; total: number; count: number }>
      // Job-level entries only, keyed by (jobId, rate) -- NOT just jobId. A correction's reversal
      // row carries the SAME rate as the entry it cancels, so summing per (job, rate) naturally
      // nets a fully-superseded rate to ~0 while the new rate's subtotal stays correct. Picking
      // "whichever row is latest" instead is unreliable: a reversal + its correction are written
      // in the same transaction and can share the exact same created_at, making "latest" a coin
      // flip on query result order.
      jobLevelByJobRate: Map<
        string,
        { jobId: string; rate: number; netAmount: number; lastCreatedAt: string; lines: Map<string, { gross: number; net: number }> }
      >
    }
  >()

  for (const entry of entries ?? []) {
    if (!byEmployee.has(entry.employee_id)) {
      byEmployee.set(entry.employee_id, {
        employeeId: entry.employee_id,
        employeeName: employeeNameById.get(entry.employee_id) ?? 'Unknown',
        total: 0,
        count: 0,
        byService: new Map(),
        jobLevelByJobRate: new Map(),
      })
    }
    const bucket = byEmployee.get(entry.employee_id)!
    bucket.total += entry.commission_amount
    bucket.count += 1

    if (!entry.service_id) {
      const key = `${entry.job_id}:${entry.commission_rate}`
      let jobRate = bucket.jobLevelByJobRate.get(key)
      if (!jobRate) {
        jobRate = { jobId: entry.job_id, rate: entry.commission_rate, netAmount: 0, lastCreatedAt: entry.created_at, lines: new Map() }
        bucket.jobLevelByJobRate.set(key, jobRate)
      }
      jobRate.netAmount += entry.commission_amount
      if (entry.created_at > jobRate.lastCreatedAt) jobRate.lastCreatedAt = entry.created_at
      // One row per service line since per-line attribution; older rows (no job_service_id) carry
      // the whole job's total. Only lines still netting commission count toward "Job total".
      const lineKey = entry.job_service_id ?? 'job'
      const line = jobRate.lines.get(lineKey)
      if (line) line.net += entry.commission_amount
      else jobRate.lines.set(lineKey, { gross: entry.gross_service_amount, net: entry.commission_amount })
      continue
    }

    const serviceName = serviceNameById.get(entry.service_id) ?? 'Unknown'
    if (!bucket.byService.has(entry.service_id)) {
      bucket.byService.set(entry.service_id, { name: serviceName, total: 0, count: 0 })
    }
    const serviceBucket = bucket.byService.get(entry.service_id)!
    serviceBucket.total += entry.commission_amount
    serviceBucket.count += 1
  }

  const employeeReports = [...byEmployee.values()].map((emp) => {
    // A job's subtotal at a given rate nets to ~0 once fully reversed, so it naturally drops out
    // of that rate's bucket on its own -- no "which row is current" guesswork needed.
    const byRate = new Map<number, { rate: number; count: number; total: number; jobs: CommissionRateJob[] }>()
    for (const jobRate of emp.jobLevelByJobRate.values()) {
      if (Math.abs(jobRate.netAmount) < 0.005) continue
      if (!byRate.has(jobRate.rate)) byRate.set(jobRate.rate, { rate: jobRate.rate, count: 0, total: 0, jobs: [] })
      const rateBucket = byRate.get(jobRate.rate)!
      rateBucket.count += 1
      rateBucket.total += jobRate.netAmount
      rateBucket.jobs.push({
        jobId: jobRate.jobId,
        jobNumber: jobNumberById.get(jobRate.jobId) ?? jobRate.jobId.slice(0, 8),
        plateNumber: plateByJobId(jobRate.jobId),
        date: commissionAtByJobId.get(jobRate.jobId) ?? jobRate.lastCreatedAt,
        grossAmount: [...jobRate.lines.values()].reduce((sum, l) => (Math.abs(l.net) < 0.005 ? sum : sum + l.gross), 0),
        crewCount: crewCount(
          jobRate.jobId,
          jobRate.lines.has('job') && Math.abs(jobRate.lines.get('job')!.net) >= 0.005
            ? null
            : [...jobRate.lines].filter(([, l]) => Math.abs(l.net) >= 0.005).map(([id]) => id),
        ),
        commissionAmount: jobRate.netAmount,
      })
    }
    for (const rateBucket of byRate.values()) {
      rateBucket.jobs.sort((a, b) => b.date.localeCompare(a.date))
    }

    return {
      employeeId: emp.employeeId,
      employeeName: emp.employeeName,
      total: emp.total,
      byService: [...emp.byService.values()],
      byRate: [...byRate.values()].sort((a, b) => b.rate - a.rate),
    }
  })

  return {
    grandTotal: (entries ?? []).reduce((sum, e) => sum + e.commission_amount, 0),
    employees: employeeReports.sort((a, b) => b.total - a.total),
  }
}
