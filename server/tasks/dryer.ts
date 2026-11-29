import { experimentalSite } from '../services/experimental'
import { recordDryers } from '../services/dryer'

export default defineTask({
  meta: { name: 'dryer', description: 'Follow the ConnectLife tumble dryers: book each run and say when it is done (every minute)' },
  async run() {
    return {
      result: await runJob('dryer', async (site) =>
        (await experimentalSite(useDb(), site.id)) ? recordDryers(useDb(), site, encryptionKey()) : { skipped: 'not experimental' },
      ),
    }
  },
})
