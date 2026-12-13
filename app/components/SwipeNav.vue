<template>
  <!-- The pull-to-refresh spinner: comes down with the page, turns as it is pulled, spins while refreshing -->
  <div class="ptr" :class="{ armed, busy, held }" :style="{ '--pull': `${pull}px`, '--seen': Math.min(1, pull / 40), '--turn': `${pull * 3}deg` }" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 4v4.5h-4.5" />
    </svg>
  </div>
  <p class="sr-only" role="status">{{ busy ? m.tabs.refreshing : '' }}</p>
</template>

<script setup lang="ts">
/**
 * The app's two page gestures on a touch screen, both on the page itself (main), never in a sheet:
 * - Swipe left or right to go to the next or previous tab. The page follows the finger and the next one comes in
 *   from that side. Not from the screen's edges (iOS's own back swipe), and not on things that move sideways
 *   themselves: sliders, scrolling rows, the price strip, the floor plan (anything with data-no-tab-swipe).
 * - Pull down at the top of a page to refresh it, for the pages that say how (composables/usePullRefresh).
 */
const props = defineProps<{ tabs: readonly string[] }>()
const { m } = useLocale()
const route = useRoute()
const router = useRouter()
const refresh = usePullRefresh()
const swiping = useState('swiping', () => false)

const EDGE = 24 // px from the left and right edge that stay with the system
const pull = ref(0)
const armed = ref(false)
const busy = ref(false)
const held = ref(false) // the finger is on it: no easing behind the finger

type Mode = 'none' | 'undecided' | 'tab' | 'pull'
let mode: Mode = 'none'
let startX = 0
let startY = 0
let canTab = false
let canPull = false
let samples: { x: number; t: number }[] = []
let swallowClickUntil = 0

const main = () => document.querySelector<HTMLElement>('.shell > main')
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches

function movesSideways(target: Element): boolean {
  for (let el: Element | null = target; el && el !== document.body; el = el.parentElement) {
    if (el.matches('input, textarea, select, video, [data-no-tab-swipe], [contenteditable="true"]')) return true
    if (el.scrollWidth > el.clientWidth + 1) {
      const o = getComputedStyle(el).overflowX
      if (o === 'auto' || o === 'scroll') return true
    }
  }
  return false
}

function onStart(e: TouchEvent) {
  mode = 'none'
  if (e.touches.length !== 1 || busy.value || swiping.value) return
  const target = e.target as Element | null
  // Anywhere on the page, also below a short one; not on the tab bar, the account menu or a sheet
  if (!target || !main() || !target.closest('.shell') || target.closest('nav.tabs, dialog')) return
  const t = e.touches[0]!
  canTab = props.tabs.includes(route.path) && t.clientX > EDGE && t.clientX < innerWidth - EDGE && !movesSideways(target)
  canPull = !!refresh.value && window.scrollY <= 0 && !target.closest('input[type="range"], textarea, select, [data-no-pull-refresh]')
  if (!canTab && !canPull) return
  mode = 'undecided'
  startX = t.clientX
  startY = t.clientY
  samples = [{ x: startX, t: e.timeStamp }]
}

function onMove(e: TouchEvent) {
  if (mode === 'none') return
  const t = e.touches[0]!
  const dx = t.clientX - startX
  const dy = t.clientY - startY
  if (mode === 'undecided') {
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return
    // Clearly sideways: a tab swipe. Down at the top: a pull. Anything else is the page's own scrolling.
    if (canTab && Math.abs(dx) > Math.abs(dy) * 1.5) mode = 'tab'
    else if (canPull && dy > 0 && Math.abs(dy) > Math.abs(dx) && window.scrollY <= 0) {
      mode = 'pull'
      held.value = true
    } else {
      mode = 'none'
      return
    }
    const page = main()!
    page.style.transition = 'none'
    page.style.willChange = 'transform'
  }
  e.preventDefault()
  const page = main()
  if (!page) return
  if (mode === 'tab') {
    // Past the first or last tab the page only gives a little, so it's clear there is nothing there
    const target = tabSwipeTarget(props.tabs, route.path, dx)
    const x = target ? dx : dx / 4
    page.style.transform = `translateX(${x}px)`
    samples.push({ x: t.clientX, t: e.timeStamp })
    if (samples.length > 6) samples.shift()
  } else {
    pull.value = pullDistance(dy)
    armed.value = pull.value >= PULL_TRIGGER
    page.style.transform = `translateY(${pull.value}px)`
  }
}

function settle(page: HTMLElement, transition = 'transform 280ms var(--ease-out), opacity 280ms var(--ease-out)') {
  page.style.transition = reduced() ? 'none' : transition
  page.style.transform = ''
  page.style.opacity = ''
  setTimeout(() => {
    // No transform left behind: it would make the page the frame of anything fixed inside it
    for (const p of ['transition', 'transform', 'opacity', 'will-change']) page.style.removeProperty(p)
  }, 300)
}

async function onEnd(e: TouchEvent) {
  const was = mode
  mode = 'none'
  held.value = false
  const page = main()
  if (was === 'none' || was === 'undecided' || !page) return
  swallowClickUntil = e.timeStamp + 400

  if (was === 'tab') {
    const endX = e.changedTouches[0]?.clientX ?? samples.at(-1)!.x
    const dx = endX - startX
    const first = samples[0]!
    const velocity = (endX - first.x) / Math.max(1, e.timeStamp - first.t)
    const target = tabSwipeTarget(props.tabs, route.path, dx)
    if (!target || e.type === 'touchcancel' || !tabSwipeCommits(dx, velocity, innerWidth)) return settle(page)
    const dir = dx < 0 ? -1 : 1
    // Like turning a page: this one carries on out the way the finger went, the next one (kept alive, so already
    // loaded once visited) slides in whole from the other side. No fade, no rising: swiping and the motion
    // plugin's stagger are switched off for the move.
    swiping.value = true
    document.documentElement.setAttribute('data-swiping', '')
    try {
      if (!reduced()) {
        page.style.transition = 'transform 170ms cubic-bezier(0.4, 0, 1, 1)'
        page.style.transform = `translateX(${dir * innerWidth}px)`
        page.style.opacity = ''
        await new Promise((r) => setTimeout(r, 170))
      }
      await nextTick()
      await router.push(target)
      await nextTick()
      page.style.transition = 'none'
      page.style.transform = reduced() ? '' : `translateX(${-dir * innerWidth}px)`
      page.style.opacity = ''
      page.getBoundingClientRect()
      settle(page, 'transform 300ms cubic-bezier(0.2, 0.8, 0.2, 1)')
      await new Promise((r) => setTimeout(r, 320))
    } finally {
      swiping.value = false
      document.documentElement.removeAttribute('data-swiping')
    }
    return
  }

  // Pull to refresh
  if (armed.value && refresh.value && e.type === 'touchend') {
    busy.value = true
    pull.value = PULL_TRIGGER
    page.style.transition = 'transform 200ms var(--ease-out)'
    page.style.transform = `translateY(${PULL_TRIGGER}px)`
    const started = Date.now()
    try {
      await refresh.value()
    } catch {
      // The page shows its own errors
    }
    // Long enough to see that something happened, even when the answer was instant
    await new Promise((r) => setTimeout(r, Math.max(0, 500 - (Date.now() - started))))
    busy.value = false
  }
  armed.value = false
  pull.value = 0
  settle(page)
}

function swallowClick(e: MouseEvent) {
  if (e.timeStamp < swallowClickUntil) {
    e.preventDefault()
    e.stopPropagation()
  }
}

onMounted(() => {
  document.addEventListener('touchstart', onStart, { passive: true })
  document.addEventListener('touchmove', onMove, { passive: false })
  document.addEventListener('touchend', onEnd, { passive: true })
  document.addEventListener('touchcancel', onEnd, { passive: true })
  document.addEventListener('click', swallowClick, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('touchstart', onStart)
  document.removeEventListener('touchmove', onMove)
  document.removeEventListener('touchend', onEnd)
  document.removeEventListener('touchcancel', onEnd)
  document.removeEventListener('click', swallowClick, true)
})
</script>

<style scoped>
.ptr {
  position: fixed; z-index: 30; left: 50%; top: calc(env(safe-area-inset-top) + 8px);
  width: 36px; height: 36px; margin-left: -18px; border-radius: 999px;
  display: grid; place-items: center; background: var(--surface); color: var(--text-2);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
  transform: translateY(calc(var(--pull) - 52px)) rotate(var(--turn));
  opacity: var(--seen);
  transition: transform 280ms var(--ease-out), opacity 200ms;
  pointer-events: none;
}
.ptr svg { width: 20px; height: 20px; }
.ptr.held { transition: none; }
.ptr.armed { color: var(--text); }
.ptr.busy { transform: translateY(calc(var(--pull) - 52px)); opacity: 1; }
.ptr.busy svg { animation: ptr-spin 800ms linear infinite; }
@keyframes ptr-spin { to { transform: rotate(360deg); } }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
</style>
