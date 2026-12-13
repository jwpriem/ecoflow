/**
 * Pull down to refresh: a page says what refreshing means for it, and components/PullRefresh.vue does the pulling.
 * A page that registers nothing can't be pulled. The handler goes when the page does.
 */
const handler = shallowRef<(() => Promise<unknown>) | null>(null)

export function usePullRefresh(fn?: () => Promise<unknown>) {
  if (fn) {
    onMounted(() => (handler.value = fn))
    onBeforeUnmount(() => {
      if (handler.value === fn) handler.value = null
    })
  }
  return handler
}
