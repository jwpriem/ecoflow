import { providerCall } from './http'

/**
 * Sonos Control API (cloud). The owner makes a control integration on developer.sonos.com, enters its key and secret
 * in Settings and signs in with their Sonos account once; we keep the refresh token. Commands go through Sonos' cloud
 * to the speakers at home, so this works from our server.
 *
 * For the doorbell we only need audioClip: the speaker ducks or pauses what it plays, plays the clip at the volume
 * we give and then goes back to its own volume and music by itself. Not every speaker can (the capability is
 * AUDIO_CLIP in the household's player list).
 */
const LOGIN = 'https://api.sonos.com/login/v3/oauth'
const TOKEN_URL = `${LOGIN}/access`
const CONTROL = 'https://api.ws.sonos.com/control/api/v1'
/** Shown nowhere, but Sonos wants one per clip: reversed domain name */
export const SONOS_APP_ID = 'eu.wattswise.app'

export interface SonosCredentials {
  /** The integration's key (client ID) */
  clientId: string
  clientSecret: string
  accessToken?: string
  refreshToken?: string
  /** ms since epoch */
  expiresAt?: number
}

export type SonosTokens = Required<Pick<SonosCredentials, 'accessToken' | 'refreshToken' | 'expiresAt'>>

export class SonosError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** gone = the player or household is unknown now (speaker removed, or its ID changed) */
    readonly kind: 'auth' | 'rate' | 'gone' | 'other',
  ) {
    super(message)
  }
}

export function sonosAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const qs = new URLSearchParams({ client_id: clientId, response_type: 'code', state, scope: 'playback-control-all', redirect_uri: redirectUri })
  return `${LOGIN}?${qs}`
}

/** A doorbell clip that arrives half a minute late is worse than none: one quick retry, short timeouts */
const SONOS_OPTS = { retries: 1, timeoutMs: 8000, maxWaitMs: 2000, retryable: (res: Response) => res.status >= 500 }

async function tokenRequest(creds: SonosCredentials, body: Record<string, string>): Promise<SonosTokens> {
  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64')
  const res = await providerCall(
    'sonos',
    (signal) =>
      fetch(TOKEN_URL, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', Accept: 'application/json' },
        body: new URLSearchParams(body).toString(),
        signal,
      }),
    SONOS_OPTS,
  )
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const reason = String(data.error_description ?? data.error ?? `HTTP ${res.status}`)
    throw new SonosError(`Sonos sign-in failed: ${reason}`, res.status, res.status >= 500 ? 'other' : 'auth')
  }
  const accessToken = String(data.access_token ?? '')
  const refreshToken = String(data.refresh_token ?? creds.refreshToken ?? '')
  const expiresIn = Number(data.expires_in ?? 86_400)
  if (!accessToken || !refreshToken) throw new SonosError('Sonos sign-in returned no tokens', res.status, 'other')
  return { accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000 }
}

export const sonosExchangeCode = (creds: SonosCredentials, code: string, redirectUri: string) =>
  tokenRequest(creds, { grant_type: 'authorization_code', code, redirect_uri: redirectUri })

export const sonosRefresh = (creds: SonosCredentials) => tokenRequest(creds, { grant_type: 'refresh_token', refresh_token: creds.refreshToken ?? '' })

/** Access tokens last 24 hours; refresh with an hour to spare, so a ring never waits on it */
export const sonosTokenNeedsRefresh = (expiresAt: number | undefined, now = Date.now()) => !expiresAt || expiresAt - now < 60 * 60_000

export interface SonosAuth {
  accessToken: string
  clientId: string
}

async function call<T>(method: string, path: string, auth: SonosAuth, body?: unknown): Promise<T> {
  const res = await providerCall(
    'sonos',
    (signal) =>
      fetch(`${CONTROL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          // Required by v1, deprecated later; harmless either way
          'X-Sonos-Api-Key': auth.clientId,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      }),
    SONOS_OPTS,
  )
  const data = (await res.json().catch(() => ({}))) as any
  if (res.ok) return data as T
  const detail = data?.reason ?? data?.errorCode ?? data?.fault?.faultstring ?? `HTTP ${res.status}`
  if (res.status === 401 || res.status === 403) throw new SonosError(`Sonos: ${detail}`, res.status, 'auth')
  if (res.status === 429) throw new SonosError('Sonos is busy, try again in a moment', 429, 'rate')
  if (res.status === 404 || res.status === 410) throw new SonosError(`Sonos: ${detail}`, res.status, 'gone')
  throw new SonosError(`Sonos: ${detail}`, res.status, 'other')
}

export interface SonosPlayerRaw {
  id: string
  name: string
  capabilities?: string[]
  deviceIds?: string[]
}

export async function sonosHouseholds(auth: SonosAuth): Promise<string[]> {
  const r = await call<{ households?: Array<{ id: string }> }>('GET', '/households', auth)
  return (r.households ?? []).map((h) => h.id)
}

export async function sonosPlayersOf(auth: SonosAuth, householdId: string): Promise<SonosPlayerRaw[]> {
  const r = await call<{ players?: SonosPlayerRaw[] }>('GET', `/households/${encodeURIComponent(householdId)}/groups`, auth)
  return r.players ?? []
}

export interface AudioClip {
  /** Shown in the Sonos app while it plays */
  name: string
  /** MP3 or WAV the speaker fetches itself; without it Sonos plays its built-in chime */
  streamUrl?: string
  /** 0–100; the speaker goes back to its own volume afterwards */
  volume: number
}

export function sonosAudioClip(auth: SonosAuth, playerId: string, clip: AudioClip) {
  return call<{ id?: string; status?: string }>('POST', `/players/${encodeURIComponent(playerId)}/audioClip`, auth, {
    name: clip.name.slice(0, 64),
    appId: SONOS_APP_ID,
    // HIGH: a clip from another app (another doorbell, an alarm) at LOW can't drown it out
    priority: 'HIGH',
    ...(clip.streamUrl ? { clipType: 'CUSTOM', streamUrl: clip.streamUrl } : { clipType: 'CHIME' }),
    volume: Math.round(Math.min(100, Math.max(0, clip.volume))),
  })
}

/** A Sonos favorite or Sonos playlist: what the morning music can start */
export interface SonosMusicItem {
  id: string
  name: string
  /** Spotify, Sonos Radio, … when Sonos says */
  service?: string
}

export async function sonosFavorites(auth: SonosAuth, householdId: string): Promise<SonosMusicItem[]> {
  const r = await call<{ items?: Array<{ id?: string; name?: string; service?: { name?: string } }> }>('GET', `/households/${encodeURIComponent(householdId)}/favorites`, auth)
  return (r.items ?? []).filter((i) => i?.id).map((i) => ({ id: String(i.id), name: String(i.name ?? '').trim() || 'Favoriet', ...(i.service?.name ? { service: String(i.service.name) } : {}) }))
}

export async function sonosPlaylists(auth: SonosAuth, householdId: string): Promise<SonosMusicItem[]> {
  const r = await call<{ playlists?: Array<{ id?: string; name?: string }> }>('GET', `/households/${encodeURIComponent(householdId)}/playlists`, auth)
  return (r.playlists ?? []).filter((p) => p?.id).map((p) => ({ id: String(p.id), name: String(p.name ?? '').trim() || 'Playlist' }))
}

/**
 * Put these players together in one group (taking them out of the groups they were in) and return its ID.
 * A soundbar showing TV leaves the TV for the group: that's the point in the morning.
 */
export async function sonosCreateGroup(auth: SonosAuth, householdId: string, playerIds: string[]): Promise<string> {
  const r = await call<{ group?: { id?: string } }>('POST', `/households/${encodeURIComponent(householdId)}/groups/createGroup`, auth, { playerIds })
  const id = r.group?.id
  if (!id) throw new SonosError('Sonos made no group', 200, 'other')
  return id
}

export function sonosPlayerVolume(auth: SonosAuth, playerId: string, volume: number) {
  return call('POST', `/players/${encodeURIComponent(playerId)}/playerVolume`, auth, { volume: Math.round(Math.min(100, Math.max(0, volume))) })
}

/** Replace what the group plays with a favorite or a Sonos playlist, and start it */
export function sonosLoadMusic(auth: SonosAuth, groupId: string, kind: 'favorite' | 'playlist', id: string, opts: { shuffle?: boolean } = {}) {
  const body = {
    ...(kind === 'favorite' ? { favoriteId: id } : { playlistId: id }),
    action: 'REPLACE',
    playOnCompletion: true,
    ...(opts.shuffle ? { playModes: { shuffle: true } } : {}),
  }
  return call('POST', `/groups/${encodeURIComponent(groupId)}/${kind === 'favorite' ? 'favorites' : 'playlists'}`, auth, body)
}

/** What a group is doing, as Sonos lists it in the household's groups */
export type SonosPlaybackState = 'PLAYBACK_STATE_IDLE' | 'PLAYBACK_STATE_BUFFERING' | 'PLAYBACK_STATE_PAUSED' | 'PLAYBACK_STATE_PLAYING'

export interface SonosGroupRaw {
  id: string
  name?: string
  coordinatorId?: string
  playbackState?: SonosPlaybackState | string
  playerIds?: string[]
  /** The names of its speakers, coordinator first, from the same answer (in the order of the sorted playerIds) */
  playerNames?: string[]
}

/** The household's groups right now, each with its players (and their names) and whether it plays */
export async function sonosGroupsOf(auth: SonosAuth, householdId: string): Promise<SonosGroupRaw[]> {
  const r = await call<{ groups?: SonosGroupRaw[]; players?: Array<{ id?: string; name?: string }> }>('GET', `/households/${encodeURIComponent(householdId)}/groups`, auth)
  const names = new Map((r.players ?? []).filter((p) => p?.id).map((p) => [String(p.id), String(p.name ?? '').trim()]))
  return (r.groups ?? [])
    .filter((g) => g?.id)
    .map((g) => {
      const ids = [...(g.playerIds ?? [])].sort((a, b) => Number(b === g.coordinatorId) - Number(a === g.coordinatorId))
      return { ...g, playerNames: ids.map((id) => names.get(id) || id) }
    })
}

/** What a group plays, for Home's line and the cards in Settings › Sonos */
export interface SonosPlaying {
  /** Track, station or playlist; "TV" for TV on a soundbar; null when Sonos says nothing useful */
  title: string | null
  /** Artist, or the station or playlist under a track, or the service */
  subtitle: string | null
  /** The artist of a track, when Sonos says */
  artist: string | null
  /** Cover art; https only, so the app can show it */
  art: string | null
  tv: boolean
}

const httpsOnly = (u: unknown) => (typeof u === 'string' && /^https:\/\//.test(u) && u.length < 2000 ? u : null)

export async function sonosPlaying(auth: SonosAuth, groupId: string): Promise<SonosPlaying> {
  type Img = { imageUrl?: string; images?: Array<{ url?: string }> }
  const r = await call<{
    container?: { name?: string; type?: string; service?: { name?: string } } & Img
    currentItem?: { track?: { name?: string; artist?: { name?: string }; album?: { name?: string }; service?: { name?: string } } & Img }
  }>('GET', `/groups/${encodeURIComponent(groupId)}/playbackMetadata`, auth)
  const track = String(r.currentItem?.track?.name ?? '').trim()
  const artist = String(r.currentItem?.track?.artist?.name ?? '').trim()
  const container = String(r.container?.name ?? '').trim()
  const service = String(r.container?.service?.name ?? r.currentItem?.track?.service?.name ?? '').trim()
  // TV on the soundbar comes in as line-in with no track and often no name
  const type = String(r.container?.type ?? '')
  const t = r.currentItem?.track
  const art = httpsOnly(t?.imageUrl) ?? httpsOnly(t?.images?.[0]?.url) ?? httpsOnly(r.container?.imageUrl) ?? httpsOnly(r.container?.images?.[0]?.url)
  if (type.startsWith('linein.homeTheater')) return { title: 'TV', subtitle: null, artist: null, art: null, tv: true }
  if (track) return { title: track, subtitle: artist || (container && container !== track ? container : null) || service || null, artist: artist || null, art, tv: false }
  const title = container || (type.startsWith('linein') ? 'Line-in' : null)
  return { title, subtitle: title ? service || null : null, artist: null, art, tv: false }
}

/** The track (and artist) or station a group plays, for Home's line; null when Sonos says nothing useful */
export async function sonosNowPlaying(auth: SonosAuth, groupId: string): Promise<string | null> {
  const p = await sonosPlaying(auth, groupId)
  return p.title && p.artist ? `${p.title} · ${p.artist}` : p.title
}

/** A group's volume, 0–100 */
export async function sonosGroupVolume(auth: SonosAuth, groupId: string): Promise<number | null> {
  const r = await call<{ volume?: number }>('GET', `/groups/${encodeURIComponent(groupId)}/groupVolume`, auth)
  return typeof r.volume === 'number' ? r.volume : null
}

/** Set a group's volume; Sonos keeps the speakers' balance within the group */
export function sonosSetGroupVolume(auth: SonosAuth, groupId: string, volume: number) {
  return call('POST', `/groups/${encodeURIComponent(groupId)}/groupVolume`, auth, { volume: Math.round(Math.min(100, Math.max(0, volume))) })
}

/** Make exactly these speakers the group's members: the ones left out go on their own, new ones join its music */
export function sonosSetGroupMembers(auth: SonosAuth, groupId: string, playerIds: string[]) {
  return call<{ group?: { id?: string } }>('POST', `/groups/${encodeURIComponent(groupId)}/groups/setGroupMembers`, auth, { playerIds })
}

/** Pause or carry on with what the group has loaded */
export function sonosPlayback(auth: SonosAuth, groupId: string, action: 'play' | 'pause') {
  return call('POST', `/groups/${encodeURIComponent(groupId)}/playback/${action}`, auth, {})
}
