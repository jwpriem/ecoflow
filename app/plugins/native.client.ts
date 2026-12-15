import { linkRoute } from '~/utils/appLinks'
import { isNative, readNativeToken, syncWidget } from '~/utils/native'

// The iOS app only. Runs before the other plugins and the route middleware, so they see the token from the Keychain.
export default defineNuxtPlugin({
  name: 'native',
  enforce: 'pre',
  async setup(nuxtApp) {
    if (!isNative()) return
    const [{ App }, { StatusBar, Style }] = await Promise.all([import('@capacitor/app'), import('@capacitor/status-bar')])

    const { token } = useAuth()
    token.value = await readNativeToken()
    // The widget follows the session (log in, log out) and the solar setting, from the first launch of this build on
    const { count: solarCount } = useSolarCount()
    const apiBase = useRuntimeConfig().public.apiBase as string
    watch([token, solarCount], ([t, c]) => syncWidget(t, apiBase, c), { immediate: true })
    // App-only styles in main.css (html.native): no text selection on the interface, no rubber-band, the tab bar out of the keyboard's way
    document.documentElement.classList.add('native')

    // A verify, reset or invite link from an email opens here instead of in Safari, also when it launched the app
    const open = (url: string | undefined) => {
      const route = url && linkRoute(url)
      if (route) nuxtApp.runWithContext(() => navigateTo(route))
    }
    App.addListener('appUrlOpen', ({ url }) => open(url))
    nuxtApp.hook('app:mounted', async () => open((await App.getLaunchUrl())?.url))

    // The status bar text follows the sky (plugins/sky.client.ts): light at night, dark by day. The web app's
    // translucent band (utils/skyBoot.ts) isn't needed here: the style changes along with the sky.
    delete document.documentElement.dataset.statusbar
    const sky = useState<'day' | 'night'>('sky', () => 'day')
    watch(sky, (s) => StatusBar.setStyle({ style: s === 'night' ? Style.Dark : Style.Light }).catch(() => {}), { immediate: true })
  },
})
