/** A dryer as the server sends it (/api/dryer), for Home and Settings › Household */
export interface DryerState {
  status: 'off' | 'standby' | 'running' | 'paused'
  phase: 'idle' | 'delayed' | 'drying' | 'antiCrease' | 'finished' | null
  program: string | null
  remainingMin: number | null
  totalMin: number | null
  elapsedMin: number | null
  target: 'wardrobe' | 'ironing' | 'extraDry' | null
  dryLevel: 'low' | 'medium' | 'high' | null
  childLock: boolean | null
  doorOpen: boolean | null
  waterboxFull: boolean
  filterDirty: boolean
  errorCode: number
  kwh: number | null
  access: 'none' | 'monitor' | 'control' | 'start'
}
export interface DryerCycle { startedAt: string; endedAt: string; program: string | null; kwh: number | null; kwhEstimated?: boolean; price: number | null; cost: number | null; completed: boolean }
export interface DryerPlan { startAt: string; readyBy: string; minutes: number; avgPrice: number; nowPrice: number | null }
export interface Dryer { id: string; name: string; online: boolean; state: DryerState | null; readAt: string | null; lastCycle: DryerCycle | null; plan?: DryerPlan | null }

export const dryerOn = (t: Dryer) => t.state?.status === 'running' || t.state?.status === 'paused'

/** Worth a progress bar: drying, paused, waiting for a delayed start, or in anti-crease */
export const dryerBusy = (t: Dryer) => dryerOn(t) || t.state?.phase === 'antiCrease' || t.state?.phase === 'delayed'

/** How far the program is, 0-1, as the server's dryerProgress works it out; null when the dryer doesn't say */
export function dryerProgress(s: DryerState): number | null {
  if (s.phase === 'antiCrease' || s.phase === 'finished') return 1
  const left = s.remainingMin
  if (left == null) return null
  const whole = s.elapsedMin != null ? s.elapsedMin + left : s.totalMin
  if (!whole || whole <= 0) return null
  return Math.min(1, Math.max(0, 1 - left / whole))
}

/** What a dryer is doing in one line: "Cotton · 1 h 20 min left", "Done", "Starts at 03:15", the last run */
export function useDryerText() {
  const { m, locale } = useLocale()
  /** 14:05 today, otherwise with the day: "di 14:05" */
  const when = (iso: string, now: Date = new Date()) => {
    const at = new Date(iso)
    if (at.toDateString() === now.toDateString()) return time(at)
    return `${at.toLocaleDateString(locale.value === 'nl' ? 'nl-NL' : 'en-GB', { weekday: 'short' })} ${time(at)}`
  }
  const left = (min: number | null) => {
    const x = m.value.home.dryer
    if (min == null) return ''
    return min >= 60 ? x.hours(Math.floor(min / 60), min % 60) : x.minutes(min)
  }
  const warn = (t: Dryer) => {
    const s = t.state
    const x = m.value.home.dryer
    if (!s) return ''
    if (s.errorCode) return x.error(s.errorCode)
    if (s.waterboxFull) return x.waterbox
    if (s.filterDirty && !dryerOn(t)) return x.filter
    return ''
  }
  const text = (t: Dryer, now: Date = new Date()) => {
    const x = m.value.home.dryer
    const s = t.state
    if (!s) return x.offline
    let out: string
    if (s.phase === 'antiCrease') out = x.antiCrease
    else if (s.phase === 'finished') out = x.finished
    else if (s.phase === 'delayed') out = x.delayed
    else if (s.status === 'paused') out = s.remainingMin == null ? x.dryingNow : x.paused(left(s.remainingMin))
    else if (s.status === 'running') out = s.remainingMin == null ? x.dryingNow : x.drying(x.programs[s.program ?? ''] ?? '', left(s.remainingMin))
    else if (t.plan) out = x.planned(when(t.plan.startAt, now))
    else if (t.lastCycle) {
      const w = when(t.lastCycle.endedAt, now)
      const c = t.lastCycle
      const about = c.kwhEstimated ? '≈ ' : ''
      out = c.kwh == null ? x.lastNoKwh(w) : x.last(about + num(c.kwh, 1), w, c.cost == null ? null : about + eur(c.cost))
    } else out = x.idle
    const w = warn(t)
    return w ? `${w} · ${out}` : out
  }
  return { text, warn, left, when }
}
