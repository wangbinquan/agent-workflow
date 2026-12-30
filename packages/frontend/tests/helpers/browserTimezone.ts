import { vi } from 'vitest'

const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions

/**
 * The browser is in this time zone, whatever the machine is set to, until the mocks are restored. A page asks for it by
 * `resolvedOptions()`; the `TZ` variable does not reach the worker threads that the tests run in.
 */
export function browserIn(timeZone: string): void {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    return { ...resolvedOptions.call(this), timeZone }
  })
}
