// RFC-173 (T1) — locks the extracted usePopoverPosition hook. The three former
// copies (Select / UserPicker / and the would-be MultiSelect third) were only
// guarded by the host components' search/keyboard tests, which never exercised
// the rect math, the scroll/resize re-anchor, or listener cleanup (Codex R2
// P2-1). This file is that guard so the dedup is safe.

//
// 2026-12-02 — and the sideways half, after a user report: on the observation page the "只看…"
// picker "把界面压坏" when it opens. Its trigger is 75px wide at the right end of the scope bar and
// its list 207px, placed from the trigger's left edge: 87px of it lay past the viewport. A list
// positioned in the document makes the document that much wider, and when the Select focused its
// search box the browser scrolled the whole page sideways to show it — the sidebar was cut off for
// as long as the list was open. The hook now keeps the popover inside the viewport sideways too,
// measures it in the commit that mounts it (it takes focus right after), and the lists it places
// have a width that does not depend on where they are placed.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderHook, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createRef } from 'react'
import { usePopoverPosition } from '../src/hooks/usePopoverPosition'

function fakeTrigger(rect: Partial<DOMRect>): HTMLElement {
  const el = document.createElement('div')
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      bottom: 0,
      width: 0,
      top: 0,
      right: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect,
    }) as DOMRect
  return el
}

beforeEach(() => {
  // Deterministic scroll offsets.
  Object.defineProperty(window, 'scrollX', { value: 100, configurable: true })
  Object.defineProperty(window, 'scrollY', { value: 200, configurable: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  // An own property set by a test hides the element's real (zero in this DOM) width.
  delete (document.documentElement as unknown as { clientWidth?: number }).clientWidth
})

/** The layout viewport's width, as a browser reports it on the root element. */
function viewportWidth(width: number): void {
  Object.defineProperty(document.documentElement, 'clientWidth', {
    value: width,
    configurable: true,
  })
}

describe('usePopoverPosition', () => {
  test('returns null while closed', () => {
    const ref = createRef<HTMLElement>()
    ref.current = fakeTrigger({ left: 10, bottom: 20, width: 30 })
    const { result } = renderHook(() => usePopoverPosition(ref, false))
    expect(result.current).toBeNull()
  })

  test('anchors from the trigger rect in window-scroll coords (+4 gap) when open', () => {
    const ref = createRef<HTMLElement>()
    ref.current = fakeTrigger({ left: 10, bottom: 20, width: 30 })
    const { result } = renderHook(() => usePopoverPosition(ref, true))
    expect(result.current).toEqual({ left: 110, top: 224, width: 30 })
  })

  test('flips a measured popover above a trigger when the viewport has no room below', () => {
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger({ left: 29, top: 760, bottom: 800, width: 332 })
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    expect(result.current).toEqual({ left: 129, top: 836, width: 332 })
  })

  test('re-anchors on scroll and resize while open', () => {
    const ref = createRef<HTMLElement>()
    const el = fakeTrigger({ left: 10, bottom: 20, width: 30 })
    ref.current = el
    const { result } = renderHook(() => usePopoverPosition(ref, true))
    expect(result.current).toEqual({ left: 110, top: 224, width: 30 })

    // Trigger moved (e.g. ancestor scrolled).
    el.getBoundingClientRect = () =>
      ({
        left: 50,
        bottom: 60,
        width: 30,
        top: 40,
        right: 80,
        height: 20,
        x: 50,
        y: 40,
        toJSON: () => ({}),
      }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    expect(result.current).toEqual({ left: 150, top: 264, width: 30 })

    el.getBoundingClientRect = () =>
      ({
        left: 5,
        bottom: 6,
        width: 7,
        top: 0,
        right: 12,
        height: 6,
        x: 5,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current).toEqual({ left: 105, top: 210, width: 7 })
  })

  test('removes scroll/resize listeners on close and unmount (cleanup)', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const ref = createRef<HTMLElement>()
    ref.current = fakeTrigger({ left: 1, bottom: 2, width: 3 })

    const { rerender, unmount } = renderHook(({ open }) => usePopoverPosition(ref, open), {
      initialProps: { open: true },
    })
    expect(addSpy).toHaveBeenCalledWith('scroll', expect.any(Function), true)
    expect(addSpy).toHaveBeenCalledWith('resize', expect.any(Function))

    // Closing tears the listeners down.
    rerender({ open: false })
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function), true)
    expect(removeSpy).toHaveBeenCalledWith('resize', expect.any(Function))

    removeSpy.mockClear()
    rerender({ open: true })
    unmount()
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function), true)
  })

  test('no-ops safely when the ref is null', () => {
    const ref = createRef<HTMLElement>()
    const { result } = renderHook(() => usePopoverPosition(ref, true))
    // recompute() early-returns on null ref → position stays null, no throw.
    expect(result.current).toBeNull()
  })
})

describe('usePopoverPosition — the popover stays inside the viewport sideways', () => {
  // The "只看…" picker of the observation page at 1280px, as measured in a browser.
  const onlyTrigger = { left: 1160, right: 1235, top: 109, bottom: 145, width: 75, height: 36 }

  test('a popover that fits starts under the left edge of its trigger', () => {
    viewportWidth(1280)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger({ left: 300, right: 375, top: 109, bottom: 145, width: 75 })
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    expect(result.current).toEqual({ left: 400, top: 349, width: 75 })
  })

  test('a popover that would cross the right edge ends at the right edge of its trigger', () => {
    viewportWidth(1280)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger(onlyTrigger)
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    // 1235 - 207 = 1028 in the viewport (it was 1160: 87px past the edge), plus the scroll offset.
    expect(result.current).toEqual({ left: 1128, top: 349, width: 75 })
  })

  test('it keeps a margin to the edge when its trigger reaches past it', () => {
    viewportWidth(390)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger({ left: 330, right: 405, top: 202, bottom: 246, width: 75 })
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    // 405 - 207 = 198 would end 15px past the viewport: 390 - 8 - 207 = 175.
    expect(result.current?.left).toBe(275)
  })

  test('a popover wider than the viewport starts at the margin', () => {
    viewportWidth(390)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger({ left: 290, right: 365, top: 202, bottom: 246, width: 75 })
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 500, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    expect(result.current?.left).toBe(108)
  })

  test('where the root reports no width, the window is the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger(onlyTrigger)
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))

    expect(result.current?.left).toBe(1128)
  })

  test('the popover mounted by the first position is placed in that commit, without a frame', () => {
    viewportWidth(1280)
    // Frames never run here: what follows cannot come from the frame the hook also asks for.
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger(onlyTrigger)
    const popoverRef = createRef<HTMLElement>()

    const { result, rerender } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))
    // Nothing to measure yet: under the trigger's left edge, as before.
    expect(result.current).toEqual({ left: 1260, top: 349, width: 75 })

    // The component renders its list with that position; the list exists from this commit on.
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })
    rerender()
    expect(result.current).toEqual({ left: 1128, top: 349, width: 75 })
  })

  test('a list above its trigger that gets shorter stays next to the trigger', () => {
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    const triggerRef = createRef<HTMLElement>()
    triggerRef.current = fakeTrigger({ left: 29, right: 361, top: 760, bottom: 800, width: 332 })
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ height: 120 })

    const { result, rerender } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))
    expect(result.current?.top).toBe(836)

    // The reader types in the search box and the list is filtered down.
    popoverRef.current = fakeTrigger({ height: 60 })
    rerender()
    expect(result.current?.top).toBe(896)
  })

  test('an open popover is placed again when the window gets narrower or wider', () => {
    viewportWidth(1280)
    const triggerRef = createRef<HTMLElement>()
    const trigger = fakeTrigger({ left: 300, right: 375, top: 109, bottom: 145, width: 75 })
    triggerRef.current = trigger
    const popoverRef = createRef<HTMLElement>()
    popoverRef.current = fakeTrigger({ width: 207, height: 120 })

    const { result } = renderHook(() => usePopoverPosition(triggerRef, true, popoverRef))
    // Room to spare: under the trigger's left edge.
    expect(result.current?.left).toBe(400)

    // The window shrinks to 480px and the layout moves the trigger with it: the list that fitted
    // from the left edge no longer does, so it ends at the trigger's right edge.
    viewportWidth(480)
    trigger.getBoundingClientRect = () =>
      ({
        left: 380,
        right: 455,
        top: 109,
        bottom: 145,
        width: 75,
        height: 36,
        x: 380,
        y: 109,
        toJSON: () => ({}),
      }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current?.left).toBe(455 - 207 + 100)

    // Wide again: back under the left edge.
    viewportWidth(1280)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(result.current?.left).toBe(480)
  })

  test('a closed popover is not measured on later renders', () => {
    const triggerRef = createRef<HTMLElement>()
    const trigger = fakeTrigger(onlyTrigger)
    const measure = vi.spyOn(trigger, 'getBoundingClientRect')
    triggerRef.current = trigger

    const { rerender } = renderHook(({ open }) => usePopoverPosition(triggerRef, open), {
      initialProps: { open: true },
    })
    rerender({ open: false })
    measure.mockClear()
    rerender({ open: false })
    rerender({ open: false })

    expect(measure).not.toHaveBeenCalled()
  })
})

// The position is computed from the popover's width, so the width must not follow the position.
// An absolutely positioned box with no width of its own is squeezed to the room right of its
// `left`: moved left it would grow, be moved again, and so on, one render each time.
describe('usePopoverPosition — the lists it places have a width of their own', () => {
  const css = readFileSync(resolve(import.meta.dirname, '..', 'src', 'styles.css'), 'utf8')
  const ruleOf = (selector: string): string => {
    const start = css.indexOf(`\n${selector} {`)
    expect(start, `${selector} has a rule`).toBeGreaterThan(-1)
    return css.slice(start, css.indexOf('}', start))
  }

  test.each(['.select__listbox', '.user-picker__results'])('%s', (selector) => {
    const rule = ruleOf(selector)
    expect(rule).toContain('width: max-content;')
    // Narrower than the viewport by the hook's margin on both sides and a classic scrollbar.
    expect(rule).toContain('max-width: calc(100vw - 32px);')
  })
})
