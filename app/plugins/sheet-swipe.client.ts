/**
 * Every sheet (a `<dialog class="sheet">`) closes when it is swiped down, as on a phone's own sheets: the sheet
 * follows the finger, and on letting go it either slides away (pulled far enough, or flicked) or springs back.
 * Closing goes through dialog.close(), so a swipe does exactly what the sheet's own Close button does: nothing is saved.
 *
 * A swipe starts only where pulling down can't mean "scroll up": the sheet (and whatever scrolls inside it under
 * the finger) is at its top; a sheet scrolled down scrolls back up first, as on iOS. Sliders, text areas and pickers keep their
 * own gestures, and a sideways drag is left alone.
 */
export default defineNuxtPlugin(() => {
  let sheet: HTMLDialogElement | null = null
  let startX = 0
  let startY = 0
  let dragging = false
  let decided = false
  let samples: { y: number; t: number }[] = []
  let swallowClickUntil = 0

  function scrolledAbove(target: Element, dialog: HTMLDialogElement): boolean {
    for (let el: Element | null = target; el; el = el.parentElement) {
      if (el.scrollTop > 0) return true
      if (el === dialog) break
    }
    return false
  }

  function reset() {
    sheet = null
    dragging = false
    decided = false
    samples = []
  }

  document.addEventListener(
    'touchstart',
    (e) => {
      reset()
      if (e.touches.length !== 1) return
      const target = e.target as Element | null
      const dialog = target?.closest?.('dialog.sheet[open]') as HTMLDialogElement | null
      if (!target || !dialog) return
      if (target.closest('input[type="range"], textarea, select, [data-no-sheet-swipe]')) return
      if (scrolledAbove(target, dialog)) return
      const touch = e.touches[0]!
      sheet = dialog
      startX = touch.clientX
      startY = touch.clientY
      samples = [{ y: startY, t: e.timeStamp }]
    },
    { passive: true },
  )

  document.addEventListener(
    'touchmove',
    (e) => {
      if (!sheet) return
      const touch = e.touches[0]!
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!decided) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return
        decided = true
        // Up or sideways: that's a scroll or a slider, not ours
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) return reset()
        dragging = true
        sheet.classList.add('dragging')
        // Let a focused field go, or the keyboard stays up under a sheet that is leaving
        ;(document.activeElement as HTMLElement | null)?.blur?.()
      }
      if (!dragging) return
      e.preventDefault() // the page (or iOS's rubber band) must not move along
      const y = Math.max(0, dy)
      sheet.style.transform = `translateY(${y}px)`
      sheet.style.setProperty('--sheet-pull', String(Math.min(1, y / sheet.offsetHeight)))
      samples.push({ y: touch.clientY, t: e.timeStamp })
      if (samples.length > 6) samples.shift()
    },
    { passive: false },
  )

  function release(e: TouchEvent, cancelled: boolean) {
    const dialog = sheet
    const wasDragging = dragging
    if (!dialog || !wasDragging) return reset()
    const touch = e.changedTouches[0]
    const endY = touch?.clientY ?? samples.at(-1)!.y
    const distance = endY - startY
    // Speed over the last few moves, so a slow drag that ends in a flick counts as a flick
    const first = samples[0]!
    const dt = Math.max(1, e.timeStamp - first.t)
    const velocity = (endY - first.y) / dt
    reset()
    swallowClickUntil = e.timeStamp + 400
    dialog.classList.remove('dragging')

    if (!cancelled && sheetSwipeDismiss(distance, velocity, dialog.offsetHeight)) {
      dialog.style.transition = 'transform 220ms var(--ease-out), opacity 200ms, overlay 220ms allow-discrete, display 220ms allow-discrete'
      dialog.style.transform = 'translateY(100%)'
      dialog.close()
      setTimeout(() => {
        dialog.style.removeProperty('transition')
        dialog.style.removeProperty('transform')
        dialog.style.removeProperty('--sheet-pull')
      }, 260)
    } else {
      // Spring back: the sheet's own open transition carries it home
      dialog.style.removeProperty('transform')
      dialog.style.removeProperty('--sheet-pull')
    }
  }

  document.addEventListener('touchend', (e) => release(e, false), { passive: true })
  document.addEventListener('touchcancel', (e) => release(e, true), { passive: true })

  // The tap a drag ends with must not land on the backdrop (which closes) or a button under the finger
  document.addEventListener(
    'click',
    (e) => {
      if (e.timeStamp < swallowClickUntil) {
        e.preventDefault()
        e.stopPropagation()
      }
    },
    true,
  )
})
