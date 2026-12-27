import { describe, expect, it } from 'vitest'
import { houseSupply } from '../app/utils/houseSupply'

describe('houseSupply', () => {
  it('splits the house over solar, batteries and grid', () => {
    expect(houseSupply({ houseW: 1000, solarW: 200, batteryW: -500, gridW: 300 })).toEqual({ solar: 20, battery: 50, grid: 30 })
    expect(houseSupply({ houseW: 1200, solarW: 0, batteryW: -900, gridW: 300 })).toEqual({ solar: 0, battery: 75, grid: 25 })
  })

  it('always adds up to 100', () => {
    expect(houseSupply({ houseW: 200, solarW: 1, batteryW: -199, gridW: 0 })).toEqual({ solar: 1, battery: 99, grid: 0 })
  })

  it('keeps the bar when an old solar reading puts the house below zero', () => {
    // 27 Dec 2026, 13:05: 1420 W to the grid, solar still at the 827 W read at 13:00
    expect(houseSupply({ houseW: 827 - 1420 + 6, solarW: 827, batteryW: -6, gridW: -1420 })).toEqual({ solar: 100, battery: 0, grid: 0 })
    // Solar not read yet this morning, but the export says the sun is up
    expect(houseSupply({ houseW: -300, solarW: 0, batteryW: 0, gridW: -300 })).toEqual({ solar: 100, battery: 0, grid: 0 })
  })

  it('names the batteries when they cover everything and the house rounds to zero', () => {
    expect(houseSupply({ houseW: 0, solarW: 0, batteryW: -800, gridW: -800 })).toEqual({ solar: 0, battery: 100, grid: 0 })
  })

  it('knows nothing without a meter reading', () => {
    expect(houseSupply({ houseW: null, solarW: 500, batteryW: -300, gridW: null })).toBeNull()
  })
})
