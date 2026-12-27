import { expect, type Locator } from '@playwright/test'

/**
 * Enter on a button, by keyboard. A click waits until the button is enabled, a
 * key does not: on a disabled button it does nothing and fails nowhere, and the
 * case goes red later, somewhere else. The graph pages keep their buttons
 * disabled until everything the last command changed has been read again, which
 * can be after the new text is on the screen.
 */
export async function pressEnter(target: Locator): Promise<void> {
  await expect(target).toBeEnabled()
  await target.press('Enter')
}
