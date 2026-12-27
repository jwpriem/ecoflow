export interface HouseSupply {
  solar: number
  battery: number
  grid: number
}

/**
 * Which share of the house's power comes from where right now, in whole percents: solar first, then the
 * batteries, the grid covers the rest. Null when the house's use is unknown (no meter reading).
 *
 * The house is worked out as grid + solar - battery, and the solar reading can be up to 40 minutes old while
 * the meter is live. When the sun breaks through, more goes to the grid than the old solar reading accounts
 * for and the house comes out at or below zero. How much it uses is unknown then, but not where it comes
 * from, so the shares fall back to the source that is certainly delivering.
 */
export function houseSupply(r: { houseW: number | null; solarW: number | null; batteryW: number; gridW: number | null }): HouseSupply | null {
  if (r.houseW == null) return null
  const solarW = Math.max(0, r.solarW ?? 0)
  const dischargeW = Math.max(0, -r.batteryW)

  if (r.houseW < 5) {
    // Exporting more than the batteries deliver can only be solar, whatever the solar reading says
    const exportW = Math.max(0, -(r.gridW ?? 0))
    if (solarW > 5 || exportW > dischargeW + 5) return { solar: 100, battery: 0, grid: 0 }
    if (dischargeW > 5) return { solar: 0, battery: 100, grid: 0 }
    return (r.gridW ?? 0) > 5 ? { solar: 0, battery: 0, grid: 100 } : null
  }

  const fromSolar = Math.min(solarW, r.houseW)
  const fromBattery = Math.min(dischargeW, r.houseW - fromSolar)
  const fromGrid = r.houseW - fromSolar - fromBattery
  const solar = Math.round((fromSolar / r.houseW) * 100)
  const battery = fromGrid > 0 ? Math.round((fromBattery / r.houseW) * 100) : 100 - solar
  return { solar, battery, grid: Math.max(0, 100 - solar - battery) }
}
