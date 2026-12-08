import { supabase } from '@/lib/supabase/client'
import { localDateString } from '@/lib/date'
import { fetchAllRows, fetchRowsIn } from '@/lib/supabase/batch'

// Resolves every service under any of the given service_categories names for this tenant --
// shared by getSalesReport() (which excludes these lines for whichever category groups are
// enabled) and getCategoryGroupSalesReport() (which totals only one group's lines). Returns an
// empty set for a tenant with none of these categories, which is the common case: that makes
// every category-group computation below a no-op for them.
async function getServiceIdsForCategoryNames(categoryNames: string[]): Promise<Set<string>> {
  if (categoryNames.length === 0) return new Set()

  const { data: categories, error: catError } = await supabase.from('service_categories').select('id').in('name', categoryNames)
  if (catError) throw catError
  const categoryIds = (categories ?? []).map((c) => c.id)
  if (categoryIds.length === 0) return new Set()

  const { data: categoryServices, error: servicesError } = await supabase.from('services').select('id').in('category_id', categoryIds)
  if (servicesError) throw servicesError
  return new Set((categoryServices ?? []).map((s) => s.id))
}

// Test123's "All sales" feeds a report they submit to their franchise owner, and repaint/tint-PPF
// work isn't part of that franchise deal -- so that revenue must be fully excluded here, not just
// broken out separately (that's what each category group's own tab is for -- see CATEGORY_GROUPS
// in @/lib/features). `excludeCategoryNames` is the caller's currently-enabled groups' category
// names; passing none makes this identical to a plain, ungated sales report. A sale that mixes an
// excluded line with an ordinary one (rare, but happens) has its sale-level fields -- manual
// discount, card fee, promotion/loyalty/membership discount -- apportioned between the two by each
// side's share of that sale's line revenue, since those fields don't carry their own per-line
// split. Per-line discounts need no apportioning; sale_items.discount_amount is already exact per line.
// fromDate/toDate are sales days (YYYY-MM-DD): a sale counts on its shift's business_date, so a
// shift that runs past midnight keeps adding to the day it was opened.
export async function getSalesReport(fromDate: string, toDate: string, excludeCategoryNames: string[] = []) {
  const fromIso = new Date(`${fromDate}T00:00:00`).toISOString()
  const toIso = new Date(`${toDate}T23:59:59`).toISOString()
  const sales = await fetchAllRows(() =>
    supabase.from('sales').select('*').gte('business_date', fromDate).lte('business_date', toDate).order('id'),
  )

  const completed = sales.filter((s) => s.status === 'completed')
  const voidedCount = sales.filter((s) => s.status === 'voided').length
  const saleIds = completed.map((s) => s.id)

  const [payments, items, excludedServiceIds, keptDownpayments] = await Promise.all([
    fetchRowsIn(saleIds, (ids) => supabase.from('payments').select('*').in('sale_id', ids).order('id')),
    fetchRowsIn(saleIds, (ids) => supabase.from('sale_items').select('*').in('sale_id', ids).order('id')),
    getServiceIdsForCategoryNames(excludeCategoryNames),
    // Downpayments the business kept when a job was cancelled -- income on the day of the cancel,
    // never part of any sale.
    fetchAllRows(() =>
      supabase
        .from('job_downpayments')
        .select('id, amount')
        .eq('status', 'forfeited')
        .gte('resolved_at', fromIso)
        .lte('resolved_at', toIso)
        .order('id'),
    ),
  ])

  const jobServiceIds = items.filter((i) => i.line_type === 'job_service' && i.job_service_id).map((i) => i.job_service_id as string)
  const jobServices = await fetchRowsIn(jobServiceIds, (ids) =>
    supabase.from('job_services').select('id, service_id').in('id', ids).order('id'),
  )
  const serviceIdByJobServiceId = new Map((jobServices ?? []).map((js) => [js.id, js.service_id]))

  function isExcludedItem(item: (typeof items)[number]) {
    if (item.line_type !== 'job_service' || !item.job_service_id) return false
    const serviceId = serviceIdByJobServiceId.get(item.job_service_id)
    return !!serviceId && excludedServiceIds.has(serviceId)
  }

  const itemsBySale = new Map<string, typeof items>()
  for (const item of items) {
    const bucket = itemsBySale.get(item.sale_id) ?? []
    bucket.push(item)
    itemsBySale.set(item.sale_id, bucket)
  }

  const byService = new Map<string, { count: number; total: number }>()
  let serviceRevenue = 0
  let productRevenue = 0
  let grossSales = 0
  let discountTotal = 0
  let promotionDiscountTotal = 0
  let cardProcessingFeeTotal = 0
  // sale id -> the fraction of that sale's line revenue that is NOT excluded, used again below to
  // apportion each of its payments the same way when building the by-method breakdown.
  const includedFractionBySale = new Map<string, number>()

  for (const sale of completed) {
    const saleItems = itemsBySale.get(sale.id) ?? []
    const saleItemsTotal = saleItems.reduce((sum, i) => sum + i.line_total, 0)
    const includedItems = saleItems.filter((i) => !isExcludedItem(i))
    const includedItemsTotal = includedItems.reduce((sum, i) => sum + i.line_total, 0)
    const fraction = saleItemsTotal > 0 ? includedItemsTotal / saleItemsTotal : 1
    includedFractionBySale.set(sale.id, fraction)

    for (const item of includedItems) {
      if (item.line_type === 'job_service') {
        serviceRevenue += item.line_total
        const bucket = byService.get(item.description) ?? { count: 0, total: 0 }
        bucket.count += 1
        bucket.total += item.line_total
        byService.set(item.description, bucket)
      } else {
        productRevenue += item.line_total
      }
    }

    const includedCardFee = sale.card_processing_fee * fraction
    const includedSaleLevelDiscount =
      (sale.manual_discount_amount + sale.promotion_discount_amount + sale.loyalty_discount_amount + sale.membership_discount_amount) * fraction

    // Net of the card processing fee -- the fee is a real cost the business absorbs, so it reduces
    // what counts as sales here too, not just Net.
    grossSales += includedItemsTotal - includedSaleLevelDiscount - includedCardFee
    discountTotal += includedItems.reduce((sum, i) => sum + i.discount_amount, 0) + sale.manual_discount_amount * fraction
    promotionDiscountTotal += sale.promotion_discount_amount * fraction
    cardProcessingFeeTotal += includedCardFee
  }

  const byMethod = new Map<string, number>()
  for (const p of payments) {
    const fraction = includedFractionBySale.get(p.sale_id) ?? 1
    byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amount * fraction)
  }

  return {
    saleCount: completed.length,
    voidedCount,
    grossSales,
    discountTotal,
    promotionDiscountTotal,
    cardProcessingFeeTotal,
    serviceRevenue,
    productRevenue,
    keptDownpaymentTotal: keptDownpayments.reduce((sum, d) => sum + d.amount, 0),
    keptDownpaymentCount: keptDownpayments.length,
    byMethod: [...byMethod.entries()].map(([method, total]) => ({ method, total })).sort((a, b) => b.total - a.total),
    services: [...byService.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => b.total - a.total),
  }
}

const EMPTY_CATEGORY_GROUP_REPORT = {
  totalRevenue: 0,
  discountTotal: 0,
  promotionDiscountTotal: 0,
  cardProcessingFeeTotal: 0,
  lineCount: 0,
  jobCount: 0,
  byService: [] as { name: string; count: number; total: number }[],
  byMethod: [] as { method: string; total: number }[],
  rows: [] as {
    saleNumber: string
    date: string
    jobNumber: string
    plateNumber: string
    serviceName: string
    amount: number
    discountAmount: number
  }[],
}

// Scoped to one named service_categories group (see CATEGORY_GROUPS in @/lib/features) -- a
// business-specific line sold alongside regular car wash jobs, so owners want its own full report
// (gross/expenses/net, payment mix, discounts, card fees), not just a line-item total buried
// inside "Services". The business submits "All sales" to their franchise owner and this group
// isn't part of that deal, so the two reports must be a clean, non-overlapping partition -- every
// peso here is excluded from getSalesReport() above (when this group is passed in its
// excludeCategoryNames), and vice versa. A sale that mixes this group's line with an ordinary one
// (rare, but happens) has its sale-level fields -- manual discount, card fee,
// promotion/loyalty/membership discount, and each payment -- apportioned by this sale's share of
// this group's line revenue, the exact mirror of how getSalesReport() apportions the excluded
// share. Per-line discounts need no apportioning; sale_items.discount_amount is already exact.
export async function getCategoryGroupSalesReport(fromDate: string, toDate: string, categoryName: string) {
  const { data: category, error: catError } = await supabase
    .from('service_categories')
    .select('id, name')
    .eq('name', categoryName)
    .limit(1)
    .maybeSingle()
  if (catError) throw catError
  if (!category) {
    return { categoryFound: false as const }
  }

  const { data: categoryServices, error: servicesError } = await supabase
    .from('services')
    .select('id')
    .eq('category_id', category.id)
  if (servicesError) throw servicesError
  const categoryServiceIds = (categoryServices ?? []).map((s) => s.id)

  if (categoryServiceIds.length === 0) {
    return { categoryFound: true as const, categoryName: category.name, ...EMPTY_CATEGORY_GROUP_REPORT }
  }

  const jobServicesAll = await fetchRowsIn(categoryServiceIds, (ids) =>
    supabase.from('job_services').select('id, job_id, service_id').in('service_id', ids).order('id'),
  )
  const groupJobServiceIds = new Set((jobServicesAll ?? []).map((js) => js.id))
  const jobIdByJobServiceId = new Map((jobServicesAll ?? []).map((js) => [js.id, js.job_id]))

  if (groupJobServiceIds.size === 0) {
    return { categoryFound: true as const, categoryName: category.name, ...EMPTY_CATEGORY_GROUP_REPORT }
  }

  const sales = await fetchAllRows(() =>
    supabase.from('sales').select('*').gte('business_date', fromDate).lte('business_date', toDate).eq('status', 'completed').order('id'),
  )
  const saleIds = sales.map((s) => s.id)
  const saleById = new Map(sales.map((s) => [s.id, s]))

  if (saleIds.length === 0) {
    return { categoryFound: true as const, categoryName: category.name, ...EMPTY_CATEGORY_GROUP_REPORT }
  }

  const [items, payments] = await Promise.all([
    fetchRowsIn(saleIds, (ids) => supabase.from('sale_items').select('*').in('sale_id', ids).order('id')),
    fetchRowsIn(saleIds, (ids) => supabase.from('payments').select('*').in('sale_id', ids).order('id')),
  ])

  function isGroupItem(item: (typeof items)[number]) {
    return item.line_type === 'job_service' && !!item.job_service_id && groupJobServiceIds.has(item.job_service_id)
  }

  const itemsBySale = new Map<string, typeof items>()
  for (const item of items) {
    const bucket = itemsBySale.get(item.sale_id) ?? []
    bucket.push(item)
    itemsBySale.set(item.sale_id, bucket)
  }

  const byService = new Map<string, { count: number; total: number }>()
  const matched: typeof items = []
  let totalRevenue = 0
  let discountTotal = 0
  let promotionDiscountTotal = 0
  let cardProcessingFeeTotal = 0
  // sale id -> the fraction of that sale's line revenue that IS this group, reused below to
  // apportion each of that sale's payments the same way when building the by-method breakdown.
  const groupFractionBySale = new Map<string, number>()

  for (const sale of sales ?? []) {
    const saleItems = itemsBySale.get(sale.id) ?? []
    const groupItems = saleItems.filter((i) => isGroupItem(i))
    if (groupItems.length === 0) continue

    const saleItemsTotal = saleItems.reduce((sum, i) => sum + i.line_total, 0)
    const groupItemsTotal = groupItems.reduce((sum, i) => sum + i.line_total, 0)
    const fraction = saleItemsTotal > 0 ? groupItemsTotal / saleItemsTotal : 0
    groupFractionBySale.set(sale.id, fraction)

    for (const item of groupItems) {
      matched.push(item)
      const bucket = byService.get(item.description) ?? { count: 0, total: 0 }
      bucket.count += 1
      bucket.total += item.line_total
      byService.set(item.description, bucket)
    }

    const groupCardFee = sale.card_processing_fee * fraction
    const groupSaleLevelDiscount =
      (sale.manual_discount_amount + sale.promotion_discount_amount + sale.loyalty_discount_amount + sale.membership_discount_amount) * fraction

    // Net of the card processing fee, same definition getSalesReport() uses for its own Gross.
    totalRevenue += groupItemsTotal - groupSaleLevelDiscount - groupCardFee
    discountTotal += groupItems.reduce((sum, i) => sum + i.discount_amount, 0) + sale.manual_discount_amount * fraction
    promotionDiscountTotal += sale.promotion_discount_amount * fraction
    cardProcessingFeeTotal += groupCardFee
  }

  if (matched.length === 0) {
    return { categoryFound: true as const, categoryName: category.name, ...EMPTY_CATEGORY_GROUP_REPORT }
  }

  const byMethod = new Map<string, number>()
  for (const p of payments) {
    const fraction = groupFractionBySale.get(p.sale_id)
    if (!fraction) continue
    byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amount * fraction)
  }

  const jobIds = [...new Set(matched.map((i) => jobIdByJobServiceId.get(i.job_service_id!)).filter((id): id is string => !!id))]

  const jobs = await fetchRowsIn(jobIds, (ids) => supabase.from('jobs').select('id, job_number, vehicle_id').in('id', ids).order('id'))
  const jobById = new Map(jobs.map((j) => [j.id, j]))
  const vehicleIds = [...new Set(jobs.map((j) => j.vehicle_id).filter((id): id is string => !!id))]
  const vehicles = await fetchRowsIn(vehicleIds, (ids) => supabase.from('vehicles').select('id, plate_number').in('id', ids).order('id'))
  const plateByVehicleId = new Map(vehicles.map((v) => [v.id, v.plate_number]))

  const rows = matched.map((item) => {
    const jobId = jobIdByJobServiceId.get(item.job_service_id!) ?? null
    const job = jobId ? jobById.get(jobId) : undefined
    const sale = saleById.get(item.sale_id)
    return {
      saleNumber: sale?.sale_number ?? '—',
      date: sale?.created_at ?? item.created_at,
      jobNumber: job?.job_number ?? '—',
      plateNumber: job?.vehicle_id ? (plateByVehicleId.get(job.vehicle_id) ?? '—') : '—',
      serviceName: item.description,
      amount: item.line_total,
      discountAmount: item.discount_amount,
    }
  })
  rows.sort((a, b) => b.date.localeCompare(a.date))

  return {
    categoryFound: true as const,
    categoryName: category.name,
    totalRevenue,
    discountTotal,
    promotionDiscountTotal,
    cardProcessingFeeTotal,
    lineCount: matched.length,
    jobCount: jobIds.length,
    byService: [...byService.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.total - a.total),
    byMethod: [...byMethod.entries()].map(([method, total]) => ({ method, total })).sort((a, b) => b.total - a.total),
    rows,
  }
}

export async function getExpensesByCategory(fromIso: string, toIso: string) {
  const data = await fetchAllRows(() =>
    supabase.from('expenses').select('id, category_id, amount, is_voided').gte('expense_date', fromIso).lte('expense_date', toIso).order('id'),
  )

  const active = data.filter((e) => !e.is_voided)
  const byCategory = new Map<string, number>()
  for (const e of active) {
    byCategory.set(e.category_id, (byCategory.get(e.category_id) ?? 0) + e.amount)
  }

  const { data: categories, error: catError } = await supabase.from('expense_categories').select('id, name')
  if (catError) throw catError
  const nameById = new Map((categories ?? []).map((c) => [c.id, c.name]))

  return {
    total: active.reduce((sum, e) => sum + e.amount, 0),
    byCategory: [...byCategory.entries()]
      .map(([categoryId, total]) => ({ name: nameById.get(categoryId) ?? 'Unknown', total }))
      .sort((a, b) => b.total - a.total),
  }
}

// Advances ISSUED in the period (money that left the register), not repayments -- matches how
// Expenses is framed ("what went out"), and repayments are already tracked per-payroll-period on
// the Payroll page rather than by calendar date.
export async function getCashAdvancesSummary(fromDate: string, toDate: string) {
  const { data, error } = await supabase
    .from('cash_advances')
    .select('employee_id, amount, advance_date')
    .gte('advance_date', fromDate)
    .lte('advance_date', toDate)
  if (error) throw error

  const byEmployee = new Map<string, number>()
  for (const a of data ?? []) {
    byEmployee.set(a.employee_id, (byEmployee.get(a.employee_id) ?? 0) + a.amount)
  }

  const employeeIds = [...byEmployee.keys()]
  const { data: employees, error: empError } = employeeIds.length
    ? await supabase.from('employees').select('id, full_name').in('id', employeeIds)
    : { data: [], error: null }
  if (empError) throw empError
  const nameById = new Map((employees ?? []).map((e) => [e.id, e.full_name]))

  return {
    total: (data ?? []).reduce((sum, a) => sum + a.amount, 0),
    byEmployee: [...byEmployee.entries()]
      .map(([employeeId, total]) => ({ name: nameById.get(employeeId) ?? 'Unknown', total }))
      .sort((a, b) => b.total - a.total),
  }
}

// Sales/expenses/net/completed-jobs are for the selected range (same from/to the caller's date
// filter produces); active jobs, low stock, and pending commission are current snapshots of live
// state, not period totals, so a date range wouldn't mean anything for them -- always "right now"
// regardless of what range is selected.
export async function getDashboardSummary(fromStr: string = localDateString(), toStr: string = localDateString()) {
  const fromIso = new Date(`${fromStr}T00:00:00`).toISOString()
  const toIso = new Date(`${toStr}T23:59:59`).toISOString()

  const [salesRows, expenseRows, activeJobsRes, completedRes, lowStockRes, commissionRes] = await Promise.all([
    fetchAllRows(() =>
      supabase.from('sales').select('id, total, status, card_processing_fee').gte('business_date', fromStr).lte('business_date', toStr).order('id'),
    ),
    fetchAllRows(() =>
      supabase.from('expenses').select('id, amount, is_voided').gte('expense_date', fromStr).lte('expense_date', toStr).order('id'),
    ),
    supabase.from('jobs').select('status').not('status', 'in', '(completed,cancelled)'),
    supabase
      .from('jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .gte('completed_at', fromIso)
      .lte('completed_at', toIso),
    supabase.from('inventory_stock_levels').select('id').eq('is_low_stock', true).eq('is_active', true),
    supabase.from('commission_ledger').select('commission_amount').eq('status', 'earned'),
  ])
  for (const r of [activeJobsRes, completedRes, lowStockRes, commissionRes]) {
    if (r.error) throw r.error
  }

  const completedSales = salesRows.filter((s) => s.status === 'completed')
  const cardProcessingFees = completedSales.reduce((sum, s) => sum + s.card_processing_fee, 0)
  // Net of the card processing fee -- the fee is a real cost the business absorbs, so it reduces
  // what counts as sales here too, not just net. Commission is NOT subtracted here separately --
  // once a payroll period is marked paid, mark_payroll_period_paid() records it as a real expense
  // (category: Commission Payouts), so it already flows through `expenses` above. Subtracting it
  // again here would double-count it.
  const sales = completedSales.reduce((sum, s) => sum + s.total, 0) - cardProcessingFees
  const expenses = expenseRows.filter((e) => !e.is_voided).reduce((sum, e) => sum + e.amount, 0)

  const jobStatusCounts: Record<string, number> = {}
  for (const j of activeJobsRes.data ?? []) {
    jobStatusCounts[j.status] = (jobStatusCounts[j.status] ?? 0) + 1
  }

  return {
    sales,
    expenses,
    cardProcessingFees,
    net: sales - expenses,
    activeJobsCount: (activeJobsRes.data ?? []).length,
    jobStatusCounts,
    completedCount: completedRes.count ?? 0,
    lowStockCount: (lowStockRes.data ?? []).length,
    pendingCommission: (commissionRes.data ?? []).reduce((sum, c) => sum + c.commission_amount, 0),
  }
}
