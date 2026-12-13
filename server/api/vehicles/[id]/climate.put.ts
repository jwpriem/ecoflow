import { assertExperimental } from '../../../services/experimental'
import { climateOverview, saveClimate } from '../../../services/climate'
import { and, eq } from 'drizzle-orm'
import { vehicles } from '../../../db/schema'

/**
 * Change a car's climate before departure. Body: any of enabled, tempC, lead ('auto' or 5-30), defrost,
 * seats { driver, passenger } (0-3), wheel, departures [{ id, time, days, tempC, label }], once [{ date, time, tempC }],
 * skip ['YYYY-MM-DDTHH:MM']. Entries that don't make sense are left out. Returns the car's climate as /api/vehicles has it.
 */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental)
  const id = Number(getRouterParam(event, 'id'))
  const b = await readBody<Record<string, unknown>>(event)
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw createError({ statusCode: 400, statusMessage: 'Bad body' })
  const keys = ['enabled', 'tempC', 'lead', 'defrost', 'seats', 'wheel', 'departures', 'once', 'skip'] as const
  const patch = Object.fromEntries(keys.filter((k) => k in b).map((k) => [k, b[k]]))
  const db = useDb()
  try {
    await saveClimate(db, site, id, patch)
  } catch (err) {
    const msg = (err as Error).message
    throw createError({ statusCode: msg === 'Car not found' ? 404 : 400, statusMessage: msg.slice(0, 200) })
  }
  const rows = await db.select().from(vehicles).where(and(eq(vehicles.id, id), eq(vehicles.siteId, site.id)))
  return (await climateOverview(db, site, rows))[id]
})
