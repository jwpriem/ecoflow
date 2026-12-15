import { Capacitor, registerPlugin } from '@capacitor/core'

/** True inside the iOS app; false on the web, where nothing below is loaded */
export const isNative = () => Capacitor.isNativePlatform()

const TOKEN_KEY = 'battery.token'

// The Keychain item is readable after the first unlock (so a push can wake the app) and never leaves this device:
// not to iCloud Keychain, not into a backup restored on another phone
async function keychain() {
  const { SecureStorage, KeychainAccess } = await import('@aparajita/capacitor-secure-storage')
  await SecureStorage.setSynchronize(false)
  await SecureStorage.setDefaultKeychainAccess(KeychainAccess.afterFirstUnlockThisDeviceOnly)
  return SecureStorage
}

export async function readNativeToken(): Promise<string | null> {
  try {
    return await (await keychain()).getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export async function writeNativeToken(value: string | null) {
  try {
    const store = await keychain()
    if (value) await store.setItem(TOKEN_KEY, value)
    else await store.removeItem(TOKEN_KEY)
  } catch (err) {
    console.warn('[native] keychain', (err as Error).message)
  }
}

/** A tap on the hand when an action lands, the way iOS confirms success or failure. Nothing on the web. */
export function haptic(kind: 'success' | 'error') {
  if (!isNative()) return
  import('@capacitor/haptics')
    .then(({ Haptics, NotificationType }) => Haptics.notification({ type: kind === 'success' ? NotificationType.Success : NotificationType.Error }))
    .catch(() => {})
}

/** Apple's sign-in sheet (ios/App/App/WebAuth.swift): opens `url`, closes on a `scheme://` URL and returns it; no url when cancelled */
const WebAuth = registerPlugin<{ start(o: { url: string; scheme: string }): Promise<{ url?: string }> }>('WebAuth')
export const webAuth = (url: string, scheme: string) => WebAuth.start({ url, scheme })

/**
 * The Home and Lock Screen widget (ios/App/App/WidgetBridge.swift, ios/App/WattsWiseWidget): it reads today's
 * savings itself, with the session, the server and the solar setting the app hands it here. Kept in a Keychain
 * item the widget shares; no token means logged out, and the widget then asks to open the app.
 */
const WidgetBridge = registerPlugin<{
  setSession(o: { token: string; apiBase: string; solarCount: string }): Promise<void>
  clear(): Promise<void>
}>('WidgetBridge')

export async function syncWidget(token: string | null, apiBase: string, solarCount: string) {
  if (!isNative()) return
  try {
    if (token && apiBase) await WidgetBridge.setSession({ token, apiBase, solarCount })
    else await WidgetBridge.clear()
  } catch (err) {
    // An app build without the widget yet: nothing to hand over
    console.warn('[native] widget', (err as Error).message)
  }
}
