import { assertExperimental } from '../../../services/experimental'
import { cancelDryerPlan } from '../../../services/dryer'

/** Cancel the planned start */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental, 'connectlife')
  await cancelDryerPlan(useDb(), site, encryptionKey(), getRouterParam(event, 'id')!)
  return { ok: true }
})
