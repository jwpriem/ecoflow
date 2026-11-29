import { eq } from 'drizzle-orm'
import { integrations, type Provider } from '../../db/schema'
import { creditsLeftToday, type CreditLedger, SE_DAILY_CREDIT_CAP, SE_MONTHLY_CREDITS } from '../../lib/solaredgeBudget'
import { ecoflowMqttStatus } from '../../providers/ecoflow/mqtt'
import { pulseStatus } from '../../providers/tibberPulse'
import { demoPulseStatus } from '../../services/demoData'
import { visibleProviders } from '../../services/experimental'
import { hueRedirectUri } from '../../services/hue'
import { nestEventsUrl, nestRedirectUri } from '../../services/nest'
import { solarEdgeRedirectUri } from '../../services/solaredge'
import { sonosRedirectUri } from '../../services/sonos'

const PROVIDERS: Provider[] = ['tibber', 'solaredge', 'ecoflow_official', 'zeekr', 'tibber_app', 'hue', 'nest', 'sonos', 'abrp', 'midea', 'tuya', 'connectlife']

/** Never returns secrets, only whether they are set and the non-secret settings. Experimental providers only for an experimental household. */
export default defineEventHandler(async (event) => {
  const { site, experimental, role } = await requireSite(event)
  const rows = await useDb().select().from(integrations).where(eq(integrations.siteId, site.id))
  return visibleProviders(PROVIDERS, experimental).map((provider) => {
    const r = rows.find((x) => x.provider === provider)
    return {
      provider,
      configured: !!r,
      status: r?.status ?? null,
      lastOkAt: r?.lastOkAt ?? null,
      lastError: r?.lastError ?? null,
      // The Tuya QR token signs an account in: only the owner, who scans it, gets it
      meta: provider === 'tuya' && role !== 'owner' ? withoutQr(r?.meta) : (r?.meta ?? {}),
      // The demo household has no live connections, but must not look broken
      ...(provider === 'tibber' ? { pulse: site.isDemo ? demoPulseStatus() : pulseStatus(site.id) } : {}),
      ...(provider === 'ecoflow_official' ? { mqtt: site.isDemo ? { connected: true } : ecoflowMqttStatus(site.id) } : {}),
      ...(provider === 'hue' ? { redirectUri: hueRedirectUri(event) } : {}),
      ...(provider === 'sonos' ? { redirectUri: sonosRedirectUri(event) } : {}),
      ...(provider === 'nest' ? { redirectUri: nestRedirectUri(event), eventsUrl: nestEventsUrl(event, site.id, encryptionKey()) } : {}),
      ...(provider === 'solaredge'
        ? {
            redirectUri: solarEdgeRedirectUri(event),
            credits: {
              today: SE_DAILY_CREDIT_CAP - creditsLeftToday(r?.meta.credits as CreditLedger | undefined, new Date(), site.timezone),
              dailyCap: SE_DAILY_CREDIT_CAP,
              monthly: SE_MONTHLY_CREDITS,
            },
          }
        : {}),
    }
  })
})

function withoutQr(meta: Record<string, unknown> | undefined) {
  const { qrToken: _q, ...rest } = meta ?? {}
  return rest
}
