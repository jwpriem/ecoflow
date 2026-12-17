import { afterEach, describe, expect, it, vi } from 'vitest'
import { actionAllowed, averagePrice, dryerProgress, cheapestStart, cloudRunKwh, cycleKwh, splitDays, DEFAULT_RUN_MIN, type DryerMemory, type DryerState, dryerStep, estimateMinutes, isDrying, parseDryer } from '../server/lib/dryer'
import { dryerDoneMessage, dryerWaterboxMessage } from '../server/lib/notifications'
import { connectLifeAppliances, ConnectLifeError, connectLifeLogin, parseAppliance, parseEnergyCurve, pyJson, signGateway, signingString } from '../server/providers/connectlife'
import { resetProviders } from '../server/providers/http'
import { dryerCycles, prices } from '../server/db/schema'
import { createAccount } from '../server/services/setup'
import { getIntegration, saveIntegration } from '../server/services/integrations'
import { freshDb } from './support/pglite'

const notify = vi.fn(async () => ({ sent: 1, failed: 0 }))
vi.mock('../server/services/push', () => ({ notify: (...a: unknown[]) => notify(...(a as [])) }))
const { cancelDryerPlan, controlDryer, planDryer, recordDryers, stopDryer } = await import('../server/services/dryer')

afterEach(() => {
  vi.unstubAllGlobals()
  resetProviders()
  notify.mockClear()
})

const KEY = Buffer.alloc(32, 5).toString('base64')

/** A DH5S102BW's property list, values as the gateway sends them (strings) */
const props = (over: Record<string, string> = {}) => ({
  machine_status: '2',
  Current_program_phase: '2',
  Selected_program_ID: '8',
  Selected_program_remaining_time_in_minutes: '95',
  Door_status: '2',
  Waterbox_Full: '0',
  Clean_Filter: '0',
  error_code: '0',
  Electricit_consumption_int: '0',
  Electricit_consumption_decimal: '40',
  ApplicationPermissions: '2',
  ...over,
})

describe('ConnectLife signing', () => {
  // Expected string made with the signing code of the connectlife Python library (json.dumps escapes non-ASCII)
  it('builds the string to sign the way the app does', () => {
    const p = { accessToken: 'T', appId: '47110565134383', randStr: 'r', timeStamp: '1', puid: 'P', properties: { Actions: '2', Naam: 'Droger é' } }
    expect(signingString({ ...p, sign: 'ignored' })).toBe(
      'accessToken=T&appId=47110565134383&properties={"Actions":"2","Naam":"Droger \\u00e9"}&puid=P&randStr=r&timeStamp=1D9519A4B756946F081B7BB5B5E8D1197',
    )
    expect(pyJson({ a: '😀' })).toBe('{"a":"\\ud83d\\ude00"}')
  })

  it('encrypts the hash with the 2048-bit gateway key', () => {
    expect(Buffer.from(signGateway({ a: '1' }), 'base64')).toHaveLength(256)
  })
})

describe('ConnectLife login and appliances', () => {
  it('signs in through Gigya and the OAuth server', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: { body?: unknown }) => {
      urls.push(url)
      if (url.endsWith('accounts.login')) {
        expect(String(init.body)).toContain('loginID=jeroen%40example.com')
        return Response.json({ UID: 'U1', sessionInfo: { cookieValue: 'C' } })
      }
      if (url.endsWith('accounts.getJWT')) return Response.json({ id_token: 'JWT' })
      if (url.endsWith('/oauth/authorize')) {
        expect(JSON.parse(String(init.body))).toMatchObject({ idToken: 'JWT', thirdClientId: 'U1', thirdType: 'CDC' })
        return Response.json({ code: 'CODE' })
      }
      return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
    })
    const s = await connectLifeLogin({ email: ' jeroen@example.com ', password: 'pw' })
    expect(s).toMatchObject({ accessToken: 'AT', refreshToken: 'RT' })
    expect(s.expiresAt).toBeGreaterThan(Date.now() + 3000_000)
    expect(urls.map((u) => new URL(u).pathname)).toEqual(['/accounts.login', '/accounts.getJWT', '/oauth/authorize', '/oauth/token'])
  })

  it('says how to get a password for an Apple or Google account', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ errorCode: 403042, errorMessage: 'Invalid LoginID' }))
    const err = await connectLifeLogin({ email: 'a@b.c', password: 'x' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConnectLifeError)
    expect(err.kind).toBe('auth')
    expect(err.message).toContain('Forgot password')
  })

  it('asks to accept new terms first', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ errorCode: 206001 }))
    expect((await connectLifeLogin({ email: 'a@b.c', password: 'x' }).catch((e) => e)).kind).toBe('terms')
  })

  it('lists the appliances with a signed GET and reads their status', async () => {
    let query: URLSearchParams | undefined
    vi.stubGlobal('fetch', async (url: string) => {
      query = new URL(url).searchParams
      return Response.json({
        response: {
          resultCode: 0,
          deviceList: [{ deviceId: 'D1', puid: 'P1', deviceNickName: 'Droger', deviceTypeCode: '030', deviceFeatureCode: '1wk100028v0w', offlineState: 1, statusList: { machine_status: 1 } }],
        },
      })
    })
    const list = await connectLifeAppliances({ accessToken: 'AT', refreshToken: null, expiresAt: Date.now() + 60_000 })
    expect(list).toEqual([{ deviceId: 'D1', puid: 'P1', name: 'Droger', typeCode: '030', featureCode: '1wk100028v0w', online: true, status: { machine_status: '1' } }])
    expect(query!.get('accessToken')).toBe('AT')
    expect(query!.get('randStr')).toMatch(/^[0-9a-f]{32}$/)
    expect(query!.get('sign')).toBeTruthy()
  })

  it('tells an expired token apart from other gateway errors', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ response: { resultCode: 1, errorCode: 100026, errorDesc: 'invalid token' } }))
    expect((await connectLifeAppliances({ accessToken: 'x', refreshToken: null, expiresAt: 0 }).catch((e) => e)).kind).toBe('session')
  })

  it('marks an offline appliance', () => {
    expect(parseAppliance({ deviceId: 'D', puid: 'P', offlineState: 0 })?.online).toBe(false)
    expect(parseAppliance({ puid: 'P' })).toBeNull()
  })
})

describe('dryer status', () => {
  it('reads a DH5S102BW', () => {
    expect(parseDryer(props())).toEqual({
      status: 'running',
      phase: 'drying',
      program: 'cotton',
      remainingMin: 95,
      doorOpen: false,
      waterboxFull: false,
      filterDirty: false,
      errorCode: 0,
      totalMin: null,
      elapsedMin: null,
      target: null,
      dryLevel: null,
      childLock: null,
      kwh: 0.4,
      access: 'control',
    })
    expect(parseDryer(props({ Waterbox_Full: '1', Door_status: '1', ApplicationPermissions: '3' }))).toMatchObject({ waterboxFull: true, doorOpen: true, access: 'start' })
    expect(parseDryer({})).toBeNull()
  })

  it('drying only in the middle of a program', () => {
    expect(isDrying(parseDryer(props())!)).toBe(true)
    expect(isDrying(parseDryer(props({ machine_status: '3' }))!)).toBe(true)
    expect(isDrying(parseDryer(props({ Current_program_phase: '1' }))!)).toBe(false)
    expect(isDrying(parseDryer(props({ Current_program_phase: '4' }))!)).toBe(false)
    expect(isDrying(parseDryer(props({ machine_status: '1', Current_program_phase: '0' }))!)).toBe(false)
  })
})

describe('following a run', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 10, 29, 14, min))
  const st = (over: Record<string, string>) => parseDryer(props(over)) as DryerState

  it('books a run from the first drying reading to anti-crease, with the energy it used', () => {
    let mem: DryerMemory | undefined
    const steps = [
      st({ machine_status: '1', Current_program_phase: '0', Electricit_consumption_decimal: '90' }),
      // The per-program counter still shows the last run, then starts from 0
      st({ Electricit_consumption_decimal: '90' }),
      st({ Electricit_consumption_decimal: '0' }),
      st({ Electricit_consumption_int: '1', Electricit_consumption_decimal: '20' }),
      null,
      st({ Current_program_phase: '4', Selected_program_remaining_time_in_minutes: '0', Electricit_consumption_int: '1', Electricit_consumption_decimal: '35' }),
      st({ machine_status: '1', Current_program_phase: '5' }),
    ]
    const events = steps.flatMap((s, i) => {
      const r = dryerStep(mem, s, at(i * 30))
      mem = r.memory
      return r.events
    })
    expect(events).toEqual([{ kind: 'finished', cycle: { startedAt: at(30), endedAt: at(150), program: 'cotton', kwh: 1.35, completed: true } }])
    expect(mem!.run).toBeNull()
  })

  it('a lifetime counter: the end minus where it stood', () => {
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 412.4 }, 413.7)).toBe(1.3)
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: null }, null)).toBeNull()
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 0 }, 55)).toBeNull()
  })

  it('a per-program counter already back at 0 when the run ends: the highest reading of the run', () => {
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 0, kwhMax: 1.42 }, 0)).toBe(1.42)
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 0, kwhMax: 1.42 }, null)).toBe(1.42)
  })

  it('a counter that never moved gives no energy instead of 0', () => {
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 0, kwhMax: 0 }, 0)).toBeNull()
    expect(cycleKwh({ startedAt: '', program: null, kwhMin: 412.4, kwhMax: 412.4 }, 412.4)).toBeNull()
  })

  it('books the energy also when the counter resets in the reading that ends the run', () => {
    let mem: DryerMemory | undefined
    const steps = [
      st({ Electricit_consumption_decimal: '0' }),
      st({ Electricit_consumption_int: '1', Electricit_consumption_decimal: '10' }),
      st({ Current_program_phase: '4', Selected_program_remaining_time_in_minutes: '0', Electricit_consumption_decimal: '0' }),
    ]
    const events = steps.flatMap((s, i) => {
      const r = dryerStep(mem, s, at(i * 30))
      mem = r.memory
      return r.events
    })
    expect(events).toMatchObject([{ kind: 'finished', cycle: { kwh: 1.1, completed: true } }])
  })

  it('books energy the counter only shows after the run ended', () => {
    let mem: DryerMemory | undefined
    const steps = [
      st({ Electricit_consumption_int: '0', Electricit_consumption_decimal: '0' }),
      st({ Electricit_consumption_int: '0', Electricit_consumption_decimal: '0' }),
      st({ Current_program_phase: '4', Selected_program_remaining_time_in_minutes: '0', Electricit_consumption_decimal: '0' }),
      st({ machine_status: '1', Current_program_phase: '5', Electricit_consumption_int: '1', Electricit_consumption_decimal: '62' }),
      st({ machine_status: '1', Current_program_phase: '5', Electricit_consumption_int: '1', Electricit_consumption_decimal: '62' }),
    ]
    const events = steps.flatMap((s, i) => {
      const r = dryerStep(mem, s, at(i * 10))
      mem = r.memory
      return r.events
    })
    expect(events).toEqual([
      { kind: 'finished', cycle: { startedAt: at(0), endedAt: at(20), program: 'cotton', kwh: null, completed: true } },
      { kind: 'energy', endedAt: at(20), kwh: 1.62 },
    ])
  })

  it('stops watching the last run when a new one starts or after a while', () => {
    const end = dryerStep(dryerStep(undefined, st({ Electricit_consumption_decimal: '0' }), at(0)).memory, st({ Current_program_phase: '4', Electricit_consumption_decimal: '0' }), at(10)).memory
    expect(end.after).toMatchObject({ kwh: null })
    const late = dryerStep(end, st({ machine_status: '1', Current_program_phase: '5', Electricit_consumption_int: '2' }), new Date(at(10).getTime() + 4 * 3_600_000))
    expect(late.events).toEqual([])
    expect(late.memory.after).toBeNull()
    expect(dryerStep(end, st({ Electricit_consumption_int: '2' }), at(20)).memory.after).toBeNull()
  })

  it('a run stopped halfway is booked but not completed', () => {
    const start = dryerStep(undefined, st({}), at(0)).memory
    const { events } = dryerStep(start, st({ machine_status: '1', Current_program_phase: '0', Selected_program_remaining_time_in_minutes: '40' }), at(20))
    expect(events).toMatchObject([{ kind: 'finished', cycle: { completed: false } }])
  })

  it('tells once when the water container fills up', () => {
    const one = dryerStep(undefined, st({ Waterbox_Full: '1' }), at(0))
    expect(one.events).toEqual([{ kind: 'waterbox' }])
    expect(dryerStep(one.memory, st({ Waterbox_Full: '1' }), at(1)).events).toEqual([])
  })

  it('drops a run whose end was never seen', () => {
    const start = dryerStep(undefined, st({}), at(0)).memory
    const later = dryerStep(start, st({}), new Date(at(0).getTime() + 9 * 3_600_000)).memory
    expect(later.run!.startedAt).not.toBe(start.run!.startedAt)
  })
})

describe('dryer notifications', () => {
  it('says the laundry is dry, how long it took and what it used', () => {
    const msg = dryerDoneMessage({ id: 'D1', name: 'Droger' }, { startedAt: at0(), endedAt: new Date(at0().getTime() + 150 * 60_000), kwh: 1.35 })
    expect(msg('nl')).toMatchObject({ title: 'Droger is klaar', body: 'De was is droog na 3 uur, 1,4 kWh gebruikt. Haal hem eruit voor hij kreukt.', tag: 'dryer-D1' })
    expect(msg('en').title).toBe('Droger is done')
    expect(dryerWaterboxMessage({ id: 'D1', name: 'Droger' })('nl').title).toBe('Waterbak van Droger is vol')
  })

  it('leaves the energy out rather than claim 0,0 kWh', () => {
    const msg = dryerDoneMessage({ id: 'D1', name: 'Droger' }, { startedAt: at0(), endedAt: new Date(at0().getTime() + 150 * 60_000), kwh: 0 })
    expect(msg('nl').body).toBe('De was is droog na 3 uur. Haal hem eruit voor hij kreukt.')
  })
})
function at0() {
  return new Date('2026-11-29T14:00:00Z')
}

describe('the dryer job', () => {
  it('books the run and sends one notification when the dryer is done', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'dryer@example.com', 'a-long-password')
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'pw' }, {}, KEY)
    // 0,20 the first hour, 0,30 the second: 0,25 on average over the run
    await db.insert(prices).values(
      Array.from({ length: 8 }, (_, i) => {
        const total = i < 4 ? 0.2 : 0.3
        return { siteId: site.id, slotStart: new Date(Date.parse('2026-11-29T14:00:00Z') + i * 15 * 60_000), energy: total, tax: 0, total, feedIn: 0, source: 'tibber' as const }
      }),
    )
    let status = props({ Electricit_consumption_decimal: '0' })
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('accounts.login')) return Response.json({ UID: 'U1', sessionInfo: { cookieValue: 'C' } })
      if (url.endsWith('accounts.getJWT')) return Response.json({ id_token: 'JWT' })
      if (url.endsWith('/oauth/authorize')) return Response.json({ code: 'CODE' })
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
      return Response.json({ response: { resultCode: 0, deviceList: [{ deviceId: 'D1', puid: 'P1', deviceNickName: 'Droger', deviceTypeCode: '030', offlineState: 1, statusList: status }] } })
    })
    try {
      expect(await recordDryers(db, site, KEY, new Date('2026-11-29T14:00:00Z'))).toEqual({ dryers: 1, booked: 0 })
      status = props({ Current_program_phase: '4', Selected_program_remaining_time_in_minutes: '0', Electricit_consumption_int: '1', Electricit_consumption_decimal: '10' })
      expect(await recordDryers(db, site, KEY, new Date('2026-11-29T16:00:00Z'))).toEqual({ dryers: 1, booked: 1 })
      expect(await recordDryers(db, site, KEY, new Date('2026-11-29T16:01:00Z'))).toEqual({ dryers: 1, booked: 0 })
      const rows = await db.select().from(dryerCycles)
      expect(rows).toMatchObject([{ siteId: site.id, applianceId: 'D1', program: 'cotton', kwh: 1.1, completed: true }])
      expect(rows[0]!.price).toBeCloseTo(0.25)
      expect(notify).toHaveBeenCalledTimes(1)
      const [, siteId, topic, msg] = notify.mock.calls[0] as unknown as [unknown, number, string, (l: 'nl') => { title: string; body: string }]
      expect([siteId, topic, msg('nl').title]).toEqual([site.id, 'appliance', 'Droger is klaar'])
      expect(msg('nl').body).toMatch(/1,1 kWh gebruikt \(€\s0,28\)/)
      const integ = await getIntegration(db, site.id, 'connectlife', KEY)
      expect(integ!.meta.dryers).toEqual([{ id: 'D1', puid: 'P1', name: 'Droger', type: '030', feature: '' }])
      expect(integ!.row.status).toBe('ok')
    } finally {
      stopDryer(site.id)
    }
  })
})

describe('the dryer job with the cloud energy', () => {
  it('books what the cloud says a run used, and fills earlier runs from the day totals once', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'cloud@example.com', 'a-long-password')
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'pw' }, {}, KEY)
    // An earlier run without a use, alone on its day
    await db.insert(dryerCycles).values({ siteId: site.id, applianceId: 'D1', startedAt: new Date('2026-11-28T09:00:00Z'), endedAt: new Date('2026-11-28T11:00:00Z'), program: 'cotton', kwh: null })
    let status = props({ Electricit_consumption_decimal: '0' })
    let today = '2.00'
    const asked: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: { body?: string }) => {
      if (url.endsWith('accounts.login')) return Response.json({ UID: 'U1', sessionInfo: { cookieValue: 'C' } })
      if (url.endsWith('accounts.getJWT')) return Response.json({ id_token: 'JWT' })
      if (url.endsWith('/oauth/authorize')) return Response.json({ code: 'CODE' })
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
      if (url.includes('energyConsumptionCurve')) {
        const body = JSON.parse(init.body ?? '{}')
        asked.push(`${body.statType} ${body.dateStart} ${body.dateEnd} ${body.deviceType} ${body.featureCode}`)
        return Response.json({ response: { resultCode: 0, resultData: { electricCurve: { '2026-11-28': '0.95', '2026-11-29': today, all: '3' } } } })
      }
      return Response.json({ response: { resultCode: 0, deviceList: [{ deviceId: 'D1', puid: 'P1', deviceNickName: 'Droger', deviceTypeCode: '030', deviceFeatureCode: '1wk100110v0w', offlineState: 1, statusList: status }] } })
    })
    try {
      await recordDryers(db, site, KEY, new Date('2026-11-29T14:00:00Z'))
      expect(asked[0]).toBe('week 2026-11-23 2026-11-29 030 1wk100110v0w')
      // The earlier run got its day's total
      expect((await db.select().from(dryerCycles))[0]).toMatchObject({ kwh: 0.95, kwhEstimated: true })
      // Done; the counter never moved and the cloud isn't there yet
      status = props({ Current_program_phase: '4', Selected_program_remaining_time_in_minutes: '0', Electricit_consumption_decimal: '0' })
      await recordDryers(db, site, KEY, new Date('2026-11-29T16:00:00Z'))
      const run = async () => (await db.select().from(dryerCycles)).find((r) => r.endedAt.toISOString() === '2026-11-29T16:00:00.000Z')!
      expect((await run()).kwh).toBeNull()
      today = '3.25'
      // Asked again only after ten minutes
      const n = asked.length
      await recordDryers(db, site, KEY, new Date('2026-11-29T16:05:00Z'))
      expect(asked.length).toBe(n)
      await recordDryers(db, site, KEY, new Date('2026-11-29T16:10:00Z'))
      expect(await run()).toMatchObject({ kwh: 1.25, kwhEstimated: false })
      const m = asked.length
      await recordDryers(db, site, KEY, new Date('2026-11-29T16:30:00Z'))
      expect(asked.length).toBe(m)
      // An hour later the day shares are done again, with what the cloud has by then; the measured run stays
      today = '3.50'
      await recordDryers(db, site, KEY, new Date('2026-11-29T17:31:00Z'))
      expect(await run()).toMatchObject({ kwh: 1.25, kwhEstimated: false })
    } finally {
      stopDryer(site.id)
    }
  })
})

describe('the dryer job after a refused sign-in', () => {
  it('waits a quarter of an hour before trying the password again', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'wrong@example.com', 'a-long-password')
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'wrong' }, {}, KEY)
    let logins = 0
    vi.stubGlobal('fetch', async () => {
      logins++
      return Response.json({ errorCode: 403042 })
    })
    try {
      await expect(recordDryers(db, site, KEY, new Date('2026-11-29T14:00:00Z'))).rejects.toThrow('Forgot password')
      expect(await recordDryers(db, site, KEY, new Date('2026-11-29T14:01:00Z'))).toEqual({ skipped: 'sign-in refused, waiting' })
      await expect(recordDryers(db, site, KEY, new Date('2026-11-29T14:16:00Z'))).rejects.toThrow()
      expect(logins).toBe(2)
    } finally {
      stopDryer(site.id)
    }
  })
})

describe('starting at the cheapest moment', () => {
  const t0 = new Date('2026-11-29T20:07:00Z')
  // 15-minute slots from 20:00 for 12 hours: expensive in the evening, cheapest 01:00-03:00 (UTC)
  const slots = Array.from({ length: 48 }, (_, i) => {
    const slotStart = new Date(Date.UTC(2026, 10, 29, 20, i * 15))
    const h = slotStart.getUTCHours()
    return { slotStart, total: h >= 1 && h < 3 ? 0.18 : h >= 20 ? 0.32 : 0.25 }
  })

  it('weighs the slots by the minutes in them', () => {
    const map = new Map(slots.map((s) => [s.slotStart.getTime(), s.total]))
    expect(averagePrice(map, Date.UTC(2026, 10, 30, 0, 30), 60)).toBeCloseTo((0.25 * 30 + 0.18 * 30) / 60)
    expect(averagePrice(map, Date.UTC(2026, 10, 30, 7, 30), 60)).toBeNull()
  })

  it('picks the cheapest start that is done in time', () => {
    const best = cheapestStart(slots, t0, new Date('2026-11-30T07:00:00Z'), 120)
    expect(best).toMatchObject({ startAt: new Date('2026-11-30T01:00:00Z'), endAt: new Date('2026-11-30T03:00:00Z') })
    expect(best!.avgPrice).toBeCloseTo(0.18)
    expect(best!.nowPrice).toBeCloseTo(0.32)
  })

  it('starts now when nothing later is cheaper, and gives up when the run doesn’t fit', () => {
    const flat = slots.map((s) => ({ ...s, total: 0.25 }))
    expect(cheapestStart(flat, t0, new Date('2026-11-30T07:00:00Z'), 120)!.startAt).toEqual(t0)
    expect(cheapestStart(slots, t0, new Date('2026-11-29T21:00:00Z'), 120)).toBeNull()
  })

  it('counts on the program length the dryer shows, else on earlier runs', () => {
    const st = (over: Record<string, string>) => parseDryer(props(over)) as DryerState
    expect(estimateMinutes(st({ machine_status: '1', Current_program_phase: '0', Selected_program_remaining_time_in_minutes: '154' }), [])).toBe(154)
    expect(estimateMinutes(st({ machine_status: '1', Current_program_phase: '0', Selected_program_remaining_time_in_minutes: '0' }), [100, 140, 130])).toBe(130)
    expect(estimateMinutes(null, [])).toBe(DEFAULT_RUN_MIN)
  })

  it('only offers what the dryer allows', () => {
    const st = (over: Record<string, string>) => parseDryer(props(over)) as DryerState
    expect(actionAllowed(st({ machine_status: '1' }), 'start')).toBe(true)
    expect(actionAllowed(st({ machine_status: '1' }), 'stop')).toBe(false)
    expect(actionAllowed(st({}), 'pause')).toBe(true)
    expect(actionAllowed(st({ ApplicationPermissions: '1' }), 'pause')).toBe(false)
  })
})

describe('planned start in the job', () => {
  it('plans on the prices, starts the dryer at that time and tells', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'plan@example.com', 'a-long-password')
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'pw' }, {}, KEY)
    const now = new Date('2026-11-29T20:00:00Z')
    await db.insert(prices).values(
      Array.from({ length: 44 }, (_, i) => {
        const slotStart = new Date(now.getTime() + i * 15 * 60_000)
        const h = slotStart.getUTCHours()
        const total = h >= 2 && h < 5 ? 0.15 : 0.3
        return { siteId: site.id, slotStart, energy: total, tax: 0, total, feedIn: 0, source: 'tibber' as const }
      }),
    )
    let status = props({ machine_status: '1', Current_program_phase: '0', Selected_program_remaining_time_in_minutes: '150', ApplicationPermissions: '3' })
    const sets: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init: { body?: string }) => {
      if (url.endsWith('accounts.login')) return Response.json({ UID: 'U1', sessionInfo: { cookieValue: 'C' } })
      if (url.endsWith('accounts.getJWT')) return Response.json({ id_token: 'JWT' })
      if (url.endsWith('/oauth/authorize')) return Response.json({ code: 'CODE' })
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
      if (url.includes('/property/set')) {
        const b = JSON.parse(init.body!)
        sets.push({ puid: b.puid, properties: b.properties })
        status = props({ ApplicationPermissions: '3' })
        return Response.json({ response: { resultCode: 0 } })
      }
      return Response.json({ response: { resultCode: 0, deviceList: [{ deviceId: 'D1', puid: 'P1', deviceNickName: 'Droger', deviceTypeCode: '030', offlineState: 1, statusList: status }] } })
    })
    try {
      const plan = await planDryer(db, site, KEY, 'D1', new Date('2026-11-30T07:00:00Z'), now)
      expect(plan).toMatchObject({ startAt: '2026-11-30T02:00:00.000Z', minutes: 150, avgPrice: 0.15, nowPrice: 0.3 })
      // Before its time nothing is sent
      await recordDryers(db, site, KEY, new Date('2026-11-30T01:59:00Z'))
      expect(sets).toEqual([])
      await recordDryers(db, site, KEY, new Date('2026-11-30T02:00:30Z'))
      expect(sets).toEqual([{ puid: 'P1', properties: { Actions: '2' } }])
      expect((notify.mock.calls.at(-1) as unknown as [unknown, number, string, (l: 'nl') => { title: string }])[3]('nl').title).toBe('Droger is gestart')
      expect((await getIntegration(db, site.id, 'connectlife', KEY))!.meta.plans).toEqual({})
    } finally {
      stopDryer(site.id)
    }
  })

  it('gives up and says why when remote start is off', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'remote@example.com', 'a-long-password')
    const plan = { startAt: '2026-11-30T02:00:00.000Z', readyBy: '2026-11-30T07:00:00.000Z', minutes: 120, avgPrice: 0.2, nowPrice: null, setAt: '' }
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'pw' }, { plans: { D1: plan } }, KEY)
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('accounts.login')) return Response.json({ UID: 'U1', sessionInfo: { cookieValue: 'C' } })
      if (url.endsWith('accounts.getJWT')) return Response.json({ id_token: 'JWT' })
      if (url.endsWith('/oauth/authorize')) return Response.json({ code: 'CODE' })
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
      const statusList = props({ machine_status: '1', Current_program_phase: '0', ApplicationPermissions: '1' })
      return Response.json({ response: { resultCode: 0, deviceList: [{ deviceId: 'D1', puid: 'P1', deviceNickName: 'Droger', deviceTypeCode: '030', offlineState: 1, statusList }] } })
    })
    try {
      await recordDryers(db, site, KEY, new Date('2026-11-30T02:01:00Z'))
      const msg = (notify.mock.calls.at(-1) as unknown as [unknown, number, string, (l: 'nl') => { title: string; body: string }])[3]('nl')
      expect(msg.title).toBe('Droger is niet gestart')
      expect(msg.body).toContain('Op afstand starten staat niet aan')
      expect((await getIntegration(db, site.id, 'connectlife', KEY))!.meta.plans).toEqual({})
      await expect(controlDryer(db, site, KEY, 'D1', 'start')).rejects.toMatchObject({ statusCode: 409 })
      await cancelDryerPlan(db, site, KEY, 'D1')
    } finally {
      stopDryer(site.id)
    }
  })
})

describe('dryer progress', () => {
  it('reads goal, dryness level and child lock, and how far the program is', () => {
    const s = parseDryer(props({ dry_time: '1', Dry_Level: '1', Child_lock: '0', Selected_program_total_running_time_in_minutes: '45', Selected_program_remaining_time_in_minutes: '75' }))!
    expect(s).toMatchObject({ target: 'wardrobe', dryLevel: 'low', childLock: false, elapsedMin: 45, remainingMin: 75 })
    expect(dryerProgress(s)).toBeCloseTo(0.375)
    expect(dryerProgress({ remainingMin: 30, totalMin: 120, elapsedMin: null })).toBeCloseTo(0.75)
    expect(dryerProgress({ remainingMin: null, totalMin: 120, elapsedMin: 10 })).toBeNull()
  })
})

describe('energy from the ConnectLife cloud', () => {
  it('reads the per-day curve, skipping the total and empty days', () => {
    expect(parseEnergyCurve({ electricCurve: { '2026-12-14': '0.00', '2026-12-16': '3.21', all: '3.21', '2026-12-17': '' } })).toEqual({ '2026-12-14': 0, '2026-12-16': 3.21 })
    expect(parseEnergyCurve(null)).toEqual({})
  })

  it('a run is what the day went up since it started', () => {
    expect(cloudRunKwh({ date: '2026-12-16', kwh: 2.05 }, '2026-12-16', { '2026-12-16': 3.17 })).toBe(1.12)
    // Not in yet
    expect(cloudRunKwh({ date: '2026-12-16', kwh: 2.05 }, '2026-12-16', { '2026-12-16': 2.05 })).toBeNull()
    // Past midnight: the rest of the first day plus the next
    expect(cloudRunKwh({ date: '2026-12-16', kwh: 1 }, '2026-12-17', { '2026-12-16': 1.6, '2026-12-17': 0.5 })).toBe(1.1)
    expect(cloudRunKwh({ date: '2026-12-16', kwh: 1 }, '2026-12-17', { '2026-12-16': 1.6 })).toBeNull()
  })

  it('fills runs without a use from the day totals, shared by minutes on a busy day', () => {
    const out = splitDays(
      [
        { id: 1, date: '2026-12-16', minutes: 120, kwh: null },
        { id: 2, date: '2026-12-16', minutes: 60, kwh: null },
        { id: 3, date: '2026-12-11', minutes: 110, kwh: null },
        { id: 4, date: '2026-12-10', minutes: 150, kwh: 1.05 },
        { id: 5, date: '2026-12-10', minutes: 100, kwh: null },
        { id: 6, date: '2026-12-09', minutes: 100, kwh: null },
      ],
      { '2026-12-16': 3, '2026-12-11': 1.07, '2026-12-10': 1.85, '2026-12-09': 0 },
    )
    expect(out).toEqual([
      { id: 1, kwh: 2, estimated: true },
      { id: 2, kwh: 1, estimated: true },
      { id: 3, kwh: 1.07, estimated: false },
      { id: 5, kwh: 0.8, estimated: false },
      { id: 6, kwh: null, estimated: false },
    ])
  })

  it('leaves a day open whose total is far below the usual use per minute', () => {
    const runs = [
      { id: 1, date: '2026-12-11', minutes: 120, kwh: null },
      { id: 2, date: '2026-12-10', minutes: 150, kwh: null },
      { id: 3, date: '2026-12-16', minutes: 120, kwh: null },
      { id: 4, date: '2026-12-16', minutes: 130, kwh: null },
    ]
    expect(splitDays(runs, { '2026-12-11': 0.84, '2026-12-10': 1.05, '2026-12-16': 0.5 })).toEqual([
      { id: 1, kwh: 0.84, estimated: false },
      { id: 2, kwh: 1.05, estimated: false },
      { id: 3, kwh: null, estimated: false },
      { id: 4, kwh: null, estimated: false },
    ])
  })
})
