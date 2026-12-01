import { db } from '@/lib/db/dexie'
import { supabase } from '@/lib/supabase/client'
import { fetchAllRows } from '@/lib/supabase/batch'

// Refreshes the local read-cache from Supabase. Called once the tenant is known (after login) and
// again on reconnect, so the POS can build tickets/jobs offline against whatever was last synced.
// Pulling all vehicles/customers wholesale is fine at this shop's scale; if that ever becomes slow,
// this is the place to switch to an incremental/paginated sync.
export async function refreshCatalogCache() {
  // Every table is paged: PostgREST silently caps a response at 1000 rows, and once a tenant
  // passed 1000 vehicles the newest ones never reached this cache -- plate search on Register then
  // missed returning customers and "Add vehicle" hit the unique-plate constraint.
  const settle = async <T,>(p: Promise<T[]>) => {
    try {
      return { data: await p }
    } catch (err) {
      console.error('Catalog cache refresh failed for a table', err)
      return { data: null }
    }
  }
  const [
    vehicleSizes,
    serviceCategories,
    services,
    servicePrices,
    bays,
    vehicleMakes,
    vehicleModels,
    employees,
    vehicles,
    customers,
    inventoryItems,
    locations,
    settings,
  ] = await Promise.all([
    settle(fetchAllRows(() => supabase.from('vehicle_sizes').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('service_categories').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('services').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('service_prices').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('wash_bays').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('vehicle_makes').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('vehicle_models').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('employees').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('vehicles').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('customers').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('inventory_items').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('locations').select('*').order('id'))),
    settle(fetchAllRows(() => supabase.from('settings').select('*').order('tenant_id'))),
  ])

  await db.transaction(
    'rw',
    [
      db.vehicleSizes,
      db.serviceCategories,
      db.services,
      db.servicePrices,
      db.bays,
      db.vehicleMakes,
      db.vehicleModels,
      db.employees,
      db.vehicles,
      db.customers,
      db.inventoryItems,
      db.locations,
      db.settings,
    ],
    async () => {
      if (vehicleSizes.data) await db.vehicleSizes.bulkPut(vehicleSizes.data)
      if (serviceCategories.data) await db.serviceCategories.bulkPut(serviceCategories.data)
      if (services.data) await db.services.bulkPut(services.data)
      if (servicePrices.data) await db.servicePrices.bulkPut(servicePrices.data)
      if (bays.data) await db.bays.bulkPut(bays.data)
      if (vehicleMakes.data) await db.vehicleMakes.bulkPut(vehicleMakes.data)
      if (vehicleModels.data) await db.vehicleModels.bulkPut(vehicleModels.data)
      if (employees.data) await db.employees.bulkPut(employees.data)
      if (vehicles.data) await db.vehicles.bulkPut(vehicles.data)
      if (customers.data) await db.customers.bulkPut(customers.data)
      if (inventoryItems.data) await db.inventoryItems.bulkPut(inventoryItems.data)
      if (locations.data) await db.locations.bulkPut(locations.data)
      if (settings.data) await db.settings.bulkPut(settings.data)
    },
  )
}
