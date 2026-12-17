/**
 * A tumble dryer on ConnectLife (Hisense, Gorenje, ASKO): its status read from the property list, and a drying
 * run followed from one reading to the next. Pure, so it can be tested without the cloud. The property names and
 * values come from the dryer mapping of the ConnectLife integration for Home Assistant (mappings/030.yaml),
 * verified there on the Hisense DH3S802BW3 and used by the DH5S102BW.
 */

/** Device type codes of tumble dryers */
export const DRYER_TYPES = ['004', '030', '032']

export type DryerStatus = 'off' | 'standby' | 'running' | 'paused'
export type DryerPhase = 'idle' | 'delayed' | 'drying' | 'antiCrease' | 'finished'
/** ApplicationPermissions: what the app may do. `start` only when remote start was switched on at the dryer. */
export type DryerAccess = 'none' | 'monitor' | 'control' | 'start'
export type DryerTarget = 'wardrobe' | 'ironing' | 'extraDry'

export interface DryerState {
  status: DryerStatus
  phase: DryerPhase | null
  /** Program key, e.g. cotton; null when unknown */
  program: string | null
  remainingMin: number | null
  /** The selected program's full length */
  totalMin: number | null
  /** How long the program has been running */
  elapsedMin: number | null
  /** Goal: in the wardrobe, ready to iron, extra dry (the app's "Doel") */
  target: DryerTarget | null
  /** Dryness level (the app's "Droogniveau") */
  dryLevel: 'low' | 'medium' | 'high' | null
  childLock: boolean | null
  doorOpen: boolean | null
  waterboxFull: boolean
  filterDirty: boolean
  /** 0 when there is none */
  errorCode: number
  /** The dryer's electricity counter (kWh); see `cycleKwh` */
  kwh: number | null
  access: DryerAccess
}

const STATUS: Record<string, DryerStatus> = { '0': 'off', '1': 'standby', '2': 'running', '3': 'paused' }
const PHASE: Record<string, DryerPhase> = { '0': 'idle', '1': 'delayed', '2': 'drying', '3': 'drying', '4': 'antiCrease', '5': 'finished' }
const TARGET: Record<string, DryerTarget> = { '1': 'wardrobe', '2': 'ironing', '3': 'extraDry' }
const LEVEL: Record<string, 'low' | 'medium' | 'high'> = { '1': 'low', '2': 'medium', '3': 'high' }
const ACCESS: Record<string, DryerAccess> = { '0': 'none', '1': 'monitor', '2': 'control', '3': 'start' }
export const DRYER_PROGRAMS: Record<string, string> = {
  '1': 'auto',
  '2': 'allergyCare',
  '3': 'refresh',
  '4': 'sportswear',
  '5': 'towels',
  '7': 'time',
  '8': 'cotton',
  '9': 'babyCare',
  '10': 'synthetic',
  '11': 'wool',
  '12': 'delicates',
  '13': 'quick30',
  '17': 'shirts',
  '18': 'bedding',
  '19': 'down',
  '28': 'eco',
}

const int = (v: string | undefined): number | null => {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const positive = (n: number | null) => (n != null && n > 0 ? n : null)

/** The dryer's status from its property list (every value a string); null when it has no machine status */
export function parseDryer(p: Record<string, string>): DryerState | null {
  const status = STATUS[p.machine_status ?? '']
  if (!status) return null
  const remaining = int(p.Selected_program_remaining_time_in_minutes) ?? int(p.Remaining_time_of_selected_program)
  // The counter comes in two parts (whole kWh and hundredths) on some dryers, as one value on others
  const whole = int(p.Electricit_consumption_int)
  const kwh = whole != null ? whole + (int(p.Electricit_consumption_decimal) ?? 0) / 100 : int(p.Electricit_consumption)
  const door = p.Door_status
  return {
    status,
    phase: PHASE[p.Current_program_phase ?? ''] ?? null,
    program: DRYER_PROGRAMS[p.Selected_program_ID ?? ''] ?? null,
    remainingMin: remaining != null && remaining >= 0 ? remaining : null,
    totalMin: positive(int(p.Selected_program_total_time_in_minutes) ?? int(p.Selected_program_total_time)),
    elapsedMin: positive(int(p.Selected_program_total_running_time_in_minutes) ?? int(p.Selected_program_total_running_time)),
    target: TARGET[p.dry_time ?? ''] ?? null,
    dryLevel: LEVEL[p.Dry_Level ?? ''] ?? null,
    childLock: p.Child_lock === '1' ? true : p.Child_lock === '0' ? false : null,
    doorOpen: door === '1' ? true : door === '2' ? false : null,
    waterboxFull: p.Waterbox_Full === '1' || p.Waterbox_Full === '2',
    filterDirty: p.Clean_Filter === '1' || p.Clean_Filter === '2',
    errorCode: int(p.error_code) ?? 0,
    kwh,
    access: ACCESS[p.ApplicationPermissions ?? ''] ?? 'monitor',
  }
}

/** Drying right now: running or paused in the middle of a program. A delayed start and anti-crease don't count. */
export function isDrying(s: DryerState): boolean {
  return (s.status === 'running' || s.status === 'paused') && (s.phase === 'drying' || s.phase === null)
}

/** A run in progress, kept between readings */
export interface DryerRun {
  startedAt: string
  program: string | null
  /** The lowest counter reading during the run */
  kwhMin: number | null
  /** The highest counter reading during the run (absent in runs kept before it was added) */
  kwhMax?: number | null
  /** The ConnectLife cloud's kWh for the day when the run started, to take the run's use from it later */
  cloudStart?: CloudMark | null
}

/** The cloud's total for one day (local date) at one moment */
export interface CloudMark {
  date: string
  kwh: number
}

/** A run that just ended, still watched for a while: some dryers update their counter only after the run */
export interface DryerAfter {
  /** The booked run's end, which finds its row again */
  endedAt: string
  kwhMin: number | null
  kwhMax: number | null
  /** What is booked for it so far */
  kwh: number | null
  /** Where the cloud's day total stood when the run started */
  cloudStart?: CloudMark | null
  /** The use the cloud gave for the run, once it did: it wins over the counter */
  cloudKwh?: number | null
  /** When the cloud was last asked */
  cloudAt?: string | null
}

/** What the job keeps per dryer between readings */
export interface DryerMemory {
  run: DryerRun | null
  waterboxFull: boolean
  /** The last run, while its counter may still move (absent in memory kept before it was added) */
  after?: DryerAfter | null
}

export interface DryerCycle {
  startedAt: Date
  endedAt: Date
  program: string | null
  kwh: number | null
  /** The program ran to its end; false when it was stopped halfway */
  completed: boolean
}

export type DryerEvent =
  | { kind: 'finished'; cycle: DryerCycle }
  | { kind: 'waterbox' }
  /** The counter moved after the run was booked: book this instead */
  | { kind: 'energy'; endedAt: Date; kwh: number }

/** A run this long without an end is a reading we missed: it is dropped instead of booked */
export const MAX_RUN_MS = 8 * 3_600_000
/** How long after a run its counter is still watched */
export const AFTER_MS = 3 * 3_600_000

/**
 * The energy of a run. Whether the dryer's counter is per program or runs up over its lifetime differs per
 * model, so the run keeps the lowest and the highest reading: a per-program counter starts from 0, a lifetime
 * counter from where it stood. A per-program counter can already be back at 0 in the reading that ends the run,
 * so the end is the highest of that reading and what the run saw before it. Null when the counter told nothing:
 * a run that dried used energy, so 0 is a counter that did not move, not a free run.
 */
export function cycleKwh(run: DryerRun, end: number | null): number | null {
  const seen = [end, run.kwhMax ?? null].filter((n): n is number => n != null)
  if (!seen.length) return null
  const top = Math.max(...seen)
  const kwh = run.kwhMin != null && run.kwhMin <= top ? top - run.kwhMin : top
  // Rounded to the counter's hundredths; a heat pump dryer uses 1-3 kWh, anything above 10 is a misread
  const out = Math.round(kwh * 100) / 100
  return out > 0 && out <= 10 ? out : null
}

/**
 * One reading against what came before: the memory to keep and what happened. A dryer that stops drying ends its
 * run (finished, also when it goes to anti-crease or is stopped by hand); a water container that just filled up
 * is worth telling. No reading (offline) changes nothing.
 */
export function dryerStep(prev: DryerMemory | undefined, state: DryerState | null, now: Date): { memory: DryerMemory; events: DryerEvent[] } {
  const memory: DryerMemory = { run: prev?.run ?? null, waterboxFull: prev?.waterboxFull ?? false, after: prev?.after ?? null }
  const events: DryerEvent[] = []
  if (!state) return { memory, events }
  if (memory.run && now.getTime() - Date.parse(memory.run.startedAt) > MAX_RUN_MS) memory.run = null
  if (memory.after && now.getTime() - Date.parse(memory.after.endedAt) > AFTER_MS) memory.after = null

  if (isDrying(state)) {
    memory.after = null
    if (!memory.run) memory.run = { startedAt: now.toISOString(), program: state.program, kwhMin: state.kwh, kwhMax: state.kwh }
    else {
      const { kwhMin: min, kwhMax: max = null } = memory.run
      const k = state.kwh
      memory.run = {
        ...memory.run,
        program: memory.run.program ?? state.program,
        kwhMin: k == null ? min : min == null ? k : Math.min(min, k),
        kwhMax: k == null ? max : max == null ? k : Math.max(max, k),
      }
    }
  } else if (memory.run) {
    const run = memory.run
    memory.run = null
    const completed = state.phase === 'antiCrease' || state.phase === 'finished' || state.remainingMin === 0
    const kwh = cycleKwh(run, state.kwh)
    events.push({ kind: 'finished', cycle: { startedAt: new Date(run.startedAt), endedAt: now, program: run.program, kwh, completed } })
    const top = [state.kwh, run.kwhMax ?? null].filter((n): n is number => n != null)
    memory.after = { endedAt: now.toISOString(), kwhMin: run.kwhMin, kwhMax: top.length ? Math.max(...top) : null, kwh, cloudStart: run.cloudStart ?? null }
  } else if (memory.after && state.kwh != null) {
    // The counter may only catch up after the run: what it adds in the next while still belongs to that run
    const after = memory.after
    const kwhMax = after.kwhMax == null ? state.kwh : Math.max(after.kwhMax, state.kwh)
    const kwh = cycleKwh({ startedAt: after.endedAt, program: null, kwhMin: after.kwhMin, kwhMax }, null)
    memory.after = { ...after, kwhMax }
    if (kwh != null && after.cloudKwh == null && (after.kwh == null || kwh > after.kwh)) {
      memory.after.kwh = kwh
      events.push({ kind: 'energy', endedAt: new Date(after.endedAt), kwh })
    }
  }

  if (state.waterboxFull && !memory.waterboxFull) events.push({ kind: 'waterbox' })
  memory.waterboxFull = state.waterboxFull
  return { memory, events }
}

/** The app may start, pause and stop: the dryer gave it control (some models only start with remote start on) */
export const canControl = (s: DryerState) => s.access === 'control' || s.access === 'start'

export type DryerAction = 'start' | 'pause' | 'stop'
/** The Actions property: 1 stop, 2 start or resume, 3 pause */
export const ACTION_VALUE: Record<DryerAction, string> = { stop: '1', start: '2', pause: '3' }

/** Whether the action makes sense in this state; a dryer that rejects it reports an error anyway */
export function actionAllowed(s: DryerState, a: DryerAction): boolean {
  if (!canControl(s)) return false
  if (a === 'start') return s.status === 'standby' || s.status === 'paused'
  if (a === 'pause') return s.status === 'running'
  return s.status === 'running' || s.status === 'paused'
}

/** Without a program length or earlier runs: a heat pump dryer takes about this long on cotton */
export const DEFAULT_RUN_MIN = 180

/**
 * How long a run will take: the time the dryer shows for the selected program, else the median of the last
 * completed runs, else the default. Rounded up to whole minutes.
 */
export function estimateMinutes(state: DryerState | null, pastMinutes: number[]): number {
  const shown = state && state.status === 'standby' ? (state.remainingMin || state.totalMin) : null
  if (shown && shown >= 10 && shown <= 600) return Math.ceil(shown)
  const past = pastMinutes.filter((m) => m >= 10 && m <= 600).sort((a, b) => a - b)
  if (past.length) return Math.ceil(past[Math.floor(past.length / 2)]!)
  return DEFAULT_RUN_MIN
}

export interface StartPlan {
  startAt: Date
  endAt: Date
  /** Average price over the run (€/kWh) */
  avgPrice: number
  /** The same if it started now, for comparison */
  nowPrice: number | null
}

const SLOT = 15 * 60_000

/** The average price of [start, start + minutes), weighed by the minutes in each 15-minute slot; null where a slot has no price */
export function averagePrice(prices: Map<number, number>, start: number, minutes: number): number | null {
  const end = start + minutes * 60_000
  let sum = 0
  for (let t = Math.floor(start / SLOT) * SLOT; t < end; t += SLOT) {
    const p = prices.get(t)
    if (p == null) return null
    sum += p * (Math.min(end, t + SLOT) - Math.max(start, t))
  }
  return sum / (end - start)
}

/**
 * The cheapest moment to start a run of `minutes` so it is done by `readyBy`: now, or the start of any later
 * 15-minute slot. Only windows that have prices for every slot count. Null when nothing fits.
 */
export function cheapestStart(slots: { slotStart: Date; total: number }[], now: Date, readyBy: Date, minutes: number): StartPlan | null {
  const prices = new Map(slots.map((s) => [s.slotStart.getTime(), s.total]))
  const last = readyBy.getTime() - minutes * 60_000
  const nowPrice = averagePrice(prices, now.getTime(), minutes)
  const starts = [now.getTime()]
  for (let t = Math.floor(now.getTime() / SLOT) * SLOT + SLOT; t <= last; t += SLOT) starts.push(t)
  let best: { t: number; p: number } | null = null
  for (const t of starts) {
    if (t > last) continue
    const p = averagePrice(prices, t, minutes)
    // Later only when it is really cheaper: a tenth of a cent isn't worth the wait
    if (p != null && (!best || p < best.p - 0.001)) best = { t, p }
  }
  if (!best) return null
  return { startAt: new Date(best.t), endAt: new Date(best.t + minutes * 60_000), avgPrice: best.p, nowPrice: nowPrice != null && now.getTime() <= last ? nowPrice : null }
}

/** A planned start, kept in the connection's meta per dryer */
export interface DryerPlan {
  startAt: string
  readyBy: string
  minutes: number
  avgPrice: number
  nowPrice: number | null
  setAt: string
}

/**
 * How far the program is, 0-1: what has run against what has run plus what is left, else the time left against
 * the program's length. Null when the dryer doesn't say.
 */
export function dryerProgress(s: Pick<DryerState, 'remainingMin' | 'totalMin' | 'elapsedMin'>): number | null {
  const { remainingMin: left, totalMin: total, elapsedMin: ran } = s
  if (left == null) return null
  const whole = ran != null ? ran + left : total
  if (!whole || whole <= 0) return null
  return Math.min(1, Math.max(0, 1 - left / whole))
}

/**
 * A run's use from the cloud's day totals: what the day of the start went up since the start, plus the day of the
 * end when the run went past midnight. Null when the cloud has no total for those days yet or shows nothing.
 */
export function cloudRunKwh(start: CloudMark, endDate: string, days: Record<string, number>): number | null {
  const first = days[start.date]
  if (first == null) return null
  let kwh = first - start.kwh
  if (endDate !== start.date) {
    const last = days[endDate]
    if (last == null) return null
    kwh += last
  }
  const out = Math.round(kwh * 100) / 100
  return out >= 0.05 && out <= 10 ? out : null
}

export interface SplitRun {
  id: number
  /** Local date of the run's end: a run counts for the day it ended */
  date: string
  minutes: number
  /** A use that is known already (measured by the counter); null to fill in */
  kwh: number | null
}

/**
 * Runs booked without a use, filled in from the cloud's day totals: a day's total minus what is known of its runs,
 * shared over the other runs by their minutes. Exact for a day with one such run, an estimate for more.
 */
export function splitDays(runs: SplitRun[], days: Record<string, number>): { id: number; kwh: number | null; estimated: boolean }[] {
  const out: { id: number; kwh: number | null; estimated: boolean }[] = []
  const byDay = new Map<string, SplitRun[]>()
  for (const r of runs) byDay.set(r.date, [...(byDay.get(r.date) ?? []), r])
  // Some days the cloud total misses most of the runs (16 Dec 2026: 0,88 kWh for four cotton runs). A day whose
  // use per minute is far below the dryer's usual is left open, so the run is estimated from the usual instead.
  const rates: number[] = []
  for (const [date, list] of byDay) {
    const minutes = list.reduce((a, r) => a + Math.max(0, r.minutes), 0)
    if ((days[date] ?? 0) > 0 && minutes > 0) rates.push(days[date]! / minutes)
  }
  rates.sort((a, b) => a - b)
  const usual = rates.length ? rates[Math.floor(rates.length / 2)]! : null
  for (const [date, list] of byDay) {
    const total = days[date]
    const open = list.filter((r) => r.kwh == null && r.minutes > 0)
    if (total == null || !open.length) continue
    const left = total - list.reduce((a, r) => a + (r.kwh ?? 0), 0)
    const minutes = open.reduce((a, r) => a + r.minutes, 0)
    if (left <= 0.05 * open.length || (usual != null && left / minutes < usual / 2)) {
      for (const r of open) out.push({ id: r.id, kwh: null, estimated: false })
      continue
    }
    for (const r of open) {
      const kwh = Math.round(((left * r.minutes) / minutes) * 100) / 100
      if (kwh > 0 && kwh <= 10) out.push({ id: r.id, kwh, estimated: open.length > 1 })
    }
  }
  return out
}
