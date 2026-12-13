/**
 * The rules behind the app's swipes, kept apart from the touch handling so they can be tested.
 */

/** A swipe sideways goes to the next tab when it went a quarter of the screen, or was a flick that went somewhere */
export function tabSwipeCommits(distance: number, velocity: number, width: number): boolean {
  const d = Math.abs(distance)
  return d >= Math.min(140, width / 4) || (Math.abs(velocity) >= 0.5 && d >= 40)
}

/** The tab a swipe leads to: left (finger moving left, dx < 0) is the next tab, right the one before; none past the ends */
export function tabSwipeTarget(paths: readonly string[], current: string, dx: number): string | null {
  const i = paths.indexOf(current)
  if (i < 0 || dx === 0) return null
  return paths[dx < 0 ? i + 1 : i - 1] ?? null
}

/** How far the page comes down for a pull: it follows the finger at first and gets heavier, never past `max` */
export function pullDistance(dy: number, max = 120): number {
  if (dy <= 0) return 0
  return max * (1 - Math.exp(-dy / (max * 0.9)))
}

/** Pulled far enough to refresh on letting go */
export const PULL_TRIGGER = 64
