import { createCipheriv } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetProviders } from '../server/providers/http'
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  hashKey,
  needsRefresh,
  parseReading,
  qrText,
  restfulSign,
  scales,
  secretFor,
  TuyaError,
  tuyaGet,
  tuyaLoginResult,
  tuyaQrToken,
  tuyaReadSensor,
} from '../server/providers/tuya'

afterEach(() => {
  vi.unstubAllGlobals()
  resetProviders()
})

// Vectors from a Python re-implementation of tuya-device-sharing-sdk 0.2.15 (customerapi.py) with the `cryptography` package
const RID = '11111111-2222-3333-4444-555555555555'
const HASH = '8980614a14aa4c7ed3c14c48c884c1f1'
const SECRET = '3bc28585347543ac'
const ENC = 'QUJDREVGR0hKS01Ooocln+90N0peDLGOPZ9ZcAzY3F0IzqKLSgEMpgnNiq60'

describe('Tuya sharing API crypto', () => {
  it('derives the signing key and AES secret like the SDK', () => {
    expect(hashKey(RID, 'refreshXYZ')).toBe(HASH)
    expect(secretFor(RID, HASH)).toBe(SECRET)
  })

  it('encrypts a query as base64(nonce) + base64(ciphertext + tag)', () => {
    expect(aesGcmEncrypt('{"devIds":"bf01"}', SECRET, 'ABCDEFGHJKMN')).toBe(ENC)
  })

  it('decrypts a result', () => {
    expect(aesGcmDecrypt('Tk9OQ0VOT05DRTEy339SYJiMFsVG0+iDtld/5K5jwChLoBYr4dZB9w==', SECRET)).toBe('[{"id":"x"}]')
  })

  it('signs the non-empty headers and the encrypted query', () => {
    const headers = { 'X-appKey': 'HA_3y9q4ak7g4ephrvke', 'X-requestId': RID, 'X-sid': '', 'X-time': '1700000000000', 'X-token': 'tok' }
    expect(restfulSign(HASH, headers, ENC)).toBe('a67a600f7d601f5197a241b5b18bdf226ada41baa0033c313ed7d95d0e4eb9bb')
  })

  it('refreshes a minute before the token expires', () => {
    expect(needsRefresh({ userCode: 'u', expiresAt: 100_000 }, 30_000)).toBe(false)
    expect(needsRefresh({ userCode: 'u', expiresAt: 100_000 }, 50_000)).toBe(true)
  })
})

describe('Tuya QR sign-in', () => {
  it('gets a QR token and then the account token', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/qrcode/tokens?')) return new Response(JSON.stringify({ success: true, result: { qrcode: 'qr123' } }))
      return new Response(JSON.stringify({ success: true, t: 1_000, result: { access_token: 'a', refresh_token: 'r', expire_time: 7200, uid: 'u1', endpoint: 'https://apigw.tuyaeu.com/', terminal_id: 't1' } }))
    })
    const qr = await tuyaQrToken('UC1')
    expect(qr).toBe('qr123')
    expect(qrText(qr)).toBe('tuyaSmart--qrLogin?token=qr123')
    expect(urls[0]).toBe('https://apigw.iotbing.com/v1.0/m/life/home-assistant/qrcode/tokens?clientid=HA_3y9q4ak7g4ephrvke&usercode=UC1&schema=haauthorize')
    expect(await tuyaLoginResult(qr, 'UC1')).toEqual({ userCode: 'UC1', accessToken: 'a', refreshToken: 'r', expiresAt: 7_201_000, uid: 'u1', endpoint: 'https://apigw.tuyaeu.com', terminalId: 't1' })
  })

  it('is not done before the scan', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: false, code: 'USER_NOT_SCAN', msg: 'not scanned' })))
    expect(await tuyaLoginResult('qr', 'UC1')).toBeNull()
  })
})

describe('Tuya sensor reading', () => {
  const device = {
    id: 'bf01',
    name: 'Woonkamer',
    online: true,
    status: [
      { code: 'va_temperature', value: 214 },
      { code: 'va_humidity', value: 48 },
      { code: 'battery_percentage', value: 90 },
    ],
  }
  const creds = { userCode: 'UC1', accessToken: 'tok', refreshToken: 'refreshXYZ', expiresAt: Date.now() + 3_600_000, endpoint: 'https://apigw.tuyaeu.com' }

  it('scales with the specification', () => {
    const spec = { status: [{ code: 'va_temperature', values: '{"unit":"℃","min":-200,"max":600,"scale":1,"step":1}' }, { code: 'va_humidity', values: '{"scale":0}' }] }
    expect(scales(spec)).toEqual({ va_temperature: 1, va_humidity: 0 })
    expect(parseReading(device, spec)).toEqual({ id: 'bf01', name: 'Woonkamer', online: true, tempC: 21.4, humidity: 48, battery: 90 })
  })

  it('guesses tenths without a specification', () => {
    expect(parseReading(device, null).tempC).toBe(21.4)
    expect(parseReading({ id: 'x', status: [{ code: 'temp_current', value: 21 }, { code: 'humidity_value', value: 455 }] }, null)).toMatchObject({ tempC: 21, humidity: 45.5 })
  })

  it('reads a device through the encrypted API', async () => {
    const seen: { url: URL; headers: Record<string, string> }[] = []
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      const u = new URL(url)
      seen.push({ url: u, headers: init.headers })
      // Answer encrypted with this request's secret, as Tuya does
      const secret = secretFor(init.headers['X-requestId']!, hashKey(init.headers['X-requestId']!, 'refreshXYZ'))
      const result = u.pathname.endsWith('/specifications') ? { status: [] } : [device]
      return new Response(JSON.stringify({ success: true, result: encryptResult(JSON.stringify(result), secret) }))
    })
    const r = await tuyaReadSensor(creds, 'bf01')
    expect(r.tempC).toBe(21.4)
    expect(seen[0]!.url.pathname).toBe('/v1.0/m/life/ha/devices/detail')
    const rid = seen[0]!.headers['X-requestId']!
    const secret = secretFor(rid, hashKey(rid, 'refreshXYZ'))
    const enc = seen[0]!.url.searchParams.get('encdata')!
    // The query went out encrypted, and the sign covers it
    expect(aesGcmDecrypt(enc, secret)).toBe('{"devIds":"bf01"}')
    expect(seen[0]!.headers['X-sign']).toBe(restfulSign(hashKey(rid, 'refreshXYZ'), seen[0]!.headers, enc))
    expect(seen[0]!.headers['X-appKey']).toBe('HA_3y9q4ak7g4ephrvke')
  })

  it('names an expired sign-in', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: false, code: 1010, msg: 'token invalid' })))
    const err = await tuyaGet(creds, '/v1.0/m/life/users/homes').catch((e) => e)
    expect(err).toBeInstanceOf(TuyaError)
    expect(err.kind).toBe('auth')
  })
})

/** Tuya's answers are base64(nonce + ciphertext + tag) in one piece */
function encryptResult(plain: string, secret: string): string {
  const iv = Buffer.from('NONCENONCE12')
  const c = createCipheriv('aes-128-gcm', Buffer.from(secret), iv)
  return Buffer.concat([iv, c.update(plain, 'utf8'), c.final(), c.getAuthTag()]).toString('base64')
}
