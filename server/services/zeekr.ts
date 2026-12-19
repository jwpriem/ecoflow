import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { vehicleSamples, vehicles, type sites } from '../db/schema'
import { SOLAR_LOCATION } from '../lib/solarForecast'
import {
  type VehicleReading,
  type ZeekrCredentials,
  type ZeekrSession,
  isChargeLimitPct,
  zeekrLogin,
  zeekrSetChargeLimit,
  zeekrVehicleList,
  zeekrVehicleReading,
} from '../providers/zeekr'
import { abrpTokens, isOnTheMove, justParkedAtHome, pushAbrp } from './abrp'
import { getIntegration, markIntegration, updateIntegration } from './integrations'
import { askDeparture, inPluginGrace, pushPluggedCarToTibber, rediscoverTibberApp, tibberBatteryLevel, tibberPushStep } from './tibberEv'

type Site = typeof sites.$inferSelect

/** What we keep per car in vehicles.state. SoC/targetSoc 0-1, chargePowerW + while charging. */
export interface VehicleState extends VehicleReading {
  atHome: boolean
  ts: string
  /** Set once the battery level was sent to Tibber for the current plug-in at home */
  tibberSyncedAt?: string
  /** Set once the battery level was sent a second time, after Tibber's charging session started */
  tibberResyncedAt?: string
  /** The battery level Tibber last accepted for this car (0-100, as entered in Tibber) */
  tibberPct?: number
  /** When the car was plugged in at home (first read that saw it), for the quiet retries after plug-in */
  pluggedInAt?: string
  /** Last read that saw the car driving or moved: while recent, cars linked to ABRP are read every minute */
  movedAt?: string
  /** The charge limit last set from WattsWise (0-1) and when: the car can report the old one for a few minutes */
  limitSet?: { soc: number; at: string }
}

/** How long a charge limit set from WattsWise wins over a different one the car still reports */
const LIMIT_SETTLE_MS = 15 * 60_000

/** The charge limit to keep: the one just set from WattsWise while the car may still report the old one. */
export function settledTarget(read: number | null, limitSet: VehicleState['limitSet'], now: Date): number | null {
  if (!limitSet) return read
  const fresh = now.getTime() - new Date(limitSet.at).getTime() < LIMIT_SETTLE_MS
  return fresh && (read == null || Math.abs(read - limitSet.soc) > 0.004) ? limitSet.soc : read
}

/** Moving this far between two reads counts as driving, for cars that don't report it */
const MOVED_M = 100

/** A car counts as "at home" within this distance of home. */
const HOME_RADIUS_M = 250

interface HomePoint {
  lat: number
  lon: number
}

const live = new Map<number, VehicleState[]>()
export const liveVehicles = (siteId: number) => live.get(siteId)

// One logged-in session per site, reused until a call shows the token has expired.
const sessions = new Map<number, ZeekrSession>()

/** After a failed login, wait this long before the next one: a refused login every 5 minutes can get the account locked */
const LOGIN_RETRY_MS = 15 * 60_000
const loginFailures = new Map<number, { at: number; error: Error }>()

function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

/**
 * Home is the exact point in the Zeekr integration's meta (`home: { lat, lon }`), kept in the
 * database so the address stays out of the repo. Without it, fall back to the town-level solar location.
 */
function homePoint(meta: Record<string, unknown> | null | undefined): HomePoint {
  const home = meta?.home as Partial<HomePoint> | undefined
  if (typeof home?.lat === 'number' && typeof home?.lon === 'number') return { lat: home.lat, lon: home.lon }
  return SOLAR_LOCATION
}

function isAtHome(reading: VehicleReading, home: HomePoint): boolean {
  if (reading.lat == null || reading.lon == null) return false
  return distanceM(reading.lat, reading.lon, home.lat, home.lon) <= HOME_RADIUS_M
}

async function session(siteId: number, creds: ZeekrCredentials, forceLogin = false): Promise<ZeekrSession> {
  const cached = sessions.get(siteId)
  if (cached && !forceLogin) return cached
  const failed = loginFailures.get(siteId)
  if (failed && Date.now() - failed.at < LOGIN_RETRY_MS) throw failed.error
  try {
    const fresh = await zeekrLogin(creds)
    sessions.set(siteId, fresh)
    loginFailures.delete(siteId)
    return fresh
  } catch (err) {
    sessions.delete(siteId)
    loginFailures.set(siteId, { at: Date.now(), error: err as Error })
    throw err
  }
}

async function credentials(db: Db, site: Site, key: string) {
  const integ = await getIntegration<ZeekrCredentials>(db, site.id, 'zeekr', key)
  return integ
}

/**
 * Test the Zeekr sign-in and make sure every car on the account (including shared cars) is a row.
 * Cars are matched on VIN; the name and capacity set in the app are kept on later syncs.
 */
export async function syncZeekrVehicles(db: Db, site: Site, key: string): Promise<{ error?: string; count: number }> {
  const integ = await credentials(db, site, key)
  if (!integ) return { count: 0 }
  try {
    // Saving the sign-in again always tries straight away, whatever failed before
    const sess = await zeekrLogin(integ.creds)
    sessions.set(site.id, sess)
    loginFailures.delete(site.id)
    const list = await zeekrVehicleList(integ.creds, sess)
    if (!list.length) throw new Error('No cars on this Zeekr account')
    const existing = await db.select().from(vehicles).where(eq(vehicles.siteId, site.id))
    for (const v of list) {
      if (existing.some((e) => e.vin === v.vin)) continue
      await db.insert(vehicles).values({ siteId: site.id, vin: v.vin, name: v.name, model: v.model })
    }
    const meta = {
      ...integ.meta,
      cars: list.map((v) => ({ vin: v.vin, name: v.name, model: v.model })),
      lastSync: new Date().toISOString(),
    }
    await updateIntegration(db, integ.row.id, { meta }, key)
    await markIntegration(db, integ.row.id)
    return { count: list.length }
  } catch (err) {
    const error = (err as Error).message
    await markIntegration(db, integ.row.id, error)
    return { error, count: 0 }
  }
}

function movedAt(reading: VehicleReading, prev: Partial<VehicleState>, now: Date): string | undefined {
  const moved =
    reading.lat != null && reading.lon != null && prev.lat != null && prev.lon != null && distanceM(reading.lat, reading.lon, prev.lat, prev.lon) > MOVED_M
  return reading.driving || (reading.speedKmh ?? 0) > 0 || moved ? now.toISOString() : prev.movedAt
}

/**
 * Read every car, store a sample and update its state, and send the readings on to ABRP. Safe to call when no
 * cars are configured.
 *
 * `live`: the in-between read every minute, for cars linked to ABRP that are on the move and for cars that just
 * parked at home without being plugged in. For a car on the move it makes just the status call, stores no sample
 * and leaves a car that is home or plugged in to the full read. A car that just parked at home gets the full read,
 * so a plug-in is seen within a minute and gets the departure question and the Tibber push straight away.
 */
export async function readZeekrVehicles(db: Db, site: Site, key: string, now = new Date(), opts: { live?: boolean } = {}): Promise<VehicleState[]> {
  const integ = await credentials(db, site, key)
  if (!integ) return []
  let rows = await db.select().from(vehicles).where(eq(vehicles.siteId, site.id))
  const parked = new Set<number>()
  if (opts.live) {
    const tokens = await abrpTokens(db, site.id, key)
    for (const r of rows) if (justParkedAtHome(r.state as Partial<VehicleState>, now)) parked.add(r.id)
    rows = rows.filter((r) => parked.has(r.id) || (tokens?.[r.id] && isOnTheMove(r.state as Partial<VehicleState>, now)))
  }
  if (!rows.length) return []

  const home = homePoint(integ.meta)
  const states: VehicleState[] = []
  let sess: ZeekrSession
  try {
    sess = await session(site.id, integ.creds)
  } catch (err) {
    await markIntegration(db, integ.row.id, (err as Error).message)
    return []
  }

  let failure: string | undefined
  const readings: { row: typeof vehicles.$inferSelect; state: VehicleState }[] = []
  for (const row of rows) {
    try {
      let reading: VehicleReading
      const light = !!opts.live && !parked.has(row.id)
      try {
        reading = await zeekrVehicleReading(integ.creds, sess, row.vin, { light })
      } catch {
        // Token likely expired: log in once more and retry this car
        sess = await session(site.id, integ.creds, true)
        reading = await zeekrVehicleReading(integ.creds, sess, row.vin, { light })
      }
      const prev = (row.state ?? {}) as Partial<VehicleState>
      const state: VehicleState = { ...reading, atHome: isAtHome(reading, home), ts: now.toISOString(), movedAt: movedAt(reading, prev, now) }
      if (prev.limitSet && now.getTime() - new Date(prev.limitSet.at).getTime() < LIMIT_SETTLE_MS) state.limitSet = prev.limitSet
      if (light) {
        // The light read has no charge limit: keep the last one
        state.targetSoc = settledTarget(reading.targetSoc ?? prev.targetSoc ?? null, state.limitSet, now)
        readings.push({ row, state })
        states.push(state)
        if (!state.atHome && !state.pluggedIn) await db.update(vehicles).set({ state: state as unknown as Record<string, unknown> }).where(eq(vehicles.id, row.id))
        continue
      }
      state.targetSoc = settledTarget(state.targetSoc, state.limitSet, now)
      // Just plugged in at home: ask when the car has to leave
      if (state.atHome && state.pluggedIn && prev.ts && !(prev.atHome && prev.pluggedIn)) {
        await askDeparture(db, site, key, row).catch(() => undefined)
      }
      if (state.atHome && state.pluggedIn) {
        state.pluggedInAt = prev.atHome && prev.pluggedIn ? (prev.pluggedInAt ?? now.toISOString()) : now.toISOString()
      }
      // Plugged in at home: tell Tibber which car is on the charger and its level, on plug-in and whenever
      // the car's level drifted from what Tibber has (Tibber does not follow a car entered by hand)
      if (state.atHome && state.pluggedIn && state.soc != null) {
        const pct = tibberBatteryLevel(state.soc, state.targetSoc)
        const step = tibberPushStep(prev, now, { pct, charging: !!state.charging })
        if (step !== 'first') {
          state.tibberSyncedAt = prev.tibberSyncedAt
          state.tibberResyncedAt = prev.tibberResyncedAt
          state.tibberPct = prev.tibberPct
        }
        // Tibber often refuses changes in the first minutes after plug-in: retry quietly then
        const quiet = inPluginGrace(state.pluggedInAt, now)
        if (step === 'first' && (await pushPluggedCarToTibber(db, site, key, row, state.soc, state.targetSoc, quiet))) {
          state.tibberSyncedAt = now.toISOString()
          state.tibberPct = pct
        }
        // The later pushes are a bonus: a failure there never needs a notification
        if ((step === 'again' || step === 'update') && (await pushPluggedCarToTibber(db, site, key, row, state.soc, state.targetSoc, true))) {
          if (step === 'again') state.tibberResyncedAt = now.toISOString()
          state.tibberPct = pct
        }
      }
      states.push(state)
      readings.push({ row, state })
      await db.update(vehicles).set({ state: state as unknown as Record<string, unknown> }).where(eq(vehicles.id, row.id))
      await db.insert(vehicleSamples).values({
        siteId: site.id,
        vehicleId: row.id,
        ts: now,
        soc: reading.soc,
        rangeKm: reading.rangeKm,
        chargePowerW: reading.chargePowerW,
        charging: reading.charging,
        pluggedIn: reading.pluggedIn,
        atHome: state.atHome,
      })
    } catch (err) {
      failure = (err as Error).message
    }
  }

  await pushAbrp(db, site, key, readings, now).catch(() => undefined)
  // A failed in-between read is retried a minute later; the full read keeps the integration's status
  if (opts.live) return states
  await rediscoverTibberApp(db, site, key, rows, now).catch(() => undefined)
  live.set(site.id, states)
  await markIntegration(db, integ.row.id, states.length ? undefined : failure)
  return states
}

/**
 * Set a car's charge limit in the car (pct 50-100, steps of 5) and keep it in its state. When the car is plugged in
 * at home and linked to Tibber, its battery level goes to Tibber again, worked out with the new limit, so Tibber
 * plans only what the car will take. Returns the new state and whether Tibber got the new level.
 */
export async function setZeekrChargeLimit(db: Db, site: Site, key: string, vehicleId: number, pct: number, now = new Date()): Promise<{ state: Partial<VehicleState>; tibber: boolean }> {
  if (!isChargeLimitPct(pct)) throw new Error('Bad charge limit')
  const integ = await credentials(db, site, key)
  if (!integ) throw new Error('Zeekr is not connected')
  const [row] = await db.select().from(vehicles).where(and(eq(vehicles.id, vehicleId), eq(vehicles.siteId, site.id)))
  if (!row) throw new Error('Car not found')

  let sess = await session(site.id, integ.creds)
  try {
    await zeekrSetChargeLimit(integ.creds, sess, row.vin, pct)
  } catch {
    // Token likely expired: log in once more and try again (setting the same limit twice is harmless)
    sess = await session(site.id, integ.creds, true)
    await zeekrSetChargeLimit(integ.creds, sess, row.vin, pct)
  }

  const soc = pct / 100
  const prev = (row.state ?? {}) as Partial<VehicleState>
  const state: Partial<VehicleState> = { ...prev, targetSoc: soc, limitSet: { soc, at: now.toISOString() } }
  await db.update(vehicles).set({ state: state as unknown as Record<string, unknown> }).where(eq(vehicles.id, row.id))

  let tibber = false
  if (state.atHome && state.pluggedIn && state.soc != null) {
    tibber = await pushPluggedCarToTibber(db, site, key, row, state.soc, soc, true).catch(() => false)
    if (tibber) {
      state.tibberPct = tibberBatteryLevel(state.soc, soc)
      await db.update(vehicles).set({ state: state as unknown as Record<string, unknown> }).where(eq(vehicles.id, row.id))
    }
  }
  return { state, tibber }
}

/**
 * Run commands for one car with a signed-in Zeekr session. When the first try fails, it signs in once more and runs
 * `send` again (the token likely expired); `send` must be safe to repeat.
 */
export async function withZeekrCar<T>(
  db: Db,
  site: Site,
  key: string,
  vehicleId: number,
  send: (creds: ZeekrCredentials, sess: ZeekrSession, row: typeof vehicles.$inferSelect) => Promise<T>,
): Promise<T> {
  const integ = await credentials(db, site, key)
  if (!integ) throw new Error('Zeekr is not connected')
  const [row] = await db.select().from(vehicles).where(and(eq(vehicles.id, vehicleId), eq(vehicles.siteId, site.id)))
  if (!row) throw new Error('Car not found')
  const sess = await session(site.id, integ.creds)
  try {
    return await send(integ.creds, sess, row)
  } catch {
    return send(integ.creds, await session(site.id, integ.creds, true), row)
  }
}

export function stopZeekr(siteId: number) {
  sessions.delete(siteId)
  loginFailures.delete(siteId)
  live.delete(siteId)
}
