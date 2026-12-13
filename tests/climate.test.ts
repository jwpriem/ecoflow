import { afterEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { autoLeadMin, climateDue, climateSettings, durationMin, occurrences, pruneClimate, wantsDefrost, wantsHeat, type ClimateSettings } from '../server/lib/climate'
import { climateCommand, defrostCommand, isClimateTemp, seatHeatCommand, wheelHeatCommand } from '../server/providers/zeekr'
import { integrations, vehicles } from '../server/db/schema'
import { createAccount } from '../server/services/setup'
import { saveIntegration } from '../server/services/integrations'
import { freshDb } from './support/pglite'

const notify = vi.fn(async () => ({ sent: 1, failed: 0 }))
vi.mock('../server/services/push', () => ({ notify: (...a: unknown[]) => notify(...(a as [])) }))
const sent: Array<Record<string, any>> = []
let refuse: ((cmd: Record<string, any>) => boolean) | null = null
vi.mock('../server/providers/zeekr', async (orig) => ({
  ...(await orig<typeof import('../server/providers/zeekr')>()),
  zeekrRemoteControl: async (_c: unknown, _s: unknown, _vin: string, cmd: Record<string, any>) => {
    if (refuse?.(cmd)) throw new Error('Remote control (ZAF) failed: 1402 not allowed')
    sent.push(cmd)
  },
}))
vi.mock('../server/services/zeekr', async (orig) => ({
  ...(await orig<typeof import('../server/services/zeekr')>()),
  // Signed in already: run the command with the car's row straight away
  withZeekrCar: async (db: any, site: any, _key: string, id: number, send: any) => {
    const { vehicles: v } = await import('../server/db/schema')
    const { eq: is } = await import('drizzle-orm')
    const [row] = await db.select().from(v).where(is(v.id, id))
    return send({}, {}, row)
  },
}))
const { climateNow, runClimate, saveClimate, climateOverview } = await import('../server/services/climate')

afterEach(() => {
  notify.mockClear()
  sent.length = 0
  refuse = null
  vi.unstubAllGlobals()
})

const KEY = Buffer.alloc(32, 7).toString('base64')
const TZ = 'Europe/Amsterdam'
// Monday 14 Dec 2026, local time = UTC + 1
const at = (local: string) => new Date(`2026-12-14T${local}:00+01:00`)

const plan = (over: Partial<ClimateSettings> = {}): ClimateSettings =>
  climateSettings({
    enabled: true,
    departures: [
      { id: 'work', time: '07:45', days: [1, 2, 4], label: 'Naar kantoor' },
      { id: 'home', time: '17:15', days: [1, 2, 4], label: 'Naar huis' },
    ],
    ...over,
  })

describe('climate settings', () => {
  it('keeps what makes sense and drops the rest', () => {
    const s = climateSettings({
      enabled: true,
      tempC: 22.5,
      lead: 7,
      seats: { driver: 2, passenger: 9 },
      departures: [{ id: 'a', time: '7:45', days: [1] }, { id: 'b', time: '08:00', days: [1, 8] }, { id: 'c', time: '08:00', days: [5, 1, 1], tempC: 40 }],
      once: [{ date: '2026-12-20', time: '10:00' }, { date: 'soon', time: '10:00' }],
      skip: ['2026-12-15T07:45', 'nope'],
    })
    expect(s.tempC).toBe(22.5)
    expect(s.lead).toBe('auto')
    expect(s.seats).toEqual({ driver: 2, passenger: 0 })
    expect(s.departures).toEqual([{ id: 'c', time: '08:00', days: [1, 5], tempC: null, label: '' }])
    expect(s.once).toEqual([{ date: '2026-12-20', time: '10:00', tempC: null }])
    expect(s.skip).toEqual(['2026-12-15T07:45'])
    expect(climateSettings(null)).toMatchObject({ enabled: false, tempC: 21, departures: [] })
  })

  it('forgets one-offs and skips of past days', () => {
    const s = pruneClimate(climateSettings({ once: [{ date: '2026-12-13', time: '09:00' }, { date: '2026-12-14', time: '09:00' }], skip: ['2026-12-13T07:45', '2026-12-15T07:45'] }), '2026-12-14')
    expect(s.once.map((o) => o.date)).toEqual(['2026-12-14'])
    expect(s.skip).toEqual(['2026-12-15T07:45'])
  })
})

describe('lead time and extras', () => {
  it('starts earlier when it is colder', () => {
    expect(autoLeadMin(-8)).toBe(25)
    expect(autoLeadMin(-1)).toBe(20)
    expect(autoLeadMin(4)).toBe(15)
    expect(autoLeadMin(14)).toBe(10)
    expect(autoLeadMin(30)).toBe(15)
    expect(autoLeadMin(null)).toBe(15)
  })
  it('runs a little past departure, at most half an hour', () => {
    expect(durationMin(10)).toBe(20)
    expect(durationMin(15)).toBe(25)
    expect(durationMin(25)).toBe(30)
  })
  it('defrosts and heats only when it is cold', () => {
    expect(wantsDefrost({ defrost: true }, 2)).toBe(true)
    expect(wantsDefrost({ defrost: true }, 6)).toBe(false)
    expect(wantsDefrost({ defrost: false }, -5)).toBe(false)
    expect(wantsHeat(9, at('07:00'))).toBe(true)
    expect(wantsHeat(15, at('07:00'))).toBe(false)
    expect(wantsHeat(null, at('07:00'))).toBe(true)
    expect(wantsHeat(null, new Date('2026-07-01T06:00:00Z'))).toBe(false)
  })
})

describe('departures', () => {
  it('lists the trips per day with one-offs and skips', () => {
    const s = plan({ once: [{ date: '2026-12-15', time: '13:00', tempC: 19 }], skip: ['2026-12-15T07:45'] } as any)
    const list = occurrences(s, at('06:00'), TZ, 3)
    expect(list.map((o) => o.key)).toEqual(['2026-12-14T07:45', '2026-12-14T17:15', '2026-12-15T07:45', '2026-12-15T13:00', '2026-12-15T17:15'])
    expect(list[0]).toMatchObject({ inMin: 105, label: 'Naar kantoor', tempC: 21, skipped: false })
    expect(list[2]!.skipped).toBe(true)
    expect(list[3]).toMatchObject({ tempC: 19, departureId: null })
  })

  it('picks the start from the outside temperature', () => {
    const s = plan()
    // 4°: 15 minutes early
    expect(climateDue(s, null, at('07:29'), TZ, 4)).toBeNull()
    expect(climateDue(s, null, at('07:30'), TZ, 4)).toMatchObject({ key: '2026-12-14T07:45', leadMin: 15 })
    // Frost: already at 07:25
    expect(climateDue(s, null, at('07:25'), TZ, -3)).toMatchObject({ leadMin: 20 })
    // Not after departure, not on a day without it, not when skipped or switched off
    expect(climateDue(s, null, at('07:45'), TZ, 4)).toBeNull()
    expect(climateDue(s, null, new Date('2026-12-16T07:35:00+01:00'), TZ, 4)).toBeNull()
    expect(climateDue(plan({ skip: ['2026-12-14T07:45'] }), null, at('07:35'), TZ, 4)).toBeNull()
    expect(climateDue(plan({ enabled: false }), null, at('07:35'), TZ, 4)).toBeNull()
    // A fixed lead
    expect(climateDue(plan({ lead: 30 }), null, at('07:15'), TZ, 14)).toMatchObject({ leadMin: 30 })
  })

  it('starts each departure once, and tries a refused one again a few times', () => {
    const s = plan()
    const started = { key: '2026-12-14T07:45', at: '', outcome: 'started' as const, attempts: 1 }
    expect(climateDue(s, started, at('07:36'), TZ, 4)).toBeNull()
    expect(climateDue(s, { ...started, outcome: 'failed', attempts: 1 }, at('07:36'), TZ, 4)).not.toBeNull()
    expect(climateDue(s, { ...started, outcome: 'failed', attempts: 3 }, at('07:36'), TZ, 4)).toBeNull()
    // The afternoon trip is its own
    expect(climateDue(s, started, at('17:05'), TZ, 4)).toMatchObject({ key: '2026-12-14T17:15' })
  })

  it('handles a departure just after midnight', () => {
    const s = climateSettings({ enabled: true, departures: [{ id: 'n', time: '00:05', days: [2], label: '' }] })
    expect(climateDue(s, null, at('23:55'), TZ, 4)).toMatchObject({ key: '2026-12-15T00:05', inMin: 10 })
  })
})

describe('Zeekr climate commands', () => {
  it('sends the airco with temperature and minutes, or off', () => {
    expect(climateCommand(true, 21, 20)).toEqual({
      command: 'start',
      serviceId: 'ZAF',
      setting: { serviceParameters: [{ key: 'AC', value: 'true' }, { key: 'AC.temp', value: '21.0' }, { key: 'AC.duration', value: '20' }] },
    })
    expect(climateCommand(false).setting.serviceParameters).toEqual([{ key: 'AC', value: 'false' }])
  })
  it('sends defrost, seat and steering wheel heating', () => {
    expect(defrostCommand(true).setting.serviceParameters).toContainEqual({ key: 'DF.level', value: '2' })
    expect(seatHeatCommand('driver', 3, 20).setting.serviceParameters).toEqual([
      { key: 'SH.11', value: 'true' },
      { key: 'SH.11.level', value: '3' },
      { key: 'SH.11.duration', value: '20' },
    ])
    expect(seatHeatCommand('passenger', 0, 0).setting.serviceParameters).toEqual([{ key: 'SH.19', value: 'false' }])
    expect(wheelHeatCommand(true, 20).setting.serviceParameters).toContainEqual({ key: 'SW.duration', value: '20' })
  })
  it('accepts the temperatures the app offers', () => {
    expect(isClimateTemp(21.5)).toBe(true)
    expect(isClimateTemp(21.3)).toBe(false)
    expect(isClimateTemp(30)).toBe(false)
  })
})

describe('climate job', () => {
  async function setup(state: Record<string, unknown> = {}) {
    const db = await freshDb()
    const { site } = await createAccount(db, `climate${Math.random()}@example.com`, 'a-long-password')
    await saveIntegration(db, site.id, 'zeekr', { username: 'u' }, {}, KEY)
    const [car] = await db.insert(vehicles).values({ siteId: site.id, vin: 'VIN1', name: 'Zeekr 001', model: '001', state: { extTempC: -2, statusAt: String(at('07:20').getTime()), soc: 0.7, ...state } }).returning()
    await saveClimate(db, site, car!.id, { enabled: true, seats: { driver: 2, passenger: 0 }, wheel: true, departures: [{ id: 'work', time: '07:45', days: [1], label: 'Kantoor' }] }, at('06:00'))
    return { db, site, car: car! }
  }
  const meta = async (db: any, siteId: number) => (await db.select().from(integrations).where(eq(integrations.siteId, siteId)))[0].meta

  it('starts the airco, defrost, seat and wheel heating once at frost', async () => {
    const { db, site, car } = await setup()
    expect(await runClimate(db, site, KEY, at('07:20'))).toEqual({ idle: true })
    const r = await runClimate(db, site, KEY, at('07:25'))
    expect(r).toMatchObject({ runs: { [car.id]: { outcome: 'started', key: '2026-12-14T07:45', leadMin: 20, defrost: true } } })
    expect(sent.map((c) => c.setting.serviceParameters[0].key)).toEqual(['AC', 'DF', 'SH.11', 'SW'])
    expect(sent[0]!.setting.serviceParameters).toContainEqual({ key: 'AC.duration', value: '30' })
    expect((await meta(db, site.id)).climateRuns[car.id].outcome).toBe('started')
    sent.length = 0
    expect(await runClimate(db, site, KEY, at('07:26'))).toEqual({ idle: true })
    expect(sent).toEqual([])
  })

  it('tries again when the car refuses, and says so after the last try', async () => {
    const { db, site, car } = await setup()
    refuse = (cmd) => cmd.setting.serviceParameters[0].key === 'AC'
    for (const t of ['07:25', '07:26', '07:27']) expect(await runClimate(db, site, KEY, at(t))).toMatchObject({ runs: { [car.id]: { outcome: 'failed' } } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(await runClimate(db, site, KEY, at('07:28'))).toEqual({ idle: true })
  })

  it('keeps the airco when an extra is refused', async () => {
    const { db, site, car } = await setup()
    refuse = (cmd) => cmd.setting.serviceParameters[0].key === 'SW'
    const r = await runClimate(db, site, KEY, at('07:25'))
    expect(r).toMatchObject({ runs: { [car.id]: { outcome: 'started', reason: 'not started: steering wheel' } } })
  })

  it('leaves a car that is driving or nearly empty', async () => {
    const driving = await setup({ driving: true })
    expect(await runClimate(driving.db, driving.site, KEY, at('07:25'))).toMatchObject({ runs: { [driving.car.id]: { outcome: 'skipped', reason: 'driving' } } })
    const empty = await setup({ soc: 0.1, pluggedIn: false })
    expect(await runClimate(empty.db, empty.site, KEY, at('07:25'))).toMatchObject({ runs: { [empty.car.id]: { outcome: 'skipped', reason: 'battery' } } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([])
  })

  it('starts and stops by hand, apart from the departures', async () => {
    const { db, site, car } = await setup()
    const on = await climateNow(db, site, KEY, car.id, true, at('12:00'))
    expect(on).toMatchObject({ manual: true, outcome: 'started' })
    expect(sent[0]!.setting.serviceParameters).toContainEqual({ key: 'AC.temp', value: '21.0' })
    sent.length = 0
    await climateNow(db, site, KEY, car.id, false, at('12:05'))
    expect(sent[0]!.setting.serviceParameters).toEqual([{ key: 'AC', value: 'false' }])
    expect((await meta(db, site.id)).climateRuns).toBeUndefined()
  })

  it('shows the next departures with their start', async () => {
    const { db, site, car } = await setup()
    const rows = await db.select().from(vehicles).where(eq(vehicles.id, car.id))
    const o = (await climateOverview(db, site, rows, at('07:21')))[car.id] as any
    expect(o.outsideSource).toBe('car')
    expect(o.leadMin).toBe(20)
    expect(o.next[0]).toMatchObject({ key: '2026-12-14T07:45', label: 'Kantoor', startsInMin: 4 })
  })
})
