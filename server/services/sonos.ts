import { randomBytes } from 'node:crypto'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { H3Event } from 'h3'
import { createError } from 'h3'
import type { Db } from '../db/client'
import { doorbellSounds, type sites } from '../db/schema'
import {
  customSoundId,
  DOORBELL_SOUND_PATH,
  seasonOn,
  SOUND_FILES,
  type DoorbellSettings,
  doorbellSettings,
  findSpeaker,
  isDoorbellSound,
  isPlayerId,
  MAX_SOUND_BYTES,
  MAX_SOUNDS,
  sniffAudio,
  type SonosSpeaker,
  sonosSpeakers,
  isClockTime,
  isMusicId,
  localClock,
  type MorningRun,
  type MorningSource,
  type MorningSettings,
  morningDue,
  morningSettings,
  type MusicState,
  musicGroups,
  withSpeakers,
} from '../lib/sonos'
import {
  type SonosAuth,
  sonosAudioClip,
  sonosCreateGroup,
  type SonosCredentials,
  sonosFavorites,
  sonosLoadMusic,
  type SonosMusicItem,
  sonosPlayerVolume,
  sonosPlaylists,
  SonosError,
  sonosExchangeCode,
  sonosGroupsOf,
  sonosHouseholds,
  sonosNowPlaying,
  type SonosPlaying,
  sonosPlaying,
  sonosGroupVolume,
  sonosSetGroupVolume,
  sonosSetGroupMembers,
  sonosPlayback,
  sonosPlayersOf,
  sonosRefresh,
  sonosTokenNeedsRefresh,
} from '../providers/sonos'
import { getIntegration, markIntegration, updateIntegration } from './integrations'

type Site = typeof sites.$inferSelect
type Integration = NonNullable<Awaited<ReturnType<typeof getIntegration<SonosCredentials>>>>

const CALLBACK_PATH = '/api/integrations/sonos/callback'

/** Must be a redirect URI of the control integration's key on developer.sonos.com */
export function sonosRedirectUri(event: H3Event): string {
  return `${appBaseUrl(event)}${CALLBACK_PATH}`
}

async function load(db: Db, site: Site, key: string): Promise<Integration> {
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos) throw createError({ statusCode: 400, statusMessage: 'Connect Sonos in Settings first' })
  if (!sonos.creds.refreshToken) throw createError({ statusCode: 400, statusMessage: 'Sign in with Sonos in Settings first' })
  return sonos
}

/** Drop the tokens: the owner has to sign in again. The doorbell settings stay. */
async function revoke(db: Db, sonos: Integration, key: string, message: string) {
  const { clientId, clientSecret } = sonos.creds
  sonos.creds = { clientId, clientSecret }
  sonos.meta = { ...sonos.meta, authorized: false }
  await updateIntegration(db, sonos.row.id, { creds: sonos.creds, meta: sonos.meta }, key)
  await markIntegration(db, sonos.row.id, message)
}

const refreshing = new Map<number, Promise<string>>()

async function accessToken(db: Db, sonos: Integration, key: string): Promise<string> {
  if (!sonosTokenNeedsRefresh(sonos.creds.expiresAt)) return sonos.creds.accessToken!
  const pending = refreshing.get(sonos.row.id)
  if (pending) return pending
  const run = (async () => {
    try {
      const tokens = await sonosRefresh(sonos.creds)
      sonos.creds = { ...sonos.creds, ...tokens }
      await updateIntegration(db, sonos.row.id, { creds: sonos.creds }, key)
      return tokens.accessToken
    } catch (err) {
      if (err instanceof SonosError && err.kind === 'auth') await revoke(db, sonos, key, 'Sonos access expired or was revoked. Sign in with Sonos again.')
      throw err
    }
  })().finally(() => refreshing.delete(sonos.row.id))
  refreshing.set(sonos.row.id, run)
  return run
}

/** Run calls against Sonos; a refused token means the sign-in is gone */
async function withSonos<T>(db: Db, site: Site, key: string, fn: (auth: SonosAuth, sonos: Integration) => Promise<T>): Promise<T> {
  const sonos = await load(db, site, key)
  const auth = { accessToken: await accessToken(db, sonos, key), clientId: sonos.creds.clientId }
  try {
    const out = await fn(auth, sonos)
    if (sonos.row.status !== 'ok') await markIntegration(db, sonos.row.id)
    return out
  } catch (err) {
    if (err instanceof SonosError && err.kind === 'auth') await revoke(db, sonos, key, 'Sonos refused the sign-in. Sign in with Sonos again.')
    // A sleeping or unplugged speaker says nothing about the connection itself
    else if (err instanceof SonosError && err.kind === 'other' && err.status < 500) await markIntegration(db, sonos.row.id, err.message)
    throw err
  }
}

async function listSpeakers(auth: SonosAuth): Promise<SonosSpeaker[]> {
  const ids = await sonosHouseholds(auth)
  const households = await Promise.all(ids.map(async (id) => ({ id, players: await sonosPlayersOf(auth, id) })))
  return sonosSpeakers(households)
}

/** OAuth callback: swap the code for tokens and list the speakers to pick from */
export async function completeSonosAuth(db: Db, site: Site, key: string, code: string, redirectUri: string) {
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos) throw new Error('Save the Sonos key and secret first')
  const tokens = await sonosExchangeCode(sonos.creds, code, redirectUri)
  sonos.creds = { clientId: sonos.creds.clientId, clientSecret: sonos.creds.clientSecret, ...tokens }
  sonos.meta = { ...sonos.meta, authorized: true }
  await updateIntegration(db, sonos.row.id, { creds: sonos.creds, meta: sonos.meta }, key)
  let error: string | undefined
  try {
    const speakers = await listSpeakers({ accessToken: tokens.accessToken, clientId: sonos.creds.clientId })
    sonos.meta = withSpeakers(sonos.meta, speakers)
    if (!speakers.length) error = 'Signed in, but there are no speakers on this Sonos account'
  } catch (err) {
    error = (err as Error).message
  }
  await updateIntegration(db, sonos.row.id, { meta: sonos.meta }, key)
  await markIntegration(db, sonos.row.id, error)
  return { error }
}

/** The speakers now, also stored so Settings can show them without asking Sonos */
export function readSpeakers(db: Db, site: Site, key: string): Promise<SonosSpeaker[]> {
  return withSonos(db, site, key, async (auth, sonos) => {
    const speakers = await listSpeakers(auth)
    await updateIntegration(db, sonos.row.id, { meta: withSpeakers(sonos.meta, speakers) }, key)
    return speakers
  })
}

/** Change what the doorbell does on Sonos. The speaker must be one we listed and able to play a clip. */
export async function saveDoorbell(db: Db, site: Site, key: string, patch: Partial<DoorbellSettings>): Promise<DoorbellSettings> {
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos) throw createError({ statusCode: 400, statusMessage: 'Connect Sonos in Settings first' })
  const cur = doorbellSettings(sonos.meta)
  const next: DoorbellSettings = { ...cur }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true
  if (patch.seasonal !== undefined) next.seasonal = patch.seasonal === true
  if (patch.volume !== undefined) {
    const v = Number(patch.volume)
    if (!Number.isFinite(v)) throw createError({ statusCode: 400, statusMessage: 'Volume must be a number' })
    next.volume = Math.round(Math.min(100, Math.max(5, v)))
  }
  if (patch.sound !== undefined) {
    if (!isDoorbellSound(patch.sound)) throw createError({ statusCode: 400, statusMessage: 'Unknown sound' })
    const custom = customSoundId(patch.sound)
    if (custom && !(await soundRow(db, site.id, custom))) throw createError({ statusCode: 400, statusMessage: 'Unknown sound' })
    next.sound = patch.sound
  }
  if (patch.playerId !== undefined) {
    if (patch.playerId === null) Object.assign(next, { playerId: null, playerName: null })
    else {
      if (!isPlayerId(patch.playerId)) throw createError({ statusCode: 400, statusMessage: 'Unknown speaker' })
      const speakers = (sonos.meta.speakers ?? []) as SonosSpeaker[]
      const sp = speakers.find((s) => s.id === patch.playerId)
      if (!sp) throw createError({ statusCode: 400, statusMessage: 'Unknown speaker' })
      if (!sp.audioClip) throw createError({ statusCode: 400, statusMessage: 'This speaker cannot play a sound over its music' })
      Object.assign(next, { playerId: sp.id, playerName: sp.name })
    }
  }
  if (next.enabled && !next.playerId) throw createError({ statusCode: 400, statusMessage: 'Pick a speaker first' })
  await updateIntegration(db, sonos.row.id, { meta: { ...sonos.meta, doorbell: next } }, key)
  return next
}

export type RingOutcome = 'played' | 'off' | 'no-speaker' | 'failed'

/** The last ring on Sonos, shown in Settings so a silent kitchen can be explained */
export interface SonosLastRing {
  at: string
  outcome: RingOutcome
  test: boolean
  /** What was played, e.g. kerst in December */
  sound?: string
  error?: string
}

/**
 * The doorbell rang (or the owner pressed Test): play the sound on the chosen speaker at the chosen volume. Sonos puts
 * the volume and music back itself. If the speaker's ID is unknown now, list the speakers once and find it by name.
 */
export async function ringDoorbell(db: Db, site: Site, key: string, baseUrl: string, opts: { test?: boolean; now?: number } = {}): Promise<SonosLastRing> {
  const test = !!opts.test
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos || !sonos.creds.refreshToken) return { at: new Date(opts.now ?? Date.now()).toISOString(), outcome: 'off', test }
  const settings = doorbellSettings(sonos.meta)
  const record = async (r: Omit<SonosLastRing, 'at' | 'test'>) => {
    const ring: SonosLastRing = { at: new Date(opts.now ?? Date.now()).toISOString(), test, ...r }
    const fresh = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
    if (fresh) await updateIntegration(db, fresh.row.id, { meta: { ...fresh.meta, lastRing: ring } }, key)
    return ring
  }
  if (!settings.enabled && !test) return { at: new Date(opts.now ?? Date.now()).toISOString(), outcome: 'off', test }
  if (!settings.playerId) return record({ outcome: 'no-speaker' })
  const base = baseUrl.replace(/\/$/, '')
  // In Halloween week and in December the themed sound takes over, if the owner wants that
  const season = settings.seasonal ? seasonOn(new Date(opts.now ?? Date.now()), site.timezone) : null
  const sound = season ?? settings.sound
  const custom = customSoundId(sound)
  const own = custom ? await soundRow(db, site.id, custom) : null
  const file = SOUND_FILES[sound as keyof typeof SOUND_FILES]
  // An uploaded sound that was removed meanwhile falls back to the ding-dong rather than staying silent
  const streamUrl = own ? `${base}${soundPath(own)}` : sound === 'chime' ? undefined : `${base}${file ?? DOORBELL_SOUND_PATH}`
  const clip = { name: test ? 'WattsWise test' : 'Deurbel', volume: settings.volume, ...(streamUrl ? { streamUrl } : {}) }
  try {
    await withSonos(db, site, key, async (auth) => {
      try {
        await sonosAudioClip(auth, settings.playerId!, clip)
      } catch (err) {
        if (!(err instanceof SonosError && err.kind === 'gone')) throw err
        const sp = findSpeaker(await listSpeakers(auth), { playerId: null, playerName: settings.playerName })
        if (!sp) throw new SonosError(`Sonos: ${settings.playerName ?? 'the speaker'} is not in the household any more`, 404, 'gone')
        await sonosAudioClip(auth, sp.id, clip)
        const now = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
        if (now) await updateIntegration(db, now.row.id, { meta: { ...now.meta, doorbell: { ...doorbellSettings(now.meta), playerId: sp.id, playerName: sp.name } } }, key)
      }
    })
    return record({ outcome: 'played', sound })
  } catch (err) {
    const message = (err as any)?.statusMessage ?? (err as Error).message
    return record({ outcome: 'failed', error: String(message).slice(0, 200) })
  }
}

type SoundRow = typeof doorbellSounds.$inferSelect

async function soundRow(db: Db, siteId: number, id: number): Promise<Pick<SoundRow, 'id' | 'token' | 'mime'> | null> {
  const [row] = await db
    .select({ id: doorbellSounds.id, token: doorbellSounds.token, mime: doorbellSounds.mime })
    .from(doorbellSounds)
    .where(and(eq(doorbellSounds.id, id), eq(doorbellSounds.siteId, siteId)))
  return row ?? null
}

/** Where the speaker fetches an uploaded sound; the extension tells Sonos what it gets */
export const soundPath = (s: Pick<SoundRow, 'token' | 'mime'>) => `/api/sonos/sounds/play/${s.token}.${s.mime === 'audio/wav' ? 'wav' : 'mp3'}`

/** The uploaded sounds, without the audio itself */
export function listSounds(db: Db, siteId: number) {
  return db
    .select({ id: doorbellSounds.id, name: doorbellSounds.name, mime: doorbellSounds.mime, bytes: sql<number>`(length(${doorbellSounds.audio}) * 3 / 4)::int`, createdAt: doorbellSounds.createdAt })
    .from(doorbellSounds)
    .where(eq(doorbellSounds.siteId, siteId))
    .orderBy(asc(doorbellSounds.id))
}

/** Store an uploaded MP3 or WAV (base64 from the app). The name is what Settings shows. */
export async function addSound(db: Db, siteId: number, body: { name?: unknown; data?: unknown }) {
  const name = String(body.name ?? '').replace(/\.(mp3|wav)$/i, '').trim().slice(0, 40)
  if (!name) throw createError({ statusCode: 400, statusMessage: 'Give the sound a name' })
  const data = typeof body.data === 'string' ? body.data.replace(/^data:[^,]*,/, '') : ''
  // base64 is 4/3 of the file: refuse a large one before decoding it
  if (!data || data.length > Math.ceil((MAX_SOUND_BYTES * 4) / 3) + 4) throw createError({ statusCode: 400, statusMessage: 'The sound file is larger than 1 MB' })
  const buf = Buffer.from(data, 'base64')
  if (buf.length > MAX_SOUND_BYTES) throw createError({ statusCode: 400, statusMessage: 'The sound file is larger than 1 MB' })
  const mime = sniffAudio(buf)
  if (!mime) throw createError({ statusCode: 400, statusMessage: 'Only MP3 and WAV files can be played on Sonos' })
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(doorbellSounds).where(eq(doorbellSounds.siteId, siteId))) as [{ n: number }]
  if (n >= MAX_SOUNDS) throw createError({ statusCode: 400, statusMessage: 'You can keep up to 10 sounds. Remove one first.' })
  const [row] = await db
    .insert(doorbellSounds)
    .values({ siteId, name, mime, audio: buf.toString('base64'), token: randomBytes(24).toString('base64url') })
    .returning({ id: doorbellSounds.id, name: doorbellSounds.name, mime: doorbellSounds.mime, createdAt: doorbellSounds.createdAt })
  return { ...row!, bytes: buf.length }
}

/** Remove an uploaded sound; if the doorbell used it, it goes back to the ding-dong */
export async function deleteSound(db: Db, site: Site, key: string, id: number) {
  await db.delete(doorbellSounds).where(and(eq(doorbellSounds.id, id), eq(doorbellSounds.siteId, site.id)))
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (sonos && doorbellSettings(sonos.meta).sound === `custom:${id}`)
    await updateIntegration(db, sonos.row.id, { meta: { ...sonos.meta, doorbell: { ...doorbellSettings(sonos.meta), sound: 'dingdong' } } }, key)
}

/** The audio for the speaker, by its secret token */
export async function soundByToken(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null
  const [row] = await db.select({ mime: doorbellSounds.mime, audio: doorbellSounds.audio }).from(doorbellSounds).where(eq(doorbellSounds.token, token))
  return row ? { mime: row.mime, audio: Buffer.from(row.audio, 'base64') } : null
}

/** What the morning music can play, per household: the Sonos favorites and Sonos playlists */
export function listMusic(db: Db, site: Site, key: string) {
  return withSonos(db, site, key, async (auth) => {
    const ids = await sonosHouseholds(auth)
    return Promise.all(
      ids.map(async (householdId) => {
        const [favorites, playlists] = await Promise.all([sonosFavorites(auth, householdId), sonosPlaylists(auth, householdId).catch((): SonosMusicItem[] => [])])
        return { householdId, favorites, playlists }
      }),
    )
  })
}

/** A favorite or playlist the app sent, checked against what Sonos lists for the household */
async function findMusic(db: Db, site: Site, key: string, householdId: string | null, source: unknown): Promise<{ source: MorningSource; householdId: string }> {
  const { kind, id } = (source ?? {}) as { kind?: unknown; id?: unknown }
  if ((kind !== 'favorite' && kind !== 'playlist') || !isMusicId(id)) throw createError({ statusCode: 400, statusMessage: 'Unknown music' })
  const households = await listMusic(db, site, key)
  const h = households.find((x) => x.householdId === householdId) ?? (householdId ? undefined : households[0])
  const item = h?.[kind === 'favorite' ? 'favorites' : 'playlists'].find((i) => i.id === id)
  if (!h || !item) throw createError({ statusCode: 400, statusMessage: 'Unknown music' })
  return { source: { kind, id, name: item.name }, householdId: h.householdId }
}

/** Change the morning music. Speakers must be ones we listed, all in one household; the music is checked against Sonos. */
export async function saveMorning(db: Db, site: Site, key: string, patch: Record<string, any>): Promise<MorningSettings> {
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos) throw createError({ statusCode: 400, statusMessage: 'Connect Sonos in Settings first' })
  const next: MorningSettings = { ...morningSettings(sonos.meta) }
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true
  if (patch.shuffle !== undefined) next.shuffle = patch.shuffle === true
  if (patch.time !== undefined) {
    if (!isClockTime(patch.time)) throw createError({ statusCode: 400, statusMessage: 'Give a time like 07:00' })
    next.time = patch.time
  }
  if (patch.days !== undefined) {
    if (!Array.isArray(patch.days) || patch.days.some((d: unknown) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6))
      throw createError({ statusCode: 400, statusMessage: 'Unknown day' })
    next.days = [...new Set<number>(patch.days)].sort()
  }
  if (patch.volume !== undefined) {
    const v = Number(patch.volume)
    if (!Number.isFinite(v)) throw createError({ statusCode: 400, statusMessage: 'Volume must be a number' })
    next.volume = Math.round(Math.min(100, Math.max(5, v)))
  }
  if (patch.playerIds !== undefined) {
    if (!Array.isArray(patch.playerIds) || !patch.playerIds.every(isPlayerId)) throw createError({ statusCode: 400, statusMessage: 'Unknown speaker' })
    const speakers = (sonos.meta.speakers ?? []) as SonosSpeaker[]
    const picked = [...new Set<string>(patch.playerIds)].map((id) => speakers.find((s) => s.id === id))
    if (picked.some((s) => !s)) throw createError({ statusCode: 400, statusMessage: 'Unknown speaker' })
    const households = new Set(picked.map((s) => s!.householdId))
    if (households.size > 1) throw createError({ statusCode: 400, statusMessage: 'These speakers are in different Sonos households' })
    if (picked.length && next.source && next.householdId && picked[0]!.householdId !== next.householdId) next.source = null
    next.players = picked.map((s) => ({ id: s!.id, name: s!.name }))
    next.householdId = picked[0]?.householdId ?? next.householdId
  }
  if (patch.source !== undefined) {
    if (patch.source === null) next.source = null
    else {
      const found = await findMusic(db, site, key, next.householdId, patch.source)
      next.source = found.source
      next.householdId = found.householdId
    }
  }
  if (next.enabled && !next.players.length) throw createError({ statusCode: 400, statusMessage: 'Pick a speaker first' })
  if (next.enabled && !next.source) throw createError({ statusCode: 400, statusMessage: 'Pick the music first' })
  const fresh = (await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)) ?? sonos
  await updateIntegration(db, fresh.row.id, { meta: { ...fresh.meta, morning: next } }, key)
  return next
}

/**
 * Start the morning music: group the speakers, set each one's volume, then play the favorite or playlist. If a speaker's
 * ID is unknown now (re-added to the household), list the speakers once and find it by name. One that is not there at all
 * (sold, unplugged) doesn't silence the others: they play without it, and it stays in the settings for when it is back.
 * Answers with the speakers to keep in the settings when one got a new ID, else null.
 */
export async function playMorning(auth: SonosAuth, s: MorningSettings): Promise<Array<{ id: string; name: string }> | null> {
  const run = async (players: Array<{ id: string; name: string }>) => {
    const ids = players.map((p) => p.id)
    const groupId = await sonosCreateGroup(auth, s.householdId!, ids)
    // Volume first, so the first second isn't at last night's TV volume
    await Promise.all(ids.map((id) => sonosPlayerVolume(auth, id, s.volume)))
    await sonosLoadMusic(auth, groupId, s.source!.kind, s.source!.id, { shuffle: s.shuffle })
  }
  try {
    await run(s.players)
    return null
  } catch (err) {
    if (!(err instanceof SonosError && err.kind === 'gone')) throw err
    const speakers = await listSpeakers(auth)
    const found = s.players.map((p) => findSpeaker(speakers, { playerId: p.id, playerName: p.name }))
    const players = found.filter((p) => p !== null).map((p) => ({ id: p.id, name: p.name }))
    if (!players.length) throw new SonosError(`Sonos: ${s.players.map((p) => p.name).join(', ')} is not in the household any more`, 404, 'gone')
    await run(players)
    if (found.every((p, i) => !p || p.id === s.players[i]!.id)) return null
    return found.map((p, i) => (p ? { id: p.id, name: p.name } : s.players[i]!))
  }
}

/**
 * The scheduled tick (or the owner pressing Test): start the music if it's time. Scheduled starts are kept in
 * lastMorning, so each morning plays once; a test goes to lastMorningTest and never counts as this morning's.
 */
export async function startMorning(db: Db, site: Site, key: string, opts: { test?: boolean; now?: Date } = {}) {
  const test = !!opts.test
  const now = opts.now ?? new Date()
  const sonos = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (!sonos || !sonos.creds.refreshToken) return test ? { outcome: 'failed' as const, error: 'Sign in with Sonos in Settings first' } : { skipped: 'no sonos' }
  const s = morningSettings(sonos.meta)
  const last = (sonos.meta.lastMorning ?? null) as MorningRun | null
  if (!test && !morningDue(s, last, now, site.timezone)) return { skipped: 'not now' }
  if (test && !s.players.length) return { outcome: 'failed' as const, error: 'Pick a speaker first' }
  if (test && !s.source) return { outcome: 'failed' as const, error: 'Pick the music first' }
  const date = localClock(now, site.timezone).date
  const attempts = !test && last && last.date === date ? last.attempts + 1 : 1
  let run: MorningRun
  try {
    const moved = await withSonos(db, site, key, (auth) => playMorning(auth, s))
    run = { at: now.toISOString(), date, outcome: 'played', test, attempts }
    if (moved) {
      const cur = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
      if (cur) await updateIntegration(db, cur.row.id, { meta: { ...cur.meta, morning: { ...morningSettings(cur.meta), players: moved } } }, key)
    }
  } catch (err) {
    const message = (err as any)?.statusMessage ?? (err as Error).message
    run = { at: now.toISOString(), date, outcome: 'failed', test, attempts, error: String(message).slice(0, 200) }
  }
  const fresh = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
  if (fresh) await updateIntegration(db, fresh.row.id, { meta: { ...fresh.meta, [test ? 'lastMorningTest' : 'lastMorning']: run } }, key)
  // A failed scheduled start shows up in the job's health (it has an error) and is retried for a few minutes
  return run
}

/**
 * Music now from Home: the chosen favorite or playlist at the chosen volume, on the morning music's speakers grouped
 * together. Nothing is saved: the morning settings stay as they are, only a speaker that moved gets its new ID.
 */
export async function playNow(db: Db, site: Site, key: string, body: { source?: unknown; volume?: unknown }): Promise<{ outcome: 'played'; source: MorningSource; volume: number }> {
  const sonos = await load(db, site, key)
  const s = morningSettings(sonos.meta)
  if (!s.players.length) throw createError({ statusCode: 400, statusMessage: 'Pick a speaker first' })
  const v = Number(body.volume ?? s.volume)
  if (!Number.isFinite(v)) throw createError({ statusCode: 400, statusMessage: 'Volume must be a number' })
  const volume = Math.round(Math.min(100, Math.max(5, v)))
  const found = await findMusic(db, site, key, s.householdId, body.source)
  const moved = await withSonos(db, site, key, (auth) => playMorning(auth, { ...s, ...found, volume })).catch(sonosHttpError)
  if (moved) {
    const cur = await getIntegration<SonosCredentials>(db, site.id, 'sonos', key)
    if (cur) await updateIntegration(db, cur.row.id, { meta: { ...cur.meta, morning: { ...morningSettings(cur.meta), players: moved } } }, key)
  }
  return { outcome: 'played', source: found.source, volume }
}

/** One group on Home: a speaker on its own, or speakers grouped together */
export interface MusicGroupNow {
  id: string
  /** Its speakers' names, coordinator first: "Woonkamer" or "Woonkamer + Keuken" */
  name: string
  state: MusicState
  /** Track · artist, the station or playlist, or TV; null when Sonos says nothing useful */
  title: string | null
}

export interface MusicNow {
  state: MusicState
  /** Track · artist, or the station or playlist, of the group that plays or is paused */
  title: string | null
  /** Each group on the morning speakers that plays or is paused, playing first: more than one when they are not grouped */
  groups: MusicGroupNow[]
}

/** The morning speakers' groups now; every group of the household when no speakers are picked */
async function ourGroups(auth: SonosAuth, s: MorningSettings) {
  const householdId = s.householdId ?? (await sonosHouseholds(auth))[0]
  if (!householdId) return []
  return musicGroups(await sonosGroupsOf(auth, householdId), s.players.map((p) => p.id))
}

/** What each playing or paused group plays, with its titles asked of Sonos side by side */
async function groupsNow(auth: SonosAuth, s: MorningSettings): Promise<MusicNow> {
  const active = (await ourGroups(auth, s)).filter((g) => g.state !== 'idle')
  const groups = await Promise.all(
    active.map(async (g) => ({
      id: g.id,
      name: g.playerNames?.join(' + ') || g.name || 'Sonos',
      state: g.state,
      // The title is a nicety: without it the button still works
      title: await sonosNowPlaying(auth, g.id).catch(() => null),
    })),
  )
  const [top] = groups
  return top ? { state: top.state, title: top.title, groups } : { state: 'idle', title: null, groups: [] }
}

/** Is something playing on the morning speakers, for Home's music lines with their pause buttons */
export function musicNow(db: Db, site: Site, key: string): Promise<MusicNow> {
  return withSonos(db, site, key, (auth, sonos) => groupsNow(auth, morningSettings(sonos.meta)))
}

/**
 * Pause every group on the morning speakers that plays, or carry on with the ones that are paused; with a group ID,
 * only that group (a speaker on its own, when they are not grouped). A group that can't (nothing loaded) makes Sonos
 * answer an error, which the app shows. Answers with the groups as they are after it.
 */
export function musicPlayback(db: Db, site: Site, key: string, action: unknown, groupId?: unknown): Promise<MusicNow> {
  if (action !== 'pause' && action !== 'play') throw createError({ statusCode: 400, statusMessage: 'Unknown action' })
  if (groupId !== undefined && groupId !== null && (typeof groupId !== 'string' || !groupId || groupId.length > 200))
    throw createError({ statusCode: 400, statusMessage: 'Unknown group' })
  return withSonos(db, site, key, async (auth, sonos): Promise<MusicNow> => {
    const s = morningSettings(sonos.meta)
    const now = await groupsNow(auth, s)
    const from: MusicState = action === 'pause' ? 'playing' : 'paused'
    // A group that is gone (regrouped since Home asked) does nothing: the answer shows the groups as they are now
    const todo = now.groups.filter((g) => g.state === from && (!groupId || g.id === groupId))
    if (!todo.length) return now
    await Promise.all(todo.map((g) => sonosPlayback(auth, g.id, action)))
    const to: MusicState = action === 'pause' ? 'paused' : 'playing'
    const groups = now.groups.map((g) => (todo.includes(g) ? { ...g, state: to } : g))
    const rank: Record<MusicState, number> = { playing: 0, paused: 1, idle: 2 }
    groups.sort((a, b) => rank[a.state] - rank[b.state])
    return { state: groups[0]!.state, title: groups[0]!.title, groups }
  }).catch(sonosHttpError)
}

/** A group in Settings › Sonos: its speakers, coordinator first, what it plays and how loud */
export interface SonosGroupNow {
  id: string
  coordinatorId: string | null
  state: MusicState
  players: Array<{ id: string; name: string }>
  playing: SonosPlaying | null
  volume: number | null
}

async function householdOf(auth: SonosAuth, s: MorningSettings): Promise<string | null> {
  return s.householdId ?? (await sonosHouseholds(auth))[0] ?? null
}

/** Every group of the household with what it plays and its volume, asked side by side; a group that won't say still shows */
async function allGroups(auth: SonosAuth, householdId: string): Promise<SonosGroupNow[]> {
  const groups = musicGroups(await sonosGroupsOf(auth, householdId), [])
  const out = await Promise.all(
    groups.map(async (g) => {
      const ids = [...(g.playerIds ?? [])].sort((a, b) => Number(b === g.coordinatorId) - Number(a === g.coordinatorId))
      const [playing, volume] = await Promise.all([sonosPlaying(auth, g.id).catch(() => null), sonosGroupVolume(auth, g.id).catch(() => null)])
      return { id: g.id, coordinatorId: g.coordinatorId ?? null, state: g.state, players: ids.map((id, i) => ({ id, name: g.playerNames?.[i] ?? id })), playing, volume }
    }),
  )
  return out.sort((a, b) => (a.players[0]?.name ?? '').localeCompare(b.players[0]?.name ?? ''))
}

/** The household's groups now, for the cards in Settings › Sonos */
export function listGroups(db: Db, site: Site, key: string): Promise<SonosGroupNow[]> {
  return withSonos(db, site, key, async (auth, sonos) => {
    const householdId = await householdOf(auth, morningSettings(sonos.meta))
    return householdId ? allGroups(auth, householdId) : []
  })
}

/** Sonos takes a moment to settle a regrouping before it lists the groups as they are */
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Change a group from Settings › Sonos, like the Sonos app does:
 * - { groupId, playerIds }: exactly these speakers in the group; the ones left out go on their own, new ones join its music
 * - { split: groupId }: every speaker on its own; the coordinator keeps the music
 * - { groupId, volume }: the group's volume
 * - { groupId, action: 'play' | 'pause' }: pause it, or start what it has loaded, whatever it does now
 * - { groupId, source: { kind, id } }: start a favorite or Sonos playlist on it
 * Answers with the groups after it.
 */
export async function changeGroups(
  db: Db,
  site: Site,
  key: string,
  body: { groupId?: unknown; playerIds?: unknown; split?: unknown; volume?: unknown; action?: unknown; source?: unknown },
  opts: { settleMs?: number } = {},
): Promise<SonosGroupNow[]> {
  const groupId = body.split ?? body.groupId
  if (typeof groupId !== 'string' || !groupId || groupId.length > 200) throw createError({ statusCode: 400, statusMessage: 'Unknown group' })
  const members = body.playerIds
  if (body.split === undefined && members !== undefined && (!Array.isArray(members) || !members.length || members.length > 32 || !members.every(isPlayerId)))
    throw createError({ statusCode: 400, statusMessage: 'Pick a speaker first' })
  const volume = body.volume === undefined ? undefined : Number(body.volume)
  if (volume !== undefined && !Number.isFinite(volume)) throw createError({ statusCode: 400, statusMessage: 'Volume must be a number' })
  const action = body.action
  if (action !== undefined && action !== 'play' && action !== 'pause') throw createError({ statusCode: 400, statusMessage: 'Unknown action' })
  // The music is checked against the household's favorites and playlists first, like music now from Home
  const music = body.source === undefined ? null : await findMusic(db, site, key, null, body.source).catch(sonosHttpError)
  if (body.split === undefined && members === undefined && volume === undefined && action === undefined && !music) throw createError({ statusCode: 400, statusMessage: 'Nothing to change' })
  return withSonos(db, site, key, async (auth, sonos) => {
    const householdId = await householdOf(auth, morningSettings(sonos.meta))
    if (!householdId) throw createError({ statusCode: 400, statusMessage: 'Sonos has no speakers' })
    const groups = musicGroups(await sonosGroupsOf(auth, householdId), [])
    const g = groups.find((x) => x.id === groupId)
    if (!g) throw createError({ statusCode: 409, statusMessage: 'The speakers were regrouped in the meantime' })
    if (music) {
      await sonosLoadMusic(auth, g.id, music.source.kind, music.source.id)
      await settle(opts.settleMs ?? 700)
    } else if (action !== undefined) {
      await sonosPlayback(auth, g.id, action)
      await settle(opts.settleMs ?? 400)
    } else if (volume !== undefined) {
      await sonosSetGroupVolume(auth, g.id, volume)
    } else {
      const known = new Set(groups.flatMap((x) => x.playerIds ?? []))
      const lead = g.coordinatorId ?? g.playerIds?.[0]
      const ids = body.split !== undefined ? (lead ? [lead] : []) : [...new Set(members as string[])]
      if (!ids.length || !ids.every((id) => known.has(id))) throw createError({ statusCode: 400, statusMessage: 'That speaker is not in the household any more' })
      await sonosSetGroupMembers(auth, g.id, ids)
      await settle(opts.settleMs ?? 700)
    }
    return allGroups(auth, householdId)
  }).catch(sonosHttpError)
}

/** Sonos errors as HTTP answers the app can show */
export function sonosHttpError(err: unknown): never {
  if (err instanceof SonosError) throw createError({ statusCode: err.kind === 'rate' ? 429 : 502, statusMessage: err.message })
  throw err
}
