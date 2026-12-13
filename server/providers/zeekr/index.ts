import { randomUUID } from 'node:crypto'
import { appSignatureHeaders, encryptPassword, encryptVin, hmacHeaders } from './sign'

/**
 * Client for the Zeekr app API (the same undocumented gateway the Zeekr phone app uses),
 * ported from github.com/Fryyyyy/zeekr_ev_api. It logs in, lists the vehicles on the account
 * (including shared cars) and reads each car's status. It sends two kinds of command: the charge
 * limit (`zeekrSetChargeLimit`, set by hand from the Auto tab) and climate (`zeekrClimate`: the airco and
 * defrost, started by the departure schedule or by hand).
 *
 * The six signing secrets are extracted once from the Android app; see the project memory.
 * A region lookup picks the EU hosts and login server for EU accounts.
 */

const UA = 'okhttp/4.12.0'

const SEA_APP_SERVER = 'https://gateway-pub-hw-em-sg.zeekrlife.com/overseas-app/'
const EU_APP_SERVER = 'https://gateway-pub-azure.zeekr.eu/overseas-app/'
const EU_USERCENTER = 'https://gateway-pub-azure.zeekr.eu/zeekr-cuc-idaas/'

const URL_PATH = 'region/url'
const CHECKUSER_PATH = 'auth/checkUserV2'
const LOGIN_PATH = 'auth/loginByEmailEncrypt'
const USERINFO_PATH = 'user/info'
const PROTOCOL_PATH = 'protocol/service/getProtocol'
const INBOX_PATH = 'member/inbox/home'
const TSPCODE_PATH = 'user/tspCode'
const UPDATELANG_PATH = 'user/updateLanguage'
const BEARERLOGIN_PATH = 'ms-user-auth/v1.0/auth/login'
const VEHLIST_PATH = 'ms-app-bff/api/v4.0/veh/vehicle-list'
const VEHSTATUS_PATH = 'ms-vehicle-status/api/v1.0/vehicle/status/latest'
const VEHCHARGE_PATH = 'ms-vehicle-status/api/v1.0/vehicle/status/qrvs'
const CHARGELIMIT_PATH = 'ms-charge-manage/api/v1.0/charge/getLatestSoc'
const CHARGECONTROL_PATH = 'ms-charge-manage/api/v1.0/charge/control'
const REMOTECONTROL_PATH = 'ms-remote-control/v1.0/remoteControl/control'

/** Asks the user center for the TSP code (tspClientId); carried over from the global app, not yet seen in an EU capture */
const CLIENT_ID = '1JwLroFkFFIpgFGdTRrm4_nzkkwDkfHj7RxJQb7J8tc'

/**
 * Who the HMAC-signed calls say they come from: the EU app (com.zeekr.overseas 3.0.6), captured from it on
 * 2 Dec 2026. The user center (zeekr-cuc-idaas) checks these and answers code 1001 to the global app's values
 * (com.zeekr.global 1.4.1), which it accepted until that day.
 */
const EU_APP = {
  version: '3.0.6',
  clientId: '1d1921ad4d314ab7b0042a2fe0f479c3',
  appAuthorization: '1009',
  msgAppId: '10008',
  msgClientId: '1009',
  tenantCode: '3300671070785540000',
}

const REGION_LOGIN_SERVERS: Record<string, string> = {
  SEA: 'https://sea-snc-tsp-api-gw.zeekrlife.com/',
  UAE: 'https://me-snc-tsp-api-gw.zeekrlife.com/',
  LA: 'https://la-snc-tsp-api-gw.zeekrlife.com/',
  EU: 'https://eu-snc-tsp-api-gw.zeekrlife.com/',
}

function defaultHeaders(countryCode: string): Record<string, string> {
  return {
    'accept-encoding': 'gzip',
    'accept-language': 'en-AU',
    'app-authorization': EU_APP.appAuthorization,
    'app-code': '32816dbd-ff17-47b7-e250-5dae7d9f8cd4',
    appcode: 'eu-app',
    appid: 'TSP',
    appsecret: 'zeekr_tis',
    appversion: EU_APP.version,
    'call-source': 'android',
    'client-id': EU_APP.clientId,
    'Content-Type': 'application/json; charset=UTF-8',
    country: countryCode,
    // The user center answers 1001 to the x86 emulator's name (seen 3 Dec 2026); any phone name passes
    'device-name': 'Pixel 7',
    'device-type': 'app',
    language: 'en',
    msgappid: EU_APP.msgAppId,
    msgclientid: EU_APP.msgClientId,
    registcountry: countryCode,
    'tmp-tenant-code': EU_APP.tenantCode,
    'user-agent': `Device/GoogleAppName/com.zeekr.overseasAppVersion/${EU_APP.version}Platform/androidOSVersion/16Ditto/true`,
  }
}

function loggedInHeaders(deviceId: string, projectId: string, bearer: string): Record<string, string> {
  return {
    'Accept-Encoding': 'gzip',
    'ACCEPT-LANGUAGE': 'en-AU',
    AppId: 'ONEX97FB91F061405',
    authorization: bearer,
    'Content-Type': 'application/json; charset=UTF-8',
    'user-agent': UA,
    'X-API-SIGNATURE-VERSION': '2.0',
    'X-APP-ID': 'ZEEKRCNCH001M0001',
    'x-app-os-version': '',
    'x-device-id': deviceId,
    'x-p': 'Android',
    'X-PLATFORM': 'APP',
    'X-PROJECT-ID': projectId,
  }
}

export interface ZeekrCredentials {
  username: string
  password: string
  hmacAccessKey: string
  hmacSecretKey: string
  passwordPublicKey: string
  prodSecret: string
  vinKey: string
  vinIv: string
  /** Account country, used to pick the gateway region. Default NL (EU). */
  countryCode?: string
}

/** A logged-in session, cached in memory and reused until the token expires. */
export interface ZeekrSession {
  authToken: string
  bearerToken: string
  appServerHost: string
  userCenterHost: string
  regionCode: string
  regionLoginServer: string
  deviceId: string
  projectId: string
}

export interface VehicleSummary {
  vin: string
  name: string
  model: string | null
  plateNo: string | null
  raw: Record<string, unknown>
}

export interface VehicleReading {
  soc: number | null // 0-1
  rangeKm: number | null
  charging: boolean
  pluggedIn: boolean
  chargePowerW: number | null
  targetSoc: number | null // 0-1
  lat: number | null
  lon: number | null
  online: boolean
  statusAt: string | null
  /** Extra live data, sent on to ABRP; each is null when the car doesn't report it */
  speedKmh?: number | null
  /** true while the car is switched on to drive ('engine-running'), false when off, null when unknown */
  driving?: boolean | null
  odometerKm?: number | null
  headingDeg?: number | null
  altitudeM?: number | null
  extTempC?: number | null
  cabinTempC?: number | null
  /** true while the car preconditions the cabin (started from the app, WattsWise or the car's own schedule) */
  climateOn?: boolean | null
  /** kPa, front-left / front-right / rear-left / rear-right (left-hand drive) */
  tyresKpa?: { fl: number | null; fr: number | null; rl: number | null; rr: number | null } | null
}

class ZeekrError extends Error {}

type Json = Record<string, any>

const asNum = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : null
}

const HTTP_STATUS = Symbol('httpStatus')

async function sendJson(url: string, method: string, headers: Record<string, string>, body?: string): Promise<Json> {
  // A hung request would hold the vehicles job (and its database connection) indefinitely
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(30_000) })
  const text = await res.text()
  let data: Json
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ZeekrError(`Zeekr ${method} ${new URL(url).pathname}: non-JSON response (HTTP ${res.status})`)
  }
  if (data && typeof data === 'object') Object.defineProperty(data, HTTP_STATUS, { value: res.status })
  return data
}


/** What Zeekr said when it refused a call: its code and message, and the HTTP status when it wasn't 200 */
export function zeekrRefusal(res: Json): string {
  const status = (res as { [HTTP_STATUS]?: number })[HTTP_STATUS]
  const parts = [res.code, res.msg ?? res.message].filter((p) => p != null && p !== '').map(String)
  if (status && status !== 200) parts.push(`HTTP ${status}`)
  return parts.length ? parts.join(' ') : 'no reason given'
}

/** HMAC-signed call (login / user-center flow). */
async function hmacCall(creds: ZeekrCredentials, authToken: string | undefined, method: string, url: string, body?: Json): Promise<Json> {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const headers = { ...defaultHeaders(creds.countryCode || 'NL') }
  if (authToken) headers.authorization = authToken
  Object.assign(headers, hmacHeaders(method, url, payload, creds.hmacAccessKey, creds.hmacSecretKey))
  return sendJson(url, method, headers, body === undefined ? undefined : payload)
}

/** App-signed call (bearer-token flow: bearer login, vehicle list and status). */
async function appCall(
  creds: ZeekrCredentials,
  session: Pick<ZeekrSession, 'bearerToken' | 'deviceId' | 'projectId'>,
  method: string,
  url: string,
  body?: Json,
  vin?: string,
): Promise<Json> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const headers = loggedInHeaders(session.deviceId, session.projectId, session.bearerToken)
  if (vin) headers['X-VIN'] = encryptVin(vin, creds.vinKey, creds.vinIv)
  const signed = appSignatureHeaders(method, url, headers, payload, creds.prodSecret)
  return sendJson(url, method, signed, payload)
}

async function resolveRegion(creds: ZeekrCredentials): Promise<{ appServerHost: string; userCenterHost: string; regionCode: string }> {
  const country = (creds.countryCode || 'NL').toLowerCase()
  try {
    const seaList = await hmacCall(creds, undefined, 'GET', `${SEA_APP_SERVER}${URL_PATH}`)
    if (seaList.success) {
      for (const block of (seaList.data as Json[]) ?? []) {
        if (String(block.countryCode ?? '').toLowerCase() === country) {
          const url = block.url ?? {}
          const host = (h: string) => (h.endsWith('/') ? h : `${h}/`)
          return {
            appServerHost: host(String(url.appServerUrl ?? '')),
            userCenterHost: host(String(url.userCenterUrl ?? '')),
            regionCode: String(block.regionCode ?? 'SEA'),
          }
        }
      }
    }
  } catch {
    // SEA gateway unreachable: fall through to the EU hosts, which is what EU accounts use.
  }
  // Not in the SEA list (or it was unreachable): assume EU, the only other region we support.
  return { appServerHost: EU_APP_SERVER, userCenterHost: EU_USERCENTER, regionCode: 'EU' }
}

/** Runs the full login handshake and returns a session with a bearer token. */
export async function zeekrLogin(creds: ZeekrCredentials): Promise<ZeekrSession> {
  const { appServerHost, userCenterHost, regionCode } = await resolveRegion(creds)
  const regionLoginServer = REGION_LOGIN_SERVERS[regionCode]
  if (!regionLoginServer) throw new ZeekrError(`No login server for region ${regionCode}`)
  const projectId = regionCode === 'EU' ? 'ZEEKR_EU' : regionCode === 'LA' ? 'ZEEKR_LA' : 'ZEEKR_SEA'
  const deviceId = randomUUID()

  const check = await hmacCall(creds, undefined, 'POST', `${userCenterHost}${CHECKUSER_PATH}`, { email: creds.username, checkType: '1' })
  // Only a pre-check the app makes before the real login. Since 2 Dec 2026 Zeekr answers it with code 1001 for an
  // account that signs in fine in the Zeekr app, so a refusal here no longer stops us: the login itself decides.
  const checkRefusal = check.success ? undefined : zeekrRefusal(check)

  const login = await hmacCall(creds, undefined, 'POST', `${userCenterHost}${LOGIN_PATH}`, {
    code: '',
    codeId: '',
    email: creds.username,
    password: encryptPassword(creds.password, creds.passwordPublicKey),
  })
  if (!login.success) {
    const pre = checkRefusal ? ` (account check: ${checkRefusal})` : ''
    throw new ZeekrError(`Login failed: ${zeekrRefusal(login)}${pre}`)
  }
  const authToken = login.data?.tokenValue
  if (!authToken) throw new ZeekrError('Login returned no token')

  // Best-effort side calls the app makes; failures here do not stop login.
  await hmacCall(creds, authToken, 'POST', `${userCenterHost}${USERINFO_PATH}`).catch(() => undefined)
  await hmacCall(creds, authToken, 'POST', `${appServerHost}${PROTOCOL_PATH}`, { country: creds.countryCode || 'NL' }).catch(() => undefined)
  await hmacCall(creds, authToken, 'GET', `${appServerHost}${INBOX_PATH}`).catch(() => undefined)

  // The TSP side checks the code against its own client (the id that always worked); the EU app's id only as fallback.
  // With the EU id first, the bearer login answered 015026 "calling user-center-user-service failed" (3 Dec 2026).
  let tsp = await hmacCall(creds, authToken, 'GET', `${userCenterHost}${TSPCODE_PATH}?tspClientId=${CLIENT_ID}`)
  if (!tsp.data?.code) tsp = await hmacCall(creds, authToken, 'GET', `${userCenterHost}${TSPCODE_PATH}?tspClientId=${EU_APP.clientId}`)
  const tspCode = tsp.data?.code
  if (!tspCode) throw new ZeekrError(`Could not fetch the TSP code: ${zeekrRefusal(tsp)}`)
  await hmacCall(creds, authToken, 'GET', `${userCenterHost}${UPDATELANG_PATH}?language=en`).catch(() => undefined)

  const bearerBody = {
    identifier: tspCode,
    identityType: 10,
    // Like device-name: the user center refuses the x86 emulator, and the bearer login passes these on to it
    loginDeviceId: 'google-Pixel 7-36-16',
    loginDeviceJgId: '',
    loginDeviceType: 1,
    loginPhoneBrand: 'google',
    loginPhoneModel: 'Pixel 7',
    loginSystem: 'Android',
  }
  const bearer = await appCall(creds, { bearerToken: '', deviceId, projectId }, 'POST', `${regionLoginServer}${BEARERLOGIN_PATH}`, bearerBody)
  if (!bearer.success) throw new ZeekrError(`Bearer login failed: ${zeekrRefusal(bearer)}`)
  const bearerToken = bearer.data?.accessToken
  if (!bearerToken) throw new ZeekrError('Bearer login returned no access token')

  return { authToken, bearerToken, appServerHost, userCenterHost, regionCode, regionLoginServer, deviceId, projectId }
}

export async function zeekrVehicleList(creds: ZeekrCredentials, session: ZeekrSession): Promise<VehicleSummary[]> {
  const res = await appCall(creds, session, 'GET', `${session.regionLoginServer}${VEHLIST_PATH}?needSharedCar=true`)
  if (!res.success) throw new ZeekrError(`Vehicle list failed: ${zeekrRefusal(res)}`)
  return ((res.data as Json[]) ?? []).map((v) => ({
    vin: String(v.vin),
    name: String(v.seriesName || v.vehicleName || v.modelName || v.plateNo || v.vin),
    model: (v.seriesName || v.modelName || v.vehicleModelName || null) as string | null,
    plateNo: (v.plateNo ?? null) as string | null,
    raw: v,
  }))
}

/**
 * Reads one car's status, charging status and target SoC. Throws when the status call is refused.
 * `light` (the live reads while driving) makes only the status call: no charge power unless plugged in, no target SoC.
 */
export async function zeekrVehicleReading(creds: ZeekrCredentials, session: ZeekrSession, vin: string, opts: { light?: boolean } = {}): Promise<VehicleReading> {
  const status = await appCall(creds, session, 'GET', `${session.regionLoginServer}${VEHSTATUS_PATH}?latest=false&target=new`, undefined, vin)
  if (!status.success) throw new ZeekrError(`Vehicle status failed: ${zeekrRefusal(status)}`)
  const data: Json = status.data ?? {}
  const ev: Json = data.additionalVehicleStatus?.electricVehicleStatus ?? {}
  const basic: Json = data.basicVehicleStatus ?? {}
  const pos: Json = basic.position ?? {}

  const chargerState = asNum(ev.chargerState)
  const charging = chargerState != null && [1, 2, 15].includes(chargerState)
  const pluggedIn = !!asNum(ev.statusOfChargerConnection)

  let chargePowerW: number | null = null
  if (!opts.light || pluggedIn) {
    try {
      const charge = await appCall(creds, session, 'GET', `${session.regionLoginServer}${VEHCHARGE_PATH}`, undefined, vin)
      const kw = asNum(charge.success ? charge.data?.chargePower : null)
      if (kw != null) chargePowerW = Math.round(kw * 1000)
    } catch {
      // charging-status endpoint is only meaningful while plugged in; ignore failures
    }
  }

  let targetSoc: number | null = null
  if (!opts.light) {
    try {
      const limit = await appCall(creds, session, 'GET', `${session.regionLoginServer}${CHARGELIMIT_PATH}`, undefined, vin)
      const raw = asNum(limit.success ? limit.data?.soc : null)
      if (raw != null) targetSoc = raw / 1000 // API returns percent x 10 (e.g. 800 -> 80% -> 0.8)
    } catch {
      // ignore
    }
  }


  const socPct = asNum(ev.chargeLevel)
  return {
    soc: socPct != null ? socPct / 100 : null,
    rangeKm: asNum(ev.distanceToEmptyOnBatteryOnly),
    charging,
    pluggedIn,
    chargePowerW,
    targetSoc,
    lat: asNum(pos.latitude),
    lon: asNum(pos.longitude),
    online: status.success === true,
    statusAt: data.updateTime ? String(data.updateTime) : null,
    ...zeekrExtras(data),
  }
}

/** The charge limits the Zeekr app offers: 50% to 100% in steps of 5 */
export const isChargeLimitPct = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 50 && v <= 100 && v % 5 === 0

/**
 * The charge-control command that sets the charge limit, as github.com/Fryyyyy/zeekr_homeassistant sends it:
 * service RCS with the limit in percent x 10 (75% -> "750").
 */
export function chargeLimitCommand(pct: number): Json {
  return {
    command: 'start',
    serviceId: 'RCS',
    setting: {
      serviceParameters: [
        { key: 'soc', value: String(Math.round(pct * 10)) },
        { key: 'rcs.setting', value: '1' },
        { key: 'altCurrent', value: '1' },
      ],
    },
  }
}

/** Sets the car's charge limit (percent, 50-100). Throws when the gateway refuses it. */
export async function zeekrSetChargeLimit(creds: ZeekrCredentials, session: ZeekrSession, vin: string, pct: number): Promise<void> {
  if (!isChargeLimitPct(pct)) throw new ZeekrError(`Bad charge limit ${pct}`)
  const res = await appCall(creds, session, 'POST', `${session.regionLoginServer}${CHARGECONTROL_PATH}`, chargeLimitCommand(pct), vin)
  if (!res.success) throw new ZeekrError(`Setting the charge limit failed: ${zeekrRefusal(res)}`)
}

/** The cabin temperatures the Zeekr app offers, °C, in steps of 0.5 */
export const CLIMATE_MIN_C = 16
export const CLIMATE_MAX_C = 28
export const isClimateTemp = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= CLIMATE_MIN_C && v <= CLIMATE_MAX_C && Number.isInteger(v * 2)

/**
 * The climate command, as github.com/Fryyyyy/zeekr_homeassistant sends it: service ZAF, key AC with the cabin
 * temperature and how many minutes it runs; AC false switches it off again.
 */
export function climateCommand(on: true, tempC: number, durationMin: number): Json
export function climateCommand(on: false): Json
export function climateCommand(on: boolean, tempC?: number, durationMin?: number): Json {
  const serviceParameters = on
    ? [
        { key: 'AC', value: 'true' },
        { key: 'AC.temp', value: Number(tempC).toFixed(1) },
        { key: 'AC.duration', value: String(Math.round(Number(durationMin))) },
      ]
    : [{ key: 'AC', value: 'false' }]
  return { command: 'start', serviceId: 'ZAF', setting: { serviceParameters } }
}

/** Windscreen defrost, also service ZAF (key DF, level 2 as zeekr_homeassistant sends it) */
export function defrostCommand(on: boolean): Json {
  const serviceParameters = on ? [{ key: 'DF', value: 'true' }, { key: 'DF.level', value: '2' }] : [{ key: 'DF', value: 'false' }]
  return { command: 'start', serviceId: 'ZAF', setting: { serviceParameters } }
}

/** Seat heating codes, as zeekr_homeassistant sends them (left-hand drive) */
export const SEAT_CODES = { driver: 'SH.11', passenger: 'SH.19', rearLeft: 'SH.21', rearRight: 'SH.29' } as const
export type Seat = keyof typeof SEAT_CODES

/** Seat heating on one seat, level 1-3 for durationMin minutes; level 0 switches it off */
export function seatHeatCommand(seat: Seat, level: number, durationMin: number): Json {
  const code = SEAT_CODES[seat]
  const serviceParameters =
    level > 0
      ? [
          { key: code, value: 'true' },
          { key: `${code}.level`, value: String(Math.min(3, Math.max(1, Math.round(level)))) },
          { key: `${code}.duration`, value: String(Math.round(durationMin)) },
        ]
      : [{ key: code, value: 'false' }]
  return { command: 'start', serviceId: 'ZAF', setting: { serviceParameters } }
}

/** Steering wheel heating for durationMin minutes, or off */
export function wheelHeatCommand(on: boolean, durationMin = 15): Json {
  const serviceParameters = on
    ? [
        { key: 'SW', value: 'true' },
        { key: 'SW.duration', value: String(Math.round(durationMin)) },
      ]
    : [{ key: 'SW', value: 'false' }]
  return { command: 'start', serviceId: 'ZAF', setting: { serviceParameters } }
}

/** Sends a remote-control command (climateCommand, defrostCommand) to the car. Throws when the gateway refuses it. */
export async function zeekrRemoteControl(creds: ZeekrCredentials, session: ZeekrSession, vin: string, cmd: Json): Promise<void> {
  const res = await appCall(creds, session, 'POST', `${session.regionLoginServer}${REMOTECONTROL_PATH}`, cmd, vin)
  if (!res.success) throw new ZeekrError(`Remote control (${cmd.serviceId}) failed: ${zeekrRefusal(res)}`)
}

/**
 * The extra fields ABRP can use, read defensively: field names follow github.com/Fryyyyy/zeekr_homeassistant,
 * and a car or firmware that leaves one out just gives null.
 */
export function zeekrExtras(data: Json): Pick<VehicleReading, 'speedKmh' | 'driving' | 'odometerKm' | 'headingDeg' | 'altitudeM' | 'extTempC' | 'cabinTempC' | 'climateOn' | 'tyresKpa'> {
  const basic: Json = data.basicVehicleStatus ?? {}
  const pos: Json = basic.position ?? {}
  const add: Json = data.additionalVehicleStatus ?? {}
  const maint: Json = add.maintenanceStatus ?? {}
  const climate: Json = add.climateStatus ?? {}
  const engine = typeof basic.engineStatus === 'string' ? basic.engineStatus.trim().toLowerCase() : null
  const tyres = {
    fl: asNum(maint.tyreStatusDriver),
    fr: asNum(maint.tyreStatusPassenger),
    rl: asNum(maint.tyreStatusDriverRear),
    rr: asNum(maint.tyreStatusPassengerRear),
  }
  return {
    speedKmh: asNum(basic.speed),
    driving: engine === 'engine-running' ? true : engine ? false : null,
    odometerKm: asNum(maint.odometer),
    headingDeg: asNum(pos.direction),
    altitudeM: asNum(pos.altitude),
    extTempC: asNum(climate.exteriorTemp),
    cabinTempC: asNum(climate.interiorTemp),
    climateOn: climate.preClimateActive == null ? null : ['true', '1'].includes(String(climate.preClimateActive).toLowerCase()),
    tyresKpa: Object.values(tyres).some((v) => v != null) ? tyres : null,
  }
}
