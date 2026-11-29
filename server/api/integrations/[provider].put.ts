import { eq } from 'drizzle-orm'
import { type Provider, vehicles } from '../../db/schema'
import { type TibberHome, tibberHomes, type TibberCredentials } from '../../providers/tibber'
import { abrpCheckKey } from '../../providers/abrp'
import { forgetTibberApp } from '../../providers/tibberApp'
import { readHue } from '../../services/hue'
import { readCameras } from '../../services/nest'
import { readSpeakers } from '../../services/sonos'
import { getIntegration, markIntegration, saveIntegration, updateIntegration } from '../../services/integrations'
import { locationFromTibber } from '../../services/location'
import { assertExperimental } from '../../services/experimental'
import { refreshPrices } from '../../services/prices'
import { assertVerified } from '../../services/verify'
import { syncEcoFlowDevices } from '../../services/ecoflow'
import { syncPulse } from '../../services/pulse'
import { forgetSolarEdge, testSolarEdge } from '../../services/solaredge'
import { refreshIrradiance } from '../../services/solarForecast'
import { runStrategy } from '../../services/strategy'
import { syncTibberApp } from '../../services/tibberEv'
import { readZeekrVehicles, syncZeekrVehicles } from '../../services/zeekr'
import { stopMidea, syncMidea } from '../../services/midea'
import { startTuyaLogin, testTuya } from '../../services/tuya'
import { stopDryer, syncConnectLife } from '../../services/dryer'

const FIELDS: Record<Provider, string[]> = {
  tibber: ['token'],
  solaredge: ['clientId', 'clientSecret'],
  ecoflow_official: ['accessKey', 'secretKey'],
  zeekr: ['username', 'password', 'hmacAccessKey', 'hmacSecretKey', 'passwordPublicKey', 'prodSecret', 'vinKey', 'vinIv'],
  tibber_app: ['email', 'password'],
  hue: ['clientId', 'clientSecret'],
  nest: ['projectId', 'clientId', 'clientSecret'],
  sonos: ['clientId', 'clientSecret'],
  abrp: ['apiKey'],
  midea: ['email', 'password'],
  tuya: ['userCode'],
  connectlife: ['email', 'password'],
}

/** Settings in `meta` the client may set, per provider, each with its check. Anything else in body.meta is ignored. */
const CLIENT_META: Partial<Record<Provider, Record<string, (v: unknown) => boolean>>> = {
  tibber: { homeId: (v) => typeof v === 'string' && v.length > 0 && v.length <= 100 },
}

function clientMeta(provider: Provider, meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== 'object') return {}
  const allowed = CLIENT_META[provider] ?? {}
  return Object.fromEntries(Object.entries(meta as Record<string, unknown>).filter(([k, v]) => Object.hasOwn(allowed, k) && allowed[k]!(v)))
}

/**
 * Body: { credentials?: {...}, meta?: {...} }. Credentials are encrypted before they hit the database.
 * Leave credentials out to only change settings (e.g. pick another Tibber home).
 */
export default defineEventHandler(async (event) => {
  const { user, site, experimental } = await requireOwner(event)
  assertVerified(user)
  const provider = getRouterParam(event, 'provider') as Provider
  if (!FIELDS[provider]) throw createError({ statusCode: 404, statusMessage: 'Unknown provider' })
  assertExperimental(experimental, provider)
  const body = await readBody<{ credentials?: Record<string, string>; meta?: Record<string, unknown> }>(event)
  const db = useDb()
  const key = encryptionKey()

  // Nothing to save: test the stored sign-in instead of re-saving, which would reset the status
  if (provider === 'solaredge' && !body.credentials) {
    const { error, meta } = await testSolarEdge(db, site, key)
    return { ok: !error, error: error ?? null, meta }
  }

  // Same for Hue: count the lamps through the stored sign-in
  if (provider === 'hue' && !body.credentials) {
    const r = await readHue(db, site, key).then(
      (s) => ({ lights: s.lights.length }),
      (err: Error) => ({ error: (err as any).statusMessage ?? err.message }),
    )
    const after = await getIntegration(db, site.id, 'hue', key)
    if ('lights' in r && after) await updateIntegration(db, after.row.id, { meta: { ...after.meta, lights: r.lights } }, key)
    return { ok: !('error' in r), error: 'error' in r ? r.error : null, meta: (await getIntegration(db, site.id, 'hue', key))?.meta ?? {} }
  }

  // And for Google Nest: list the cameras through the stored sign-in
  if (provider === 'nest' && !body.credentials) {
    const r = await readCameras(db, site, key).then(
      (c) => ({ cameras: c.length }),
      (err: Error) => ({ error: (err as any).statusMessage ?? err.message }),
    )
    const after = await getIntegration(db, site.id, 'nest', key)
    if ('cameras' in r && after) await updateIntegration(db, after.row.id, { meta: { ...after.meta, cameras: r.cameras } }, key)
    return { ok: !('error' in r), error: 'error' in r ? r.error : null, meta: (await getIntegration(db, site.id, 'nest', key))?.meta ?? {} }
  }

  // And for Sonos: list the speakers through the stored sign-in
  if (provider === 'sonos' && !body.credentials) {
    const r = await readSpeakers(db, site, key).then(
      (s) => ({ speakers: s.length }),
      (err: Error) => ({ error: (err as any).statusMessage ?? err.message }),
    )
    return { ok: !('error' in r), error: 'error' in r ? r.error : null, meta: (await getIntegration(db, site.id, 'sonos', key))?.meta ?? {} }
  }

  // Tuya: a User Code starts the QR sign-in (finished by POST /api/tuya/login); without one, test the stored sign-in
  if (provider === 'tuya') {
    const userCode = String(body.credentials?.userCode ?? '').trim()
    if (body.credentials && !userCode) throw createError({ statusCode: 400, statusMessage: 'userCode is required' })
    const r = userCode ? await startTuyaLogin(db, site, userCode, key) : await testTuya(db, site, key)
    return { ok: !r.error, error: r.error ?? null, meta: (await getIntegration(db, site.id, 'tuya', key))?.meta ?? {} }
  }

  const existing = await getIntegration<Record<string, string>>(db, site.id, provider, key)
  let creds = existing?.creds
  if (body.credentials) {
    creds = {}
    for (const f of FIELDS[provider]) {
      const v = String(body.credentials[f] ?? '').trim()
      if (!v) throw createError({ statusCode: 400, statusMessage: `${f} is required` })
      creds[f] = v
    }
    // The bridge's key for this app stays valid with a new client secret; keeping it avoids a second WattsWise on the bridge
    if (provider === 'hue' && existing?.creds.appKey) creds.appKey = existing.creds.appKey
    // A new ABRP API key keeps the tokens of the cars (set per car in the car settings)
    if (provider === 'abrp' && existing?.creds.tokens) (creds as Record<string, unknown>).tokens = existing.creds.tokens
  }
  if (!creds) throw createError({ statusCode: 400, statusMessage: 'Credentials are required' })
  // Only the settings the app may choose: the rest of meta (sign-in state, credit ledger, sync results) is the server's
  const meta: Record<string, unknown> = { ...(existing?.meta ?? {}), ...clientMeta(provider, body.meta) }

  // Test the connection and fill in useful settings before saving
  let error: string | undefined
  let tibberHome: TibberHome | undefined
  try {
    if (provider === 'tibber') {
      const homes = await tibberHomes(creds as unknown as TibberCredentials)
      if (!homes.length) throw new Error('No homes on this Tibber account')
      const home = homes.find((h) => h.id === meta.homeId) ?? homes[0]!
      meta.homeId = home.id
      tibberHome = home
      meta.realtime = home.features?.realTimeConsumptionEnabled ?? false
      meta.homes = homes.map((h) => ({ id: h.id, name: h.appNickname || h.address?.address1 || h.id }))
    } else if (provider === 'abrp') {
      await abrpCheckKey(creds.apiKey!)
    } else if ((provider === 'solaredge' || provider === 'hue' || provider === 'nest' || provider === 'sonos') && body.credentials) {
      // New client credentials have no tokens yet: the owner signs in next (GET .../solaredge/authorize)
      meta.authorized = false
    }
  } catch (err) {
    error = (err as Error).message
  }

  await saveIntegration(db, site.id, provider, creds, meta, key)
  const saved = await getIntegration(db, site.id, provider, key)
  if (provider === 'tibber' || provider === 'abrp') await markIntegration(db, saved!.row.id, error)
  if (provider === 'solaredge') forgetSolarEdge(site.id)

  // Lists the units on the EcoFlow account, adds them as batteries and records the outcome
  if (provider === 'ecoflow_official') {
    const r = await syncEcoFlowDevices(db, site, key)
    const synced = await getIntegration(db, site.id, provider, key)
    return { ok: !r.error, error: r.error ?? null, meta: synced?.meta ?? meta }
  }

  // Signs in to Zeekr, adds every car on the account (incl. shared cars) and records the outcome
  if (provider === 'zeekr') {
    const r = await syncZeekrVehicles(db, site, key)
    // Read the cars straight away so the Cars tab fills without waiting for the 5-minute job
    if (!r.error) await readZeekrVehicles(db, site, key).catch(() => undefined)
    const synced = await getIntegration(db, site.id, provider, key)
    return { ok: !r.error, error: r.error ?? null, meta: synced?.meta ?? meta }
  }

  // Signs in to Midea, lists the air conditioners on the account and reads each one
  if (provider === 'midea') {
    stopMidea(site.id)
    const r = await syncMidea(db, site, key)
    const synced = await getIntegration(db, site.id, provider, key)
    return { ok: !r.error, error: r.error ?? null, meta: synced?.meta ?? meta }
  }

  // Signs in to ConnectLife and lists the tumble dryers on the account
  if (provider === 'connectlife') {
    stopDryer(site.id)
    const r = await syncConnectLife(db, site, key)
    const synced = await getIntegration(db, site.id, provider, key)
    return { ok: !r.error, error: r.error ?? null, meta: synced?.meta ?? meta }
  }

  // Signs in to the Tibber app, finds the home, cars and charger, and matches our cars to Tibber's
  if (provider === 'tibber_app') {
    forgetTibberApp()
    const cars = await db.select().from(vehicles).where(eq(vehicles.siteId, site.id))
    const r = await syncTibberApp(db, site, key, cars)
    const synced = await getIntegration(db, site.id, provider, key)
    return { ok: !r.error, error: r.error ?? null, meta: synced?.meta ?? meta }
  }

  if (provider === 'tibber' && !error) {
    // The home's rough location drives the solar forecast
    const located = await locationFromTibber(db, site, tibberHome!)
    if (located.changed) await refreshIrradiance(db, located.site).catch(() => undefined)
    await syncPulse(db, site, key)
    await refreshPrices(db, site, key).catch(() => undefined)
    await runStrategy(db, site).catch(() => undefined)
  }
  return { ok: !error, error: error ?? null, meta }
})
