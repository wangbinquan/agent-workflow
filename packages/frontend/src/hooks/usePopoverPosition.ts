// RFC-173 (T1) — shared portal-popover positioning.
//
// Select, UserPicker (and now MultiSelect) all portal their dropdown to
// document.body so ancestors with overflow:hidden can't clip it, then anchor
// it manually from the trigger's bounding rect and re-anchor on every scroll
// (capture phase, to catch ancestor scroll) / resize while open. That effect
// was byte-identical in three places (Select.tsx / UserPicker.tsx); this hook
// is the single source.
//
// ONLY the positioning is shared — each component keeps its own keyboard /
// selection state machine (Select's Enter=select+close vs MultiSelect's
// Enter=toggle+stay-open are deliberately not unified).
//
// The popover stays inside the viewport both ways (2026-12-02). It is as wide as its content, so
// under a narrow trigger at the right edge of the page it used to reach past the viewport — the
// observation page's "只看…" picker did, by 87px. Being positioned in the document, it made the
// document wider, and when the component focused its search box the browser scrolled the whole
// page sideways to show it: the sidebar was cut off for as long as the list was open.

import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

export interface PopoverPosition {
  left: number
  top: number
  width: number
}

/**
 * Anchor a portaled popover under `triggerRef`. Returns viewport-anchored
 * window-scroll coords (`left`/`top`/`width`) while `open`, else the last
 * computed value (callers gate rendering on `open` anyway). Recomputes on
 * open, after every render while open (the popover's own size is known only
 * once it is mounted, and changes as its list is filtered) and on every
 * scroll/resize while open; tears the listeners down on close/unmount.
 *
 * With `popoverRef` the popover is kept inside the viewport: above the trigger
 * when there is no room below, and ending at the trigger's right edge instead
 * of starting at its left one when it would cross the viewport's right edge.
 *
 * The ref is nullable (`RefObject<T | null>`) to match `useRef<T>(null)` under
 * React 19 types — Select/UserPicker both pass such a ref.
 */
export function usePopoverPosition<T extends HTMLElement>(
  triggerRef: RefObject<T | null>,
  open: boolean,
  popoverRef?: RefObject<HTMLElement | null>,
): PopoverPosition | null {
  const [pos, setPos] = useState<PopoverPosition | null>(null)
  const recomputeRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    if (!open) return
    const gap = 4
    const viewportMargin = 8
    function recompute() {
      const el = triggerRef.current
      if (el === null) return
      const r = el.getBoundingClientRect()
      const popover = popoverRef?.current?.getBoundingClientRect()
      const popoverHeight = popover?.height ?? 0
      const popoverWidth = popover?.width ?? 0
      const spaceBelow = window.innerHeight - r.bottom - gap - viewportMargin
      const spaceAbove = r.top - gap - viewportMargin
      const placeAbove = popoverHeight > 0 && popoverHeight > spaceBelow && spaceAbove > spaceBelow
      const viewportTop = placeAbove ? r.top - gap - popoverHeight : r.bottom + gap
      const clampedViewportTop =
        popoverHeight > 0
          ? Math.min(
              Math.max(viewportMargin, viewportTop),
              Math.max(viewportMargin, window.innerHeight - viewportMargin - popoverHeight),
            )
          : viewportTop
      // Sideways the popover starts under the trigger's left edge. One that would cross the right
      // edge of the viewport ends at the trigger's right edge instead, and whatever its width it
      // does not leave the viewport. The viewport is the layout one, without the scrollbar.
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth
      const maxViewportLeft = viewportWidth - viewportMargin - popoverWidth
      const viewportLeft =
        popoverWidth > 0 && r.left > maxViewportLeft
          ? Math.max(viewportMargin, Math.min(r.right - popoverWidth, maxViewportLeft))
          : r.left
      const next = {
        left: viewportLeft + window.scrollX,
        top: clampedViewportTop + window.scrollY,
        width: r.width,
      }
      setPos((current) =>
        current?.left === next.left && current.top === next.top && current.width === next.width
          ? current
          : next,
      )
    }
    recomputeRef.current = recompute
    recompute()
    // The first measurement creates the portaled element. Measure once more
    // before the next paint so a list near the viewport edge can use its real
    // height and flip above the trigger without a visible jump.
    const frame = window.requestAnimationFrame(recompute)
    window.addEventListener('scroll', recompute, true)
    window.addEventListener('resize', recompute)
    return () => {
      recomputeRef.current = null
      window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', recompute, true)
      window.removeEventListener('resize', recompute)
    }
  }, [open, popoverRef, triggerRef])

  // The popover is mounted by the render the first position causes, and takes focus right after:
  // it is measured in that same commit, before the browser paints or focuses it, and again
  // whenever a render may have changed its size. An unchanged position is not a new state.
  useLayoutEffect(() => {
    recomputeRef.current?.()
  })

  return pos
}
