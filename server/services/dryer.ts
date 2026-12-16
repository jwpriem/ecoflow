import { and, desc, eq, gt, gte, sql } from 'drizzle-orm'
import { createError } from 'h3'
import type { Db } from '../db/client'
import { dryerCycles, type sites } from '../db/schema'
import {
  ACTION_VALUE,
  actionAllowed,
  averagePrice,
  canControl,
  cheapestStart,
  cloudRunKwh,
  DRYER_TYPES,
  type DryerAction,
  type DryerMemory,
  type DryerPlan,
  type DryerState,
  dryerStep,
  estimateMinutes,
  isDrying,
  parseDryer,
  splitDays,
} from '../lib/dryer'
import { dryerDoneMessage, dryerStartedMessage, dryerStartFailedMessage, dryerWaterboxMessage } from '../lib/notifications'
import {
  connectLifeAppliances,
  type ConnectLifeCredentials,
  connectLifeEnergyWeek,
  ConnectLifeError,
  connectLifeLogin,
  connectLifeRefresh,
  connectLifeSet,
  type ConnectLifeSession,
} from '../providers/connectlife'
import { ProviderUnavailableError } from '../providers/http'
import { getIntegration, markIntegration, updateIntegration } from './integrations'
import { notify } from './push'
import { getPrices } from './prices'

type Site = typeof sites.$inferSelect
type Integration = NonNullable<Awaited<ReturnType<typeof getIntegration<ConnectLifeCredentials>>>>

export interface DryerCycleOut {
  startedAt: string
  endedAt: string
  program: string | null
  /** What the dryer's counter gave, or an estimate when it gave nothing (see kwhEstimated) */
  kwh: number | null
  /** kwh is an estimate: the run's minutes at the average power of the runs the counter did measure */
  kwhEstimated: boolean
  /** The average grid price over the run (€/kWh) */
  price: number | null
  /** kWh times that price (€) */
  cost: number | null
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

const cycleOut = (r: typeof dryerCycles.$inferSelect, kwPerMin: number | null): DryerCycleOut => {
  // Runs booked before the counter fix can hold 0: that was the counter not moving, not a free run
  const measured = r.kwh != null && r.kwh > 0 ? r.kwh : null
  const minutes = (r.endedAt.getTime() - r.startedAt.getTime()) / 60_000
  const estimate = measured == null && kwPerMin != null && minutes > 0 ? Math.round(kwPerMin * minutes * 100) / 100 : null
  const kwh = measured ?? estimate
  return {
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt.toISOString(),
    program: r.program,
    kwh,
    kwhEstimated: measured == null ? estimate != null : r.kwhEstimated,
    price: r.price,
    cost: kwh != null && r.price != null ? Math.round(kwh * r.price * 100) / 100 : null,
    completed: r.completed,
  }
}

/** The average grid price over a run; null when a slot in it has no price */
async function runPrice(db: Db, siteId: number, start: Date, end: Date): Promise<number | null> {
  if (end <= start) return null
  const slots = await getPrices(db, siteId, new Date(start.getTime() - 15 * 60_000), end)
  return averagePrice(new Map(slots.map((s) => [s.slotStart.getTime(), s.total])), start.getTime(), (end.getTime() - start.getTime()) / 60_000)
}

/**
 * The dryer's average use per minute over the runs its counter did measure (half a year, completed runs), to
 * estimate the runs it didn't. Null without any measured run: then there is nothing to go on.
 */
async function measuredRate(db: Db, siteId: number, applianceId?: string): Promise<number | null> {
  const [r] = await db
    .select({
      kwh: sql<number | null>`sum(${dryerCycles.kwh})`,
      minutes: sql<number | null>`sum(extract(epoch from ${dryerCycles.endedAt} - ${dryerCycles.startedAt}) / 60)`,
    })
    .from(dryerCycles)
    .where(
      and(
        eq(dryerCycles.siteId, siteId),
        applianceId ? eq(dryerCycles.applianceId, applianceId) : undefined,
        eq(dryerCycles.completed, true),
        eq(dryerCycles.kwhEstimated, false),
        gt(dryerCycles.kwh, 0),
        gte(dryerCycles.endedAt, new Date(Date.now() - 183 * 86_400_000)),
      ),
    )
  const kwh = Number(r?.kwh ?? 0)
  const minutes = Number(r?.minutes ?? 0)
  return kwh > 0 && minutes > 0 ? kwh / minutes : null
}

/** The runs of the last half year (for the statistics on the dryer page), newest first */
export async function recentCycles(db: Db, siteId: number, limit = 500): Promise<(DryerCycleOut & { applianceId: string })[]> {
  const rows = await db
    .select()
    .from(dryerCycles)
    .where(and(eq(dryerCycles.siteId, siteId), gte(dryerCycles.endedAt, new Date(Date.now() - 366 * 86_400_000))))
    .orderBy(desc(dryerCycles.endedAt))
    .limit(limit)
  const rates = new Map<string, number | null>()
  for (const id of new Set(rows.map((r) => r.applianceId))) rates.set(id, await measuredRate(db, siteId, id))
  return rows.map((r) => ({ applianceId: r.applianceId, ...cycleOut(r, rates.get(r.applianceId) ?? null) }))
}

async function lastCycle(db: Db, siteId: number, applianceId: string): Promise<DryerCycleOut | null> {
  const [r] = await db
    .select()
    .from(dryerCycles)
    .where(and(eq(dryerCycles.siteId, siteId), eq(dryerCycles.applianceId, applianceId), eq(dryerCycles.completed, true)))
    .orderBy(desc(dryerCycles.endedAt))
    .limit(1)
  return r ? cycleOut(r, await measuredRate(db, siteId, applianceId)) : null
}

/** The energy values each dryer last sent, to log them when they change: what the counter does differs per model */
const energySeen = new Map<string, string>()
function logEnergy(a: { deviceId: string; name: string; status: Record<string, string> }) {
  const props = Object.fromEntries(Object.entries(a.status).filter(([k]) => /electric|energy|power|consum/i.test(k)))
  const key = JSON.stringify(props)
  if (energySeen.get(a.deviceId) === key) return
  energySeen.set(a.deviceId, key)
  console.info(`[dryer] ${a.name}: energy ${key} (status ${a.status.machine_status ?? '?'}, phase ${a.status.Current_program_phase ?? '?'})`)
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
    logEnergy(a)
    dryers.push({ id: a.deviceId, name: a.name, online: a.online, state: a.online ? parseDryer(a.status) : null, readAt, lastCycle: await lastCycle(db, site.id, a.deviceId) })
  }
  cache.set(site.id, { at: Date.now(), dryers })
  const names = list.map((a) => ({ id: a.deviceId, puid: a.puid, name: a.name, type: a.typeCode, feature: a.featureCode }))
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

type Known = { id: string; puid: string; name: string; type?: string; feature?: string }
const known = (integ: Integration) => (integ.meta.dryers as Known[] | undefined) ?? []
const plansOf = (integ: Integration) => (integ.meta.plans ?? {}) as Record<string, DryerPlan>

/** The planned starts, for the app: per dryer id */
export async function dryerPlans(db: Db, site: Site, key: string): Promise<Record<string, DryerPlan>> {
  const integ = await getIntegration<ConnectLifeCredentials>(db, site.id, 'connectlife', key)
  return integ ? plansOf(integ) : {}
}

async function savePlans(db: Db, integ: Integration, plans: Record<string, DryerPlan>, key: string) {
  await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, plans } }, key)
  integ.meta = { ...integ.meta, plans }
}

/** Start, pause or stop a dryer now. Reads it first: the app may only do what the dryer allows. A start cancels a planned one. */
export async function controlDryer(db: Db, site: Site, key: string, id: string, action: DryerAction): Promise<Dryer> {
  // Read first: that also keeps the dryers' puids in meta up to date
  const dryer = (await readDryers(db, site, key, { fresh: true })).find((d) => d.id === id)
  const integ = await load(db, site, key)
  const meta = known(integ).find((d) => d.id === id)
  if (!dryer || !meta) throw createError({ statusCode: 404, statusMessage: 'Unknown dryer' })
  if (!dryer.state) throw createError({ statusCode: 409, statusMessage: 'The dryer is offline' })
  if (!canControl(dryer.state)) throw createError({ statusCode: 409, statusMessage: 'The dryer only allows monitoring. Switch on remote start at the dryer.' })
  if (!actionAllowed(dryer.state, action)) throw createError({ statusCode: 409, statusMessage: 'The dryer can’t do that right now' })
  await withSession(db, integ, site.id, (s) => connectLifeSet(s, meta.puid, { Actions: ACTION_VALUE[action] }))
  if (action === 'start' && plansOf(integ)[id]) {
    const { [id]: _done, ...rest } = plansOf(integ)
    await savePlans(db, integ, rest, key)
  }
  cache.delete(site.id)
  // The dryer takes a moment to report its new status
  return (await readDryers(db, site, key, { fresh: true })).find((d) => d.id === id) ?? dryer
}

/** How long the last completed runs took, in minutes */
async function pastMinutes(db: Db, siteId: number, applianceId: string, now: Date): Promise<number[]> {
  const rows = await db
    .select({ startedAt: dryerCycles.startedAt, endedAt: dryerCycles.endedAt })
    .from(dryerCycles)
    .where(and(eq(dryerCycles.siteId, siteId), eq(dryerCycles.applianceId, applianceId), eq(dryerCycles.completed, true), gte(dryerCycles.endedAt, new Date(now.getTime() - 60 * 86_400_000))))
    .orderBy(desc(dryerCycles.endedAt))
    .limit(10)
  return rows.map((r) => (r.endedAt.getTime() - r.startedAt.getTime()) / 60_000)
}

/**
 * Plan a start at the cheapest moment so the laundry is dry by `readyBy`. The dryer has to be loaded, a program
 * picked and remote start switched on; the job then starts it. Replaces an earlier plan for the same dryer.
 */
export async function planDryer(db: Db, site: Site, key: string, id: string, readyBy: Date, now = new Date()): Promise<DryerPlan> {
  if (!(readyBy.getTime() > now.getTime()) || readyBy.getTime() - now.getTime() > 48 * 3_600_000) {
    throw createError({ statusCode: 400, statusMessage: 'Pick a time in the next 48 hours' })
  }
  const dryer = (await readDryers(db, site, key, { fresh: true })).find((d) => d.id === id)
  if (!dryer) throw createError({ statusCode: 404, statusMessage: 'Unknown dryer' })
  const integ = await load(db, site, key)
  if (dryer.state && isDrying(dryer.state)) throw createError({ statusCode: 409, statusMessage: 'The dryer is already running' })
  const minutes = estimateMinutes(dryer.state, await pastMinutes(db, site.id, id, now))
  const slots = await getPrices(db, site.id, new Date(now.getTime() - 15 * 60_000), readyBy)
  const best = cheapestStart(slots, now, readyBy, minutes)
  if (!best) {
    throw createError({ statusCode: 400, statusMessage: slots.length ? 'The program doesn’t fit before that time' : 'No prices for that period yet' })
  }
  const plan: DryerPlan = { startAt: best.startAt.toISOString(), readyBy: readyBy.toISOString(), minutes, avgPrice: best.avgPrice, nowPrice: best.nowPrice, setAt: now.toISOString() }
  await savePlans(db, integ, { ...plansOf(integ), [id]: plan }, key)
  return plan
}

export async function cancelDryerPlan(db: Db, site: Site, key: string, id: string): Promise<void> {
  const integ = await load(db, site, key)
  const { [id]: _gone, ...rest } = plansOf(integ)
  await savePlans(db, integ, rest, key)
}

/** A plan that isn't started this long after its time is given up */
const PLAN_GRACE_MS = 30 * 60_000

/** One planned start in the job: start the dryer when it's time, or give up and say why */
async function runPlan(db: Db, site: Site, integ: Integration, d: Dryer, plan: DryerPlan, now: Date): Promise<'keep' | 'drop'> {
  // Started some other way, or past the time it had to be ready: nothing left to do
  if ((d.state && (isDrying(d.state) || d.state.status === 'running')) || now.getTime() > Date.parse(plan.readyBy)) return 'drop'
  if (now.getTime() < Date.parse(plan.startAt)) return 'keep'
  const late = now.getTime() - Date.parse(plan.startAt) > PLAN_GRACE_MS
  const fail = async (reason: 'offline' | 'remote' | 'off' | 'refused') => {
    await notify(db, site.id, 'appliance', dryerStartFailedMessage(d, reason))
    return 'drop' as const
  }
  if (!d.state) return late ? fail('offline') : 'keep'
  if (d.state.status === 'off') return fail('off')
  if (!canControl(d.state)) return fail('remote')
  const puid = known(integ).find((k) => k.id === d.id)?.puid
  if (!puid) return fail('refused')
  try {
    await withSession(db, integ, site.id, (s) => connectLifeSet(s, puid, { Actions: ACTION_VALUE.start }))
  } catch {
    return fail('refused')
  }
  await notify(db, site.id, 'appliance', dryerStartedMessage(d, new Date(now.getTime() + plan.minutes * 60_000), plan.avgPrice, site.timezone))
  return 'drop'
}

/** How often the cloud is asked for a run's use after it ended */
const CLOUD_EVERY_MS = 10 * 60_000
const localDate = (d: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)

/** The cloud's kWh per day for the week holding `date`; null when ConnectLife won't say (logged, never fatal) */
async function cloudWeek(db: Db, integ: Integration, siteId: number, k: Known, date: string): Promise<Record<string, number> | null> {
  if (!k.type || !k.feature) return null
  try {
    const days = await withSession(db, integ, siteId, (s) => connectLifeEnergyWeek(s, { puid: k.puid, type: k.type!, feature: k.feature! }, date))
    console.info(`[dryer] ${k.name}: cloud energy ${JSON.stringify(days)}`)
    return days
  } catch (err) {
    console.warn(`[dryer] ${k.name}: no cloud energy: ${(err as Error).message}`)
    return null
  }
}

/** How often the day shares are done again: ConnectLife fills in a day's total some time after the runs */
const BACKFILL_EVERY_MS = 3_600_000

/**
 * Runs without a measured use get one from the cloud's day totals (a day with more runs is shared over them by
 * their minutes, and marked as estimated). The first time over the last 8 weeks, then every hour over the last
 * two weeks, so a day the cloud was still filling in is shared again once its total is complete.
 */
async function backfillFromCloud(db: Db, site: Site, integ: Integration, key: string, now: Date, pending: Set<number>) {
  const span = integ.meta.cloudBackfilled ? 14 : 56
  const rows = await db
    .select()
    .from(dryerCycles)
    .where(and(eq(dryerCycles.siteId, site.id), gte(dryerCycles.endedAt, new Date(now.getTime() - span * 86_400_000))))
  const weeks = new Map<string, Record<string, number>>()
  for (const k of known(integ)) {
    // A run the cloud is still asked about gets its own use from that soon
    const mine = rows.filter((r) => r.applianceId === k.id && !pending.has(r.endedAt.getTime()))
    if (!mine.some((r) => !(r.kwh != null && r.kwh > 0) || r.kwhEstimated)) continue
    const days: Record<string, number> = {}
    for (const date of new Set(mine.map((r) => localDate(r.endedAt, site.timezone)))) {
      const monday = new Date(`${date}T12:00:00Z`)
      const week = new Date(monday.getTime() - ((monday.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10)
      if (!weeks.has(`${k.id}:${week}`)) weeks.set(`${k.id}:${week}`, (await cloudWeek(db, integ, site.id, k, date)) ?? {})
      Object.assign(days, weeks.get(`${k.id}:${week}`))
    }
    const runs = mine.map((r) => ({
      id: r.id,
      date: localDate(r.endedAt, site.timezone),
      minutes: (r.endedAt.getTime() - r.startedAt.getTime()) / 60_000,
      kwh: r.kwh != null && r.kwh > 0 && !r.kwhEstimated ? r.kwh : null,
    }))
    // Always marked estimated, also a day with one run: that keeps it open to the next share while the cloud is still filling the day in
    for (const f of splitDays(runs, days)) {
      await db.update(dryerCycles).set({ kwh: f.kwh, kwhEstimated: true }).where(eq(dryerCycles.id, f.id))
    }
  }
  await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, cloudBackfilled: now.toISOString() } }, key)
  integ.meta = { ...integ.meta, cloudBackfilled: now.toISOString() }
}

/**
 * The 1-minute job: read the dryers, follow each run, book it when it stops drying and send a notification when
 * it is done or the water container is full. A planned start is sent when its time has come. What a run has done so far is kept in the connection's meta, so a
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
    const k = known(integ).find((x) => x.id === d.id)
    // A run that just started: note where the cloud's day total stands, to take the run's use from it later
    if (k && memory.run && memory.run.startedAt !== before[d.id]?.run?.startedAt) {
      const date = localDate(now, site.timezone)
      const days = await cloudWeek(db, integ, site.id, k, date)
      memory.run.cloudStart = days ? { date, kwh: days[date] ?? 0 } : null
    }
    for (const e of events) {
      if (e.kind === 'finished') {
        const price = await runPrice(db, site.id, e.cycle.startedAt, e.cycle.endedAt)
        await db.insert(dryerCycles).values({ siteId: site.id, applianceId: d.id, ...e.cycle, price })
        booked++
        if (e.cycle.completed) await notify(db, site.id, 'appliance', dryerDoneMessage(d, { ...e.cycle, price }))
      } else if (e.kind === 'energy') {
        await db
          .update(dryerCycles)
          .set({ kwh: e.kwh })
          .where(and(eq(dryerCycles.siteId, site.id), eq(dryerCycles.applianceId, d.id), eq(dryerCycles.endedAt, e.endedAt)))
        booked++
      } else await notify(db, site.id, 'appliance', dryerWaterboxMessage(d))
    }
    // A run that ended: ask the cloud now and then what it used, until it says
    const after = memory.after
    if (k && after?.cloudStart && after.cloudKwh == null && (!after.cloudAt || now.getTime() - Date.parse(after.cloudAt) >= CLOUD_EVERY_MS)) {
      after.cloudAt = now.toISOString()
      const endDate = localDate(new Date(after.endedAt), site.timezone)
      const days = await cloudWeek(db, integ, site.id, k, endDate)
      const kwh = days ? cloudRunKwh(after.cloudStart, endDate, days) : null
      if (kwh != null) {
        after.cloudKwh = kwh
        after.kwh = kwh
        await db
          .update(dryerCycles)
          .set({ kwh, kwhEstimated: false })
          .where(and(eq(dryerCycles.siteId, site.id), eq(dryerCycles.applianceId, d.id), eq(dryerCycles.endedAt, new Date(after.endedAt))))
        booked++
      }
    }
  }
  const last = typeof integ.meta.cloudBackfilled === 'string' ? Date.parse(integ.meta.cloudBackfilled) : 0
  const pending = new Set(Object.values(runs).flatMap((m) => (m.after?.cloudStart && m.after.cloudKwh == null ? [Date.parse(m.after.endedAt)] : [])))
  if (!(now.getTime() - last < BACKFILL_EVERY_MS)) await backfillFromCloud(db, site, integ, key, now, pending).catch((err) => console.warn(`[dryer] backfill: ${(err as Error).message}`))
  const plans = plansOf(integ)
  const left: Record<string, DryerPlan> = {}
  for (const [id, plan] of Object.entries(plans)) {
    const d = dryers.find((x) => x.id === id)
    if (d && (await runPlan(db, site, integ, d, plan, now)) === 'keep') left[id] = plan
  }
  if (JSON.stringify(before) !== JSON.stringify(runs) || JSON.stringify(plans) !== JSON.stringify(left)) {
    await updateIntegration(db, integ.row.id, { meta: { ...integ.meta, runs, plans: left } }, key)
  }
  if (Object.keys(plans).length !== Object.keys(left).length) cache.delete(site.id)
  if (booked) cache.delete(site.id)
  return { dryers: dryers.length, booked }
}
