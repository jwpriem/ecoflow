<template>
  <dialog ref="dlg" class="sheet" @close="emit('close')" @click.self="close">
    <form v-if="car && s" method="dialog" @submit.prevent="save">
      <h2 tabindex="-1" autofocus>{{ t.sheetTitle(carLabel(car)) }}</h2>

      <!-- The weekly departures: a time, an optional name and its days -->
      <p class="label">{{ t.departures }}</p>
      <p v-if="!s.departures.length" class="small muted first">{{ t.noDepartures }}</p>
      <div v-for="(d, i) in s.departures" :key="d.id" class="trip">
        <div class="trip-top">
          <input v-model="d.time" class="time" type="time" step="300" required :aria-label="t.time" />
          <input v-model="d.label" class="name" maxlength="40" :placeholder="t.namePlaceholder" :aria-label="t.name" />
          <button type="button" class="remove" :aria-label="t.remove" @click="s.departures.splice(i, 1)">×</button>
        </div>
        <div class="days" role="group" :aria-label="t.days">
          <button v-for="day in WEEK" :key="day" type="button" :class="{ on: d.days.includes(day) }" :aria-pressed="d.days.includes(day)" :aria-label="dayLong(day)" @click="toggleDay(d, day)">{{ dayShort(day) }}</button>
        </div>
      </div>
      <div class="adds">
        <button type="button" class="add" @click="addDeparture([1, 2, 3, 4, 5], '08:00')"><AppIcon name="plus" />{{ t.addWorkday }}</button>
        <button v-if="s.departures.length" type="button" class="add" @click="addReturn"><AppIcon name="plus" />{{ t.addReturn }}</button>
        <button type="button" class="add" @click="addDeparture([], '10:00')"><AppIcon name="plus" />{{ t.addOther }}</button>
      </div>

      <!-- One-off departures, such as an appointment -->
      <p class="label">{{ t.once }}</p>
      <div v-for="(o, i) in s.once" :key="`${o.date}${o.time}`" class="once-row">
        <span>{{ dateText(o.date) }} {{ o.time }}</span>
        <button type="button" class="remove" :aria-label="t.remove" @click="s.once.splice(i, 1)">×</button>
      </div>
      <div class="once-add">
        <input v-model="onceDate" type="date" :min="today" :aria-label="t.date" />
        <input v-model="onceTime" type="time" step="300" :aria-label="t.time" />
        <button type="button" :disabled="!onceDate || !onceTime" @click="addOnce">{{ t.addOnce }}</button>
      </div>

      <!-- Comfort -->
      <p class="label">{{ t.comfort }}</p>
      <div class="list">
        <div class="list-row">
          <span class="title">{{ t.temp }}</span>
          <span class="stepper">
            <button type="button" :disabled="s.tempC <= 16" :aria-label="t.cooler" @click="s.tempC = Math.max(16, s.tempC - 0.5)">−</button>
            <span class="value">{{ tempText(s.tempC) }}</span>
            <button type="button" :disabled="s.tempC >= 28" :aria-label="t.warmer" @click="s.tempC = Math.min(28, s.tempC + 0.5)">+</button>
          </span>
        </div>
        <div class="list-row stack">
          <span class="title">{{ t.seatDriver }}</span>
          <Segmented v-model="s.seats.driver" :options="seatOptions" />
        </div>
        <div class="list-row stack">
          <span class="title">{{ t.seatPassenger }}</span>
          <Segmented v-model="s.seats.passenger" :options="seatOptions" />
        </div>
        <label class="list-row">
          <span class="title">{{ t.wheel }}</span>
          <span class="switch"><input v-model="s.wheel" type="checkbox" /><span /></span>
        </label>
        <label class="list-row">
          <span class="title">{{ t.defrost }}</span>
          <span class="switch"><input v-model="s.defrost" type="checkbox" /><span /></span>
        </label>
        <div class="list-row stack">
          <span class="title">{{ t.leadTitle }}</span>
          <Segmented v-model="s.lead" :options="leadOptions" />
        </div>
      </div>
      <p class="small muted">{{ t.comfortHelp }}</p>

      <p v-if="error" class="small neg">{{ error }}</p>
      <div class="actions">
        <button type="button" @click="close">{{ t.cancel }}</button>
        <button type="submit" class="primary" :disabled="busy || !valid">{{ busy ? t.saving : t.save }}</button>
      </div>
    </form>
  </dialog>
</template>

<script setup lang="ts">
const props = defineProps<{ car: { id: number; name: string; model?: string | null; climate: any } | null }>()
const emit = defineEmits<{ close: []; saved: [any] }>()
const api = useApi()
const { m, serverText } = useLocale()
const t = computed(() => m.value.cars.climate)

// Monday first, as the week reads here
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const
const dlg = ref<HTMLDialogElement>()
const s = ref<any | null>(null)
const busy = ref(false)
const error = ref('')
const onceDate = ref('')
const onceTime = ref('')

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const today = computed(() => ymd(new Date()))

const seatOptions = computed(() => [
  { value: 0, label: t.value.off },
  { value: 1, label: '1' },
  { value: 2, label: '2' },
  { value: 3, label: '3' },
])
const leadOptions = computed(() => [
  { value: 'auto' as const, label: t.value.leadAutoShort },
  ...[10, 15, 20, 30].map((n) => ({ value: n, label: `${n}′` })),
])

// Any date on that weekday gives its name: 7 Jan 2024 was a Sunday
const dayDate = (day: number) => new Date(2024, 0, 7 + day)
const dayShort = (day: number) => dayDate(day).toLocaleDateString(m.value.dateLocale, { weekday: 'short' }).replace('.', '').slice(0, 2)
const dayLong = (day: number) => dayDate(day).toLocaleDateString(m.value.dateLocale, { weekday: 'long' })
const dateText = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(m.value.dateLocale, { weekday: 'short', day: 'numeric', month: 'short' })
const tempText = (c: number) => `${c.toLocaleString(m.value.dateLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`

const valid = computed(() => !!s.value && s.value.departures.every((d: any) => /^\d{2}:\d{2}$/.test(d.time) && d.days.length))

function toggleDay(d: any, day: number) {
  d.days = d.days.includes(day) ? d.days.filter((x: number) => x !== day) : [...d.days, day]
}
let seq = 0
function addDeparture(days: number[], time: string, label = '') {
  s.value.departures.push({ id: `d${Date.now().toString(36)}${seq++}`, time, days: [...days], tempC: null, label })
}
// The way back: same days as the last departure, in the afternoon
function addReturn() {
  const last = s.value.departures[s.value.departures.length - 1]
  addDeparture(last?.days ?? [1, 2, 3, 4, 5], '17:00', t.value.returnLabel)
}
function addOnce() {
  if (!onceDate.value || !onceTime.value) return
  if (!s.value.once.some((o: any) => o.date === onceDate.value && o.time === onceTime.value)) {
    s.value.once.push({ date: onceDate.value, time: onceTime.value, tempC: null })
    s.value.once.sort((a: any, b: any) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`))
  }
  onceTime.value = ''
}

function open() {
  s.value = JSON.parse(JSON.stringify(props.car!.climate.settings))
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  onceDate.value = ymd(tomorrow)
  onceTime.value = ''
  error.value = ''
  dlg.value?.showModal()
}
function close() {
  dlg.value?.close()
}

async function save() {
  if (!props.car || !s.value) return
  busy.value = true
  error.value = ''
  const before = props.car.climate.settings
  // The first departures switch the plan on; after that the switch on the Cars tab decides
  const firstPlan = !before.departures.length && !before.once.length && (s.value.departures.length || s.value.once.length)
  try {
    const r = await api(`/api/vehicles/${props.car.id}/climate`, { method: 'PUT', body: { ...s.value, enabled: firstPlan ? true : s.value.enabled } })
    emit('saved', r)
    close()
  } catch (e: any) {
    error.value = serverText(e?.data?.statusMessage) || t.value.saveFailed
  } finally {
    busy.value = false
  }
}

watch(
  () => props.car,
  (c) => nextTick(() => (c ? open() : close())),
  { immediate: true },
)
</script>

<style scoped>
.sheet {
  border: 0; padding: 0; margin: auto auto 0; width: 100%; max-width: 560px; max-height: 92dvh;
  background: var(--surface); color: var(--text); border-radius: var(--radius) var(--radius) 0 0;
}
.sheet::backdrop { background: rgba(0, 0, 0, 0.4); }
form { padding: 20px 16px calc(20px + env(safe-area-inset-bottom)); }
h2 { font-size: 19px; font-weight: 700; margin: 0 0 6px; outline: none; }
.label { margin: 20px 0 8px; font-size: 14px; font-weight: 600; color: var(--text-2); }
.first { margin-top: 0; }
.trip { background: var(--fill-2); border-radius: var(--radius); padding: 10px 12px 12px; margin-bottom: 8px; }
.trip-top { display: flex; align-items: center; gap: 8px; }
.time { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; width: 8.4em; flex: none; }
.name { flex: 1; min-width: 0; }
.remove { border: 0; background: none; font-size: 22px; line-height: 1; padding: 4px 8px; color: var(--text-2); flex: none; }
.days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 6px; margin-top: 10px; }
.days button { border-radius: 999px; padding: 8px 0; font-size: 14px; text-transform: capitalize; min-height: 40px; }
.days button.on { background: var(--text); color: var(--bg); border-color: var(--text); }
.adds { display: flex; flex-wrap: wrap; gap: 8px; }
.add { display: inline-flex; align-items: center; gap: 6px; border-radius: 999px; padding: 7px 14px; font-size: 14px; }
.add svg { width: 14px; height: 14px; }
.once-row { display: flex; align-items: center; justify-content: space-between; padding: 4px 2px; font-variant-numeric: tabular-nums; text-transform: capitalize; }
.once-add { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.once-add input { flex: 1; min-width: 8em; }
.stepper { display: inline-flex; align-items: center; gap: 10px; }
.stepper button { width: 36px; height: 36px; border-radius: 999px; padding: 0; font-size: 18px; }
.stepper .value { min-width: 5.5ch; text-align: center; font-weight: 600; font-variant-numeric: tabular-nums; }
.list-row.stack { flex-wrap: wrap; gap: 8px; }
.small { font-size: 13px; margin: 8px 0 0; }
.muted { color: var(--text-2); }
.neg { color: var(--alert); }
.actions { position: sticky; bottom: 0; display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; padding-top: 10px; background: var(--surface); }
@media (min-width: 600px) {
  .sheet { margin: auto; border-radius: var(--radius); }
}
</style>
