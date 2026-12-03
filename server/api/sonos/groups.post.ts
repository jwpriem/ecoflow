import { assertExperimental } from '../../services/experimental'
import { changeGroups } from '../../services/sonos'

/** Body: { groupId, playerIds } sets a group's speakers, { split: groupId } takes it apart, { groupId, volume } sets its volume. Settings › Sonos */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  assertExperimental(experimental, 'sonos')
  rateLimit([LIMITS.musicSite, String(site.id)])
  const body = (await readBody(event).catch(() => null)) ?? {}
  return changeGroups(useDb(), site, encryptionKey(), body)
})
