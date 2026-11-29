import { assertExperimental } from '../../../services/experimental'
import { connectLifeHttpError, planDryer } from '../../../services/dryer'

/** Body: { readyBy: ISO time }. Plans the start at the cheapest moment for the laundry to be dry by then. */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental, 'connectlife')
  const { readyBy } = (await readBody<{ readyBy?: unknown }>(event)) ?? {}
  const at = typeof readyBy === 'string' ? new Date(readyBy) : null
  if (!at || Number.isNaN(at.getTime())) throw createError({ statusCode: 400, statusMessage: 'readyBy must be a time' })
  try {
    return { plan: await planDryer(useDb(), site, encryptionKey(), getRouterParam(event, 'id')!, at) }
  } catch (err) {
    connectLifeHttpError(err)
  }
})
