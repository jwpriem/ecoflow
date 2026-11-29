import type { Db } from '../db/client'
import type { sites } from '../db/schema'
import {
  type IndoorReading,
  needsRefresh,
  type TuyaCredentials,
  TuyaError,
  tuyaLoginResult,
  tuyaQrToken,
  tuyaReadSensor,
  tuyaRefresh,
  tuyaSensors,
} from '../providers/tuya'
import { getIntegration, markIntegration, saveIntegration, updateIntegration } from './integrations'

type Site = typeof sites.$inferSelect
type Integration = NonNullable<Awaited<ReturnType<typeof getIntegration<TuyaCredentials>>>>

export interface Indoor extends IndoorReading {
  at: string
}

/** The sensor reports every few minutes; Home refreshes more often than that, so one read per site is shared */
const CACHE_MS = 2 * 60_000
const cache = new Map<number, { at: number; indoor: Promise<Indoor | null> }>()
/** Home doesn't wait longer than this: a slow read fills the cache for the next refresh */
const WAIT_MS = 1500
/** A QR code is only good for a few minutes */
export const QR_TTL_MS = 5 * 60_000

export function stopTuya(siteId: number) {
  cache.delete(siteId)
}

/** Refresh the token when it is about to expire, and save the new one: Tuya's refresh token works only once */
async function fresh(db: Db, integ: Integration, key: string): Promise<TuyaCredentials> {
  if (!needsRefresh(integ.creds)) return integ.creds
  const creds = await tuyaRefresh(integ.creds)
  await updateIntegration(db, integ.row.id, { creds }, key)
  integ.creds = creds
  return creds
}

/** Step 1 in Settings: save the User Code and get a QR code to scan with the Smart Life app */
export async function startTuyaLogin(db: Db, site: Site, userCode: string, key: string): Promise<{ qrToken?: string; error?: string }> {
  stopTuya(site.id)
  try {
    const qrToken = await tuyaQrToken(userCode)
    await saveIntegration(db, site.id, 'tuya', { userCode }, { authorized: false, qrToken, qrAt: new Date().toISOString() }, key)
    return { qrToken }
  } catch (err) {
    return { error: (err as Error).message }
  }
}

/**
 * Step 2, polled by Settings while the QR code shows: once scanned, keep the token, find the temperature
 * sensors on the account and read the first one.
 */
export async function finishTuyaLogin(db: Db, site: Site, key: string): Promise<{ done: boolean; error?: string; expired?: boolean }> {
  const integ = await getIntegration<TuyaCredentials>(db, site.id, 'tuya', key)
  if (!integ) return { done: false, error: 'Connect Tuya first' }
  if (integ.meta.authorized) return { done: true }
  const qrToken = integ.meta.qrToken as string | undefined
  const qrAt = Date.parse(String(integ.meta.qrAt ?? ''))
  if (!qrToken || !(Date.now() - qrAt < QR_TTL_MS)) return { done: false, expired: true }
  let creds: TuyaCredentials | null
  try {
    creds = await tuyaLoginResult(qrToken, integ.creds.userCode)
  } catch (err) {
    return { done: false, error: (err as Error).message }
  }
  if (!creds) return { done: false }
  const { qrToken: _q, qrAt: _a, ...rest } = integ.meta
  try {
    const sensors = await tuyaSensors(creds)
    const sensor = sensors.find((s) => s.id === rest.deviceId) ?? sensors[0]
    const meta = { ...rest, authorized: true, sensors, deviceId: sensor?.id ?? null, sensor: sensor?.name ?? null }
    await updateIntegration(db, integ.row.id, { creds, meta }, key)
    const error = sensor ? undefined : 'No temperature sensor on this Smart Life account'
    await markIntegration(db, integ.row.id, error)
    stopTuya(site.id)
    return { done: true, error }
  } catch (err) {
    // Signed in, but listing failed: keep the token so a retry from Settings works without scanning again
    await updateIntegration(db, integ.row.id, { creds, meta: { ...rest, authorized: true } }, key)
    await markIntegration(db, integ.row.id, (err as Error).message)
    return { done: true, error: (err as Error).message }
  }
}

/** Read the sensor now and record the outcome on the connection. Throws when Tuya refuses or is down. */
export async function readIndoor(db: Db, site: Site, key: string): Promise<Indoor | null> {
  const integ = await getIntegration<TuyaCredentials>(db, site.id, 'tuya', key)
  if (!integ?.meta.authorized || !integ.meta.deviceId) return null
  try {
    const creds = await fresh(db, integ, key)
    const r = await tuyaReadSensor(creds, String(integ.meta.deviceId))
    if (integ.row.status !== 'ok') await markIntegration(db, integ.row.id)
    if (integ.meta.sensor !== r.name) await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, sensor: r.name } }, key)
    return { ...r, at: new Date().toISOString() }
  } catch (err) {
    if (err instanceof TuyaError) {
      await markIntegration(db, integ.row.id, err.kind === 'auth' ? `${err.message}. Scan the QR code again in Settings.` : err.message)
      // A sign-in Tuya no longer takes needs a new scan
      if (err.kind === 'auth') await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, authorized: false } }, key)
    }
    throw err
  }
}

/** For Home: the cached reading, or null when there is no sensor, Tuya fails or doesn't answer in time */
export async function currentIndoor(db: Db, site: Site, key: string): Promise<Indoor | null> {
  let hit = cache.get(site.id)
  if (!hit || Date.now() - hit.at >= CACHE_MS) {
    const indoor = readIndoor(db, site, key).catch(() => {
      // A failed read is not kept: the next refresh tries again
      cache.delete(site.id)
      return null
    })
    cache.set(site.id, (hit = { at: Date.now(), indoor }))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), WAIT_MS)))
  return Promise.race([hit.indoor, late]).finally(() => clearTimeout(timer))
}

/** Test the stored sign-in from Settings: list the sensors again and read the chosen one */
export async function testTuya(db: Db, site: Site, key: string): Promise<{ error?: string }> {
  stopTuya(site.id)
  const integ = await getIntegration<TuyaCredentials>(db, site.id, 'tuya', key)
  if (!integ?.meta.authorized) return { error: 'Scan the QR code with the Smart Life app first' }
  try {
    const creds = await fresh(db, integ, key)
    const sensors = await tuyaSensors(creds)
    const sensor = sensors.find((s) => s.id === integ.meta.deviceId) ?? sensors[0]
    await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, sensors, deviceId: sensor?.id ?? null, sensor: sensor?.name ?? null } }, key)
    if (!sensor) {
      const error = 'No temperature sensor on this Smart Life account'
      await markIntegration(db, integ.row.id, error)
      return { error }
    }
    await readIndoor(db, site, key)
    return {}
  } catch (err) {
    const error = (err as Error).message
    await markIntegration(db, integ.row.id, error)
    return { error }
  }
}
