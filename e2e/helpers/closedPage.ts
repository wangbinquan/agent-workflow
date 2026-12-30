/**
 * Did a `page.route` callback fail only because its page was closed while it ran? A request can still be on its way
 * when a test ends, and Playwright then reports the test as failed after every assertion of it has passed. A callback
 * that waits for `route.fetch()` fails with the first message, one that is about to read the body with the second: the
 * responses of a page go with it.
 */
export function pageWasClosed(error: unknown): boolean {
  return /Target page, context or browser has been closed|Response has been disposed/.test(
    String(error),
  )
}
