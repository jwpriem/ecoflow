<template>
  <!-- The speakers as they play now, a card per group like the Sonos app: what plays (with its cover), pause or carry on,
       the group's volume, and which speakers are in it. Every change goes to Sonos straight away. -->
  <section class="group rooms-group">
    <div class="rooms-head">
      <h3 class="section-title">{{ t.title }}</h3>
      <button type="button" class="plain small" :disabled="loading" @click="load">{{ loading ? t.loading : t.refresh }}</button>
    </div>
    <p v-if="error" class="small neg" role="status">{{ error }}</p>
    <p v-if="loaded && !groups.length && !error" class="foot">{{ t.none }}</p>
    <div v-if="!loaded && loading" class="room skeleton" aria-hidden="true" />

    <TransitionGroup name="room" tag="div" class="rooms">
      <article v-for="g in groups" :key="g.id" class="room" :class="[g.state, { tv: g.playing?.tv }]">
        <!-- The cover, blurred, tints the card while something plays -->
        <div v-if="g.playing?.art && g.state !== 'idle'" class="tint" :style="{ backgroundImage: `url(${JSON.stringify(g.playing.art)})` }" aria-hidden="true" />
        <header class="room-top">
          <h4 class="room-name">{{ groupName(g) }}</h4>
          <button type="button" class="members" :aria-label="t.editLabel(groupName(g))" @click="edit(g)">
            <AppIcon name="speaker" />
            <span>{{ g.players.length }}</span>
          </button>
        </header>

        <div class="now">
          <button type="button" class="pick-music" :aria-label="t.pickLabel(groupName(g))" @click="pickFor(g)">
          <span class="cover" :class="{ empty: !g.playing?.art }">
            <img v-if="g.playing?.art" :src="g.playing.art" alt="" loading="lazy" referrerpolicy="no-referrer" />
            <AppIcon v-else :name="g.playing?.tv ? 'tv' : 'speaker'" />
          </span>
          <span class="now-text">
            <span class="now-title">
              <span class="ellipsis">{{ g.playing?.title ?? t.nothing }}</span>
              <span v-if="g.state === 'playing'" class="bars" aria-hidden="true"><i /><i /><i /></span>
            </span>
            <span class="now-sub ellipsis">{{ subline(g) }}</span>
          </span>
          </button>
          <button
            type="button" class="play" :class="{ on: g.state === 'playing' }"
            :aria-label="g.state === 'playing' ? t.pause(groupName(g)) : g.state === 'paused' ? t.resume(groupName(g)) : t.start(groupName(g))"
            :disabled="busy === g.id" @click="playback(g)"
          >
            <AppIcon :name="g.state === 'playing' ? 'pause' : 'play'" />
          </button>
        </div>

        <label v-if="g.volume !== null" class="volume">
          <AppIcon name="speaker" class="vol-icon" />
          <input
            v-model.number="g.volume" type="range" min="0" max="100" step="1" class="range" :style="{ '--p': g.volume / 100 }"
            :aria-label="t.volume(groupName(g))" @change="setVolume(g)"
          />
          <span class="vol-value">{{ g.volume }}</span>
        </label>
        <p v-if="rowError?.id === g.id" class="small neg row-error" role="status">{{ rowError.text }}</p>
      </article>
    </TransitionGroup>

    <!-- Which speakers are in this group: tick to add, untick to let one go on its own -->
    <dialog ref="dlg" class="sheet" @close="editing = null" @click.self="close">
      <form v-if="editing" method="dialog" @submit.prevent="saveMembers">
        <h2 tabindex="-1" autofocus>{{ t.sheetTitle(groupName(editing)) }}</h2>
        <p class="small muted">{{ t.sheetHelp }}</p>
        <div class="list pick">
          <label v-for="s in speakers" :key="s.id" class="list-row">
            <span class="stack">
              <span class="title">{{ s.name }}</span>
              <span class="small muted">{{ whereNow(s.id) }}</span>
            </span>
            <input type="checkbox" class="check" :checked="picked.has(s.id)" @change="toggle(s.id)" />
          </label>
        </div>
        <p v-if="sheetError" class="small neg">{{ sheetError }}</p>
        <div class="actions">
          <button v-if="editing.players.length > 1" type="button" class="danger" :disabled="busy === 'sheet'" @click="split">{{ t.split }}</button>
          <span class="grow" />
          <button type="button" @click="close">{{ t.cancel }}</button>
          <button type="submit" class="primary" :disabled="busy === 'sheet' || !picked.size || !changed">{{ busy === 'sheet' ? t.saving : t.save }}</button>
        </div>
      </form>
    </dialog>

    <!-- Start a favorite or Sonos playlist on one group -->
    <dialog ref="musicDlg" class="sheet" @close="musicFor = null" @click.self="musicDlg?.close()">
      <form v-if="musicFor" method="dialog" @submit.prevent="startMusic">
        <h2 tabindex="-1" autofocus>{{ t.musicTitle(groupName(musicFor)) }}</h2>
        <select v-model="musicPick" :disabled="musicLoading && !musicItems.length" :aria-label="m.settings.sonosMorning.music">
          <option value="" disabled>{{ musicLoading ? m.settings.sonosMorning.loadingMusic : m.settings.sonosMorning.pickMusic }}</option>
          <optgroup v-if="favorites.length" :label="m.settings.sonosMorning.favorites">
            <option v-for="f in favorites" :key="f.id" :value="`favorite:${f.id}`">{{ f.service ? `${f.name} · ${f.service}` : f.name }}</option>
          </optgroup>
          <optgroup v-if="playlists.length" :label="m.settings.sonosMorning.playlists">
            <option v-for="p in playlists" :key="p.id" :value="`playlist:${p.id}`">{{ p.name }}</option>
          </optgroup>
        </select>
        <p v-if="musicLoaded && !musicItems.length" class="small muted">{{ m.settings.sonosMorning.noMusic }}</p>
        <p v-if="musicError" class="small neg">{{ musicError }}</p>
        <div class="actions">
          <span class="grow" />
          <button type="button" @click="musicDlg?.close()">{{ t.cancel }}</button>
          <button type="submit" class="primary" :disabled="busy === 'music' || !musicPick">{{ busy === 'music' ? t.saving : t.play }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<script setup lang="ts">
type State = 'playing' | 'paused' | 'idle'
interface Playing { title: string | null; subtitle: string | null; art: string | null; tv: boolean }
interface Group { id: string; coordinatorId: string | null; state: State; players: Array<{ id: string; name: string }>; playing: Playing | null; volume: number | null }

const api = useApi()
const { m, serverText } = useLocale()
const t = computed(() => m.value.settings.sonosGroups)

const groups = ref<Group[]>([])
const loaded = ref(false)
const loading = ref(false)
const error = ref('')
const busy = ref<string | null>(null)
const rowError = ref<{ id: string; text: string } | null>(null)

const groupName = (g: Group) => g.players.map((p) => p.name).join(' + ')
const speakers = computed(() => groups.value.flatMap((g) => g.players).sort((a, b) => a.name.localeCompare(b.name)))
const whyNot = (e: any) => serverText(e?.data?.statusMessage) || m.value.common.failed

function subline(g: Group) {
  const state = t.value.state[g.state]
  const sub = g.playing?.tv ? null : g.playing?.subtitle
  return sub ? `${sub} · ${state}` : state
}

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    groups.value = await api<Group[]>('/api/sonos/groups')
    loaded.value = true
  } catch (e: any) {
    error.value = whyNot(e)
  } finally {
    loading.value = false
  }
}

function showRowError(id: string, e: any) {
  rowError.value = { id, text: whyNot(e) }
  haptic('error')
  setTimeout(() => {
    if (rowError.value?.id === id) rowError.value = null
  }, 6000)
}

/** Playing: pause. Paused, or silent with something loaded: carry on. Nothing loaded, or Sonos won't: pick music. */
async function playback(g: Group) {
  if (g.state === 'idle' && !g.playing?.title) return pickFor(g)
  busy.value = g.id
  rowError.value = null
  const action = g.state === 'playing' ? 'pause' : 'play'
  try {
    groups.value = await api<Group[]>('/api/sonos/groups', { method: 'POST', body: { groupId: g.id, action } })
    haptic('success')
  } catch (e: any) {
    if (g.state === 'idle') pickFor(g)
    else showRowError(g.id, e)
  } finally {
    busy.value = null
  }
}

// The music sheet: favorites and Sonos playlists, fetched once when it first opens
type MusicItem = { id: string; name: string; service?: string }
const musicDlg = ref<HTMLDialogElement>()
const musicFor = ref<Group | null>(null)
const musicPick = ref('')
const musicError = ref('')
const musicLoading = ref(false)
const musicLoaded = ref(false)
const favorites = ref<MusicItem[]>([])
const playlists = ref<MusicItem[]>([])
const musicItems = computed(() => [...favorites.value, ...playlists.value])
async function loadMusicList() {
  if (musicLoaded.value || musicLoading.value) return
  musicLoading.value = true
  try {
    const households = await api<Array<{ favorites: MusicItem[]; playlists: MusicItem[] }>>('/api/sonos/music')
    favorites.value = households[0]?.favorites ?? []
    playlists.value = households[0]?.playlists ?? []
    musicLoaded.value = true
  } catch (e: any) {
    musicError.value = whyNot(e)
  } finally {
    musicLoading.value = false
  }
}
function pickFor(g: Group) {
  musicFor.value = g
  musicPick.value = ''
  musicError.value = ''
  nextTick(() => musicDlg.value?.showModal())
  loadMusicList()
}
async function startMusic() {
  if (!musicFor.value || !musicPick.value) return
  const i = musicPick.value.indexOf(':')
  busy.value = 'music'
  musicError.value = ''
  try {
    const source = { kind: musicPick.value.slice(0, i), id: musicPick.value.slice(i + 1) }
    groups.value = await api<Group[]>('/api/sonos/groups', { method: 'POST', body: { groupId: musicFor.value.id, source } })
    haptic('success')
    musicDlg.value?.close()
  } catch (e: any) {
    musicError.value = whyNot(e)
    haptic('error')
  } finally {
    busy.value = null
  }
}

async function setVolume(g: Group) {
  rowError.value = null
  try {
    groups.value = await api<Group[]>('/api/sonos/groups', { method: 'POST', body: { groupId: g.id, volume: g.volume } })
  } catch (e: any) {
    showRowError(g.id, e)
    load()
  }
}

// The sheet: which speakers are in the group
const dlg = ref<HTMLDialogElement>()
const editing = ref<Group | null>(null)
const picked = ref(new Set<string>())
const sheetError = ref('')
const changed = computed(() => {
  const now = new Set(editing.value?.players.map((p) => p.id) ?? [])
  return now.size !== picked.value.size || [...picked.value].some((id) => !now.has(id))
})
function whereNow(id: string) {
  const g = groups.value.find((x) => x.players.some((p) => p.id === id))
  if (!g) return t.value.alone
  if (g.id === editing.value?.id) return t.value.inThisGroup
  return g.players.length > 1 ? t.value.inGroup(groupName(g)) : g.state === 'idle' ? t.value.alone : t.value.playsOwn(g.playing?.title ?? t.value.state[g.state])
}
function toggle(id: string) {
  const s = new Set(picked.value)
  if (s.has(id)) s.delete(id)
  else s.add(id)
  picked.value = s
}
function edit(g: Group) {
  editing.value = g
  picked.value = new Set(g.players.map((p) => p.id))
  sheetError.value = ''
  nextTick(() => dlg.value?.showModal())
}
function close() {
  dlg.value?.close()
}
async function change(body: Record<string, unknown>) {
  busy.value = 'sheet'
  sheetError.value = ''
  try {
    groups.value = await api<Group[]>('/api/sonos/groups', { method: 'POST', body })
    haptic('success')
    close()
  } catch (e: any) {
    sheetError.value = whyNot(e)
    haptic('error')
  } finally {
    busy.value = null
  }
}
const saveMembers = () => editing.value && change({ groupId: editing.value.id, playerIds: [...picked.value] })
const split = () => editing.value && change({ split: editing.value.id })

onMounted(load)
</script>

<style scoped>
.rooms-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.rooms-head .section-title { margin-top: 0; }
.rooms-head .plain { font-size: 13px; padding: 0 2px; }
.rooms { display: flex; flex-direction: column; gap: 12px; }

.room {
  position: relative; overflow: hidden; isolation: isolate;
  background: var(--surface); border-radius: 18px; padding: 16px 16px 14px;
  transition: box-shadow var(--dur-3, 300ms) var(--ease-out, ease-out);
}
.room.playing { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--cta) 45%, transparent), 0 10px 30px -18px color-mix(in srgb, var(--cta) 70%, transparent); }
.tint {
  position: absolute; inset: -40px; z-index: -1; background-size: cover; background-position: center;
  filter: blur(36px) saturate(1.4); opacity: 0.32; transform: scale(1.1);
}
.room.paused .tint { opacity: 0.16; filter: blur(36px) saturate(0.6); }
.skeleton { height: 150px; background: linear-gradient(100deg, var(--surface) 30%, var(--surface-2) 50%, var(--surface) 70%); background-size: 300% 100%; animation: shimmer 1.4s infinite linear; }
@keyframes shimmer { from { background-position: 100% 0; } to { background-position: 0 0; } }

.room-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.room-name { margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -0.01em; min-width: 0; overflow-wrap: anywhere; }
.members {
  flex: none; display: inline-flex; align-items: center; gap: 4px; padding: 6px 10px 6px 8px; border-radius: 999px;
  font-size: 14px; font-weight: 600; background: color-mix(in srgb, var(--surface-2) 80%, transparent); border: 1px solid var(--rule); color: var(--text);
}
.members svg { width: 18px; height: 18px; }

.now { display: flex; align-items: center; gap: 14px; }
button.pick-music { flex: 1; min-width: 0; display: flex; align-items: center; gap: 14px; padding: 0; border: 0; border-radius: 12px; background: none; text-align: left; color: inherit; font: inherit; }
button.pick-music:hover { background: none; }
button.pick-music:active { transform: scale(0.985); }
.cover {
  flex: none; width: 64px; height: 64px; border-radius: 12px; overflow: hidden; background: var(--surface-2);
  display: grid; place-items: center; color: var(--text-2); box-shadow: 0 6px 16px -10px rgba(0, 0, 0, 0.6);
}
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover svg { width: 28px; height: 28px; }
.now-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.now-title { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 600; min-width: 0; }
.now-sub { font-size: 14px; color: var(--text-2); }
.room.idle .now-title { color: var(--text-2); font-weight: 500; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }

/* Three bars that dance while it plays, like a level meter */
.bars { flex: none; display: inline-flex; align-items: flex-end; gap: 2px; height: 12px; }
.bars i { width: 3px; border-radius: 1px; background: var(--cta); animation: bar 900ms ease-in-out infinite alternate; }
.bars i:nth-child(2) { animation-delay: -300ms; }
.bars i:nth-child(3) { animation-delay: -600ms; }
@keyframes bar { from { height: 3px; } to { height: 12px; } }
@media (prefers-reduced-motion: reduce) { .bars i { animation: none; height: 8px; } .skeleton { animation: none; } }

.play {
  flex: none; width: 48px; height: 48px; padding: 0; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  background: transparent; border: 1.5px solid var(--rule); color: var(--text);
  transition: background-color 200ms, border-color 200ms, color 200ms, box-shadow 300ms;
}
.play svg { width: 22px; height: 22px; stroke-width: 2.2; }
.play.on { background: var(--cta); border-color: var(--cta); color: var(--on-cta); box-shadow: 0 0 0 4px color-mix(in srgb, var(--cta) 22%, transparent); }

.volume { display: flex; align-items: center; gap: 12px; margin-top: 16px; }
.vol-icon { width: 18px; height: 18px; flex: none; color: var(--text-2); }
.volume .range {
  flex: 1; -webkit-appearance: none; appearance: none; height: 6px; padding: 0; border: 0; border-radius: 3px; margin: 0;
  background: linear-gradient(90deg, var(--text) calc(var(--p) * 100%), var(--fill) 0);
}
.volume .range:focus { box-shadow: none; }
.volume .range::-webkit-slider-thumb { -webkit-appearance: none; width: 22px; height: 22px; border-radius: 50%; background: var(--surface); border: 2px solid var(--text); box-shadow: 0 2px 6px rgba(0, 0, 0, 0.25); }
.volume .range::-moz-range-thumb { width: 18px; height: 18px; border: 2px solid var(--text); border-radius: 50%; background: var(--surface); }
.volume .range:focus-visible::-webkit-slider-thumb { outline: 2px solid var(--text); outline-offset: 2px; }
.vol-value { flex: none; width: 2.5ch; text-align: right; font-variant-numeric: tabular-nums; font-size: 14px; color: var(--text-2); }
.row-error { margin: 10px 0 0; }

.room-enter-active, .room-leave-active { transition: opacity 250ms, transform 250ms; }
.room-enter-from, .room-leave-to { opacity: 0; transform: translateY(6px); }
.room-move { transition: transform 300ms var(--ease-out, ease-out); }

.sheet {
  border: 0; padding: 0; margin: auto auto 0; width: 100%; max-width: 520px; max-height: 92dvh;
  background: var(--surface); color: var(--text); border-radius: var(--radius) var(--radius) 0 0;
}
.sheet::backdrop { background: rgba(0, 0, 0, 0.4); }
form { padding: 20px 16px calc(20px + env(safe-area-inset-bottom)); }
h2 { font-size: 19px; font-weight: 700; margin: 0 0 6px; outline: none; }
.pick { background: var(--surface-2); margin: 14px 0 0; }
form select { margin-top: 8px; }
.pick label.list-row { cursor: pointer; }
.stack { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.check { width: 22px; height: 22px; accent-color: var(--cta); flex: none; }
.actions { display: flex; align-items: center; gap: 8px; margin-top: 18px; }
.grow { flex: 1; }
</style>
