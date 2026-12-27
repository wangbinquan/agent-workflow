import { flushSync } from 'react-dom'

/**
 * Shows something new and puts the focus on it before anybody can act on it. A
 * frame later is too late on a busy machine: somebody has reached a control by
 * then, and the key they press next would go to the wrong one.
 *
 * The move only waits for the code that is running now: a drop-down hands the
 * focus back to its button after a choice, a dialog that closes hands it to
 * whatever had it before, and the dialog around it catches a focus that got lost
 * with the button that was pressed.
 */
export function showAndFocus(show: () => void, focus: () => void): void {
  flushSync(show)
  queueMicrotask(focus)
}
