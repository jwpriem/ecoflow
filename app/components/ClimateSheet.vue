<template>
  <dialog ref="dlg" class="sheet" @close="emit('close')" @cancel="onCancel" @click.self="back">
    <!-- The plan as it stands: every departure is a row to tap, comfort is one row below -->
    <div v-if="car && s && view === 'list'" class="body">
      <h2 ref="heading" tabindex="-1" autofocus>{{ t.sheetTitle(carLabel(car)) }}</h2>
      <div v-if="s.departures.length || s.once.length" class="list rows">
        <button v-for="d in s.departures" :key="d.id" type="button" class="list-row dep" @click="editWeekly(d)">
          <span class="at">{{ d.time }}</span>
          <span class="what">
            <span class="title">{{ d.label || daysText(d.days) }}</span>
            <span v-if="d.label" class="sub">{{ daysText(d.days) }}</span>
          </span>
          <AppIcon name="chevron" class="chev" />
        </button>
        <button v-for="o in s.once" :key="`${o.date}${o.time}`" type="button" class="list-row dep" @click="editOnce(o)">
          <span class="at">{{ o.time }}</span>
          <span class="what">
            <span class="title">{{ dateText(o.date) }}</span>
            <span class="sub">{{ t.once }}</span>
          </span>
          <AppIcon name="chevron" class="chev" />
        </button>
      </div>
      <p v-else class="muted none">{{ t.noDepartures }}</p>
      <button type="button" class="add" @click="addTrip"><AppIcon name="plus" />{{ t.add }}</button>

      <div class="list rows comfort">
        <button type="button" class="list-row dep" @click="editComfort">
          <span class="what">
            <span class="title">{{ t.comfort }}</span>
            <span class="sub">{{ comfortText }}</span>
          </span>
          <AppIcon name="chevron" class="chev" />
        </button>
      </div>
      <div class="actions">
        <button type="button" @click="close">{{ t.done }}</button>
      </div>
    </div>

    <!-- One departure, new or existing -->
    <form v-else-if="car && view === 'trip' && trip" class="body" @submit.prevent="saveTrip">
      <h2 ref="heading" tabindex="-1">{{ trip.from ? t.editTitle : t.addTitle }}</h2>
      <Segmented v-model="trip.repeat" :options="repeatOptions" full />

      <label class="field time-field"><span>{{ t.time }}</span><input v-model="trip.time" class="time" type="time" required /></label>
      <template v-if="trip.repeat === 'weekly'">
        <p class="label">{{ t.days }}</p>
        <div class="days" role="group" :aria-label="t.days">
          <button v-for="day in WEEK" :key="day" type="button" :class="{ on: trip.days.includes(day) }" :aria-pressed="trip.days.includes(day)" :aria-label="dayLong(day)" @click="toggleDay(day)">{{ dayShort(day) }}</button>
        </div>
        <label class="field"><span>{{ t.nameOptional }}</span><input v-model="trip.label" maxlength="40" :placeholder="t.namePlaceholder" /></label>
      </template>
      <label v-else class="field"><span>{{ t.date }}</span><input v-model="trip.date" type="date" :min="today" required /></label>

      <p v-if="past" class="small muted">{{ t.past }}</p>
      <p v-if="error" class="small neg" role="alert">{{ error }}</p>
      <div class="actions">
        <button v-if="trip.from" type="button" class="danger remove" :disabled="busy" @click="removeTrip">{{ t.remove }}</button>
        <button type="button" @click="back">{{ t.cancel }}</button>
        <button type="submit" class="primary" :disabled="busy || !tripValid">{{ busy ? t.saving : t.save }}</button>
      </div>
    </form>

    <!-- Comfort: the same for every departure -->
    <form v-else-if="car && view === 'comfort' && comfort" class="body" @submit.prevent="saveComfort">
      <h2 ref="heading" tabindex="-1">{{ t.comfort }}</h2>
      <div class="list rows">
        <div class="list-row">
          <span class="title">{{ t.temp }}</span>
          <span class="stepper">
            <button type="button" :disabled="comfort.tempC <= 16" :aria-label="t.cooler" @click="comfort.tempC = Math.max(16, comfort.tempC - 0.5)">−</button>
            <span class="value">{{ tempText(comfort.tempC) }}</span>
            <button type="button" :disabled="comfort.tempC >= 28" :aria-label="t.warmer" @click="comfort.tempC = Math.min(28, comfort.tempC + 0.5)">+</button>
          </span>
        </div>
        <div class="list-row stack">
          <span class="title">{{ t.seatDriver }}</span>
          <Segmented v-model="comfort.seats.driver" :options="seatOptions" full />
        </div>
        <div class="list-row stack">
          <span class="title">{{ t.seatPassenger }}</span>
          <Segmented v-model="comfort.seats.passenger" :options="seatOptions" full />
        </div>
        <label class="list-row">
          <span class="title">{{ t.wheel }}</span>
          <span class="switch"><input v-model="comfort.wheel" type="checkbox" /><span /></span>
        </label>
        <label class="list-row">
          <span class="title">{{ t.defrost }}</span>
          <span class="switch"><input v-model="comfort.defrost" type="checkbox" /><span /></span>
        </label>
        <div class="list-row stack">
          <span class="title">{{ t.leadTitle }}</span>
          <Segmented v-model="comfort.lead" :options="leadOptions" full />
        </div>
      </div>
      <p class="small muted">{{ t.comfortHelp }}</p>
      <p v-if="error" class="small neg" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" @click="back">{{ t.cancel }}</button>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? t.saving : t.save }}</button>
      </div>
    </form>
  </dialog>
</template>

<script setup lang="ts">
interface Weekly { id: string; time: string; days: number[]; tempC: number | null; label: string }
interface Once { date: string; time: string; tempC: number | null }
/** The departure being edited; `from` is the saved one it replaces, null for a new one */
interface Trip { from: { weekly: Weekly } | { once: Once } | null; repeat: 'weekly' | 'once'; time: string; days: number[]; label: string; date: string }

const props = defineProps<{ car: { id: number; name: string; model?: string | null; climate: any } | null }>()
const emit = defineEmits<{ close: []; saved: [any] }>()
const api = useApi()
const { m, serverText } = useLocale()
const t = computed(() => m.value.cars.climate)

// Monday first, as the week reads here
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const
const dlg = ref<HTMLDialogElement>()
const heading = ref<HTMLElement>()
/** The settings as saved; every save in here goes to the server at once and comes back into this */
const s = ref<any | null>(null)
const view = ref<'list' | 'trip' | 'comfort'>('list')
const trip = ref<Trip | null>(null)
const comfort = ref<any | null>(null)
const busy = ref(false)
const error = ref('')

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const today = ref('')
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x))

const repeatOptions = computed(() => [
  { value: 'weekly' as const, label: t.value.departures },
  { value: 'once' as const, label: t.value.once },
])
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
const capital = (x: string) => x.charAt(0).toUpperCase() + x.slice(1)
const dateText = (date: string) => capital(new Date(`${date}T12:00:00`).toLocaleDateString(m.value.dateLocale, { weekday: 'long', day: 'numeric', month: 'long' }))
const tempText = (c: number) => `${c.toLocaleString(m.value.dateLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`
function daysText(days: number[]) {
  const on = WEEK.filter((d) => days.includes(d))
  const key = on.join('')
  if (!key) return t.value.noDays
  if (on.length === 7) return t.value.everyDay
  if (key === '12345') return t.value.workdays
  if (key === '60') return t.value.weekend
  if (on.length === 1) return capital(dayLong(on[0]!))
  return on.map((d) => capital(dayShort(d))).join(', ')
}
const comfortText = computed(() => {
  const x = s.value
  const parts = [tempText(x.tempC)]
  if (x.seats.driver || x.seats.passenger) parts.push(t.value.withSeats)
  if (x.wheel) parts.push(t.value.withWheel)
  return parts.join(' · ')
})

const past = computed(() => {
  const x = trip.value
  return !!x && x.repeat === 'once' && !!x.date && !!x.time && new Date(`${x.date}T${x.time}:00`).getTime() <= Date.now()
})
const tripValid = computed(() => {
  const x = trip.value
  return !!x && /^\d{2}:\d{2}$/.test(x.time) && (x.repeat === 'weekly' ? x.days.length > 0 : !!x.date && !past.value)
})

function show(v: typeof view.value) {
  error.value = ''
  view.value = v
  nextTick(() => {
    dlg.value?.scrollTo(0, 0)
    heading.value?.focus()
  })
}
function tomorrow() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  return ymd(d)
}
function editTrip(x: Partial<Trip>) {
  today.value = ymd(new Date())
  trip.value = { from: null, repeat: 'weekly', time: '08:00', days: [1, 2, 3, 4, 5], label: '', date: tomorrow(), ...x }
  show('trip')
}
const editWeekly = (d: Weekly) => editTrip({ from: { weekly: d }, time: d.time, days: [...d.days], label: d.label })
const editOnce = (o: Once) => editTrip({ from: { once: o }, repeat: 'once', time: o.time, date: o.date })
// The first is a workday morning; the next one is most often the way back, so it starts on the same days
function addTrip() {
  const last = s.value.departures.at(-1)
  editTrip(last ? { time: '17:00', days: [...last.days] } : {})
}
function editComfort() {
  const { tempC, seats, wheel, defrost, lead } = s.value
  comfort.value = copy({ tempC, seats, wheel, defrost, lead })
  show('comfort')
}
function toggleDay(day: number) {
  const x = trip.value!
  x.days = x.days.includes(day) ? x.days.filter((d) => d !== day) : [...x.days, day]
}

function open() {
  s.value = copy(props.car!.climate.settings)
  error.value = ''
  view.value = 'list'
  dlg.value?.showModal()
}
function close() {
  dlg.value?.close()
}
// Escape, the backdrop and Cancel go one step back: from a form to the list, from the list out
function back() {
  if (view.value === 'list') close()
  else if (!busy.value) show('list')
}
function onCancel(e: Event) {
  if (view.value === 'list') return
  e.preventDefault()
  back()
}

async function put(body: Record<string, unknown>) {
  if (!props.car || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const r = await api<any>(`/api/vehicles/${props.car.id}/climate`, { method: 'PUT', body })
    s.value = copy(r.settings)
    emit('saved', r)
    show('list')
  } catch (e: any) {
    error.value = serverText(e?.data?.statusMessage) || t.value.saveFailed
  } finally {
    busy.value = false
  }
}

/** The saved departures without the one being edited */
function others() {
  const from = trip.value!.from
  const weekly = from && 'weekly' in from ? from.weekly : null
  const once = from && 'once' in from ? from.once : null
  return {
    departures: (s.value.departures as Weekly[]).filter((d) => d.id !== weekly?.id),
    once: (s.value.once as Once[]).filter((o) => !(o.date === once?.date && o.time === once?.time)),
    weekly,
    tempC: weekly?.tempC ?? once?.tempC ?? null,
  }
}
function saveTrip() {
  if (!tripValid.value) return
  const x = trip.value!
  const { departures, once, weekly, tempC } = others()
  if (x.repeat === 'weekly') departures.push({ id: weekly?.id ?? `d${Date.now().toString(36)}`, time: x.time, days: x.days, tempC, label: x.label.trim() })
  else if (!once.some((o) => o.date === x.date && o.time === x.time)) once.push({ date: x.date, time: x.time, tempC })
  // The first departure switches the plan on; after that the switch on the Cars tab decides
  const first = !s.value.departures.length && !s.value.once.length
  return put({ departures, once, ...(first ? { enabled: true } : {}) })
}
function removeTrip() {
  const { departures, once } = others()
  return put({ departures, once })
}
const saveComfort = () => put(comfort.value)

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
.body { padding: 20px 16px calc(20px + env(safe-area-inset-bottom)); }
h2 { font-size: 19px; font-weight: 700; margin: 0 0 14px; outline: none; }
.rows { background: var(--fill-2); margin: 0; }
.dep { gap: 14px; min-height: 64px; justify-content: flex-start; }
.at { font-size: 24px; font-weight: 650; font-stretch: 85%; font-variant-numeric: tabular-nums; flex: none; min-width: 2.7em; }
.what { display: flex; line-height: 1.35; flex-direction: column; flex: 1; min-width: 0; }
.what .title { overflow-wrap: anywhere; }
.what .sub { font-size: 14px; color: var(--text-2); }
.chev { width: 16px; height: 16px; color: var(--muted); flex: none; }
.none { margin: 0; }
.add { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; margin-top: 10px; min-height: 48px; }
.add svg { width: 16px; height: 16px; }
.comfort { margin-top: 24px; }
.label, .field > span { margin: 0 0 6px; font-size: 14px; color: var(--text-2); }
label.field { margin: 16px 0 0; }
.time { font-size: 24px; font-weight: 650; font-variant-numeric: tabular-nums; }
.time-field + .label { margin-top: 16px; }
.days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 6px; }
.days button { border-radius: 999px; padding: 8px 0; font-size: 14px; text-transform: capitalize; min-height: 44px; }
.days button.on { background: var(--text); color: var(--bg); border-color: var(--text); }
.stepper { display: inline-flex; align-items: center; gap: 10px; }
.stepper button { width: 44px; height: 44px; border-radius: 999px; padding: 0; font-size: 18px; }
.stepper .value { min-width: 5.5ch; text-align: center; font-weight: 600; font-variant-numeric: tabular-nums; }
.small { font-size: 13px; margin: 10px 0 0; }
.muted { color: var(--text-2); }
.neg { color: var(--alert); }
.actions { position: sticky; bottom: 0; display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; padding-top: 10px; background: var(--surface); }
.remove { margin-right: auto; border-color: transparent; padding-left: 0; }
@media (min-width: 600px) {
  .sheet { margin: auto; border-radius: var(--radius); }
}
</style>
