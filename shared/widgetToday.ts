/** Which solar value counts as saved; the app keeps this choice per device (app/composables/useSolarCount.ts) */
export type WidgetSolarCount = 'house' | 'fed_in' | 'both'

export const parseSolarCount = (v: unknown): WidgetSolarCount => (v === 'fed_in' || v === 'both' ? v : 'house')

type BatteryDay = { savingNaive: number | null } | null | undefined
type SolarDay = { valueSelfUsed: number | null; valueExported: number | null; selfUsedKwh: number | null; exportedKwh: number | null } | null | undefined

/**
 * Today's savings for the iPhone widget, counted exactly like "Vandaag bespaard" on Home: the batteries
 * (savingNaive, stored solar counts as free there) plus the solar value the household chose to count.
 */
export function widgetToday(battery: BatteryDay, solar: SolarDay, count: WidgetSolarCount) {
  const n = (v: number | null | undefined) => Number(v ?? 0)
  const house = { eur: n(solar?.valueSelfUsed), kwh: n(solar?.selfUsedKwh), counted: count !== 'fed_in' }
  const fedIn = { eur: n(solar?.valueExported), kwh: n(solar?.exportedKwh), counted: count !== 'house' }
  const batteries = n(battery?.savingNaive)
  const total = batteries + (house.counted ? house.eur : 0) + (fedIn.counted ? fedIn.eur : 0)
  const r = (v: number) => Math.round(v * 100) / 100
  return {
    total: r(total),
    batteries: r(batteries),
    solarHouse: { eur: r(house.eur), kwh: Math.round(house.kwh * 10) / 10, counted: house.counted },
    solarFedIn: { eur: r(fedIn.eur), kwh: Math.round(fedIn.kwh * 10) / 10, counted: fedIn.counted },
  }
}
