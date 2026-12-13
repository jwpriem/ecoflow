/**
 * A page's polling that runs only while the page is on screen. The tab pages are kept alive between visits
 * (definePageMeta keepalive), so leaving one doesn't unmount it: this stops its polling when it goes and, on
 * coming back, refreshes once right away before polling again. On a page that isn't kept alive it is a plain
 * interval from mount to unmount.
 */
export function useActiveInterval(fn: () => unknown, ms: number) {
  let timer: ReturnType<typeof setInterval> | undefined
  let firstActivation = true
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = undefined
  }
  const start = () => {
    stop()
    timer = setInterval(fn, ms)
  }
  onMounted(start)
  // Also called once right after mounting, for a kept-alive page: that one is the first visit, not a return
  onActivated(() => {
    if (firstActivation) return void (firstActivation = false)
    fn()
    start()
  })
  onDeactivated(stop)
  onBeforeUnmount(stop)
}
