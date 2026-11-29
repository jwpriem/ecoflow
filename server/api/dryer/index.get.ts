import { assertExperimental } from '../../services/experimental'
import { connectLifeHttpError, dryerPlans, readDryers, recentCycles } from '../../services/dryer'

/** The tumble dryers on the household's ConnectLife account with their status and planned start, and the last runs. ?fresh=1 skips the 30 s cache. */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireSite(event)
  assertExperimental(experimental, 'connectlife')
  const db = useDb()
  try {
    const key = encryptionKey()
    const dryers = await readDryers(db, site, key, { fresh: getQuery(event).fresh === '1' })
    const plans = await dryerPlans(db, site, key)
    return { dryers: dryers.map((d) => ({ ...d, plan: plans[d.id] ?? null })), cycles: await recentCycles(db, site.id) }
  } catch (err) {
    connectLifeHttpError(err)
  }
})
