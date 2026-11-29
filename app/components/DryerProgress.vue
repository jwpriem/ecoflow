<template>
  <!-- A run in progress, like the ConnectLife app shows it: program and phase, when it's done, a bar, goal and dryness -->
  <div class="dp" :class="{ paused: s.status === 'paused' }">
    <div class="dp-line">
      <span class="dp-what">{{ what }}</span>
      <span v-if="end" class="dp-end">{{ x.doneAt(end) }}</span>
    </div>
    <div
      v-if="progress != null" class="dp-bar" role="progressbar" :aria-valuenow="Math.round(progress * 100)" aria-valuemin="0" aria-valuemax="100"
      :aria-label="x.progress(Math.round(progress * 100))"
    >
      <div class="dp-fill" :style="{ width: `${progress * 100}%` }" />
    </div>
    <div v-if="details.length" class="dp-meta">
      <span v-for="d in details" :key="d" :class="{ warn: d === warn }">{{ d }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
const props = defineProps<{ dryer: Dryer }>()
const { m } = useLocale()
const texts = useDryerText()
const x = computed(() => m.value.home.dryer)
const s = computed(() => props.dryer.state!)

const progress = computed(() => dryerProgress(s.value))
const what = computed(() => {
  const st = s.value
  const program = x.value.programs[st.program ?? ''] ?? ''
  const phase = x.value.phases[st.status === 'paused' ? 'paused' : (st.phase ?? 'drying')] ?? ''
  const left = st.remainingMin && st.phase !== 'antiCrease' ? texts.left(st.remainingMin) : ''
  return [program, phase, left].filter(Boolean).join(' · ')
})
/** When it's done: now plus the time left, while drying; a paused run has no end yet */
const end = computed(() => {
  const st = s.value
  if (st.status !== 'running' || !st.remainingMin || st.phase === 'antiCrease') return ''
  return time(new Date(Date.now() + st.remainingMin * 60_000))
})
const warn = computed(() => texts.warn(props.dryer))
const details = computed(() => {
  const st = s.value
  const out: string[] = []
  if (warn.value) out.push(warn.value)
  if (st.target) out.push(`${x.value.target} ${x.value.targets[st.target]?.toLowerCase()}`)
  if (st.dryLevel) out.push(`${x.value.dryLevel} ${x.value.levels[st.dryLevel]?.toLowerCase()}`)
  if (st.childLock) out.push(x.value.childLock)
  return out
})
</script>

<style scoped>
.dp { display: flex; flex-direction: column; gap: 6px; width: 100%; min-width: 0; }
.dp-line { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font-size: 14px; font-variant-numeric: tabular-nums; }
.dp-what { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dp-end { color: var(--text-2); flex: none; }
.dp-bar { height: 6px; border-radius: 3px; background: var(--fill); overflow: hidden; }
.dp-fill { height: 100%; border-radius: 3px; background: var(--cta); transition: width var(--dur-3) var(--ease-out); }
.paused .dp-fill { background: var(--muted); }
.dp-meta { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 13px; color: var(--text-2); }
.dp-meta .warn { color: var(--dear); }
</style>
