import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseSolarCount, widgetToday } from '../shared/widgetToday'

const solar = { valueSelfUsed: 0.724, valueExported: 0.091, selfUsedKwh: 3.14, exportedKwh: 1.36 }

describe('iPhone widget: today saved', () => {
  it('counts like "Vandaag bespaard" on Home: batteries plus the solar the setting counts', () => {
    expect(widgetToday({ savingNaive: 1.116 }, solar, 'house')).toEqual({
      total: 1.84,
      batteries: 1.12,
      solarHouse: { eur: 0.72, kwh: 3.1, counted: true },
      solarFedIn: { eur: 0.09, kwh: 1.4, counted: false },
    })
    expect(widgetToday({ savingNaive: 1.116 }, solar, 'fed_in').total).toBe(1.21)
    expect(widgetToday({ savingNaive: 1.116 }, solar, 'both').total).toBe(1.93)
  })

  it('shows zero before anything is in the ledger today, and a loss as a loss', () => {
    expect(widgetToday(undefined, undefined, 'house').total).toBe(0)
    expect(widgetToday({ savingNaive: -0.3 }, null, 'both').total).toBe(-0.3)
  })

  it('takes only the known solar settings, house by default (as useSolarCount)', () => {
    expect(parseSolarCount('both')).toBe('both')
    expect(parseSolarCount('fed_in')).toBe('fed_in')
    expect(parseSolarCount(undefined)).toBe('house')
    expect(parseSolarCount('anything')).toBe('house')
  })

  it('builds the widget into the app, sharing the session through one Keychain group', () => {
    const pbx = readFileSync('ios/App/App.xcodeproj/project.pbxproj', 'utf8')
    expect(pbx).toContain('productType = "com.apple.product-type.app-extension"')
    expect(pbx).toContain('WattsWiseWidget.appex in Embed Foundation Extensions')
    // WidgetSession.swift is compiled into both the app and the widget
    expect(pbx.match(/WidgetSession\.swift in Sources \*\/ = /g)).toHaveLength(2)
    const group = '$(AppIdentifierPrefix)app.wattswise.shared'
    expect(readFileSync('ios/App/App/App.entitlements', 'utf8')).toContain(group)
    expect(readFileSync('ios/App/WattsWiseWidget/WattsWiseWidget.entitlements', 'utf8')).toContain(group)
    // The app's own group stays first, so the token the app already keeps stays where it is
    expect(readFileSync('ios/App/App/App.entitlements', 'utf8').indexOf('app.wattswise.ios<')).toBeLessThan(
      readFileSync('ios/App/App/App.entitlements', 'utf8').indexOf('app.wattswise.shared<'),
    )
    for (const plist of ['ios/App/App/Info.plist', 'ios/App/WattsWiseWidget/Info.plist']) expect(readFileSync(plist, 'utf8')).toContain('<string>$(AppIdentifierPrefix)</string>')
    expect(readFileSync('ios/App/App/WebAuth.swift', 'utf8')).toContain('registerPluginInstance(WidgetBridgePlugin())')
  })
})
