import type { DryerAction } from '../../lib/dryer'
import { assertExperimental } from '../../services/experimental'
import { connectLifeHttpError, controlDryer } from '../../services/dryer'

const ACTIONS: DryerAction[] = ['start', 'pause', 'stop']

/** Body: { action: 'start' | 'pause' | 'stop' }. Answers with the dryer as it is after the command. */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental, 'connectlife')
  const { action } = (await readBody<{ action?: unknown }>(event)) ?? {}
  if (!ACTIONS.includes(action as DryerAction)) throw createError({ statusCode: 400, statusMessage: 'action must be start, pause or stop' })
  try {
    return { dryer: await controlDryer(useDb(), site, encryptionKey(), getRouterParam(event, 'id')!, action as DryerAction) }
  } catch (err) {
    connectLifeHttpError(err)
  }
})
