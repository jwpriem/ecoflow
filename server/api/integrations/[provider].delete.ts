import { and, eq } from 'drizzle-orm'
import { integrations, type Provider, vehicles } from '../../db/schema'
import { stopEcoFlowMqtt } from '../../providers/ecoflow/mqtt'
import { forgetTibberApp } from '../../providers/tibberApp'
import { stopPulse } from '../../providers/tibberPulse'
import { forgetSolarEdge } from '../../services/solaredge'
import { assertExperimental } from '../../services/experimental'
import { stopZeekr } from '../../services/zeekr'
import { stopMidea } from '../../services/midea'
import { stopTuya } from '../../services/tuya'
import { stopDryer } from '../../services/dryer'

export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  const provider = getRouterParam(event, 'provider') as Provider
  assertExperimental(experimental, provider)
  const db = useDb()
  await db.delete(integrations).where(and(eq(integrations.siteId, site.id), eq(integrations.provider, provider)))
  if (provider === 'tibber') stopPulse(site.id)
  if (provider === 'ecoflow_official') stopEcoFlowMqtt(site.id)
  if (provider === 'solaredge') forgetSolarEdge(site.id)
  if (provider === 'tibber_app') forgetTibberApp()
  if (provider === 'midea') stopMidea(site.id)
  if (provider === 'tuya') stopTuya(site.id)
  if (provider === 'connectlife') stopDryer(site.id)
  if (provider === 'zeekr') {
    stopZeekr(site.id)
    await db.delete(vehicles).where(eq(vehicles.siteId, site.id))
  }
  return { ok: true }
})
