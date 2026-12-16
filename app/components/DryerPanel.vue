<template>
  <!-- The ConnectLife dryers: what each is doing, start / pause / stop, a start at the cheapest moment, the last runs -->
  <section class="group">
    <p v-if="loading && !dryers" class="foot">{{ x.loading }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="dryers && !dryers.length" class="foot">{{ x.none }}</p>
    <div v-for="t in dryers ?? []" :key="t.id" class="dryer">
      <div class="head">
        <span class="icon" :class="{ on: dryerOn(t) }" aria-hidden="true"><AppIcon name="dryer" /></span>
        <span class="head-text">
          <h3 class="section-title">{{ t.name }}</h3>
          <span class="small" :class="texts.warn(t) ? 'error' : 'muted'" role="status">{{ texts.text(t) }}</span>
        </span>
      </div>

      <template v-if="t.state">
        <DryerProgress v-if="dryerBusy(t)" :dryer="t" class="progress" />
        <!-- Only what the dryer allows right now; the dryer says no to the rest anyway -->
        <div v-if="canControl(t)" class="actions">
          <button v-if="allowed(t, 'start')" type="button" class="primary" :disabled="busy === t.id" @click="act(t, 'start')">
            <AppIcon name="play" />{{ t.state.status === 'paused' ? x.resume : x.start }}
          </button>
          <button v-if="allowed(t, 'pause')" type="button" :disabled="busy === t.id" @click="act(t, 'pause')">{{ x.pause }}</button>
          <button v-if="allowed(t, 'stop')" type="button" :disabled="busy === t.id" @click="act(t, 'stop')">{{ x.stop }}</button>
        </div>
        <p v-else class="small muted">{{ x.monitorOnly }}</p>
        <p v-if="canControl(t) && t.state.access !== 'start' && t.state.status === 'standby'" class="small muted">{{ x.remoteOff }}</p>

        <!-- Smart start: a time the laundry has to be dry, the server picks the cheapest start before it -->
        <div v-if="!dryerOn(t)" class="smart">
          <span class="field-label">{{ x.smart }}</span>
          <template v-if="t.plan">
            <p class="plan">{{ x.planned(time(t.plan.startAt), time(new Date(Date.parse(t.plan.startAt) + t.plan.minutes * 60_000))) }}</p>
            <p class="small muted">
              {{ x.planPrice(eur(t.plan.avgPrice), t.plan.nowPrice != null ? eur(t.plan.nowPrice) : null) }}.
              {{ x.planMinutes(texts.left(t.plan.minutes)) }}
            </p>
            <button type="button" class="plain small" :disabled="busy === t.id" @click="cancel(t)">{{ x.cancel }}</button>
          </template>
          <template v-else>
            <p class="small muted">{{ x.smartHelp }}</p>
            <div class="ready">
              <span>{{ x.readyBy }}</span>
              <Segmented v-model="day" :options="dayOptions" />
              <input v-model="at" type="time" step="900" :aria-label="x.readyBy" />
            </div>
            <button type="button" class="primary" :disabled="busy === t.id || !at" @click="plan(t)">{{ x.plan }}</button>
          </template>
        </div>
        <p class="small muted">{{ busy === t.id ? x.sending : t.readAt ? x.read(time(t.readAt)) : '' }}</p>
      </template>

      <div class="history">
        <span class="field-label">{{ x.history }}</span>
        <p v-if="!cyclesOf(t).length" class="small muted">{{ x.historyEmpty }}</p>
        <ul v-else class="cycles">
          <li v-for="c in cyclesOf(t)" :key="c.endedAt" class="small">
            {{ x.cycle(texts.when(c.endedAt), programName(c), texts.left(minutes(c)), c.kwh == null ? null : about(c) + num(c.kwh, 2), c.cost == null ? null : about(c) + eur(c.cost)) }}
          </li>
        </ul>
        <p v-if="totalOf(t)" class="small total">{{ totalOf(t) }}</p>
        <p v-if="cyclesOf(t).some((c) => c.kwhEstimated)" class="small muted">{{ x.estimated }}</p>
      </div>
    </div>
    <button v-if="dryers" type="button" class="plain small" :disabled="loading" @click="load(true)">{{ x.refresh }}</button>
    <p class="foot">{{ x.foot }}</p>
  </section>
</template>

<script setup lang="ts">
type Action = 'start' | 'pause' | 'stop'

const { m, serverText } = useLocale()
const x = computed(() => m.value.settings.appliances)
const api = useApi()
const texts = useDryerText()
const dryers = ref<Dryer[] | null>(null)
const cycles = ref<(DryerCycle & { applianceId: string })[]>([])
const loading = ref(false)
const busy = ref('')
const error = ref('')

// Dry by: today or tomorrow at a time, tomorrow 07:00 to begin with (laundry in the evening, dry in the morning)
const day = ref<'today' | 'tomorrow'>('tomorrow')
const at = ref('07:00')
const dayOptions = computed(() => [
  { value: 'today', label: x.value.today },
  { value: 'tomorrow', label: x.value.tomorrow },
])
function readyBy(): Date {
  const [h, min] = at.value.split(':').map(Number)
  const d = new Date()
  if (day.value === 'tomorrow') d.setDate(d.getDate() + 1)
  d.setHours(h ?? 7, min ?? 0, 0, 0)
  return d
}

const canControl = (t: Dryer) => t.state?.access === 'control' || t.state?.access === 'start'
function allowed(t: Dryer, a: Action): boolean {
  const s = t.state
  if (!s || !canControl(t)) return false
  if (a === 'start') return s.status === 'standby' || s.status === 'paused'
  if (a === 'pause') return s.status === 'running'
  return s.status === 'running' || s.status === 'paused'
}
const cyclesOf = (t: Dryer) => cycles.value.filter((c) => c.applianceId === t.id).slice(0, 6)
const about = (c: DryerCycle) => (c.kwhEstimated ? '≈ ' : '')
/** The energy and cost of the runs shown, when there are two or more with energy */
function totalOf(t: Dryer): string | null {
  const shown = cyclesOf(t).filter((c) => c.kwh != null)
  if (shown.length < 2) return null
  const kwh = shown.reduce((a, c) => a + (c.kwh ?? 0), 0)
  const costs = shown.filter((c) => c.cost != null)
  const cost = costs.length === shown.length ? eur(costs.reduce((a, c) => a + (c.cost ?? 0), 0)) : null
  const est = shown.some((c) => c.kwhEstimated) ? '≈ ' : ''
  return x.value.total(shown.length, est + num(kwh, 1), cost && est + cost)
}
const minutes = (c: DryerCycle) => Math.round((Date.parse(c.endedAt) - Date.parse(c.startedAt)) / 60_000)
const programName = (c: DryerCycle) => {
  const name = m.value.home.dryer.programs[c.program ?? ''] ?? ''
  return c.completed ? name : [name, x.value.stopped].filter(Boolean).join(', ')
}

const fail = (e: any) => {
  error.value = serverText(e?.data?.statusMessage) || e?.message || m.value.common.failed
  haptic('error')
}

async function load(fresh = false) {
  loading.value = true
  error.value = ''
  try {
    const r = await api<{ dryers: Dryer[]; cycles: (DryerCycle & { applianceId: string })[] }>(`/api/dryer${fresh ? '?fresh=1' : ''}`)
    dryers.value = r.dryers
    cycles.value = r.cycles
  } catch (e: any) {
    fail(e)
  } finally {
    loading.value = false
  }
}

async function act(t: Dryer, action: Action) {
  if (busy.value) return
  busy.value = t.id
  error.value = ''
  try {
    const r = await api<{ dryer: Dryer }>(`/api/dryer/${t.id}`, { method: 'PUT', body: { action } })
    dryers.value = (dryers.value ?? []).map((d) => (d.id === t.id ? { ...r.dryer, plan: action === 'start' ? null : d.plan } : d))
    haptic('success')
  } catch (e: any) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

async function plan(t: Dryer) {
  if (busy.value) return
  busy.value = t.id
  error.value = ''
  try {
    const r = await api<{ plan: DryerPlan }>(`/api/dryer/${t.id}/plan`, { method: 'PUT', body: { readyBy: readyBy().toISOString() } })
    dryers.value = (dryers.value ?? []).map((d) => (d.id === t.id ? { ...d, plan: r.plan } : d))
    haptic('success')
  } catch (e: any) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

async function cancel(t: Dryer) {
  if (busy.value) return
  busy.value = t.id
  error.value = ''
  try {
    await api(`/api/dryer/${t.id}/plan`, { method: 'DELETE' })
    dryers.value = (dryers.value ?? []).map((d) => (d.id === t.id ? { ...d, plan: null } : d))
  } catch (e: any) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

onMounted(() => load())
</script>

<style scoped>
.dryer { display: flex; flex-direction: column; gap: 4px; background: var(--surface); border-radius: var(--radius); padding: 14px 16px 16px; margin-bottom: 12px; }
.head { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
.head-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.head .section-title { margin: 0; }
.icon { width: 40px; height: 40px; flex: none; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; background: var(--surface-3); color: var(--muted); }
.icon svg { width: 24px; height: 24px; }
.icon.on { background: color-mix(in srgb, var(--cta) 18%, transparent); color: var(--cta); }
.progress { margin: 0 0 8px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 8px; }
.actions button { display: inline-flex; align-items: center; gap: 6px; }
.actions button svg { width: 16px; height: 16px; }
.smart { margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--rule); display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.smart p { margin: 0; }
.plan { font-weight: 600; }
.ready { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.ready input { width: auto; min-width: 7.5em; }
.field-label { display: block; font-size: 14px; color: var(--text-2); margin: 0 2px 2px; }
.history { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--rule); }
.total { margin-top: 6px; font-weight: 600; }
.cycles { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-variant-numeric: tabular-nums; }
.dryer p { margin: 4px 0 0; }
.foot { font-size: 13px; color: var(--text-2); margin: 8px 2px 0; max-width: 60ch; }
</style>
