import { assertExperimental } from '../../services/experimental'
import { listGroups, sonosHttpError } from '../../services/sonos'

/** The household's speaker groups now, for grouping them in Settings › Sonos */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  assertExperimental(experimental, 'sonos')
  return listGroups(useDb(), site, encryptionKey()).catch(sonosHttpError)
})
