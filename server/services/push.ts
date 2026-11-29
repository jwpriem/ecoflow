import { and, eq, sql } from 'drizzle-orm'
import webpush from 'web-push'
import type { Db } from '../db/client'
import { appConfig, pushSubscriptions, type PushTopic } from '../db/schema'
import type { LocalizedPush } from '../lib/notifications'
import { experimentalSite } from './experimental'
import { ownerEmail } from './members'
import { decryptJson, encryptJson } from '../utils/crypto'

export const PUSH_TOPICS: PushTopic[] = ['plan', 'prices', 'errors', 'daily', 'car', 'doorbell', 'camera', 'appliance']

export interface PushMessage {
  title: string
  body: string
  /** Page to open when the notification is tapped */
  url?: string
  /** Notifications with the same tag replace each other instead of stacking */
  tag?: string
}

type Vapid = { publicKey: string; privateKey: string }
let vapid: Promise<Vapid> | undefined

/**
 * The VAPID key pair identifies this server to Apple/Google/Mozilla push services.
 * Taken from NUXT_VAPID_PUBLIC_KEY / NUXT_VAPID_PRIVATE_KEY when set, otherwise generated once and
 * kept in the database (private key encrypted), so it survives redeploys. Changing it invalidates
 * every subscription.
 */
export function vapidKeys(db: Db): Promise<Vapid> {
  const pub = process.env.NUXT_VAPID_PUBLIC_KEY
  const priv = process.env.NUXT_VAPID_PRIVATE_KEY
  if (pub && priv) return Promise.resolve({ publicKey: pub, privateKey: priv })
  vapid ??= (async () => {
    const encKey = useRuntimeConfig().encryptionKey || process.env.NUXT_ENCRYPTION_KEY || ''
    const generated = webpush.generateVAPIDKeys()
    await db.insert(appConfig).values({ key: 'vapid', value: encryptJson(generated, encKey) }).onConflictDoNothing()
    const [row] = await db.select().from(appConfig).where(eq(appConfig.key, 'vapid'))
    return decryptJson<Vapid>(row!.value, encKey)
  })().catch((err) => {
    vapid = undefined
    throw err
  })
  return vapid
}

/** Apple rejects pushes without a real contact: NUXT_VAPID_SUBJECT, else the site owner's email. */
async function vapidSubject(db: Db, siteId: number): Promise<string> {
  if (process.env.NUXT_VAPID_SUBJECT) return process.env.NUXT_VAPID_SUBJECT
  return `mailto:${(await ownerEmail(db, siteId)) ?? 'admin@example.com'}`
}

/**
 * The Web Push options for one notification. The tag becomes the `Topic` header, so a device that was offline
 * only gets the latest of a kind, except on Apple's push service: it refuses requests with a Topic
 * (400 BadWebPushTopic, seen for `daily`), so there the `tag` in the payload alone replaces notifications.
 */
export function sendOptions(endpoint: string, topic: PushTopic | null, tag: string | undefined, vapidDetails: webpush.VapidKeys & { subject: string }) {
  const apple = /(^|\.)push\.apple\.com$/.test(new URL(endpoint).hostname)
  const header = tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return {
    vapidDetails,
    // Someone at the door an hour ago is no news: camera notifications expire after 10 minutes
    TTL: topic === 'doorbell' || topic === 'camera' ? 600 : 6 * 3600,
    urgency: topic === 'errors' || topic === 'doorbell' || topic === 'camera' ? ('high' as const) : ('normal' as const),
    ...(header && !apple ? { topic: header } : {}),
  }
}

/**
 * Send a notification to every device of a site that subscribed to the topic.
 * Never throws: a failing notification must not break the job that triggered it.
 * Subscriptions the push service reports as gone (404/410) are removed.
 */
export async function notify(db: Db, siteId: number, topic: PushTopic | null, msg: PushMessage | LocalizedPush, only?: string) {
  try {
    // Car, camera and appliance notifications come from the experimental integrations: never for a household without them
    if ((topic === 'car' || topic === 'doorbell' || topic === 'camera' || topic === 'appliance') && !(await experimentalSite(db, siteId))) return { sent: 0, failed: 0, error: 'Not available for this household' }
    const subs = await db
      .select()
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.siteId, siteId),
          only ? eq(pushSubscriptions.endpoint, only) : undefined,
          topic ? sql`${pushSubscriptions.topics} ? ${topic}` : undefined,
        ),
      )
    if (!subs.length) return { sent: 0, failed: 0, error: 'No subscription for this device' }
    const keys = await vapidKeys(db)
    const subject = await vapidSubject(db, siteId)
    let sent = 0
    let failed = 0
    let error: string | undefined
    for (const s of subs) {
      const m = typeof msg === 'function' ? msg(s.locale) : msg
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ ...m, url: m.url ?? '/app' }),
          sendOptions(s.endpoint, topic, m.tag, { subject, publicKey: keys.publicKey, privateKey: keys.privateKey }),
        )
        await db.update(pushSubscriptions).set({ lastOkAt: new Date() }).where(eq(pushSubscriptions.id, s.id))
        sent++
      } catch (err) {
        failed++
        const status = (err as { statusCode?: number }).statusCode
        error = `${status ?? ''} ${(err as { body?: string }).body || (err as Error).message}`.trim()
        if (status === 404 || status === 410) {
          error = "This device's subscription has expired, turn notifications on again"
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id))
        } else console.error(`[push] site ${siteId}: ${error}`)
      }
    }
    return { sent, failed, error }
  } catch (err) {
    console.error(`[push] site ${siteId}:`, (err as Error).message)
    return { sent: 0, failed: 0, error: (err as Error).message }
  }
}
