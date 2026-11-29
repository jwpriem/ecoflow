import { afterEach, describe, expect, it, vi } from 'vitest'
import { cycleKwh, type DryerMemory, type DryerState, dryerStep, isDrying, parseDryer } from '../server/lib/dryer'
import { dryerDoneMessage, dryerWaterboxMessage } from '../server/lib/notifications'
import { connectLifeAppliances, ConnectLifeError, connectLifeLogin, parseAppliance, pyJson, signGateway, signingString } from '../server/providers/connectlife'
import { resetProviders } from '../server/providers/http'
import { dryerCycles } from '../server/db/schema'
import { createAccount } from '../server/services/setup'
import { getIntegration, saveIntegration } from '../server/services/integrations'
import { freshDb } from './support/pglite'

const notify = vi.fn(async () => ({ sent: 1, failed: 0 }))
vi.mock('../server/services/push', () => ({ notify: (...a: unknown[]) => notify(...(a as [])) }))
const { recordDryers, stopDryer } = await import('../server/services/dryer')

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
})
function at0() {
  return new Date('2026-11-29T14:00:00Z')
}

describe('the dryer job', () => {
  it('books the run and sends one notification when the dryer is done', async () => {
    const db = await freshDb()
    const { site } = await createAccount(db, 'dryer@example.com', 'a-long-password')
    await saveIntegration(db, site.id, 'connectlife', { email: 'a@b.c', password: 'pw' }, {}, KEY)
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
      expect(notify).toHaveBeenCalledTimes(1)
      const [, siteId, topic, msg] = notify.mock.calls[0] as unknown as [unknown, number, string, (l: 'nl') => { title: string }]
      expect([siteId, topic, msg('nl').title]).toEqual([site.id, 'appliance', 'Droger is klaar'])
      const integ = await getIntegration(db, site.id, 'connectlife', KEY)
      expect(integ!.meta.dryers).toEqual([{ id: 'D1', name: 'Droger', type: '030', feature: '' }])
      expect(integ!.row.status).toBe('ok')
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
