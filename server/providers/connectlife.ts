import { constants, createHash, publicEncrypt, randomBytes } from 'node:crypto'
import { providerCall } from './http'

/**
 * Client for the ConnectLife cloud of Hisense (and Gorenje, ASKO): the app's own gateway, as the `connectlife`
 * Python library behind the ConnectLife integration for Home Assistant talks to it. There is no public API for
 * the app's gateway, so this can change with an app update.
 *
 * Login is four steps: e-mail and password at Gigya (SAP Customer Data Cloud, which holds the accounts), a JWT
 * from Gigya, an authorization code from ConnectLife's OAuth server for that JWT, and the tokens for the code.
 * Every gateway request then carries the access token, a nonce and an RSA-encrypted SHA-256 of its parameters.
 * Accounts made with Apple, Google or Facebook have no password at Gigya until one is set in the app.
 */

const GIGYA = 'https://accounts.eu1.gigya.com'
const GIGYA_API_KEY = '4_yhTWQmHFpZkQZDSV1uV-_A'
const OAUTH = 'https://oauth.hijuconn.com/oauth'
const CLIENT_ID = '5065059336212'
const CLIENT_SECRET = '07swfKgvJhC3ydOUS9YV_SwVz0i4LKqlOLGNUukYHVMsJRF1b-iWeUGcNlXyYCeK'
const REDIRECT_URI = 'https://api.connectlife.io/swagger/oauth2-redirect.html'
const GATEWAY = 'https://clife-eu-gateway.hijuconn.com'
const APP_ID = '47110565134383'
const APP_SECRET = 'yOzhz6junYno-nmULM3Wr7PU_dpSZN22ZdluvVWZ4uW5ZwwG8fIGCHTbrhcnU-iv'
const SIGN_SUFFIX = 'D9519A4B756946F081B7BB5B5E8D1197'
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyyWrNG6q475HIHu7sMVu
vHof6vlgPeixmxa4EL/UsvVvHPz33NnWoQetQqit9TBNzUjMXw0KlY9PXM4iqHUU
U+dSyNDq1jZWIiJ2C2FccppswJtIKL3NRMFvT9PFh6NlP/4FUcQKojgKFbF7Kacc
JPKYHlwaO7qgoIjLxAHlSOXGpucJcOkPzT2EqsSVnW8sn8kenvNmghXDayhgxsh6
AyxK4kehJplEnmX/iYCfNoFXknGcLqFWYccgBz3fybvx30C/0IgU1980L8QsUAv5
esZmN8ugnbRgLRxKRlkQQLxQAiZMZdKTAx665YflT3YMHJvEFE8c2XFgoxHzSMc4
BwIDAQAB
-----END PUBLIC KEY-----`

/** Gigya: the account has to accept updated terms in the app first */
const GIGYA_PENDING_REGISTRATION = 206001
/** Gigya: wrong e-mail or password */
const GIGYA_INVALID_LOGIN = 403042
/** Gateway: the access token is no longer valid */
const GATEWAY_INVALID_TOKEN = 100026
/** Gateway: the nonce was seen before; a new one is enough */
const GATEWAY_RANDSTR = 101005

export interface ConnectLifeCredentials {
  email: string
  password: string
}

export interface ConnectLifeSession {
  accessToken: string
  refreshToken: string | null
  /** When the access token should be renewed (ms) */
  expiresAt: number
}

export class ConnectLifeError extends Error {
  constructor(
    message: string,
    readonly code: number,
    /** auth: wrong e-mail or password; terms: accept the new terms in the app; session: sign in again; other */
    readonly kind: 'auth' | 'terms' | 'session' | 'other',
  ) {
    super(message)
  }
}

/** One appliance on the account, as the gateway lists it. Every status value is a string. */
export interface ConnectLifeAppliance {
  /** What the app shows and we key on */
  deviceId: string
  /** What commands address */
  puid: string
  name: string
  /** e.g. 030 for a tumble dryer */
  typeCode: string
  featureCode: string
  online: boolean
  status: Record<string, string>
}

async function form<T>(url: string, body: Record<string, string>): Promise<T> {
  const res = await providerCall('connectlife', (signal) => fetch(url, { method: 'POST', body: new URLSearchParams(body), signal }), { timeoutMs: 15_000 })
  const out = (await res.json().catch(() => null)) as T | null
  if (!out) throw new ConnectLifeError(`ConnectLife answered HTTP ${res.status}`, res.status, res.status === 401 ? 'session' : 'other')
  return out
}

/** The answer of the OAuth token endpoint, for a code or a refresh token */
function sessionFrom(r: { access_token?: string; refresh_token?: string; expires_in?: number | string }, now = Date.now()): ConnectLifeSession {
  if (!r.access_token) throw new ConnectLifeError('ConnectLife did not hand out a token', 0, 'session')
  // Renewed 90 s before it runs out, like the Python library
  const seconds = Number(r.expires_in ?? 3600)
  return { accessToken: r.access_token, refreshToken: r.refresh_token ?? null, expiresAt: now + Math.max(60, seconds - 90) * 1000 }
}

export async function connectLifeLogin(creds: ConnectLifeCredentials): Promise<ConnectLifeSession> {
  const login = await form<{ errorCode?: number; errorMessage?: string; errorDetails?: string; UID?: string; sessionInfo?: { cookieValue?: string } }>(
    `${GIGYA}/accounts.login`,
    { loginID: creds.email.trim(), password: creds.password, APIKey: GIGYA_API_KEY },
  )
  if (login.errorCode) {
    if (login.errorCode === GIGYA_PENDING_REGISTRATION) {
      throw new ConnectLifeError('Accept the updated terms in the ConnectLife app first (switch the app to English and restart it if they don’t show)', login.errorCode, 'terms')
    }
    if (login.errorCode === GIGYA_INVALID_LOGIN) {
      throw new ConnectLifeError(
        'ConnectLife did not accept this e-mail address and password. Signed up with Apple or Google? Set a password with “Forgot password” in the ConnectLife app.',
        login.errorCode,
        'auth',
      )
    }
    throw new ConnectLifeError(`ConnectLife: ${login.errorDetails || login.errorMessage || 'login failed'} (${login.errorCode})`, login.errorCode, 'auth')
  }
  const uid = login.UID
  const cookie = login.sessionInfo?.cookieValue
  if (!uid || !cookie) throw new ConnectLifeError('ConnectLife sent a login answer we cannot read', 0, 'other')

  const jwt = await form<{ id_token?: string; errorCode?: number }>(`${GIGYA}/accounts.getJWT`, { APIKey: GIGYA_API_KEY, login_token: cookie })
  if (!jwt.id_token) throw new ConnectLifeError('ConnectLife did not hand out a sign-in token', jwt.errorCode ?? 0, 'other')

  const authorize = await providerCall(
    'connectlife',
    (signal) =>
      fetch(`${OAUTH}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, idToken: jwt.id_token, response_type: 'code', thirdType: 'CDC', thirdClientId: uid }),
        signal,
      }),
    { timeoutMs: 15_000 },
  )
  const code = ((await authorize.json().catch(() => null)) as { code?: string } | null)?.code
  if (!code) throw new ConnectLifeError(`ConnectLife did not authorize the sign-in (HTTP ${authorize.status})`, authorize.status, 'other')

  const token = await form<{ access_token?: string; refresh_token?: string; expires_in?: number }>(`${OAUTH}/token`, {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code',
    code,
  })
  return sessionFrom(token)
}

/** A new access token for the refresh token; a session error when ConnectLife no longer takes it */
export async function connectLifeRefresh(s: ConnectLifeSession): Promise<ConnectLifeSession> {
  if (!s.refreshToken) throw new ConnectLifeError('No refresh token', 0, 'session')
  const r = await form<{ access_token?: string; refresh_token?: string; expires_in?: number }>(`${OAUTH}/token`, {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT_URI,
    grant_type: 'refresh_token',
    refresh_token: s.refreshToken,
  })
  const next = sessionFrom(r)
  return { ...next, refreshToken: next.refreshToken ?? s.refreshToken }
}

/** JSON as Python's json.dumps(separators=(',', ':')) writes it: non-ASCII escaped, which the signature depends on */
export function pyJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** The string that is hashed: the parameters sorted by name as key=value, joined by &, then the fixed suffix */
export function signingString(params: Record<string, unknown>): string {
  const parts = Object.keys(params)
    .filter((k) => k !== 'sign')
    .sort()
    .map((k) => {
      const v = params[k]
      return `${k}=${v !== null && typeof v === 'object' ? pyJson(v) : String(v)}`
    })
  return `${parts.join('&')}${SIGN_SUFFIX}`
}

/** The signature: the SHA-256 of the signing string, RSA-encrypted (PKCS#1 v1.5) with the gateway's public key */
export function signGateway(params: Record<string, unknown>): string {
  const digest = createHash('sha256').update(signingString(params)).digest()
  return publicEncrypt({ key: PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING }, digest).toString('base64')
}

function gatewayParams(s: ConnectLifeSession, payload: Record<string, unknown>, now = Date.now()): Record<string, unknown> {
  const params: Record<string, unknown> = {
    accessToken: s.accessToken,
    appId: APP_ID,
    appSecret: APP_SECRET,
    languageId: '12',
    randStr: randomBytes(16).toString('hex'),
    timeStamp: String(now),
    timezone: '1.0',
    version: '5.0',
    ...payload,
  }
  params.sign = signGateway(params)
  return params
}

interface GatewayAnswer {
  response?: { resultCode?: number | string | null; errorCode?: number; errorDesc?: string; deviceList?: unknown[]; [k: string]: unknown }
}

async function gateway(s: ConnectLifeSession, method: 'GET' | 'POST', path: string, payload: Record<string, unknown>, retry = true): Promise<NonNullable<GatewayAnswer['response']>> {
  const res = await providerCall(
    'connectlife',
    (signal) => {
      const params = gatewayParams(s, payload)
      if (method === 'GET') {
        const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
        return fetch(`${GATEWAY}${path}?${q}`, { signal })
      }
      return fetch(`${GATEWAY}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal })
    },
    { timeoutMs: 15_000 },
  )
  if (!res.ok) throw new ConnectLifeError(`ConnectLife answered HTTP ${res.status}`, res.status, res.status === 401 ? 'session' : 'other')
  const out = ((await res.json().catch(() => null)) as GatewayAnswer | null)?.response
  if (!out) throw new ConnectLifeError('ConnectLife sent an answer we cannot read', 0, 'other')
  if (out.resultCode === 0 || out.resultCode === '0' || out.resultCode == null) return out
  const code = Number(out.errorCode ?? 0)
  if (code === GATEWAY_RANDSTR && retry) return gateway(s, method, path, payload, false)
  throw new ConnectLifeError(`ConnectLife: ${out.errorDesc ?? 'error'} (${code})`, code, code === GATEWAY_INVALID_TOKEN ? 'session' : 'other')
}

export function parseAppliance(raw: Record<string, unknown>): ConnectLifeAppliance | null {
  if (raw.deviceId == null || raw.puid == null) return null
  const status: Record<string, string> = {}
  if (raw.statusList && typeof raw.statusList === 'object') for (const [k, v] of Object.entries(raw.statusList as Record<string, unknown>)) status[k] = String(v)
  return {
    deviceId: String(raw.deviceId),
    puid: String(raw.puid),
    name: String(raw.deviceNickName || raw.deviceTypeName || 'Appliance'),
    typeCode: String(raw.deviceTypeCode ?? ''),
    featureCode: String(raw.deviceFeatureCode ?? ''),
    // offlineState: 1 online, 0 offline
    online: String(raw.offlineState ?? '1') === '1',
    status,
  }
}

/** Every appliance on the account, each with its current status */
export async function connectLifeAppliances(s: ConnectLifeSession): Promise<ConnectLifeAppliance[]> {
  const r = await gateway(s, 'GET', '/clife-svc/pu/get_device_status_list', {})
  if (!Array.isArray(r.deviceList)) throw new ConnectLifeError('ConnectLife sent no appliance list', 0, 'other')
  return r.deviceList.map((d) => parseAppliance(d as Record<string, unknown>)).filter((a): a is ConnectLifeAppliance => !!a)
}

/** Set properties on an appliance, e.g. { Actions: '2' } to start a dryer that is ready for remote start */
export async function connectLifeSet(s: ConnectLifeSession, puid: string, properties: Record<string, string>): Promise<void> {
  await gateway(s, 'POST', '/device/pu/property/set', { puid, properties })
}

/**
 * What the appliance used per day (kWh, keyed 'YYYY-MM-DD' in the household's day) in the week, Monday to Sunday,
 * that holds `date`. The ConnectLife app's statistics come from here; the cloud fills it in from the appliance's
 * own meter, also for runs whose counter we never saw move. There is no day view: a day is read from the week.
 */
export async function connectLifeEnergyWeek(
  s: ConnectLifeSession,
  a: { puid: string; type: string; feature: string },
  date: string,
): Promise<Record<string, number>> {
  const d = new Date(`${date}T12:00:00Z`)
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000)
  const day = (t: Date) => t.toISOString().slice(0, 10)
  const r = await gateway(s, 'POST', '/clife-svc/pu/energyConsumptionCurve', {
    puid: a.puid,
    deviceType: a.type,
    featureCode: a.feature,
    statType: 'week',
    dateStart: day(monday),
    dateEnd: day(new Date(monday.getTime() + 6 * 86_400_000)),
    datePeriodEnd: date,
  })
  return parseEnergyCurve(r.resultData)
}

/** The per-day kWh out of an energyConsumptionCurve answer; values come as strings, an "all" key holds the total */
export function parseEnergyCurve(data: unknown): Record<string, number> {
  const curve = (data as { electricCurve?: unknown } | null)?.electricCurve
  const out: Record<string, number> = {}
  if (!curve || typeof curve !== 'object') return out
  for (const [k, v] of Object.entries(curve as Record<string, unknown>)) {
    const n = Number(v)
    if (/^\d{4}-\d{2}-\d{2}$/.test(k) && v !== '' && v != null && Number.isFinite(n) && n >= 0) out[k] = n
  }
  return out
}
