import { assertExperimental } from '../../services/experimental'
import { getIntegration } from '../../services/integrations'
import { finishTuyaLogin } from '../../services/tuya'

/** Polled by Settings while the QR code shows: { done } once the Smart Life app confirmed the sign-in, { expired } for a stale QR code */
export default defineEventHandler(async (event) => {
  const { site, experimental } = await requireOwner(event)
  assertExperimental(experimental, 'tuya')
  const db = useDb()
  const key = encryptionKey()
  const r = await finishTuyaLogin(db, site, key)
  return { ...r, error: r.error ?? null, meta: (await getIntegration(db, site.id, 'tuya', key))?.meta ?? {} }
})
