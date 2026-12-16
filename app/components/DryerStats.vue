<template>
  <!-- What one dryer used: this month at a glance, a chart per week or month, per program, and every run -->
  <div class="stats">
    <p v-if="!cycles.length" class="small muted">{{ x.historyEmpty }}</p>
    <template v-else>
      <section class="figures">
        <div>
          <span class="f-label">{{ x.thisMonth }}</span>
          <span class="f-value">{{ month.kwh == null ? '–' : about(month.estimated) + num(month.kwh, 1) }}<small> kWh</small></span>
          <span class="f-note">{{ month.cost == null ? x.runs(month.runs) : `${x.runs(month.runs)} · ${about(month.estimated)}${eur(month.cost)}` }}</span>
        </div>
        <div>
          <span class="f-label">{{ x.perRun }}</span>
          <span class="f-value">{{ avg.kwh == null ? '–' : num(avg.kwh, 2) }}<small> kWh</small></span>
          <span class="f-note">{{ avg.cost == null ? x.measuredRuns(avg.runs) : `${eur(avg.cost)} · ${x.measuredRuns(avg.runs)}` }}</span>
        </div>
      </section>

      <section class="block">
        <div class="block-head">
          <h3 class="section-title">{{ x.chartTitle }}</h3>
          <Segmented v-model="by" :options="byOptions" />
        </div>
        <div class="chart">
          <BarChart
            :key="by"
            :labels="buckets.map((b) => b.label)"
            :series="[{ label: x.colKwh, data: buckets.map((b) => round(b.kwh)), color: '--cta' }]"
            :format="(v) => kwh(v, 1)"
            :legend="false"
          />
        </div>
        <p class="small muted">{{ x.chartNote(eur(buckets.reduce((a, b) => a + b.cost, 0)), by === 'week' ? x.weeks : x.months) }}</p>
      </section>

      <section class="block">
        <h3 class="section-title">{{ x.perProgram }}</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>{{ x.colProgram }}</th><th>{{ x.colRuns }}</th><th>{{ x.colKwh }}</th><th>{{ x.colAvg }}</th><th>{{ x.colCost }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="p in programs" :key="p.key">
                <td>{{ p.name }}</td>
                <td>{{ p.runs }}</td>
                <td>{{ p.kwh == null ? '–' : num(p.kwh, 2) }}</td>
                <td>{{ p.kwh == null ? '–' : num(p.kwh / p.withKwh, 2) }}</td>
                <td>{{ p.cost == null ? '–' : eur(p.cost) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="block">
        <h3 class="section-title">{{ x.history }}</h3>
        <div class="table-wrap">
          <table class="runs">
            <thead>
              <tr><th>{{ x.colWhen }}</th><th class="left">{{ x.colProgram }}</th><th>{{ x.colTook }}</th><th>{{ x.colKwh }}</th><th>{{ x.colCost }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="c in shown" :key="c.endedAt" :class="{ stopped: !c.completed }" :title="c.price == null ? undefined : x.priceTitle(eur(c.price))">
                <td>{{ when(c.endedAt) }}</td>
                <td class="left">{{ programName(c) }}</td>
                <td>{{ duration(c) }}</td>
                <td>{{ c.kwh == null ? '–' : about(c.kwhEstimated) + num(c.kwh, 2) }}</td>
                <td>{{ c.cost == null ? '–' : about(c.kwhEstimated) + eur(c.cost) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <button v-if="cycles.length > shown.length" type="button" class="plain small" @click="limit += 20">{{ x.more(cycles.length - shown.length) }}</button>
        <p class="small muted">{{ [x.tableNote, cycles.some((c) => !c.completed) ? x.stoppedNote : '', cycles.some((c) => c.kwhEstimated) ? x.estimated : ''].filter(Boolean).join(' ') }}</p>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
const props = defineProps<{ cycles: DryerCycle[] }>()
const { m } = useLocale()
const x = computed(() => m.value.settings.appliances)

const by = ref<'week' | 'month'>('week')
const byOptions = computed(() => [
  { value: 'week' as const, label: x.value.byWeek },
  { value: 'month' as const, label: x.value.byMonth },
])
const limit = ref(10)
const shown = computed(() => props.cycles.slice(0, limit.value))

const about = (estimated: boolean | undefined) => (estimated ? '≈ ' : '')
const round = (v: number) => Math.round(v * 100) / 100
const minutes = (c: DryerCycle) => Math.round((Date.parse(c.endedAt) - Date.parse(c.startedAt)) / 60_000)
function duration(c: DryerCycle) {
  const t = minutes(c)
  return t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `0:${String(t).padStart(2, '0')}`
}
const programName = (c: DryerCycle) => {
  return m.value.home.dryer.programs[c.program ?? ''] ?? '–'
}
const when = (iso: string) => {
  const d = new Date(iso)
  return `${d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' }).replace('.', '')} ${time(d)}`
}

/** kWh and cost over some runs; null when none of them has a use */
function sum(list: DryerCycle[]) {
  const withKwh = list.filter((c) => c.kwh != null)
  const withCost = list.filter((c) => c.cost != null)
  return {
    runs: list.length,
    withKwh: withKwh.length,
    kwh: withKwh.length ? withKwh.reduce((a, c) => a + c.kwh!, 0) : null,
    cost: withCost.length ? withCost.reduce((a, c) => a + c.cost!, 0) : null,
    estimated: withKwh.some((c) => c.kwhEstimated) || withKwh.length < list.length,
  }
}

const month = computed(() => {
  const now = new Date()
  return sum(props.cycles.filter((c) => { const d = new Date(c.endedAt); return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() }))
})
/** Per run, only from runs that were measured and ran to the end */
const avg = computed(() => {
  const s = sum(props.cycles.filter((c) => c.completed && c.kwh != null && !c.kwhEstimated))
  return { runs: s.runs, kwh: s.kwh == null ? null : s.kwh / s.runs, cost: s.cost == null ? null : s.cost / s.runs }
})

/** The last 8 weeks (Monday to Sunday) or 12 months, oldest first, also those without runs */
const buckets = computed(() => {
  const out: { start: number; end: number; label: string; kwh: number; cost: number }[] = []
  const now = new Date()
  if (by.value === 'week') {
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7))
    for (let i = 7; i >= 0; i--) {
      const s = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 7 * i)
      const e = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 7)
      out.push({ start: s.getTime(), end: e.getTime(), label: s.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' }), kwh: 0, cost: 0 })
    }
  } else {
    for (let i = 11; i >= 0; i--) {
      const s = new Date(now.getFullYear(), now.getMonth() - i, 1)
      const e = new Date(s.getFullYear(), s.getMonth() + 1, 1)
      out.push({ start: s.getTime(), end: e.getTime(), label: s.toLocaleDateString('nl-NL', { month: 'short' }), kwh: 0, cost: 0 })
    }
  }
  for (const c of props.cycles) {
    const t = Date.parse(c.endedAt)
    const b = out.find((x) => t >= x.start && t < x.end)
    if (b) { b.kwh += c.kwh ?? 0; b.cost += c.cost ?? 0 }
  }
  return out
})

const programs = computed(() => {
  const groups = new Map<string, DryerCycle[]>()
  for (const c of props.cycles) groups.set(c.program ?? '', [...(groups.get(c.program ?? '') ?? []), c])
  return [...groups.entries()]
    .map(([key, list]) => ({ key, name: m.value.home.dryer.programs[key] ?? '–', ...sum(list) }))
    .sort((a, b) => b.runs - a.runs)
})
</script>

<style scoped>
.stats { display: flex; flex-direction: column; }
.stats .figures { margin: 4px 0 24px; }
.f-note { font-size: 13px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.stats .block { margin-bottom: 24px; }
.stats .block:last-child { margin-bottom: 0; }
.stats .section-title { margin: 0 0 8px; }
.stats .block-head { margin-bottom: 10px; }
.stats .block-head .section-title { margin: 0; }
.stats p { margin: 8px 0 0; }
.runs tr.stopped td { color: var(--muted); }
.stats th.left, .stats td.left { text-align: left; }
.stats th, .stats td { padding: 8px 6px; }
.plain.small { align-self: flex-start; margin-top: 8px; }
</style>
