import { and, desc, eq } from 'drizzle-orm'
import { createError } from 'h3'
import type { Db } from '../db/client'
import { dryerCycles, type sites } from '../db/schema'
import { DRYER_TYPES, type DryerMemory, type DryerState, dryerStep, parseDryer } from '../lib/dryer'
import { dryerDoneMessage, dryerWaterboxMessage } from '../lib/notifications'
import {
  connectLifeAppliances,
  type ConnectLifeCredentials,
  ConnectLifeError,
  connectLifeLogin,
  connectLifeRefresh,
  type ConnectLifeSession,
} from '../providers/connectlife'
import { ProviderUnavailableError } from '../providers/http'
import { getIntegration, markIntegration, updateIntegration } from './integrations'
import { notify } from './push'

type Site = typeof sites.$inferSelect
type Integration = NonNullable<Awaited<ReturnType<typeof getIntegration<ConnectLifeCredentials>>>>

export interface DryerCycleOut {
  startedAt: string
  endedAt: string
  program: string | null
  kwh: number | null
  completed: boolean
}

/** One dryer as the app shows it */
export interface Dryer {
  id: string
  name: string
  online: boolean
  state: DryerState | null
  readAt: string | null
  /** The last run that was booked */
  lastCycle: DryerCycleOut | null
}

/** Tokens per site, kept in memory: a new login on every read would only invite ConnectLife to block the account */
const sessions = new Map<number, ConnectLifeSession>()
/** The last read per site, so Home and the job don't both ask the cloud within the same half minute */
const cache = new Map<number, { at: number; dryers: Dryer[] }>()
const CACHE_MS = 30_000
/** After a refused sign-in the job waits this long: logging in every minute with a wrong password gets an account locked */
const AUTH_PAUSE_MS = 15 * 60_000
const authFailedAt = new Map<number, number>()

export function stopDryer(siteId: number) {
  sessions.delete(siteId)
  cache.delete(siteId)
  authFailedAt.delete(siteId)
}

async function load(db: Db, site: Site, key: string): Promise<Integration> {
  const integ = await getIntegration<ConnectLifeCredentials>(db, site.id, 'connectlife', key)
  if (!integ) throw createError({ statusCode: 400, statusMessage: 'Connect ConnectLife in Settings first' })
  return integ
}

/** A valid access token: the kept one, a refreshed one, or a new login */
async function session(integ: Integration, siteId: number, fresh: boolean): Promise<ConnectLifeSession> {
  let s = fresh ? undefined : sessions.get(siteId)
  if (s && s.expiresAt <= Date.now()) {
    s = await connectLifeRefresh(s).catch(() => undefined)
    if (s) sessions.set(siteId, s)
  }
  if (!s) sessions.set(siteId, (s = await connectLifeLogin(integ.creds)))
  return s
}

/** Run calls with the site's tokens; sign in again once when ConnectLife no longer takes them */
async function withSession<T>(db: Db, integ: Integration, siteId: number, fn: (s: ConnectLifeSession) => Promise<T>): Promise<T> {
  try {
    const out = await fn(await session(integ, siteId, false)).catch(async (err) => {
      if (err instanceof ConnectLifeError && err.kind === 'session') return fn(await session(integ, siteId, true))
      throw err
    })
    if (integ.row.status !== 'ok') await markIntegration(db, integ.row.id)
    return out
  } catch (err) {
    if (err instanceof ConnectLifeError && err.kind !== 'other') {
      sessions.delete(siteId)
      await markIntegration(db, integ.row.id, err.message)
    }
    throw err
  }
}

const cycleOut = (r: typeof dryerCycles.$inferSelect): DryerCycleOut => ({
  startedAt: r.startedAt.toISOString(),
  endedAt: r.endedAt.toISOString(),
  program: r.program,
  kwh: r.kwh,
  completed: r.completed,
})

/** The runs of the last weeks, newest first */
export async function recentCycles(db: Db, siteId: number, limit = 20): Promise<(DryerCycleOut & { applianceId: string })[]> {
  const rows = await db.select().from(dryerCycles).where(eq(dryerCycles.siteId, siteId)).orderBy(desc(dryerCycles.endedAt)).limit(limit)
  return rows.map((r) => ({ applianceId: r.applianceId, ...cycleOut(r) }))
}

async function lastCycle(db: Db, siteId: number, applianceId: string): Promise<DryerCycleOut | null> {
  const [r] = await db
    .select()
    .from(dryerCycles)
    .where(and(eq(dryerCycles.siteId, siteId), eq(dryerCycles.applianceId, applianceId), eq(dryerCycles.completed, true)))
    .orderBy(desc(dryerCycles.endedAt))
    .limit(1)
  return r ? cycleOut(r) : null
}

/** Sign in when needed, list the dryers on the account and read each one's status (it comes with the list) */
export async function readDryers(db: Db, site: Site, key: string, opts: { fresh?: boolean; relogin?: boolean } = {}): Promise<Dryer[]> {
  const hit = cache.get(site.id)
  if (hit && !opts.fresh && Date.now() - hit.at < CACHE_MS) return hit.dryers
  const integ = await load(db, site, key)
  if (opts.relogin) sessions.delete(site.id)
  const list = (await withSession(db, integ, site.id, connectLifeAppliances)).filter((a) => DRYER_TYPES.includes(a.typeCode))
  const readAt = new Date().toISOString()
  const dryers: Dryer[] = []
  for (const a of list) {
    dryers.push({ id: a.deviceId, name: a.name, online: a.online, state: a.online ? parseDryer(a.status) : null, readAt, lastCycle: await lastCycle(db, site.id, a.deviceId) })
  }
  cache.set(site.id, { at: Date.now(), dryers })
  const names = list.map((a) => ({ id: a.deviceId, name: a.name, type: a.typeCode, feature: a.featureCode }))
  if (JSON.stringify(integ.meta.dryers ?? null) !== JSON.stringify(names)) await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, dryers: names } }, key)
  return dryers
}

/** Sign in and list the dryers, for saving the connection in Settings */
export async function syncConnectLife(db: Db, site: Site, key: string): Promise<{ error?: string; count: number }> {
  try {
    const dryers = await readDryers(db, site, key, { fresh: true, relogin: true })
    if (!dryers.length) throw new Error('No tumble dryer on this ConnectLife account')
    const integ = await load(db, site, key)
    await markIntegration(db, integ.row.id)
    return { count: dryers.length }
  } catch (err) {
    const error = (err as { statusMessage?: string }).statusMessage ?? (err as Error).message
    const integ = await getIntegration(db, site.id, 'connectlife', key)
    if (integ) await markIntegration(db, integ.row.id, error)
    return { error, count: 0 }
  }
}

/** Errors from ConnectLife as HTTP answers for the app */
export function connectLifeHttpError(err: unknown): never {
  if (err instanceof ConnectLifeError) throw createError({ statusCode: err.kind === 'other' ? 502 : 409, statusMessage: err.message })
  if (err instanceof ProviderUnavailableError) throw createError({ statusCode: 503, statusMessage: err.message })
  throw err
}

/**
 * The 1-minute job: read the dryers, follow each run, book it when it stops drying and send a notification when
 * it is done or the water container is full. What a run has done so far is kept in the connection's meta, so a
 * restart of the server doesn't lose it.
 */
export async function recordDryers(db: Db, site: Site, key: string, now = new Date()): Promise<{ skipped: string } | { dryers: number; booked: number }> {
  if (!(await getIntegration(db, site.id, 'connectlife', key))) return { skipped: 'no ConnectLife' }
  const failed = authFailedAt.get(site.id)
  if (failed && now.getTime() - failed < AUTH_PAUSE_MS) return { skipped: 'sign-in refused, waiting' }
  const dryers = await readDryers(db, site, key, { fresh: true }).catch((err) => {
    if (err instanceof ConnectLifeError && (err.kind === 'auth' || err.kind === 'terms')) authFailedAt.set(site.id, now.getTime())
    throw err
  })
  authFailedAt.delete(site.id)
  const integ = await load(db, site, key)
  const before = (integ.meta.runs ?? {}) as Record<string, DryerMemory>
  const runs: Record<string, DryerMemory> = {}
  let booked = 0
  for (const d of dryers) {
    const { memory, events } = dryerStep(before[d.id], d.state, now)
    runs[d.id] = memory
    for (const e of events) {
      if (e.kind === 'finished') {
        await db.insert(dryerCycles).values({ siteId: site.id, applianceId: d.id, ...e.cycle })
        booked++
        if (e.cycle.completed) await notify(db, site.id, 'appliance', dryerDoneMessage(d, e.cycle))
      } else await notify(db, site.id, 'appliance', dryerWaterboxMessage(d))
    }
  }
  if (JSON.stringify(before) !== JSON.stringify(runs)) await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, runs } }, key)
  if (booked) cache.delete(site.id)
  return { dryers: dryers.length, booked }
}
