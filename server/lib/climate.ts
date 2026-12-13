import { CLIMATE_MAX_C, CLIMATE_MIN_C, isClimateTemp } from '../providers/zeekr'
import { isClockTime, localClock } from './sonos'

/**
 * Climate before departure: per car a list of departures (a time on chosen weekdays), plus one-off departures and
 * departures to skip on a date. WattsWise starts the airco through Zeekr a few minutes before each one, earlier when
 * it is cold. Kept per car in the Zeekr integration's meta (`climate[vehicleId]`). Pure, so it can be tested.
 */

/** A departure that repeats every week on its days (0 Sunday … 6 Saturday) */
export interface ClimateDeparture {
  id: string
  /** Local time, HH:MM */
  time: string
  days: number[]
  /** Cabin temperature for this departure; null uses the car's default */
  tempC: number | null
  /** Optional name such as "Naar kantoor" */
  label: string
}

/** A departure on one date only */
export interface ClimateOnce {
  /** Local date, YYYY-MM-DD */
  date: string
  time: string
  tempC: number | null
}

export interface ClimateSettings {
  enabled: boolean
  /** Default cabin temperature, °C */
  tempC: number
  /** Minutes before departure; 'auto' picks them from the outside temperature */
  lead: 'auto' | number
  /** Also switch on the windscreen defrost when it is freezing or close to it */
  defrost: boolean
  /** Seat heating level 0 (off) to 3, when it is cold */
  seats: { driver: number; passenger: number }
  /** Steering wheel heating, when it is cold */
  wheel: boolean
  departures: ClimateDeparture[]
  once: ClimateOnce[]
  /** Departures skipped on one date, by their key (`YYYY-MM-DDTHH:MM`) */
  skip: string[]
}

export const DEFAULT_CLIMATE: ClimateSettings = { enabled: false, tempC: 21, lead: 'auto', defrost: true, seats: { driver: 0, passenger: 0 }, wheel: false, departures: [], once: [], skip: [] }

export const MAX_DEPARTURES = 20
export const MAX_ONCE = 20
export const LEAD_CHOICES = [5, 10, 15, 20, 25, 30] as const
/** At or below this outside temperature the defrost goes on too */
export const DEFROST_BELOW_C = 3
/** At or below this outside temperature the seat and steering wheel heating go on too */
export const HEAT_BELOW_C = 10
/** Minutes before departure when the outside temperature is unknown */
export const UNKNOWN_LEAD_MIN = 15
/** The longest the airco runs per start; the Zeekr app offers up to half an hour */
export const MAX_DURATION_MIN = 30
/** A failed start is tried again on the next ticks, up to this many times per departure */
export const CLIMATE_MAX_ATTEMPTS = 3

const isDate = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
const isDays = (d: unknown): d is number[] => Array.isArray(d) && d.every((n) => Number.isInteger(n) && n >= 0 && n <= 6)
const tempOrNull = (t: unknown): number | null => (isClimateTemp(t) ? t : null)
export const departureKey = (date: string, time: string) => `${date}T${time}`

/** The settings as stored, made safe: anything unknown or out of range falls back to the default. Bad entries are left out. */
export function climateSettings(raw: unknown): ClimateSettings {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof ClimateSettings, unknown>>
  const departures: ClimateDeparture[] = []
  for (const x of Array.isArray(d.departures) ? d.departures : []) {
    if (!x || typeof x !== 'object' || !isClockTime(x.time) || !isDays(x.days)) continue
    const id = typeof x.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x.id) ? x.id : `d${departures.length + 1}`
    if (departures.some((o) => o.id === id)) continue
    departures.push({
      id,
      time: x.time,
      days: [...new Set(x.days as number[])].sort(),
      tempC: tempOrNull(x.tempC),
      label: typeof x.label === 'string' ? x.label.trim().slice(0, 40) : '',
    })
    if (departures.length >= MAX_DEPARTURES) break
  }
  departures.sort((a, b) => a.time.localeCompare(b.time))
  const once: ClimateOnce[] = []
  for (const x of Array.isArray(d.once) ? d.once : []) {
    if (!x || typeof x !== 'object' || !isDate(x.date) || !isClockTime(x.time)) continue
    if (once.some((o) => o.date === x.date && o.time === x.time)) continue
    once.push({ date: x.date, time: x.time, tempC: tempOrNull(x.tempC) })
    if (once.length >= MAX_ONCE) break
  }
  once.sort((a, b) => departureKey(a.date, a.time).localeCompare(departureKey(b.date, b.time)))
  const skip = [...new Set((Array.isArray(d.skip) ? d.skip : []).filter((k): k is string => typeof k === 'string' && /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(k)))].slice(0, 60)
  const seatsRaw = (d.seats && typeof d.seats === 'object' ? d.seats : {}) as Record<string, unknown>
  const level = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 3 ? (v as number) : 0)
  const lead = d.lead === 'auto' || (typeof d.lead === 'number' && (LEAD_CHOICES as readonly number[]).includes(d.lead)) ? d.lead : DEFAULT_CLIMATE.lead
  return {
    enabled: d.enabled === true,
    tempC: isClimateTemp(d.tempC) ? d.tempC : DEFAULT_CLIMATE.tempC,
    lead,
    defrost: typeof d.defrost === 'boolean' ? d.defrost : DEFAULT_CLIMATE.defrost,
    seats: { driver: level(seatsRaw.driver), passenger: level(seatsRaw.passenger) },
    wheel: d.wheel === true,
    departures,
    once,
    skip,
  }
}

/** The household's date, YYYY-MM-DD */
export const localClockDate = (at: Date, timeZone: string) => localClock(at, timeZone).date

/** Leaves out one-off departures and skips of dates before `today` (the household's date) */
export function pruneClimate(s: ClimateSettings, today: string): ClimateSettings {
  return { ...s, once: s.once.filter((o) => o.date >= today), skip: s.skip.filter((k) => k.slice(0, 10) >= today) }
}

/**
 * How many minutes before departure to start, from the outside temperature: a frozen car needs longer to get warm
 * and clear, a mild one only a few minutes, a hot one a little longer to cool.
 */
export function autoLeadMin(outsideC: number | null | undefined): number {
  if (outsideC == null || !Number.isFinite(outsideC)) return UNKNOWN_LEAD_MIN
  if (outsideC <= -5) return 25
  if (outsideC <= 0) return 20
  if (outsideC <= 5) return 15
  if (outsideC < 25) return 10
  return 15
}

export const leadMin = (s: Pick<ClimateSettings, 'lead'>, outsideC: number | null | undefined) => (s.lead === 'auto' ? autoLeadMin(outsideC) : s.lead)

/** How long the airco runs: until a little after departure, in whole steps of 5, at most half an hour */
export const durationMin = (lead: number) => Math.min(MAX_DURATION_MIN, Math.ceil((lead + 10) / 5) * 5)

export const wantsDefrost = (s: Pick<ClimateSettings, 'defrost'>, outsideC: number | null | undefined) =>
  s.defrost && outsideC != null && Number.isFinite(outsideC) && outsideC <= DEFROST_BELOW_C

/** Seat and steering wheel heating only when it is cold; unknown counts as cold in winter months only (Oct-Apr) */
export function wantsHeat(outsideC: number | null | undefined, at: Date): boolean {
  if (outsideC != null && Number.isFinite(outsideC)) return outsideC <= HEAT_BELOW_C
  const month = at.getUTCMonth()
  return month >= 9 || month <= 3
}

/** One departure on one date */
export interface Occurrence {
  key: string
  date: string
  time: string
  weekday: number
  tempC: number
  label: string
  /** The weekly departure it comes from; null for a one-off */
  departureId: string | null
  skipped: boolean
  /** Minutes from now until departure (negative: already past) */
  inMin: number
}

/** The date `n` days after a YYYY-MM-DD date, and its weekday */
function addDays(date: string, n: number): { date: string; weekday: number } {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return { date: d.toISOString().slice(0, 10), weekday: d.getUTCDay() }
}

const minutesOf = (time: string) => {
  const [h, m] = time.split(':').map(Number) as [number, number]
  return h * 60 + m
}

/**
 * The departures from today on for `days` days, in order, skipped ones included (marked). Times are the household's
 * local clock; minutes until each are counted on that clock.
 */
export function occurrences(s: ClimateSettings, at: Date, timeZone: string, days = 8): Occurrence[] {
  const now = localClock(at, timeZone)
  const out = new Map<string, Occurrence>()
  for (let n = 0; n < days; n++) {
    const { date, weekday } = n === 0 ? { date: now.date, weekday: now.weekday } : addDays(now.date, n)
    const inMin = (t: string) => n * 1440 + minutesOf(t) - now.minutes
    for (const d of s.departures) {
      if (!d.days.includes(weekday)) continue
      const key = departureKey(date, d.time)
      out.set(key, { key, date, time: d.time, weekday, tempC: d.tempC ?? s.tempC, label: d.label, departureId: d.id, skipped: s.skip.includes(key), inMin: inMin(d.time) })
    }
    for (const o of s.once) {
      if (o.date !== date) continue
      const key = departureKey(date, o.time)
      // A one-off at the same time as a weekly departure is the same trip: its own temperature wins
      const prev = out.get(key)
      out.set(key, { key, date, time: o.time, weekday, tempC: o.tempC ?? prev?.tempC ?? s.tempC, label: prev?.label ?? '', departureId: prev?.departureId ?? null, skipped: s.skip.includes(key), inMin: inMin(o.time) })
    }
  }
  return [...out.values()].sort((a, b) => a.inMin - b.inMin)
}

/** The last start (or attempt) per car, so each departure starts once */
export interface ClimateRun {
  key: string
  at: string
  outcome: 'started' | 'failed' | 'skipped'
  attempts: number
  /** Why it failed or was skipped */
  reason?: string
  outsideC?: number | null
  leadMin?: number
  tempC?: number
  defrost?: boolean
  /** Started by hand from the Cars tab rather than for a departure */
  manual?: boolean
}

/**
 * The departure to start the climate for now, if any: the first one not skipped whose start time (departure minus the
 * lead for this outside temperature) has come and that hasn't left yet, unless it already started or failed too often.
 */
export function climateDue(s: ClimateSettings, last: ClimateRun | null | undefined, at: Date, timeZone: string, outsideC: number | null | undefined): (Occurrence & { leadMin: number }) | null {
  if (!s.enabled) return null
  const lead = leadMin(s, outsideC)
  for (const o of occurrences(s, at, timeZone, 2)) {
    if (o.skipped || o.inMin <= 0 || o.inMin > lead) continue
    const done = last && !last.manual && last.key === o.key ? last : null
    if (done && (done.outcome !== 'failed' || done.attempts >= CLIMATE_MAX_ATTEMPTS)) continue
    return { ...o, leadMin: lead }
  }
  return null
}

export { CLIMATE_MAX_C, CLIMATE_MIN_C }
