import { describe, expect, it } from 'vitest'
import { PULL_TRIGGER, pullDistance, tabSwipeCommits, tabSwipeTarget } from '../app/utils/swipeNav'

const TABS = ['/app', '/savings', '/cars', '/lights', '/security']

describe('swipe between tabs', () => {
  it('goes to the next tab on a swipe left, the one before on a swipe right', () => {
    expect(tabSwipeTarget(TABS, '/savings', -100)).toBe('/cars')
    expect(tabSwipeTarget(TABS, '/savings', 100)).toBe('/app')
  })
  it('goes nowhere past the ends, or from a page that is not a tab', () => {
    expect(tabSwipeTarget(TABS, '/app', 100)).toBeNull()
    expect(tabSwipeTarget(TABS, '/security', -100)).toBeNull()
    expect(tabSwipeTarget(TABS, '/plan', -100)).toBeNull()
  })
  it('needs a quarter of the screen, or a flick', () => {
    expect(tabSwipeCommits(-100, 0.1, 390)).toBe(true)
    expect(tabSwipeCommits(-90, 0.1, 390)).toBe(false)
    expect(tabSwipeCommits(140, 0.1, 1200)).toBe(true)
    expect(tabSwipeCommits(-50, -0.9, 390)).toBe(true)
    expect(tabSwipeCommits(-30, -2, 390)).toBe(false)
  })
})

describe('pull to refresh', () => {
  it('follows the finger, gets heavier and stops at the maximum', () => {
    expect(pullDistance(0)).toBe(0)
    expect(pullDistance(-50)).toBe(0)
    expect(pullDistance(20)).toBeGreaterThan(17)
    expect(pullDistance(1000)).toBeLessThanOrEqual(120)
  })
  it('takes a deliberate pull to refresh', () => {
    expect(pullDistance(60)).toBeLessThan(PULL_TRIGGER)
    expect(pullDistance(110)).toBeGreaterThanOrEqual(PULL_TRIGGER)
  })
})
