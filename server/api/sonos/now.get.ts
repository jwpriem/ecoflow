import { assertExperimental } from '../../services/experimental'
import { musicNow, sonosHttpError } from '../../services/sonos'

/** Whether something plays on the morning music's speakers, and what: Home's music line and its pause button */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  assertExperimental(experimental, 'sonos')
  return musicNow(useDb(), site, encryptionKey()).catch(sonosHttpError)
})
