import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { customSoundId, DEFAULT_DOORBELL, DEFAULT_MORNING, localClock, MORNING_MAX_ATTEMPTS, MORNING_WINDOW_MIN, morningDue, morningSettings, musicGroups, DOORBELL_SOUNDS, doorbellSettings, findSpeaker, isDoorbellSound, isPlayerId, seasonOn, sniffAudio, SOUND_FILES, sonosSpeakers, withSpeakers } from '../server/lib/sonos'
import { resetProviders } from '../server/providers/http'
import { sonosAudioClip, sonosAuthorizeUrl, sonosCreateGroup, SonosError, sonosFavorites, sonosLoadMusic, sonosPlayerVolume, sonosGroupsOf, sonosNowPlaying, sonosPlaying, sonosGroupVolume, sonosSetGroupVolume, sonosSetGroupMembers, sonosPlayback, sonosExchangeCode, sonosPlayersOf, sonosRefresh, sonosTokenNeedsRefresh } from '../server/providers/sonos'
import { playMorning } from '../server/services/sonos'

afterEach(() => {
  vi.unstubAllGlobals()
  resetProviders()
})

const creds = { clientId: 'key-1', clientSecret: 'secret-1' }
const auth = { accessToken: 'AT', clientId: 'key-1' }

describe('sonosSpeakers', () => {
  const speakers = sonosSpeakers([
    {
      id: 'HH1',
      players: [
        { id: 'RINCON_PLAY1', name: 'Slaapkamer', capabilities: ['PLAYBACK'] },
        { id: 'RINCON_MOVE', name: 'Keuken', capabilities: ['PLAYBACK', 'AUDIO_CLIP', 'VOICE'] },
        { id: 'RINCON_BEAM', name: 'Woonkamer', capabilities: ['PLAYBACK', 'AUDIO_CLIP', 'HT_PLAYBACK'] },
      ],
    },
    { id: 'HH2', players: [{ id: 'RINCON_MOVE', name: 'Keuken', capabilities: ['AUDIO_CLIP'] }] },
  ])

  it('lists the speakers that can play a clip first, by name, each once', () => {
    expect(speakers.map((s) => s.id)).toEqual(['RINCON_MOVE', 'RINCON_BEAM', 'RINCON_PLAY1'])
    expect(speakers[0]).toEqual({ id: 'RINCON_MOVE', name: 'Keuken', householdId: 'HH1', audioClip: true })
    expect(speakers[2]!.audioClip).toBe(false)
  })

  it('finds the speaker again by name when its ID changed', () => {
    const moved = [{ ...speakers[0]!, id: 'RINCON_NEW' }]
    expect(findSpeaker(moved, { playerId: 'RINCON_MOVE', playerName: 'Keuken' })?.id).toBe('RINCON_NEW')
    expect(findSpeaker(moved, { playerId: 'RINCON_MOVE', playerName: null })).toBeNull()
  })
})

describe('doorbellSettings', () => {
  it('fills in defaults and clamps the volume', () => {
    expect(doorbellSettings({})).toEqual(DEFAULT_DOORBELL)
    expect(doorbellSettings({ doorbell: { enabled: true, playerId: 'RINCON_MOVE', playerName: 'Keuken', volume: 400, sound: 'chime' } })).toEqual({
      enabled: true,
      playerId: 'RINCON_MOVE',
      playerName: 'Keuken',
      volume: 100,
      sound: 'chime',
      seasonal: true,
    })
    expect(doorbellSettings({ doorbell: { volume: 'x', sound: 'airhorn' } })).toMatchObject({ volume: 45, sound: 'dingdong' })
  })

  it('only lets player IDs through that look like one', () => {
    expect(isPlayerId('RINCON_347E5C0E1A2B01400')).toBe(true)
    expect(isPlayerId('../households')).toBe(false)
    expect(isPlayerId(null)).toBe(false)
  })
})

describe('Sonos sign-in', () => {
  it('sends the owner to Sonos with the playback scope and our redirect URI', () => {
    const u = new URL(sonosAuthorizeUrl('key-1', 'https://www.wattswise.eu/api/integrations/sonos/callback', 'S'))
    expect(u.origin + u.pathname).toBe('https://api.sonos.com/login/v3/oauth')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'key-1',
      response_type: 'code',
      state: 'S',
      scope: 'playback-control-all',
      redirect_uri: 'https://www.wattswise.eu/api/integrations/sonos/callback',
    })
  })

  it('swaps the code with Basic auth and the same redirect URI', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ access_token: 'A', refresh_token: 'R', expires_in: 86400 }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const t = await sonosExchangeCode(creds, 'CODE', 'https://x/cb')
    expect(t).toMatchObject({ accessToken: 'A', refreshToken: 'R' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.sonos.com/login/v3/oauth/access')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('key-1:secret-1').toString('base64')}`)
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ grant_type: 'authorization_code', code: 'CODE', redirect_uri: 'https://x/cb' })
  })

  it('keeps the refresh token when a refresh hands out none, and calls a refused one auth', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'B', expires_in: 86400 }), { status: 200 })))
    expect((await sonosRefresh({ ...creds, refreshToken: 'R' })).refreshToken).toBe('R')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })))
    await expect(sonosRefresh({ ...creds, refreshToken: 'R' })).rejects.toMatchObject({ kind: 'auth' })
  })

  it('refreshes with an hour to spare', () => {
    const now = 1_000_000_000
    expect(sonosTokenNeedsRefresh(undefined, now)).toBe(true)
    expect(sonosTokenNeedsRefresh(now + 30 * 60_000, now)).toBe(true)
    expect(sonosTokenNeedsRefresh(now + 5 * 3600_000, now)).toBe(false)
  })
})

describe('audioClip', () => {
  it('plays our sound on the player at the volume asked, at high priority', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'clip-1', status: 'ACTIVE' }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    await sonosAudioClip(auth, 'RINCON_MOVE', { name: 'Deurbel', volume: 55, streamUrl: 'https://www.wattswise.eu/sounds/deurbel.mp3' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.ws.sonos.com/control/api/v1/players/RINCON_MOVE/audioClip')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer AT')
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'Deurbel',
      appId: 'eu.wattswise.app',
      priority: 'HIGH',
      clipType: 'CUSTOM',
      streamUrl: 'https://www.wattswise.eu/sounds/deurbel.mp3',
      volume: 55,
    })
  })

  it('uses Sonos’ own chime without a URL', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    await sonosAudioClip(auth, 'RINCON_MOVE', { name: 'Deurbel', volume: 140 })
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body).toMatchObject({ clipType: 'CHIME', volume: 100 })
    expect(body.streamUrl).toBeUndefined()
  })

  it('marks an unknown player as gone, so the speaker is looked up again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ errorCode: 'ERROR_RESOURCE_GONE', reason: 'player gone' }), { status: 410 })))
    const err = await sonosAudioClip(auth, 'RINCON_OLD', { name: 'Deurbel', volume: 50 }).catch((e) => e)
    expect(err).toBeInstanceOf(SonosError)
    expect(err).toMatchObject({ kind: 'gone', status: 410, message: 'Sonos: player gone' })
  })

  it('reads the players of a household from its groups', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ groups: [], players: [{ id: 'RINCON_MOVE', name: 'Keuken', capabilities: ['AUDIO_CLIP'] }] }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    expect(await sonosPlayersOf(auth, 'Sonos_HH.1')).toHaveLength(1)
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('https://api.ws.sonos.com/control/api/v1/households/Sonos_HH.1/groups')
  })
})

describe('doorbell sounds', () => {
  it('has a file in public/ for every built-in sound but Sonos’ own chime', () => {
    for (const s of DOORBELL_SOUNDS) {
      if (s === 'chime') continue
      const path = SOUND_FILES[s]
      expect(path, s).toBeTruthy()
      expect(existsSync(`public${path}`), path).toBe(true)
    }
  })

  it('takes built-in names and custom:<id>, nothing else', () => {
    expect(isDoorbellSound('kerst')).toBe(true)
    expect(isDoorbellSound('custom:12')).toBe(true)
    expect(isDoorbellSound('custom:0')).toBe(false)
    expect(isDoorbellSound('custom:x')).toBe(false)
    expect(isDoorbellSound('airhorn')).toBe(false)
    expect(customSoundId('custom:12')).toBe(12)
    expect(customSoundId('kerst')).toBeNull()
    expect(doorbellSettings({ doorbell: { sound: 'custom:3', seasonal: false } })).toMatchObject({ sound: 'custom:3', seasonal: false })
  })

  it('knows MP3 and WAV by their bytes, not their name', () => {
    expect(sniffAudio(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1'))).toBe('audio/mpeg')
    expect(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('audio/mpeg')
    expect(sniffAudio(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'))).toBe('audio/wav')
    expect(sniffAudio(Buffer.from('\x00\x00\x00\x20ftypM4A \x00\x00', 'latin1'))).toBeNull()
    expect(sniffAudio(Buffer.from('ID3'))).toBeNull()
  })

  it('picks the season in the household’s own date', () => {
    const tz = 'Europe/Amsterdam'
    expect(seasonOn(new Date('2026-10-23T12:00:00Z'), tz)).toBeNull()
    // 23 Oct 22:30 UTC is already the 24th in Amsterdam
    expect(seasonOn(new Date('2026-10-23T22:30:00Z'), tz)).toBe('halloween')
    expect(seasonOn(new Date('2026-10-31T20:00:00Z'), tz)).toBe('halloween')
    expect(seasonOn(new Date('2026-11-13T10:00:00Z'), tz)).toBeNull()
    expect(seasonOn(new Date('2026-12-01T08:00:00Z'), tz)).toBe('kerst')
    expect(seasonOn(new Date('2026-12-26T20:00:00Z'), tz)).toBe('kerst')
    expect(seasonOn(new Date('2026-12-27T08:00:00Z'), tz)).toBeNull()
  })
})

describe('morning music', () => {
  const base = morningSettings({
    morning: {
      enabled: true,
      time: '07:00',
      days: [1, 2, 3, 4, 5],
      players: [{ id: 'RINCON_BEAM', name: 'Woonkamer' }, { id: 'RINCON_MOVE', name: 'Move' }],
      householdId: 'HH1',
      source: { kind: 'favorite', id: 'FV:2/31', name: 'Ochtend' },
      volume: 18,
    },
  })
  const tz = 'Europe/Amsterdam'
  // Monday 23 November 2026, 07:00 in Amsterdam (winter time, UTC+1)
  const mon0700 = new Date('2026-11-23T06:00:00Z')
  const at = (min: number) => new Date(mon0700.getTime() + min * 60_000)

  it('fills in defaults and drops odd values', () => {
    expect(morningSettings({})).toEqual(DEFAULT_MORNING)
    expect(morningSettings({ morning: { time: '25:00', days: [1, 9, 1], volume: 0, source: { kind: 'radio', id: 'x' }, players: [{ id: '../x' }] } })).toMatchObject({
      time: '07:00',
      days: [1],
      volume: 5,
      source: null,
      players: [],
    })
    expect(base.volume).toBe(18)
  })

  it('reads the local date, weekday and minute', () => {
    expect(localClock(mon0700, tz)).toEqual({ date: '2026-11-23', weekday: 1, minutes: 7 * 60 })
    expect(localClock(new Date('2026-07-05T05:30:00Z'), tz)).toEqual({ date: '2026-07-05', weekday: 0, minutes: 7 * 60 + 30 })
  })

  it('is due from the set time for a few minutes, on the chosen days', () => {
    expect(morningDue(base, null, at(-1), tz)).toBe(false)
    expect(morningDue(base, null, at(0), tz)).toBe(true)
    expect(morningDue(base, null, at(MORNING_WINDOW_MIN - 1), tz)).toBe(true)
    expect(morningDue(base, null, at(MORNING_WINDOW_MIN), tz)).toBe(false)
    // Sunday
    expect(morningDue(base, null, new Date('2026-11-22T06:00:00Z'), tz)).toBe(false)
    expect(morningDue({ ...base, enabled: false }, null, at(0), tz)).toBe(false)
    expect(morningDue({ ...base, source: null }, null, at(0), tz)).toBe(false)
  })

  it('plays once a morning, and retries a failed start a few times', () => {
    const played = { at: at(0).toISOString(), date: '2026-11-23', outcome: 'played' as const, test: false, attempts: 1 }
    expect(morningDue(base, played, at(1), tz)).toBe(false)
    expect(morningDue(base, { ...played, date: '2026-11-20' }, at(1), tz)).toBe(true)
    const failed = { ...played, outcome: 'failed' as const }
    expect(morningDue(base, failed, at(1), tz)).toBe(true)
    expect(morningDue(base, { ...failed, attempts: MORNING_MAX_ATTEMPTS }, at(2), tz)).toBe(false)
  })
})

describe('Sonos group playback', () => {
  it('groups the speakers, sets their volume and loads a favorite', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined })
        if (url.endsWith('/groups/createGroup')) return new Response(JSON.stringify({ group: { id: 'RINCON_BEAM:123', playerIds: ['RINCON_BEAM', 'RINCON_MOVE'] } }), { status: 200 })
        if (url.endsWith('/favorites') && init.method === 'GET') return new Response(JSON.stringify({ items: [{ id: 'FV:2/31', name: 'Ochtend', service: { name: 'Spotify' } }] }), { status: 200 })
        return new Response('{}', { status: 200 })
      }),
    )
    expect(await sonosFavorites(auth, 'HH1')).toEqual([{ id: 'FV:2/31', name: 'Ochtend', service: 'Spotify' }])
    const groupId = await sonosCreateGroup(auth, 'HH1', ['RINCON_BEAM', 'RINCON_MOVE'])
    expect(groupId).toBe('RINCON_BEAM:123')
    await sonosPlayerVolume(auth, 'RINCON_MOVE', 130)
    await sonosLoadMusic(auth, groupId, 'favorite', 'FV:2/31', { shuffle: true })
    expect(calls[1]).toMatchObject({ method: 'POST', body: { playerIds: ['RINCON_BEAM', 'RINCON_MOVE'] } })
    expect(calls[2]).toMatchObject({ url: expect.stringContaining('/players/RINCON_MOVE/playerVolume'), body: { volume: 100 } })
    expect(calls[3]).toMatchObject({
      url: expect.stringContaining('/groups/RINCON_BEAM%3A123/favorites'),
      body: { favoriteId: 'FV:2/31', action: 'REPLACE', playOnCompletion: true, playModes: { shuffle: true } },
    })
  })

  it('loads a Sonos playlist through the playlists endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await sonosLoadMusic(auth, 'G1', 'playlist', '7')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/groups\/G1\/playlists$/)
    expect(JSON.parse(String(init.body))).toEqual({ playlistId: '7', action: 'REPLACE', playOnCompletion: true })
  })
})

describe('pause and carry on from Home', () => {
  const groups = [
    { id: 'G_TV', playbackState: 'PLAYBACK_STATE_IDLE', playerIds: ['RINCON_TV'] },
    { id: 'G_KITCHEN', playbackState: 'PLAYBACK_STATE_PAUSED', playerIds: ['RINCON_KITCHEN'] },
    { id: 'G_LIVING', playbackState: 'PLAYBACK_STATE_PLAYING', playerIds: ['RINCON_BEAM', 'RINCON_MOVE'] },
  ]

  it('looks only at the groups with a morning speaker in them, playing first', () => {
    expect(musicGroups(groups, ['RINCON_MOVE', 'RINCON_TV']).map((g) => [g.id, g.state])).toEqual([
      ['G_LIVING', 'playing'],
      ['G_TV', 'idle'],
    ])
    expect(musicGroups(groups, ['RINCON_KITCHEN']).map((g) => g.state)).toEqual(['paused'])
    expect(musicGroups(groups, ['RINCON_GONE'])).toEqual([])
  })

  it('looks at every group when no speakers are picked, and counts buffering as playing', () => {
    expect(musicGroups([...groups, { id: 'G_B', playbackState: 'PLAYBACK_STATE_BUFFERING', playerIds: ['X'] }], []).map((g) => g.state)).toEqual([
      'playing',
      'playing',
      'paused',
      'idle',
    ])
  })

  it('reads the groups, what plays, and pauses a group', async () => {
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, method: String(init.method) })
        if (url.endsWith('/groups')) return new Response(JSON.stringify({ groups: [groups[2], { name: 'no id' }], players: [] }), { status: 200 })
        if (url.endsWith('/playbackMetadata'))
          return new Response(JSON.stringify({ container: { name: 'Ochtend' }, currentItem: { track: { name: 'Here Comes the Sun', artist: { name: 'The Beatles' } } } }), { status: 200 })
        return new Response('{}', { status: 200 })
      }),
    )
    expect((await sonosGroupsOf(auth, 'HH1')).map((g) => g.id)).toEqual(['G_LIVING'])
    expect(await sonosNowPlaying(auth, 'G_LIVING')).toBe('Here Comes the Sun · The Beatles')
    await sonosPlayback(auth, 'RINCON_BEAM:12', 'pause')
    expect(calls[2]).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/groups\/RINCON_BEAM%3A12\/playback\/pause$/) })
  })

  it('names each group by its speakers, coordinator first', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            groups: [
              { id: 'G_TV', coordinatorId: 'RINCON_BEAM', playbackState: 'PLAYBACK_STATE_PLAYING', playerIds: ['RINCON_BEAM'] },
              { id: 'G_TWO', coordinatorId: 'RINCON_MOVE', playbackState: 'PLAYBACK_STATE_PLAYING', playerIds: ['RINCON_KITCHEN', 'RINCON_MOVE'] },
            ],
            players: [
              { id: 'RINCON_BEAM', name: 'Woonkamer' },
              { id: 'RINCON_MOVE', name: 'Move' },
              { id: 'RINCON_KITCHEN', name: 'Keuken' },
            ],
          }),
          { status: 200 },
        ),
      ),
    )
    expect((await sonosGroupsOf(auth, 'HH1')).map((g) => g.playerNames)).toEqual([['Woonkamer'], ['Move', 'Keuken']])
  })

  it('calls TV on the soundbar TV', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ container: { type: 'linein.homeTheater.hdmi' } }), { status: 200 })))
    expect(await sonosNowPlaying(auth, 'G1')).toBe('TV')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ container: { type: 'linein' } }), { status: 200 })))
    expect(await sonosNowPlaying(auth, 'G1')).toBe('Line-in')
  })

  it('gives the cards a title, a line under it and https cover art', async () => {
    const meta = {
      container: { name: 'Winterwärme', type: 'station', service: { name: 'Sonos Radio' }, imageUrl: 'http://192.168.1.5/art.jpg' },
      currentItem: { track: { name: 'Snow', artist: { name: 'Nils' }, imageUrl: 'https://img.example/snow.jpg' } },
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(meta), { status: 200 })))
    expect(await sonosPlaying(auth, 'G1')).toEqual({ title: 'Snow', subtitle: 'Nils', artist: 'Nils', art: 'https://img.example/snow.jpg', tv: false })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ container: meta.container }), { status: 200 })))
    // A station: its name and service; art from the speaker on the LAN can't be shown in the app
    expect(await sonosPlaying(auth, 'G1')).toEqual({ title: 'Winterwärme', subtitle: 'Sonos Radio', artist: null, art: null, tv: false })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ container: { type: 'linein.homeTheater.spdif' } }), { status: 200 })))
    expect((await sonosPlaying(auth, 'G1')).tv).toBe(true)
  })

  it('sets a group\'s speakers and volume', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined })
        return new Response(JSON.stringify(url.endsWith('/groupVolume') && init.method === 'GET' ? { volume: 14, muted: false } : {}), { status: 200 })
      }),
    )
    expect(await sonosGroupVolume(auth, 'G:1')).toBe(14)
    await sonosSetGroupVolume(auth, 'G:1', 140)
    await sonosSetGroupMembers(auth, 'G:1', ['RINCON_BEAM', 'RINCON_MOVE'])
    expect(calls[1]).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/groups\/G%3A1\/groupVolume$/), body: { volume: 100 } })
    expect(calls[2]).toMatchObject({ method: 'POST', url: expect.stringMatching(/\/groups\/G%3A1\/groups\/setGroupMembers$/), body: { playerIds: ['RINCON_BEAM', 'RINCON_MOVE'] } })
  })

  it('shows the station when there is no track', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ container: { name: 'Radio 1' } }), { status: 200 })))
    expect(await sonosNowPlaying(auth, 'G1')).toBe('Radio 1')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    expect(await sonosNowPlaying(auth, 'G1')).toBeNull()
  })
})

describe('morning music with a speaker that is gone', () => {
  const settings = {
    ...DEFAULT_MORNING,
    householdId: 'HH1',
    source: { kind: 'favorite' as const, id: '13', name: 'Winter' },
    players: [{ id: 'RINCON_MOVE', name: 'Keuken' }, { id: 'RINCON_BEAM', name: 'Woonkamer' }],
  }
  /** A household with these players; grouping one it doesn't have answers 410 */
  function household(players: Array<{ id: string; name: string }>) {
    const grouped: string[][] = []
    const started: string[] = []
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/households')) return json({ households: [{ id: 'HH1' }] })
      if (url.endsWith('/createGroup')) {
        const ids = JSON.parse(String(init!.body)).playerIds as string[]
        if (!ids.every((id) => players.some((p) => p.id === id))) return json({ errorCode: 'ERROR_RESOURCE_GONE' }, 410)
        grouped.push(ids)
        return json({ group: { id: 'G1' } })
      }
      if (url.endsWith('/groups')) return json({ players })
      if (url.endsWith('/favorites')) started.push(url)
      return json({})
    }))
    return { grouped, started }
  }

  it('plays on the speakers that are left and keeps the settings', async () => {
    const h = household([{ id: 'RINCON_MOVE', name: 'Keuken' }])
    expect(await playMorning(auth, settings)).toBeNull()
    expect(h.grouped).toEqual([['RINCON_MOVE']])
    expect(h.started).toHaveLength(1)
  })

  it('stores the new ID of a speaker that moved, next to the one that is gone', async () => {
    const h = household([{ id: 'RINCON_NEW', name: 'Keuken' }])
    expect(await playMorning(auth, settings)).toEqual([{ id: 'RINCON_NEW', name: 'Keuken' }, { id: 'RINCON_BEAM', name: 'Woonkamer' }])
    expect(h.grouped).toEqual([['RINCON_NEW']])
  })

  it('fails when none of the speakers are there', async () => {
    const h = household([{ id: 'RINCON_OTHER', name: 'Zolder' }])
    await expect(playMorning(auth, settings)).rejects.toMatchObject({ kind: 'gone' })
    expect(h.started).toHaveLength(0)
  })
})

describe('speakers that moved to another room', () => {
  const meta = {
    authorized: true,
    doorbell: { ...DEFAULT_DOORBELL, enabled: true, playerId: 'RINCON_MOVE', playerName: 'Keuken' },
    morning: { ...DEFAULT_MORNING, players: [{ id: 'RINCON_MOVE', name: 'Keuken' }, { id: 'RINCON_BEAM', name: 'Woonkamer' }] },
  }
  const speaker = (id: string, name: string) => ({ id, name, householdId: 'HH1', audioClip: true })

  it('takes the new room names over in the doorbell and the morning music', () => {
    const next = withSpeakers(meta, [speaker('RINCON_MOVE', 'Kantoor'), speaker('RINCON_BEAM', 'Slaapkamer')])
    expect(next).toMatchObject({ authorized: true, doorbell: { enabled: true, playerId: 'RINCON_MOVE', playerName: 'Kantoor' } })
    expect(morningSettings(next).players).toEqual([{ id: 'RINCON_MOVE', name: 'Kantoor' }, { id: 'RINCON_BEAM', name: 'Slaapkamer' }])
  })

  it('keeps a speaker that is not listed, and adds no settings that were not there', () => {
    expect(morningSettings(withSpeakers(meta, [speaker('RINCON_MOVE', 'Kantoor')])).players[1]).toEqual({ id: 'RINCON_BEAM', name: 'Woonkamer' })
    expect(withSpeakers({}, [])).toEqual({ speakers: [] })
  })
})
