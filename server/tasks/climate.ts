import { runClimate } from '../services/climate'
import { experimentalSite } from '../services/experimental'

/** Climate before departure: start the airco through Zeekr a few minutes before each planned departure. */
export default defineTask({
  meta: { name: 'climate', description: 'Precondition the Zeekr cars before their planned departures (every minute)' },
  async run() {
    return {
      result: await runJob('climate', async (site) =>
        (await experimentalSite(useDb(), site.id)) ? runClimate(useDb(), site, encryptionKey()) : { skipped: 'not experimental' },
      ),
    }
  },
})
