<template>
  <div v-stagger class="home">
    <header class="top">
      <img class="logo" :src="`/brand/wattswise-logo-${sky === 'night' ? 'dark' : 'light'}.svg`" alt="WattsWise" />
      <span v-if="d" class="top-right">
        <WeatherNow :weather="d.weather" :indoor="d.indoor" :location="d.location" :now="d.now" class="top-weather" />
      </span>
    </header>
    <!-- A failed refresh keeps the last data on screen and says how old it is -->
    <p v-if="error && d" class="note stale">{{ m.home.stale(time(d.now)) }}</p>
    <LoadError v-else-if="error" :error="error" :what="m.load.what.batteries" :busy="loading" auto @retry="load" />

    <template v-if="d">
      <!-- Three tiers: Now, Today, Around the house. On a phone one column in that order (set by order below);
           on a large screen Now and Today on the left, the flow and Around the house beside them -->
      <div class="cols">
      <div v-stagger class="main">
      <h2 class="tier first" style="--o: 1">{{ m.home.tiers.now }}</h2>
      <!-- No batteries yet: say what to do instead of showing a 0% pack -->
      <section v-if="!d.devices.length" class="status" style="--o: 2">
        <h1 class="headline">{{ m.home.connectTitle }}</h1>
        <p class="detail">{{ m.home.connectText }}</p>
        <NuxtLink to="/settings/connections" class="go">{{ m.common.openSettings }}</NuxtLink>
      </section>

      <!-- What the batteries are doing, in words -->
      <section v-else class="status" style="--o: 2" aria-live="polite">
        <h1 class="headline" :class="state">{{ headline }}</h1>
        <p class="detail">{{ detail }}</p>
        <p v-if="d.site.override" class="note">{{ m.home.override(m.mode[d.site.override.mode]?.toLowerCase() ?? d.site.override.mode, time(d.site.override.until)) }}</p>
        <p v-if="d.site.controlMode === 'manual'" class="note">{{ m.home.monitorOnly }}</p>
      </section>

      <!-- The battery as one bar, split into the real units -->
      <section v-if="d.devices.length" class="pack" style="--o: 3" :aria-label="m.home.batteriesPct(Math.round(combinedSoc * 100))">
        <div class="pack-figure">
          <span class="pct">{{ Math.round(socT * 100) }}<small>%</small></span>
          <span class="kwh">{{ m.home.kwhOf(num(storedKwhT), num(capacityKwh)) }}</span>
        </div>
        <div class="cells">
          <div v-for="b in d.devices" :key="b.id" class="cell" :style="{ flexGrow: b.capacityWh }">
            <div class="cell-body">
              <div class="cell-fill" :class="unitState(b)" :style="{ width: `${(b.soc ?? 0) * 100}%` }" />
              <div v-if="soc?.reserveSoc" class="cell-reserve" :style="{ left: `${soc.reserveSoc * 100}%` }" />
            </div>
            <div class="cell-meta">
              <span class="cell-name">{{ b.name }}</span>
              <span class="cell-pct">{{ b.soc == null ? '–' : `${Math.round(b.soc * 100)}%` }}</span>
              <span class="cell-power" :class="unitState(b)">
                <template v-if="unitState(b) === 'charging'">+{{ watt(b.powerW) }}</template>
                <template v-else-if="unitState(b) === 'discharging'">−{{ watt(-b.powerW) }}</template>
                <template v-else>{{ m.home.idle }}</template>
              </span>
            </div>
          </div>
        </div>
        <!-- What the stored energy cost to buy, and what it is worth at the current price -->
        <p v-if="stored" class="pack-value">
          {{ m.home.storedCost(eur(stored.cost), cents(stored.cost / stored.kwh)) }}<template v-if="d.price">, {{ m.home.storedWorth(eur(stored.kwh * d.price.total)) }}</template>
        </p>
      </section>

      <h2 class="tier" style="--o: 5">{{ m.home.tiers.today }}</h2>
      <section v-if="d.devices.length" class="figures" style="--o: 6">
        <div>
          <span class="f-label">{{ m.home.savedToday }}</span>
          <span class="f-value" :class="{ neg: savedToday < 0 }">{{ eur(savedTodayT) }}</span>
          <span class="f-note">{{ m.home.parts.battery(eur(batteryToday)) }}</span>
          <template v-if="solarParts">
            <span class="f-note">{{ m.home.parts.house(eur(solarParts.house.eur), num(solarParts.house.kwh, 1)) }}<template v-if="!solarParts.house.counted"> {{ m.home.parts.notCounted }}</template></span>
            <span class="f-note">{{ m.home.parts.fedIn(eur(solarParts.fedIn.eur), num(solarParts.fedIn.kwh, 1)) }}<template v-if="!solarParts.fedIn.counted"> {{ m.home.parts.notCounted }}</template></span>
          </template>
        </div>
        <div>
          <span class="f-label">{{ m.home.priceNow }}</span>
          <template v-if="d.price">
            <span class="f-value">{{ cents(priceT) }}<small> {{ m.common.perKwh }}</small></span>
            <span class="f-note">{{ m.home.feedInNow(cents(d.price.feedIn)) }}</span>
          </template>
          <span v-else class="f-note">{{ m.home.noPriceNow }}</span>
        </div>
      </section>
      <!-- The day: prices, the plan and the charge level on one time axis -->
      <section class="block" style="--o: 7">
        <div class="block-head">
          <h2>{{ m.home.pricesAndPlan }}</h2>
          <NuxtLink to="/plan">{{ m.home.openPlan }}</NuxtLink>
        </div>
        <!-- Today, tomorrow or both; tomorrow only once Tibber has its prices (around 13:00) -->
        <div v-if="soc && plan?.slots.length" class="range-bar">
          <Segmented v-model="rangeModel" :options="rangeOptions" />
          <span v-if="!hasTomorrow" class="range-hint">{{ m.home.tomorrowSoon }}</span>
        </div>
        <DayStrip
          v-if="soc && plan?.slots.length"
          :slots="plan.slots" :history="soc.history" :forecast="soc.forecast" :now="soc.now" :soc-now="soc.socNow" :reserve="soc.reserveSoc"
          :range="shownRange"
        />
        <p v-else-if="plan" class="empty-text">{{ m.home.noPrices }}</p>
        <div v-else class="skeleton" style="height: 230px" />
      </section>

      </div>

      <div v-stagger class="side">
      <section v-if="d.devices.length || d.live" class="block flow-block" style="--o: 4">
        <div class="block-head">
          <h2>{{ m.home.energyFlow }}</h2>
          <Segmented v-model="view" :options="viewOptions" />
        </div>
        <Transition name="swap" mode="out-in">
          <EnergyFlow v-if="view === 'clean'" key="clean" :solar-w="d.live?.solarW ?? null" :grid-w="d.live?.gridW ?? null" :battery-w="totalPower" :house-w="houseW" :animate="animate" />
          <EnergyScene v-else key="detailed" :weather="d.weather" :location="d.location" :solar-w="d.live?.solarW ?? null" :grid-w="d.live?.gridW ?? null" :battery-w="totalPower" :house-w="sceneHouseW" :soc="combinedSoc" :car="sceneCar" :animate="animate" />
        </Transition>
      </section>

      <h2 class="tier" style="--o: 8">{{ m.home.tiers.around }}</h2>
      <!-- The cars at a glance, laid out like the Cars tab; the whole row opens it -->
      <section v-if="cars.length" class="block" style="--o: 9">
        <div class="block-head">
          <h2>{{ m.home.cars }}</h2>
          <NuxtLink to="/cars">{{ m.home.openCars }}</NuxtLink>
        </div>
        <NuxtLink v-for="c in cars" :key="c.id" to="/cars" class="car-row">
          <div>
            <span class="cr-name">{{ carLabel(c) }}</span>
            <span class="cr-where" :class="{ home: c.state.atHome }">
              <AppIcon :name="c.state.atHome ? 'house' : 'car'" />
              {{ c.state.atHome ? m.cars.atHome : m.cars.away }}
            </span>
          </div>
          <div class="cr-level">
            <span class="cr-pct">{{ c.state.soc == null ? '–' : Math.round(c.state.soc * 100) }}<small>%</small></span>
            <span class="cr-status" :class="carStatus(c).cls">{{ carStatus(c).text }}</span>
          </div>
          <div class="cr-bar"><div class="cr-fill" :class="carStatus(c).cls" :style="{ width: `${(c.state.soc ?? 0) * 100}%` }" /></div>
        </NuxtLink>
      </section>

      <!-- The house itself, one line each: which lamps are on (and all off in one tap), each air conditioner
           (on and off with its round button, the rest in Settings), music on Sonos and the last ring at the door -->
      <section v-if="lightsSum || aircos.length || dryers.length || music || d.around?.security" class="block house" style="--o: 9">
        <div v-if="lightsSum" class="house-row">
          <NuxtLink to="/lights" class="hr-main">
            <span class="hr-glow" :style="glow(lightsSum.rgb, lightsSum.brightness)" aria-hidden="true" />
            <span class="hr-text">
              <span class="hr-title">{{ m.tabs.lights }}</span>
              <span class="hr-detail" :class="{ error: lightsError }" role="status">{{ lightsError || lightsText }}</span>
            </span>
          </NuxtLink>
          <button v-if="lightsSum.on && house?.allId" type="button" class="hr-act" :aria-label="m.home.allOffLabel" @click="allOff">{{ m.home.allOff }}</button>
        </div>
        <div v-for="a in aircos" :key="a.id" class="house-row">
          <NuxtLink to="/settings/airco" class="hr-main">
            <span class="hr-icon" :class="{ on: a.state?.running }" aria-hidden="true"><AppIcon :name="a.state?.running && a.state.mode === 'heat' ? 'sun' : 'snowflake'" /></span>
            <span class="hr-text">
              <span class="hr-title">{{ a.name }}</span>
              <span class="hr-detail" :class="{ error: aircoError === a.id }" role="status">{{ aircoError === a.id ? m.home.aircoFailed : aircoText(a) }}</span>
            </span>
          </NuxtLink>
          <button
            v-if="a.state" type="button" class="hr-power" :class="{ on: a.state.running }" :aria-pressed="a.state.running"
            :aria-label="m.home.aircoPower(a.name, a.state.running)" :disabled="aircoBusy === a.id" @click="toggleAirco(a)"
          >
            <AppIcon name="power" />
          </button>
        </div>
        <!-- Each dryer on ConnectLife: what it is doing and how long it still takes, or its last run -->
        <div v-for="t in dryers" :key="t.id" class="house-row">
          <NuxtLink to="/settings/appliances" class="hr-main">
            <span class="hr-icon" :class="{ on: dryerOn(t) }" aria-hidden="true"><AppIcon name="dryer" /></span>
            <span class="hr-text" :class="{ wide: dryerBusy(t) && t.state }">
              <span class="hr-title">{{ t.name }}</span>
              <!-- Running: the progress like the ConnectLife app; otherwise one line -->
              <DryerProgress v-if="dryerBusy(t) && t.state" :dryer="t" class="hr-progress" role="status" />
              <span v-else class="hr-detail" :class="{ error: !!dryerWarn(t) }" role="status">{{ dryerText(t) }}</span>
            </span>
          </NuxtLink>
        </div>
        <!-- Music now: a sheet to pick the music and volume, starting from the morning music's. While something plays on
             those speakers the round button pauses it, and while it is paused the button carries on with it. Speakers
             that are not grouped (TV on the soundbar, music on the Move) get a line each, with a button of their own. -->
        <div v-for="r in musicRows" :key="r.key" class="house-row">
          <button type="button" class="hr-main hr-button" @click="musicOpen = true">
            <span class="hr-icon" :class="{ on: r.state === 'playing' }" aria-hidden="true"><AppIcon name="speaker" /></span>
            <span class="hr-text">
              <span class="hr-title">{{ r.name ?? m.home.music.row }}</span>
              <span class="hr-detail" :class="{ error: musicError?.key === r.key }" role="status">{{ musicError?.key === r.key ? musicError.text : musicRowText(r) }}</span>
            </span>
          </button>
          <button
            type="button" class="hr-power" :class="{ on: r.state === 'playing' }" :aria-label="musicButtonLabel(r)" :disabled="musicBusy === r.key" @click="musicButton(r)"
          >
            <AppIcon :name="r.state === 'playing' ? 'pause' : 'play'" />
          </button>
        </div>
        <div v-if="d.around?.security" class="house-row">
          <NuxtLink :to="ring ? `/security?live=${encodeURIComponent(ring.cameraId)}` : '/security'" class="hr-main">
            <span class="hr-icon" aria-hidden="true"><AppIcon name="bell" /></span>
            <span class="hr-text">
              <span class="hr-title">{{ ring?.name ?? m.tabs.security }}</span>
              <span class="hr-detail">{{ ring ? ringText : m.home.watchLive }}</span>
            </span>
          </NuxtLink>
        </div>
      </section>

      <MusicSheet :music="musicOpen ? music : null" @close="musicOpen = false" @started="afterMusic" />

      <footer class="sources" style="--o: 10">
        <span class="sources-clock"><span class="dot live" /> {{ time(d.now) }}</span>
        <WeatherNow :weather="d.weather" :indoor="d.indoor" :location="d.location" :now="d.now" class="sources-clock" />
        <span><span class="dot" :class="d.sources.pulse.connected ? 'ok' : ''" /> Tibber Pulse</span>
        <span v-for="i in d.sources.integrations" :key="i.provider">
          <span class="dot" :class="i.status === 'ok' ? 'ok' : i.status === 'error' ? 'err' : ''" /> {{ PROVIDER[i.provider] ?? i.provider }}
        </span>
      </footer>
      </div>
      </div>
    </template>
    <template v-else-if="!error">
      <div class="skeleton" style="height: 120px; margin-bottom: 24px" />
      <div class="skeleton" style="height: 260px" />
    </template>
  </div>
</template>

<script setup lang="ts">
// A tab: kept alive between visits, so coming back (or swiping over) shows it as it was, already loaded
definePageMeta({ keepalive: true })
import type { StripRange } from '~/components/DayStrip.vue'
const api = useApi()
// Shared with the rail, which shows the batteries on the other pages
const d = useState<any>('dashboard', () => null)
const soc = ref<any>(null)
const plan = ref<any>(null)
// Empty when no cars are connected: the block then stays hidden
const cars = ref<any[]>([])
const error = ref<any>(null)
const loading = ref(false)
const sky = useState<'day' | 'night'>('sky', () => 'day')
const { view, animate } = useFlowView()
const { m, serverText } = useLocale()
const { carStatus } = useCarStatus()
const { loadMe } = useAuth()
const viewOptions = computed(() => [
  { value: 'clean' as const, label: m.value.home.viewClean },
  { value: 'detailed' as const, label: m.value.home.viewHouse },
])
// Which days the prices-and-plan chart shows. The pick is kept on this device; when tomorrow's prices
// aren't in yet (before about 13:00), Tomorrow and Both are greyed out and the chart shows today.
const RANGE_KEY = 'home.stripRange'
const stripRange = ref<StripRange>('today')
onMounted(() => {
  try {
    const v = localStorage.getItem(RANGE_KEY)
    if (v === 'tomorrow' || v === 'both') stripRange.value = v
  } catch {
    // Storage blocked: start on today
  }
})
watch(stripRange, (v) => {
  try {
    localStorage.setItem(RANGE_KEY, v)
  } catch {
    // Storage blocked: the pick still holds while the page is open
  }
})
const hasTomorrow = computed(() => {
  if (!plan.value?.slots?.length) return false
  const t = new Date(soc.value?.now ?? Date.now())
  t.setHours(0, 0, 0, 0)
  t.setDate(t.getDate() + 1)
  return plan.value.slots.some((s: { slotStart: string }) => new Date(s.slotStart).getTime() >= t.getTime())
})
const shownRange = computed<StripRange>(() => (hasTomorrow.value ? stripRange.value : 'today'))
const rangeModel = computed<StripRange>({ get: () => shownRange.value, set: (v) => (stripRange.value = v) })
const rangeOptions = computed(() =>
  (['today', 'tomorrow', 'both'] as const).map((value) => ({
    value,
    label: m.value.home.range[value],
    disabled: value !== 'today' && !hasTomorrow.value,
    hint: m.value.home.tomorrowSoon,
  })),
)
const PROVIDER: Record<string, string> = { tibber: 'Tibber', solaredge: 'SolarEdge', ecoflow_official: 'EcoFlow', zeekr: 'Zeekr', tibber_app: 'Tibber app', hue: 'Philips Hue', nest: 'Google Nest', sonos: 'Sonos', abrp: 'ABRP', midea: 'Midea', tuya: 'Tuya', connectlife: 'ConnectLife' }
const cents = (p: number) => `${num(p * 100, 1)} ct`

async function load() {
  loading.value = true
  try {
    const [dash, s, p, v] = await Promise.all([
      api('/api/dashboard'),
      api('/api/soc').catch(() => null),
      api('/api/plan').catch(() => null),
      // Cars only for a household with the experimental integrations on; for others the server refuses
      loadMe().then((me) => (me?.experimental ? api('/api/vehicles') : null)).catch(() => null),
    ])
    d.value = dash
    if (s) soc.value = s
    if (p) plan.value = p
    if (v) cars.value = v as any[]
    error.value = null
    loadLights()
    loadAircos()
    loadDryers()
    loadMusicNow()
  } catch (e) {
    error.value = e
  } finally {
    loading.value = false
  }
}

// The lamps for the line under Around the house. Hue is reached through Philips' cloud, so not on every refresh
// of Home: on opening it and every two minutes after.
type House = Parameters<typeof lightsSummary>[0] & { signedIn: boolean; allId: string | null }
const house = ref<House | null>(null)
const lightsError = ref('')
let lightsAt = 0
async function loadLights(force = false) {
  if (!d.value?.around?.lights || (!force && Date.now() - lightsAt < 120_000)) return
  lightsAt = Date.now()
  try {
    house.value = await api<House>('/api/lights')
  } catch {
    // Home stays as it is; the Lights tab says what is wrong with Hue
  }
}
const lightsSum = computed(() => (d.value?.around?.lights && house.value?.signedIn && house.value.lights.length ? lightsSummary(house.value) : null))
const lightsText = computed(() => {
  const s = lightsSum.value
  if (!s?.on) return m.value.home.lightsOff
  const rooms = s.rooms.length > 3 ? [...s.rooms.slice(0, 2), m.value.home.moreRooms(s.rooms.length - 2)] : s.rooms
  return m.value.home.lightsOn(s.on, rooms.join(', '))
})
let offTimer: ReturnType<typeof setTimeout> | undefined
/** Every lamp off through the bridge's own group: one call, shown straight away */
async function allOff() {
  const h = house.value
  if (!h?.allId) return
  for (const l of h.lights) l.on = false
  lightsError.value = ''
  try {
    await api(`/api/lights/group/${h.allId}`, { method: 'PUT', body: { on: false } })
    haptic('success')
    clearTimeout(offTimer)
    offTimer = setTimeout(() => loadLights(true), 2000)
  } catch (e: any) {
    lightsError.value = m.value.home.lightsFailed
    haptic('error')
    loadLights(true)
  }
}

// The air conditioners for the same block. Midea is reached through its cloud too, so the same pace as the lamps.
interface Airco { id: string; name: string; online: boolean; state: { running: boolean; mode: string | null; targetC: number; indoorC: number | null } | null }
const aircos = ref<Airco[]>([])
const aircoBusy = ref('')
const aircoError = ref('')
let aircoAt = 0
async function loadAircos(force = false) {
  if (!d.value?.around?.airco || (!force && Date.now() - aircoAt < 120_000)) return
  aircoAt = Date.now()
  try {
    aircos.value = (await api<{ aircos: Airco[] }>(`/api/airco${force ? '?fresh=1' : ''}`)).aircos
  } catch {
    // Home stays as it is; Settings › Air conditioner says what is wrong with Midea
  }
}
const degC = (c: number | null | undefined) => (c == null ? '–' : `${num(c, c % 1 ? 1 : 0)} °C`)
function aircoText(a: Airco): string {
  const s = a.state
  if (!s) return m.value.settings.airco.offline
  const head = s.running ? m.value.home.aircoOn(m.value.settings.airco.modes[s.mode ?? 'auto'] ?? '', degC(s.targetC)) : m.value.home.aircoOff
  return s.indoorC == null ? head : `${head} · ${m.value.home.aircoIndoor(degC(s.indoorC))}`
}
/** On or off straight away; the reply is the unit's new state */
async function toggleAirco(a: Airco) {
  if (!a.state || aircoBusy.value) return
  aircoBusy.value = a.id
  aircoError.value = ''
  try {
    const r = await api<{ airco: Airco }>(`/api/airco/${a.id}`, { method: 'PUT', body: { running: !a.state.running } })
    aircos.value = aircos.value.map((x) => (x.id === a.id ? r.airco : x))
    haptic('success')
  } catch {
    aircoError.value = a.id
    haptic('error')
  } finally {
    aircoBusy.value = ''
  }
}

// The dryers for the same block. The server follows them every minute; Home asks at most once a minute.
const dryers = ref<Dryer[]>([])
const dryerTexts = useDryerText()
const dryerWarn = dryerTexts.warn
const dryerText = (t: Dryer) => dryerTexts.text(t, new Date(d.value?.now ?? Date.now()))
let dryersAt = 0
async function loadDryers() {
  if (!d.value?.around?.dryer || Date.now() - dryersAt < 55_000) return
  dryersAt = Date.now()
  try {
    dryers.value = (await api<{ dryers: Dryer[] }>('/api/dryer')).dryers
  } catch {
    // Home stays as it is; Settings › Appliances says what is wrong with ConnectLife
  }
}

// Music on Sonos: the morning music's speakers, music and volume, for the owner only (the dashboard leaves it null otherwise)
interface HomeMusic { speakers: string[]; source: { kind: 'favorite' | 'playlist'; id: string; name: string } | null; volume: number }
const music = computed<HomeMusic | null>(() => d.value?.around?.music ?? null)
const musicOpen = ref(false)
// What plays on those speakers now, asked of Sonos with each refresh of Home; null until it answered
type MusicState = 'playing' | 'paused' | 'idle'
interface MusicGroupNow { id: string; name: string; state: MusicState; title: string | null }
interface MusicNowAnswer { state: MusicState; title: string | null; groups?: MusicGroupNow[] }
const musicNow = ref<MusicNowAnswer | null>(null)
// One line per Home row: the whole music when it is one group (or nothing plays), else each group on its own
interface MusicRow { key: string; groupId: string | null; name: string | null; state: MusicState; title: string | null }
const musicRows = computed<MusicRow[]>(() => {
  if (!music.value) return []
  const now = musicNow.value
  const groups = now?.groups ?? []
  if (groups.length > 1) {
    // By name, so a line doesn't jump when its music pauses
    return [...groups].sort((a, b) => a.name.localeCompare(b.name)).map((g) => ({ key: g.id, groupId: g.id, name: g.name, state: g.state, title: g.title }))
  }
  return [{ key: 'all', groupId: groups[0]?.id ?? null, name: null, state: now?.state ?? 'idle', title: now?.title ?? null }]
})
const musicBusy = ref<string | null>(null)
const musicError = ref<{ key: string; text: string } | null>(null)
// After a tap, Sonos may still report the old state for a moment: a refresh right after doesn't undo the button
let musicTappedAt = 0
function musicRowText(r: MusicRow) {
  const t = m.value.home.music
  if (r.state === 'playing') return r.title ? t.nowPlaying(r.title) : t.playingNow
  if (r.state === 'paused') return r.title ? t.pausedTitle(r.title) : t.paused
  const v = music.value
  if (!v?.speakers.length) return t.noSpeakers
  return v.source ? `${v.source.name} · ${v.speakers.join(' + ')}` : v.speakers.join(' + ')
}
function musicButtonLabel(r: MusicRow) {
  const t = m.value.home.music
  const label = r.state === 'playing' ? t.pause : r.state === 'paused' ? t.resume : t.title
  return r.name && r.state !== 'idle' ? `${label}: ${r.name}` : label
}

/** Keep the titles we had when Sonos gives none (between tracks) */
function withTitles(r: MusicNowAnswer): MusicNowAnswer {
  const before = musicNow.value
  const groups = (r.groups ?? []).map((g) => ({ ...g, title: g.title ?? before?.groups?.find((o) => o.id === g.id)?.title ?? null }))
  return { ...r, title: r.title ?? (r.state !== 'idle' ? groups[0]?.title ?? before?.title ?? null : null), groups }
}

async function loadMusicNow() {
  if (!music.value || musicBusy.value) return
  const asked = Date.now()
  try {
    const r = await api<MusicNowAnswer>('/api/sonos/now')
    if (asked < musicTappedAt + 5000) return
    musicNow.value = withTitles(r)
  } catch {
    // The line falls back to the morning music; Settings › Sonos says what is wrong
  }
}

/** Playing: pause it. Paused: carry on. Nothing loaded: pick something in the sheet. On its own line, only that group. */
async function musicButton(row: MusicRow) {
  const s = row.state
  if (s !== 'playing' && s !== 'paused') {
    musicOpen.value = true
    return
  }
  musicBusy.value = row.key
  musicError.value = null
  try {
    const body = { action: s === 'playing' ? 'pause' : 'play', ...(row.key !== 'all' && row.groupId ? { groupId: row.groupId } : {}) }
    const r = await api<MusicNowAnswer>('/api/sonos/playback', { method: 'POST', body })
    musicTappedAt = Date.now()
    musicNow.value = withTitles(r)
    haptic('success')
  } catch (e: any) {
    const key = row.key
    musicError.value = { key, text: serverText(e?.data?.statusMessage) || m.value.home.music.controlFailed }
    haptic('error')
    setTimeout(() => {
      if (musicError.value?.key === key) musicError.value = null
    }, 6000)
  } finally {
    musicBusy.value = null
  }
}
function afterMusic(r: { source: { name: string } }) {
  musicTappedAt = Date.now()
  // Started on the morning speakers grouped together: one line again until Sonos says otherwise
  musicNow.value = { state: 'playing', title: r.source.name, groups: [] }
}

// The last ring at the door, kept by the server from Nest's events
const ring = computed<{ at: string; cameraId: string; name: string | null } | null>(() => d.value?.around?.doorbell ?? null)
const rang = useRingText()
const ringText = computed(() => (ring.value ? rang(ring.value.at, d.value.now) : ''))

const capacityKwh = computed(() => (d.value?.devices ?? []).reduce((s: number, b: any) => s + b.capacityWh, 0) / 1000)
const storedKwh = computed(() => (d.value?.devices ?? []).reduce((s: number, b: any) => s + (b.soc ?? 0) * b.capacityWh, 0) / 1000)
const storedKwhT = useTweened(() => storedKwh.value, { stiffness: 40 })
const combinedSoc = computed(() => (capacityKwh.value ? storedKwh.value / capacityKwh.value : 0))
const socT = useTweened(() => combinedSoc.value, { stiffness: 40 })
// Sum of the ledger pools: solar counts as free, like the savings figure
const stored = computed(() => {
  const pools = (d.value?.devices ?? []).map((b: any) => b.stored).filter(Boolean)
  const kwh = pools.reduce((s: number, p: any) => s + p.kwh, 0)
  return pools.length && kwh > 0.01 ? { kwh, cost: pools.reduce((s: number, p: any) => s + p.costNaive, 0) } : null
})
const unitState = (b: any) => (b.powerW > 5 ? 'charging' : b.powerW < -5 ? 'discharging' : 'idle')
const totalPower = computed(() => (d.value?.devices ?? []).reduce((s: number, b: any) => s + b.powerW, 0))
const houseW = computed(() => (d.value?.live?.houseNetW != null ? d.value.live.houseNetW + (d.value.live.solarW ?? 0) : null))
// The car drawn beside the house: one that's charging first, then one plugged in, then any at home.
// A reading older than half an hour (the poll runs every 5 minutes) no longer says where the car is.
const sceneCar = computed(() => {
  const now = Date.now()
  const rank = (c: any) => (c.state.charging ? 0 : c.state.pluggedIn ? 1 : 2)
  const c = cars.value
    .filter((c) => c.state.atHome && c.state.ts && now - Date.parse(c.state.ts) < 30 * 60_000)
    .sort((a, b) => rank(a) - rank(b))[0]
  if (!c) return null
  const charging = !!c.state.charging
  return { name: carLabel(c), soc: c.state.soc ?? null, plugged: !!c.state.pluggedIn, charging, powerW: charging ? (c.state.chargePowerW ?? null) : null }
})
// The scene draws the charging car on its own, so the house there shows what's left without it
const sceneHouseW = computed(() => {
  const car = sceneCar.value
  if (houseW.value == null || houseW.value < 0 || !car?.charging || !car.powerW) return houseW.value
  return Math.max(0, houseW.value - car.powerW)
})
const state = computed(() => (totalPower.value > 5 ? 'charging' : totalPower.value < -5 ? 'discharging' : 'idle'))
const batteryToday = computed(() => d.value?.today?.savingNaive ?? 0)
// Solar stored in the batteries is counted once, in the battery saving (stored solar counts as free there)
const { count: solarCount, solarValue } = useSolarCount()
const solarToday = computed(() => solarValue(d.value?.solarToday))
// Today's solar in euros and kWh: used by the house straight away, and fed in. Solar that went into the
// batteries is in the battery line. Which of the two count in the total follows the solar setting.
const solarParts = computed(() => {
  const s = d.value?.solarToday
  if (!s || !(s.producedKwh > 0.05)) return null
  return {
    house: { eur: s.valueSelfUsed ?? 0, kwh: s.selfUsedKwh ?? 0, counted: solarCount.value !== 'fed_in' },
    fedIn: { eur: s.valueExported ?? 0, kwh: s.exportedKwh ?? 0, counted: solarCount.value !== 'house' },
  }
})
const savedToday = computed(() => batteryToday.value + solarToday.value)
const savedTodayT = useTweened(() => savedToday.value)
const priceT = useTweened(() => d.value?.price?.total ?? 0)

// Merge consecutive slots with the same action into runs: "14:00–15:30 Discharge"
const nextRuns = computed(() => {
  const out: { slotStart: string; end: string; action: string; price: number }[] = []
  for (const p of d.value?.next ?? []) {
    const last = out[out.length - 1]
    const end = new Date(new Date(p.slotStart).getTime() + 15 * 60_000).toISOString()
    if (last && last.action === p.action) last.end = end
    else out.push({ slotStart: p.slotStart, end, action: p.action, price: p.price })
  }
  return out.slice(0, 5)
})
const currentRun = computed(() => nextRuns.value[0] ?? null)

const headline = computed(() => {
  const solar = d.value?.live?.solarW ?? 0
  const grid = d.value?.live?.gridW ?? 0
  const action = currentRun.value?.action
  const t = m.value.home
  if (state.value === 'charging') {
    if (action === 'charge_grid' || (grid > 50 && solar < totalPower.value)) return t.chargingGrid
    return solar > 5 ? t.chargingSun : t.charging
  }
  if (state.value === 'discharging') return grid < -50 ? t.feedingGrid : t.runningHouse
  if (combinedSoc.value >= (soc.value?.maxSoc ?? 1) - 0.01) return t.full
  if (soc.value?.reserveSoc && combinedSoc.value <= soc.value.reserveSoc + 0.01) return t.atReserve
  if (action === 'solar_only') return t.holding
  return t.idleHeadline
})
const detail = computed(() => {
  const parts: string[] = []
  const run = currentRun.value
  const t = m.value.home
  const next = nextRuns.value[1]
  const w = watt(Math.abs(totalPower.value))
  // What the batteries do and until when; the price is in Today below.
  // The plan's next step lives in this sentence now that Home has no Up next list; the full list is on Plan
  if (state.value !== 'idle') {
    parts.push(next ? t.powerUntilThen(w, run ? time(run.end) : null, (m.value.mode[next.action] ?? next.action).toLowerCase()) : t.powerUntil(w, run ? time(run.end) : null))
  } else if (next) parts.push(t.nextFrom(m.value.mode[next.action] ?? next.action, time(next.slotStart)))
  else if (run) parts.push(t.nextChange(time(run.end)))
  return parts.join(' ')
})

// Pull down to refresh: everything on Home, the lamps, aircos and dryers too (they normally wait a while)
usePullRefresh(async () => {
  lightsAt = aircoAt = dryersAt = 0
  await load()
})

onMounted(load)
useActiveInterval(load, 30_000)
onBeforeUnmount(() => clearTimeout(offTimer))
</script>

<style scoped>
.range-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: -4px 0 18px; }
.range-hint { font-size: 13px; color: var(--muted); }
.top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; }
.logo { height: 26px; width: auto; display: block; }
.top-right { display: inline-flex; align-items: center; gap: 14px; }
.top-weather { font-size: 14px; color: var(--text); }

/* The status sentence: Archivo at full width is the page's voice */
.status { margin-bottom: 36px; }
.headline {
  font-size: clamp(30px, 8.4vw, 48px); line-height: 1.02; font-weight: 750; font-stretch: 125%;
  letter-spacing: -0.025em; margin: 0 0 12px; max-width: 14ch; text-wrap: balance;
}
.detail { font-size: 16px; line-height: 1.4; color: var(--text-2); margin: 0; max-width: 34ch; font-variant-numeric: tabular-nums; }

/* The tiers: a rule and a quiet label above Today and Around the house; Now sits under the logo.
   The block before a tier brings 36px, so 4px more makes the 40px between tiers */
.tier { font-size: 14px; font-weight: 600; color: var(--text-2); margin: 4px 2px 12px; padding-top: 14px; border-top: 1px solid var(--rule); }
.tier.first { margin-top: 0; padding-top: 0; border-top: 0; }
/* Phone: one column, in tier order */
@media (max-width: 1023px) {
  .cols { display: flex; flex-direction: column; }
  .main, .side { display: contents; }
  .main > *, .side > * { order: var(--o); }
}

/* Empty and stale states */
.go { display: inline-block; margin-top: 16px; font-weight: 600; }
.stale { margin: -16px 0 24px; }
.empty-text { margin: 0; color: var(--text-2); max-width: 46ch; }

/* Battery pack */
.pack { margin-bottom: 40px; }
.pack-figure { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.pct { font-size: 48px; line-height: 1; font-weight: 650; font-stretch: 75%; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
.pct small { font-size: 24px; font-weight: 500; color: var(--text-2); margin-left: 1px; }
.kwh { font-size: 14px; color: var(--text-2); font-variant-numeric: tabular-nums; font-stretch: 88%; }
.cells { display: flex; gap: 14px; }
.cell { flex: 1 1 0; min-width: 0; }
.cell-body { position: relative; height: 40px; border: 1.5px solid var(--text); border-radius: 6px; padding: 3px; }
.cell-fill { height: 100%; background: var(--text); border-radius: 2px; transition: width 1s var(--ease-out); position: relative; transform-origin: left; animation: fill-in 1.1s var(--ease-out) 200ms backwards; }
/* The leading edge shows which way the energy goes */
.cell-fill.charging { box-shadow: inset -4px 0 0 var(--cheap); }
.cell-fill.discharging { box-shadow: inset -4px 0 0 var(--dear); }
.cell-reserve { position: absolute; bottom: -8px; width: 1.5px; height: 5px; margin-left: 2px; background: var(--text-2); }
.cell-meta { display: flex; gap: 8px; align-items: baseline; margin-top: 10px; font-size: 13px; font-variant-numeric: tabular-nums; font-stretch: 88%; white-space: nowrap; }
.cell-name { color: var(--text-2); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.cell-pct { font-weight: 600; }
.cell-power { margin-left: auto; color: var(--text-2); }
.cell-power.charging { color: var(--cheap); }
.cell-power.discharging { color: var(--dear); }
.pack-value { margin: 14px 0 0; font-size: 13px; color: var(--text-2); font-variant-numeric: tabular-nums; }



.block :deep(.flow) { max-width: 420px; margin: 0 auto; }
.swap-enter-active { transition: opacity var(--dur-3) var(--ease-out), transform var(--dur-3) var(--ease-out); }
.swap-leave-active { transition: opacity 120ms ease-in; }
.swap-enter-from { opacity: 0; transform: scale(0.985); }
.swap-leave-to { opacity: 0; }

/* Cars: one row each like a car on the Cars tab, name and place left, charge right; the whole row opens it */
.car-row { display: grid; grid-template-columns: 1fr auto; align-items: start; gap: 12px 16px; padding: 14px 0 20px; color: inherit; text-decoration: none; }
.car-row + .car-row { border-top: 1px solid var(--rule); }
.cr-name { display: block; font-weight: 600; line-height: 1.25; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cr-where { display: inline-flex; align-items: center; gap: 5px; margin-top: 4px; font-size: 14px; color: var(--text-2); }
.cr-where svg { width: 16px; height: 16px; }
.cr-where.home { color: var(--text); }
.cr-level { text-align: right; }
.cr-pct { font-size: 28px; line-height: 1; font-weight: 600; font-stretch: 75%; font-variant-numeric: tabular-nums; }
.cr-pct small { font-size: 14px; font-weight: 500; color: var(--text-2); margin-left: 1px; }
.cr-status { display: block; margin-top: 4px; font-size: 14px; font-weight: 600; color: var(--text-2); }
.cr-status.charging { color: var(--cheap); }
/* The charge is ink like the car on the Cars tab; the leading edge shows energy going in */
.cr-bar { grid-column: 1 / -1; height: 6px; border-radius: 3px; background: var(--fill); overflow: hidden; }
.cr-fill { height: 100%; border-radius: 3px; background: var(--text); transition: width 1s var(--ease-out); transform-origin: left; animation: fill-in 1s var(--ease-out) 300ms backwards; }
.cr-fill.charging { box-shadow: inset -4px 0 0 var(--cheap); }

/* The house: one line each, a glow or mark left, what is going on beside it; the line opens its tab */
.house-row { display: flex; align-items: center; gap: 12px; padding: 12px 0; }
.house-row + .house-row { border-top: 1px solid var(--rule); }
.hr-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 14px; color: inherit; text-decoration: none; }
.hr-glow, .hr-icon { width: 36px; height: 36px; border-radius: 50%; flex: none; }
.hr-glow { transition: background var(--dur-3) var(--ease-out), box-shadow var(--dur-3) var(--ease-out); }
.hr-icon { display: grid; place-items: center; background: var(--fill); color: var(--text-2); }
.hr-icon svg { width: 18px; height: 18px; }
.hr-text { display: flex; flex-direction: column; min-width: 0; }
.hr-text.wide { flex: 1; }
.hr-progress { margin-top: 4px; }
.hr-title { font-weight: 600; line-height: 1.25; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hr-detail { margin-top: 2px; font-size: 14px; color: var(--text-2); font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hr-detail.error { color: var(--dear); }
.hr-icon.on { background: color-mix(in srgb, var(--cta) 16%, transparent); color: var(--cta); }
.hr-power { flex: none; width: 40px; height: 40px; padding: 0; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: transparent; border: 1.5px solid var(--rule); color: var(--muted); transition: background-color var(--dur-2) var(--ease-out), border-color var(--dur-2), color var(--dur-2), box-shadow var(--dur-3); }
.hr-power svg { width: 20px; height: 20px; stroke-width: 2.2; }
.hr-power.on { background: var(--cta); border-color: var(--cta); color: #fff; box-shadow: 0 0 0 3px color-mix(in srgb, var(--cta) 22%, transparent); }
.hr-power:disabled { opacity: 0.6; }
button.hr-button { background: none; border: 0; border-radius: 0; padding: 0; text-align: left; color: inherit; font: inherit; }
button.hr-button:hover { background: none; }
button.hr-button:active { transform: none; }
.hr-act { flex: none; border-radius: 999px; padding: 7px 14px; font-size: 14px; }

.sources { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 13px; color: var(--text-2); }
.sources > span { display: inline-flex; align-items: center; gap: 6px; }
.sources > .sources-clock { display: none; }

@media (min-width: 720px) {
  .top { margin-bottom: 48px; }
  .status { margin-bottom: 36px; }
}
@media (hover: hover) {
  .hr-main:hover .hr-title { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--muted); }
  .car-row:hover .cr-name { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--muted); }
}
/* The rail carries the logo; the flow sits beside the headline, where the eye lands first */
@media (min-width: 1024px) {
  .top { display: none; }
  .sources > .sources-clock { display: inline-flex; color: var(--text); font-variant-numeric: tabular-nums; }
  .headline { font-size: 60px; max-width: 13ch; }
  .detail { font-size: 19px; max-width: 40ch; }
  .status { margin: 24px 0 44px; }
  .side { display: flex; flex-direction: column; padding-top: 10px; }
  .block :deep(.flow) { max-width: none; }
}
</style>
