import { assertExperimental } from '../../services/experimental'
import { musicPlayback } from '../../services/sonos'

/** Body: { action: 'pause' | 'play' }: pause what plays on the morning music's speakers, or carry on, from Home */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  assertExperimental(experimental, 'sonos')
  rateLimit([LIMITS.musicSite, String(site.id)])
  const body = (await readBody(event).catch(() => null)) ?? {}
  return musicPlayback(useDb(), site, encryptionKey(), body.action)
})
