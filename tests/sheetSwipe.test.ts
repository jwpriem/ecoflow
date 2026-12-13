import { describe, expect, it } from 'vitest'
import { sheetSwipeDismiss } from '../app/utils/sheetSwipe'

describe('swipe a sheet down to close it', () => {
  it('closes once pulled a third of the way, at most 140px', () => {
    expect(sheetSwipeDismiss(100, 0.1, 300)).toBe(true)
    expect(sheetSwipeDismiss(90, 0.1, 300)).toBe(false)
    expect(sheetSwipeDismiss(140, 0.1, 800)).toBe(true)
    expect(sheetSwipeDismiss(130, 0.1, 800)).toBe(false)
  })
  it('closes on a quick flick, not on a wobbly tap', () => {
    expect(sheetSwipeDismiss(40, 0.8, 800)).toBe(true)
    expect(sheetSwipeDismiss(10, 2, 800)).toBe(false)
  })
  it('never closes when pushed back up', () => {
    expect(sheetSwipeDismiss(0, 1, 300)).toBe(false)
    expect(sheetSwipeDismiss(-200, 1, 300)).toBe(false)
  })
})
