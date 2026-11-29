import { createCipheriv, createDecipheriv, createHash, createHmac, randomInt, randomUUID } from 'node:crypto'
import { providerCall } from './http'

/**
 * Tuya's Smart Life sharing API, the one Home Assistant's Tuya integration uses (tuya-device-sharing-sdk 0.2.x):
 * no developer account. The owner types the User Code from the Smart Life app (Me > Settings > Account and
 * Security), scans a QR code with the app, and Tuya hands out a token for that account. Every request after
 * that has its query and body AES-GCM encrypted and is signed with a key made from the refresh token.
 *
 * Unofficial for anything but Home Assistant: it signs in with Home Assistant's app key and can stop working
 * when Tuya changes it.
 */
const LOGIN_BASE = 'https://apigw.iotbing.com'
export const TUYA_CLIENT_ID = 'HA_3y9q4ak7g4ephrvke'
const TUYA_SCHEMA = 'haauthorize'

/** What the scan gives; kept encrypted, the refresh token changes on every refresh */
export interface TuyaCredentials {
  userCode: string
  accessToken?: string
  refreshToken?: string
  /** ms since epoch */
  expiresAt?: number
  uid?: string
  /** The regional API, e.g. https://apigw.tuyaeu.com */
  endpoint?: string
  terminalId?: string
}

/** A temperature/humidity sensor's reading */
export interface IndoorReading {
  id: string
  name: string
  online: boolean
  tempC: number | null
  humidity: number | null
  battery: number | null
}

/** `auth`: the sign-in is gone (scan again); `other`: anything else */
export class TuyaError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'other',
    readonly code?: number | string,
  ) {
    super(message)
  }
}

// 1010 token invalid, 1011 token expired, 1012 token status invalid, 1013 request time invalid, 1004 sign invalid
const AUTH_CODES = new Set(['1004', '1010', '1011', '1012', '1013', '2406'])

/** The QR code's text for the Smart Life app */
export const qrText = (qrToken: string) => `tuyaSmart--qrLogin?token=${qrToken}`

async function json(res: Response): Promise<Record<string, any>> {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    throw new TuyaError(`Tuya: ${text.slice(0, 120) || `HTTP ${res.status}`}`, 'other')
  }
}

function fail(data: Record<string, any>, status: number): never {
  const code = data.code ?? undefined
  const why = data.msg ?? `HTTP ${status}`
  throw new TuyaError(`Tuya: ${why}${code !== undefined ? ` (${code})` : ''}`, AUTH_CODES.has(String(code)) ? 'auth' : 'other', code)
}

/** Step 1: a QR token for this User Code */
export async function tuyaQrToken(userCode: string): Promise<string> {
  const q = new URLSearchParams({ clientid: TUYA_CLIENT_ID, usercode: userCode, schema: TUYA_SCHEMA })
  const res = await providerCall('tuya', (signal) => fetch(`${LOGIN_BASE}/v1.0/m/life/home-assistant/qrcode/tokens?${q}`, { method: 'POST', signal }), { retries: 1, timeoutMs: 15_000 })
  const data = await json(res)
  if (!res.ok || !data.success || !data.result?.qrcode) fail(data, res.status)
  return String(data.result.qrcode)
}

/** Step 2, polled: null until the QR code has been scanned and confirmed in the app */
export async function tuyaLoginResult(qrToken: string, userCode: string): Promise<TuyaCredentials | null> {
  const q = new URLSearchParams({ clientid: TUYA_CLIENT_ID, usercode: userCode })
  const res = await providerCall('tuya', (signal) => fetch(`${LOGIN_BASE}/v1.0/m/life/home-assistant/qrcode/tokens/${encodeURIComponent(qrToken)}?${q}`, { signal }), { retries: 1, timeoutMs: 15_000 })
  const data = await json(res)
  if (!res.ok || !data.success) return null
  const r = data.result ?? {}
  if (!r.access_token || !r.endpoint) return null
  return {
    userCode,
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    expiresAt: Number(data.t ?? Date.now()) + Number(r.expire_time ?? 0) * 1000,
    uid: r.uid,
    endpoint: String(r.endpoint).replace(/\/$/, ''),
    terminalId: r.terminal_id,
  }
}

// --- the encrypted API (customerapi.py) ---

const NONCE_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'
const randomNonce = (n = 12) => Array.from({ length: n }, () => NONCE_CHARS[randomInt(NONCE_CHARS.length)]).join('')

/** md5(requestId + refreshToken), hex: the signing key */
export const hashKey = (rid: string, refreshToken: string) => createHash('md5').update(rid + refreshToken).digest('hex')

/** The AES-128 key: the first 16 hex characters of HMAC-SHA256(requestId, hashKey), with an empty sid */
export const secretFor = (rid: string, key: string) => createHmac('sha256', rid).update(key).digest('hex').slice(0, 16)

/** base64(nonce) + base64(ciphertext + tag), exactly as the SDK concatenates them */
export function aesGcmEncrypt(plain: string, secret: string, nonce = randomNonce()): string {
  const iv = Buffer.from(nonce, 'utf8')
  const c = createCipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), iv)
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()])
  return iv.toString('base64') + enc.toString('base64')
}

/** The answer's result: base64 of nonce (12) + ciphertext + tag (16) */
export function aesGcmDecrypt(data: string, secret: string): string {
  const raw = Buffer.from(data, 'base64')
  const d = createDecipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8')
}

/** HMAC-SHA256(hashKey) of the non-empty X- headers as k=v joined by ||, then the encrypted query and body */
export function restfulSign(key: string, headers: Record<string, string>, queryEnc = '', bodyEnc = ''): string {
  const parts = ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token'].filter((h) => headers[h]).map((h) => `${h}=${headers[h]}`)
  return createHmac('sha256', key).update(parts.join('||') + queryEnc + bodyEnc).digest('hex')
}

/** One call to the regional API with the account's token. Returns the decrypted result. */
export async function tuyaGet<T>(creds: TuyaCredentials, path: string, params?: Record<string, string>): Promise<T> {
  if (!creds.endpoint || !creds.accessToken || creds.refreshToken === undefined) throw new TuyaError('Tuya: not signed in', 'auth')
  let secret = ''
  const res = await providerCall(
    'tuya',
    (signal) => {
      const rid = randomUUID()
      const key = hashKey(rid, creds.refreshToken!)
      secret = secretFor(rid, key)
      const queryEnc = params && Object.keys(params).length ? aesGcmEncrypt(JSON.stringify(params), secret) : ''
      const headers: Record<string, string> = { 'X-appKey': TUYA_CLIENT_ID, 'X-requestId': rid, 'X-sid': '', 'X-time': String(Date.now()), 'X-token': creds.accessToken! }
      headers['X-sign'] = restfulSign(key, headers, queryEnc)
      const url = `${creds.endpoint}${path}${queryEnc ? `?${new URLSearchParams({ encdata: queryEnc })}` : ''}`
      return fetch(url, { headers, signal })
    },
    { retries: 1, timeoutMs: 15_000 },
  )
  const data = await json(res)
  if (!res.ok || !data.success) fail(data, res.status)
  if (data.result === undefined || data.result === null || data.result === '') return data.result as T
  const plain = aesGcmDecrypt(String(data.result), secret)
  try {
    return JSON.parse(plain) as T
  } catch {
    return plain as T
  }
}

/** A new access and refresh token; the old refresh token stops working, so the caller must save these */
export async function tuyaRefresh(creds: TuyaCredentials): Promise<TuyaCredentials> {
  const r = await tuyaGet<{ accessToken: string; refreshToken: string; expireTime: number; uid: string }>(creds, `/v1.0/m/token/${encodeURIComponent(creds.refreshToken!)}`)
  return { ...creds, accessToken: r.accessToken, refreshToken: r.refreshToken, expiresAt: Date.now() + Number(r.expireTime) * 1000, uid: r.uid ?? creds.uid }
}

/** Whether the token is (nearly) expired and needs a refresh first */
export const needsRefresh = (creds: TuyaCredentials, now = Date.now()) => !creds.expiresAt || creds.expiresAt - 60_000 <= now

interface TuyaDevice {
  id: string
  name?: string
  online?: boolean
  category?: string
  status?: { code: string; value: unknown }[]
}

interface TuyaSpec {
  status?: { code: string; type?: string; values?: string }[]
}

const TEMP_CODES = ['va_temperature', 'temp_current', 'temp_indoor', 'temp_value']
const HUMIDITY_CODES = ['va_humidity', 'humidity_value', 'humidity_indoor', 'humidity_current']
const BATTERY_CODES = ['battery_percentage', 'va_battery', 'battery_value']

/** How many decimals a code's integer carries, from the device's specification (`scale`) */
export function scales(spec: TuyaSpec | null): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of spec?.status ?? []) {
    try {
      const v = s.values ? JSON.parse(s.values) : {}
      if (typeof v.scale === 'number') out[s.code] = v.scale
    } catch {
      // A spec value that isn't JSON: no scale for that code
    }
  }
  return out
}

function scaled(code: string, raw: number, sc: Record<string, number>, fallback: (v: number) => number): number {
  const s = sc[code]
  const v = s === undefined ? fallback(raw) : raw / 10 ** s
  return Math.round(v * 10) / 10
}

const firstNumber = (status: Map<string, unknown>, codes: string[]) => {
  for (const c of codes) {
    const v = status.get(c)
    if (typeof v === 'number') return { code: c, value: v }
  }
  return null
}

export const hasTemperature = (d: TuyaDevice) => (d.status ?? []).some((s) => TEMP_CODES.includes(s.code) && typeof s.value === 'number')

/** The temperature, humidity and battery out of a device's status. Without a specification, tenths are guessed from the size of the number. */
export function parseReading(device: TuyaDevice, spec: TuyaSpec | null): IndoorReading {
  const status = new Map((device.status ?? []).map((s) => [s.code, s.value]))
  const sc = scales(spec)
  const t = firstNumber(status, TEMP_CODES)
  const h = firstNumber(status, HUMIDITY_CODES)
  const b = firstNumber(status, BATTERY_CODES)
  return {
    id: device.id,
    name: device.name ?? 'Tuya',
    online: device.online ?? true,
    // Room temperatures above 60 °C don't happen: a bigger number is in tenths
    tempC: t ? scaled(t.code, t.value, sc, (v) => (Math.abs(v) > 60 ? v / 10 : v)) : null,
    humidity: h ? scaled(h.code, h.value, sc, (v) => (v > 100 ? v / 10 : v)) : null,
    battery: b ? scaled(b.code, b.value, sc, (v) => v) : null,
  }
}

/** Every device in every home of the account that reports a temperature */
export async function tuyaSensors(creds: TuyaCredentials): Promise<{ id: string; name: string }[]> {
  const homes = await tuyaGet<{ ownerId: string | number; name: string }[]>(creds, '/v1.0/m/life/users/homes')
  const out: { id: string; name: string }[] = []
  for (const h of homes ?? []) {
    const devices = await tuyaGet<TuyaDevice[]>(creds, '/v1.0/m/life/ha/home/devices', { homeId: String(h.ownerId) })
    for (const d of devices ?? []) if (hasTemperature(d)) out.push({ id: d.id, name: d.name ?? d.id })
  }
  return out
}

/** Read one sensor: its status, scaled with its specification (optional: without it the scale is guessed) */
export async function tuyaReadSensor(creds: TuyaCredentials, deviceId: string): Promise<IndoorReading> {
  const [device] = await tuyaGet<TuyaDevice[]>(creds, '/v1.0/m/life/ha/devices/detail', { devIds: deviceId })
  if (!device) throw new TuyaError('Tuya: the sensor is no longer on this account', 'other')
  const spec = await tuyaGet<TuyaSpec>(creds, `/v1.1/m/life/${encodeURIComponent(deviceId)}/specifications`).catch((err) => {
    if (err instanceof TuyaError && err.kind === 'auth') throw err
    return null
  })
  return parseReading(device, spec)
}
