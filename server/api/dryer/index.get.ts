import { assertExperimental } from '../../services/experimental'
import { connectLifeHttpError, readDryers, recentCycles } from '../../services/dryer'

/** The tumble dryers on the household's ConnectLife account with their status, and the last runs. ?fresh=1 skips the 30 s cache. */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental, 'connectlife')
  const db = useDb()
  try {
    const dryers = await readDryers(db, site, encryptionKey(), { fresh: getQuery(event).fresh === '1' })
    return { dryers, cycles: await recentCycles(db, site.id) }
  } catch (err) {
    connectLifeHttpError(err)
  }
})
