import { assertExperimental } from '../../../services/experimental'
import { climateNow } from '../../../services/climate'

/** Start (on: true) or stop (on: false) the car's climate now, through Zeekr. Returns what was sent. */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental)
  const id = Number(getRouterParam(event, 'id'))
  const b = await readBody<{ on?: unknown }>(event)
  if (typeof b?.on !== 'boolean') throw createError({ statusCode: 400, statusMessage: 'Bad body' })
  try {
    return await climateNow(useDb(), site, encryptionKey(), id, b.on)
  } catch (err) {
    const msg = (err as Error).message
    throw createError({ statusCode: msg === 'Car not found' ? 404 : 502, statusMessage: msg.slice(0, 200) })
  }
})
