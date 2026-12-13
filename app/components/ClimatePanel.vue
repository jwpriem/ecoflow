<template>
  <!-- Climate before departure: the next departures with one tap to skip one, a switch for the whole plan, and climate now -->
  <section class="climate" :aria-label="t.title">
    <header class="head">
      <h3>{{ t.title }}</h3>
      <label v-if="hasPlan" class="switch" :title="t.auto">
        <input type="checkbox" :checked="c.settings.enabled" :disabled="busy === 'enabled'" :aria-label="t.auto" @change="setEnabled(($event.target as HTMLInputElement).checked)" /><span />
      </label>
    </header>

    <!-- Nothing planned yet: one clear way in -->
    <div v-if="!hasPlan" class="empty">
      <p>{{ t.setupText }}</p>
      <button type="button" class="primary" @click="emit('edit')">{{ t.setup }}</button>
    </div>

    <template v-else>
      <div v-if="c.settings.enabled && c.next.length" class="list">
        <div v-for="o in c.next.slice(0, 3)" :key="o.key" class="list-row trip" :class="{ skipped: o.skipped }">
          <span class="when">
            <span class="title">{{ dayName(o.date) }} {{ o.time }}<span v-if="o.label" class="label"> · {{ o.label }}</span></span>
            <span class="sub">{{ o.skipped ? t.skippedText : startText(o) }}</span>
          </span>
          <button type="button" class="chip" :class="{ on: o.skipped }" :disabled="busy === o.key" @click="toggleSkip(o.key)">{{ o.skipped ? t.unskip : t.skip }}</button>
        </div>
      </div>
      <p v-else-if="c.settings.enabled" class="small muted">{{ t.noneSoon }}</p>
      <p v-else class="small muted">{{ t.paused }}</p>

      <p v-if="c.settings.enabled && extras" class="small muted">{{ extras }}</p>
      <p v-if="lastProblem" class="small neg">{{ lastProblem }}</p>
    </template>

    <div class="actions">
      <button v-if="!running" type="button" class="now" :disabled="busy === 'now'" @click="now(true)"><AppIcon name="power" />{{ busy === 'now' ? t.sending : t.now(c.settings.tempC) }}</button>
      <button v-else type="button" class="now on" :disabled="busy === 'now'" @click="now(false)">{{ busy === 'now' ? t.sending : t.stop }}</button>
      <button v-if="hasPlan" type="button" class="plain" @click="emit('edit')">{{ t.edit }}</button>
    </div>
    <p v-if="note" class="small" :class="note.ok ? 'pos' : 'neg'" role="status">{{ note.text }}</p>
  </section>
</template>

<script setup lang="ts">
const props = defineProps<{ carId: number; climate: any }>()
const emit = defineEmits<{ edit: []; changed: [any] }>()
const api = useApi()
const { m, dayLabel, serverText } = useLocale()
const t = computed(() => m.value.cars.climate)
const c = computed(() => props.climate)
const busy = ref('')
const note = ref<{ ok: boolean; text: string } | null>(null)
// A start by hand shows as running for its quarter of an hour, also before the car reports it
const startedAt = ref<number | null>(null)

const hasPlan = computed(() => c.value.settings.departures.length > 0 || c.value.settings.once.length > 0)
const running = computed(() => {
  if (c.value.on === true) return true
  const manual = c.value.manual
  const at = startedAt.value ?? (manual?.outcome === 'started' ? Date.parse(manual.at) : null)
  return at != null && Date.now() - at < 15 * 60_000 && c.value.on !== false
})

function dayName(date: string) {
  const s = dayLabel(`${date}T12:00:00`)
  return s.charAt(0).toUpperCase() + s.slice(1)
}
function clock(minutes: number) {
  const x = ((minutes % 1440) + 1440) % 1440
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`
}
function startText(o: any) {
  const [h, mi] = o.time.split(':').map(Number)
  return t.value.startsAt(clock(h * 60 + mi - c.value.leadMin), o.tempC)
}
// What goes along with the airco now, from the outside temperature
const extras = computed(() => {
  const s = c.value.settings
  const out = c.value.outsideC
  const parts: string[] = []
  if (out != null) parts.push(t.value.outside(Math.round(out), c.value.outsideSource === 'car'))
  parts.push(s.lead === 'auto' ? t.value.leadAuto(c.value.leadMin) : t.value.lead(c.value.leadMin))
  const cold = out == null || out <= 10
  if (s.defrost && out != null && out <= 3) parts.push(t.value.withDefrost)
  if (cold && (s.seats.driver || s.seats.passenger)) parts.push(t.value.withSeats)
  if (cold && s.wheel) parts.push(t.value.withWheel)
  return parts.join(' · ')
})
const lastProblem = computed(() => {
  const r = c.value.last
  if (!r || Date.now() - Date.parse(r.at) > 12 * 3600_000) return ''
  if (r.outcome === 'failed') return t.value.failedAt(r.key.slice(11), r.reason ?? '')
  if (r.outcome === 'skipped' && r.reason === 'battery') return t.value.lowBattery(r.key.slice(11))
  return ''
})

async function put(body: Record<string, unknown>, what: string) {
  busy.value = what
  note.value = null
  try {
    emit('changed', await api(`/api/vehicles/${props.carId}/climate`, { method: 'PUT', body }))
  } catch (e: any) {
    note.value = { ok: false, text: serverText(e?.data?.statusMessage) || t.value.saveFailed }
  } finally {
    busy.value = ''
  }
}
const setEnabled = (on: boolean) => put({ enabled: on }, 'enabled')
function toggleSkip(key: string) {
  const skip: string[] = c.value.settings.skip
  return put({ skip: skip.includes(key) ? skip.filter((k) => k !== key) : [...skip, key] }, key)
}

async function now(on: boolean) {
  busy.value = 'now'
  note.value = null
  try {
    const r = await api<any>(`/api/vehicles/${props.carId}/climate-now`, { method: 'POST', body: { on } })
    startedAt.value = on ? Date.now() : null
    emit('changed', { ...c.value, manual: r, on: on ? true : false })
    note.value = { ok: true, text: on ? (r.reason ? t.value.startedPartly : t.value.started) : t.value.stopped }
    setTimeout(() => (note.value = null), 8000)
  } catch (e: any) {
    note.value = { ok: false, text: serverText(e?.data?.statusMessage) || t.value.nowFailed }
  } finally {
    busy.value = ''
  }
}
</script>

<style scoped>
.climate { margin-top: 18px; }
.head { display: flex; align-items: center; justify-content: space-between; margin: 0 2px 8px; }
h3 { font-size: 17px; font-weight: 700; margin: 0; }
.empty p { margin: 0 0 12px; color: var(--text-2); max-width: 46ch; }
.trip { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.when { display: flex; flex-direction: column; min-width: 0; }
.when .title { font-variant-numeric: tabular-nums; }
.when .label { color: var(--text-2); }
.when .sub { font-size: 13px; color: var(--text-2); }
.trip.skipped .title { color: var(--text-2); text-decoration: line-through; }
.chip { border-radius: 999px; padding: 6px 12px; font-size: 14px; flex: none; }
.chip.on { background: var(--text); color: var(--bg); border-color: var(--text); }
.actions { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
.now { display: inline-flex; align-items: center; gap: 8px; border-radius: 999px; padding: 10px 18px; font-weight: 600; background: var(--cta); color: var(--on-cta); border-color: var(--cta); }
.now svg { width: 18px; height: 18px; }
.now.on { background: none; color: var(--text); border-color: var(--rule); }
.plain { background: none; border: 0; color: var(--text-2); padding: 8px 4px; font-weight: 500; }
.small { font-size: 13px; margin: 8px 2px 0; }
.muted { color: var(--text-2); }
.neg { color: var(--alert); }
.pos { color: var(--cheap); }
</style>
