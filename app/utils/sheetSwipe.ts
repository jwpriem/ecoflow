/**
 * Swipe a sheet down to close it: when a drag that has let go is far enough, or quick enough, to mean "away".
 * Far enough is a third of the sheet (at most 140px, so a tall sheet needs no long drag); quick enough is
 * a flick of 0.5px/ms that has moved at least a little, so a tap that wobbles doesn't close anything.
 */
export function sheetSwipeDismiss(distance: number, velocity: number, height: number): boolean {
  if (distance <= 0) return false
  const far = Math.min(140, Math.max(60, height / 3))
  return distance >= far || (velocity >= 0.5 && distance >= 24)
}
