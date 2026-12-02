// RFC-635 C2 — the shared setup gives every test a released mouse, whatever the test before it did.
//
// Why this test exists: `dom-shared` runs its files with `isolate: false`, so the files of a worker
// share one react-dom module, and react-dom keeps "a mouse button is down" in a module variable of
// its select-event plugin. A `mousedown` sets it, only a `mouseup` / `contextmenu` / `dragend`
// clears it, and while it is set React makes no `onSelect`. Tests that end on
// `fireEvent.mouseDown(...)` are common (73 files had one with no release when this was written),
// so a test asserting `onSelect` passed or failed depending on which file the shuffle put before
// it: `tests/form.test.tsx` failed in CI run 46883743793 on a commit that touched neither it nor
// the component it tests (found during the RFC-633 takeover, 2026-12-02; mechanism in
// docs/dev-gotchas.md). `tests/setup.ts` now releases the mouse after every test and between files.
//
// The two tests below must run in this order, so the suite opts out of the shuffle.
import { fireEvent, render } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'

describe('the shared setup releases the mouse between tests', { shuffle: false }, () => {
  test('a test may end with a mouse button still down', () => {
    const { getByRole } = render(<button type="button">open</button>)
    fireEvent.mouseDown(getByRole('button'))
    expect(getByRole('button')).toBeTruthy()
  })

  test('the next test still gets onSelect from fireEvent.select', () => {
    const onSelect = vi.fn()
    const { getByRole } = render(
      <textarea aria-label="notes" defaultValue="text" onSelect={onSelect} />,
    )
    fireEvent.select(getByRole('textbox'))
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  test('a mouse-down inside one test still suppresses onSelect until it is released', () => {
    // The release belongs between tests: within a test React's own rule is untouched.
    const onSelect = vi.fn()
    const { getByRole } = render(
      <textarea aria-label="notes" defaultValue="text" onSelect={onSelect} />,
    )
    const textarea = getByRole('textbox')
    fireEvent.mouseDown(textarea)
    fireEvent.select(textarea)
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.mouseUp(textarea)
    fireEvent.select(textarea)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
