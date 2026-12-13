/**
 * Pull down to refresh: a page says what refreshing means for it, and components/PullRefresh.vue does the pulling.
 * A page that registers nothing can't be pulled. The handler goes when the page does.
 */
const handler = shallowRef<(() => Promise<unknown>) | null>(null)

export function usePullRefresh(fn?: () => Promise<unknown>) {
  if (fn) {
    const on = () => (handler.value = fn)
    const off = () => {
      if (handler.value === fn) handler.value = null
    }
    onMounted(on)
    onBeforeUnmount(off)
    // A kept-alive page comes and goes without mounting again
    onActivated(on)
    onDeactivated(off)
  }
  return handler
}
