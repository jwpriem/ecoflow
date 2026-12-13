import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { integrations, vehicles, type sites } from '../db/schema'
import {
  type ClimateRun,
  type ClimateSettings,
  type Occurrence,
  CLIMATE_MAX_ATTEMPTS,
  climateDue,
  climateSettings,
  durationMin,
  leadMin,
  localClockDate,
  occurrences,
  pruneClimate,
  wantsDefrost,
  wantsHeat,
} from '../lib/climate'
import { forecastLocation } from '../lib/location'
import { climateProblemMessage } from '../lib/notifications'
import { climateCommand, defrostCommand, seatHeatCommand, wheelHeatCommand, zeekrRemoteControl } from '../providers/zeekr'
import { openMeteoCurrent } from '../providers/openMeteo'
import { notify } from './push'
import { withZeekrCar, type VehicleState } from './zeekr'

type Site = typeof sites.$inferSelect
type VehicleRow = typeof vehicles.$inferSelect

/** What the Zeekr integration's meta keeps for climate, per car id */
interface ClimateMeta {
  climate?: Record<string, unknown>
  climateRuns?: Record<string, ClimateRun>
}

/** The car's own outside temperature counts while it is this fresh; otherwise Open-Meteo at the car's position */
const CAR_TEMP_FRESH_MS = 60 * 60_000
const WEATHER_TTL_MS = 10 * 60_000
const weatherCache = new Map<string, { at: number; tempC: number | null }>()
/** Below this battery level, unplugged, the car keeps its range: no climate */
export const MIN_SOC = 0.15

async function zeekrMeta(db: Db, siteId: number): Promise<{ id: number; meta: Record<string, unknown> } | null> {
  const [row] = await db
    .select({ id: integrations.id, meta: integrations.meta })
    .from(integrations)
    .where(and(eq(integrations.siteId, siteId), eq(integrations.provider, 'zeekr')))
  return row ? { id: row.id, meta: (row.meta ?? {}) as Record<string, unknown> } : null
}

/** Writes some of the Zeekr meta, read fresh so a vehicle sync or another change in between is kept */
async function patchMeta(db: Db, siteId: number, patch: (meta: Record<string, unknown> & ClimateMeta) => Record<string, unknown>) {
  const cur = await zeekrMeta(db, siteId)
  if (!cur) throw new Error('Zeekr is not connected')
  await db.update(integrations).set({ meta: patch(cur.meta) }).where(eq(integrations.id, cur.id))
}

export function carClimate(meta: Record<string, unknown> | null | undefined, vehicleId: number): ClimateSettings {
  return climateSettings((meta as ClimateMeta | null | undefined)?.climate?.[vehicleId])
}
export function lastClimateRun(meta: Record<string, unknown> | null | undefined, vehicleId: number): ClimateRun | null {
  return (meta as ClimateMeta | null | undefined)?.climateRuns?.[vehicleId] ?? null
}

/** The car's reported time as a date: Zeekr sends milliseconds, sometimes as a string */
function statusTime(s: Partial<VehicleState>): number | null {
  const raw = s.statusAt
  if (raw == null) return null
  const n = Number(raw)
  const t = Number.isFinite(n) && n > 1e12 ? n : Date.parse(String(raw))
  return Number.isFinite(t) ? t : null
}

/**
 * The outside temperature where the car is: what the car itself reported in the last hour, otherwise the current
 * temperature from Open-Meteo at the car's last position (or at home). Null when neither is known.
 */
export async function outsideTemp(site: Site, state: Partial<VehicleState>, now = new Date(), timeoutMs = 8000): Promise<{ tempC: number | null; source: 'car' | 'weather' | null }> {
  const t = statusTime(state)
  if (state.extTempC != null && t != null && now.getTime() - t < CAR_TEMP_FRESH_MS) return { tempC: state.extTempC, source: 'car' }
  const where = state.lat != null && state.lon != null ? { lat: state.lat, lon: state.lon } : forecastLocation(site.location)
  const key = `${where.lat.toFixed(2)},${where.lon.toFixed(2)}`
  const hit = weatherCache.get(key)
  if (hit && now.getTime() - hit.at < WEATHER_TTL_MS) return { tempC: hit.tempC, source: hit.tempC == null ? null : 'weather' }
  const tempC = (await openMeteoCurrent(where.lat, where.lon, { timeoutMs }).catch(() => null))?.tempC ?? null
  weatherCache.set(key, { at: now.getTime(), tempC })
  return { tempC, source: tempC == null ? null : 'weather' }
}
export const resetClimateWeather = () => weatherCache.clear()

/** What goes on with the airco: defrost, seats and steering wheel only when it is cold */
export function climatePlan(s: ClimateSettings, tempC: number, lead: number, outsideC: number | null, at: Date) {
  const heat = wantsHeat(outsideC, at)
  return {
    tempC,
    duration: durationMin(lead),
    defrost: wantsDefrost(s, outsideC),
    seats: heat ? s.seats : { driver: 0, passenger: 0 },
    wheel: heat && s.wheel,
  }
}

/** Sends the airco first, then the extras; an extra the car refuses never undoes the airco. Returns the extras that failed. */
async function sendClimate(db: Db, site: Site, key: string, vehicleId: number, p: ReturnType<typeof climatePlan>): Promise<string[]> {
  return withZeekrCar(db, site, key, vehicleId, async (creds, sess, row) => {
    await zeekrRemoteControl(creds, sess, row.vin, climateCommand(true, p.tempC, p.duration))
    const extras: Array<[string, Record<string, unknown>]> = []
    if (p.defrost) extras.push(['defrost', defrostCommand(true)])
    if (p.seats.driver) extras.push(['driver seat', seatHeatCommand('driver', p.seats.driver, p.duration)])
    if (p.seats.passenger) extras.push(['passenger seat', seatHeatCommand('passenger', p.seats.passenger, p.duration)])
    if (p.wheel) extras.push(['steering wheel', wheelHeatCommand(true, p.duration)])
    const failed: string[] = []
    for (const [name, cmd] of extras) {
      await zeekrRemoteControl(creds, sess, row.vin, cmd).catch(() => failed.push(name))
    }
    return failed
  })
}

const carName = (row: VehicleRow) => row.model?.trim() || row.name

/** One car's departures: start the climate when one is due. Returns what happened, or null when nothing was due. */
async function runCar(db: Db, site: Site, key: string, row: VehicleRow, s: ClimateSettings, last: ClimateRun | null, now: Date): Promise<ClimateRun | null> {
  // Nothing within the longest lead time: no need to look up the weather
  if (!climateDue({ ...s, lead: 30 }, last, now, site.timezone, null)) return null
  const state = (row.state ?? {}) as Partial<VehicleState>
  const { tempC: outsideC } = await outsideTemp(site, state, now)
  const due = climateDue(s, last, now, site.timezone, outsideC)
  if (!due) return null
  const attempts = last && !last.manual && last.key === due.key ? last.attempts + 1 : 1
  const base = { key: due.key, at: now.toISOString(), attempts, outsideC, leadMin: due.leadMin, tempC: due.tempC }

  // Already on the road, or too little battery off the charger: leave it
  if (state.driving === true) return { ...base, outcome: 'skipped', reason: 'driving' }
  if (state.soc != null && state.soc < MIN_SOC && !state.pluggedIn) {
    await notify(db, site.id, 'car', climateProblemMessage(carName(row), due.time, 'battery'))
    return { ...base, outcome: 'skipped', reason: 'battery' }
  }
  const plan = climatePlan(s, due.tempC, due.leadMin, outsideC, now)
  try {
    const failed = await sendClimate(db, site, key, row.id, plan)
    return { ...base, outcome: 'started', defrost: plan.defrost, ...(failed.length ? { reason: `not started: ${failed.join(', ')}` } : {}) }
  } catch (err) {
    const reason = (err as Error).message.slice(0, 200)
    if (attempts >= CLIMATE_MAX_ATTEMPTS) await notify(db, site.id, 'car', climateProblemMessage(carName(row), due.time, 'failed', reason))
    return { ...base, outcome: 'failed', reason }
  }
}

/** Every minute: start the climate for each car whose departure is due. */
export async function runClimate(db: Db, site: Site, key: string, now = new Date()) {
  const integ = await zeekrMeta(db, site.id)
  if (!integ) return { skipped: 'no zeekr' }
  const cars = Object.entries((integ.meta as ClimateMeta).climate ?? {}).filter(([, raw]) => climateSettings(raw).enabled)
  if (!cars.length) return { skipped: 'off' }
  const rows = await db.select().from(vehicles).where(eq(vehicles.siteId, site.id))
  const runs: Record<string, ClimateRun> = {}
  for (const [id, raw] of cars) {
    const row = rows.find((r) => String(r.id) === id)
    if (!row) continue
    const run = await runCar(db, site, key, row, climateSettings(raw), lastClimateRun(integ.meta, row.id), now)
    if (run) runs[id] = run
  }
  if (!Object.keys(runs).length) return { idle: true }
  await patchMeta(db, site.id, (meta) => ({ ...meta, climateRuns: { ...(meta.climateRuns ?? {}), ...runs } }))
  const failed = Object.values(runs).find((r) => r.outcome === 'failed')
  return failed ? { error: failed.reason, runs } : { runs }
}

/** Change a car's climate settings; one-offs and skips of past dates are dropped */
export async function saveClimate(db: Db, site: Site, vehicleId: number, patch: Record<string, unknown>, now = new Date()): Promise<ClimateSettings> {
  const [row] = await db.select({ id: vehicles.id }).from(vehicles).where(and(eq(vehicles.id, vehicleId), eq(vehicles.siteId, site.id)))
  if (!row) throw new Error('Car not found')
  let saved: ClimateSettings | undefined
  await patchMeta(db, site.id, (meta) => {
    const cur = carClimate(meta, vehicleId)
    saved = pruneClimate(climateSettings({ ...cur, ...patch }), localClockDate(now, site.timezone))
    return { ...meta, climate: { ...(meta.climate ?? {}), [vehicleId]: saved } }
  })
  return saved!
}

/** The next departures for the Cars tab, with when the climate would start at today's temperature */
export function upcoming(s: ClimateSettings, now: Date, timeZone: string, outsideC: number | null, count = 6): Array<Occurrence & { startsInMin: number }> {
  const lead = leadMin(s, outsideC)
  return occurrences(s, now, timeZone, 8)
    .filter((o) => o.inMin > 0)
    .slice(0, count)
    .map((o) => ({ ...o, startsInMin: o.inMin - lead }))
}

/**
 * Start or stop the climate by hand. Start: the default temperature for a quarter of an hour (longer when cold), with
 * defrost, seats and steering wheel as set and when it is cold. Stop: the airco and every extra off.
 */
export async function climateNow(db: Db, site: Site, key: string, vehicleId: number, on: boolean, now = new Date()): Promise<ClimateRun> {
  const integ = await zeekrMeta(db, site.id)
  if (!integ) throw new Error('Zeekr is not connected')
  const s = carClimate(integ.meta, vehicleId)
  const [row] = await db.select().from(vehicles).where(and(eq(vehicles.id, vehicleId), eq(vehicles.siteId, site.id)))
  if (!row) throw new Error('Car not found')
  let run: ClimateRun
  if (on) {
    const { tempC: outsideC } = await outsideTemp(site, (row.state ?? {}) as Partial<VehicleState>, now)
    const plan = climatePlan(s, s.tempC, Math.max(15, leadMin({ lead: 'auto' }, outsideC)), outsideC, now)
    const failed = await sendClimate(db, site, key, vehicleId, plan)
    run = { key: 'now', at: now.toISOString(), outcome: 'started', attempts: 1, manual: true, outsideC, tempC: plan.tempC, defrost: plan.defrost, ...(failed.length ? { reason: `not started: ${failed.join(', ')}` } : {}) }
  } else {
    await withZeekrCar(db, site, key, vehicleId, async (creds, sess, car) => {
      await zeekrRemoteControl(creds, sess, car.vin, climateCommand(false))
      // The extras stop with their own time; switch off the ones that may be on, quietly
      const extras = [defrostCommand(false), ...(s.seats.driver ? [seatHeatCommand('driver', 0, 0)] : []), ...(s.seats.passenger ? [seatHeatCommand('passenger', 0, 0)] : []), ...(s.wheel ? [wheelHeatCommand(false)] : [])]
      for (const cmd of extras) await zeekrRemoteControl(creds, sess, car.vin, cmd).catch(() => undefined)
    })
    run = { key: 'now', at: now.toISOString(), outcome: 'skipped', attempts: 1, manual: true, reason: 'stopped' }
  }
  // Kept apart from the departures' runs: a start by hand never stands in for a departure's own
  await patchMeta(db, site.id, (meta) => ({ ...meta, climateManual: { ...((meta.climateManual as Record<string, ClimateRun>) ?? {}), [vehicleId]: run } }))
  return run
}

/** Per car: its settings, the next departures and the last runs, for /api/vehicles */
export async function climateOverview(db: Db, site: Site, rows: VehicleRow[], now = new Date()) {
  const integ = await zeekrMeta(db, site.id)
  const out: Record<number, unknown> = {}
  for (const row of rows) {
    const s = carClimate(integ?.meta, row.id)
    const state = (row.state ?? {}) as Partial<VehicleState>
    const outside = s.enabled ? await outsideTemp(site, state, now, 2000) : { tempC: null, source: null }
    out[row.id] = {
      settings: s,
      outsideC: outside.tempC,
      outsideSource: outside.source,
      leadMin: leadMin(s, outside.tempC),
      next: s.enabled ? upcoming(s, now, site.timezone, outside.tempC) : [],
      last: lastClimateRun(integ?.meta, row.id),
      manual: ((integ?.meta?.climateManual as Record<string, ClimateRun> | undefined) ?? {})[row.id] ?? null,
      on: state.climateOn ?? null,
    }
  }
  return out
}
