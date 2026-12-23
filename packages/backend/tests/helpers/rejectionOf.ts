/**
 * What `work` rejected with; a `work` that resolves is an error.
 *
 * Use it instead of `await expect(work).rejects…` when the work yields through `setImmediate`, as every SQLite transaction does: on
 * Bun 1.4.3 that matcher waits in a nested event loop which sleeps until the next live timer fires, often the test's own time limit.
 */
export async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  let value: unknown
  try {
    value = await work
  } catch (error) {
    return error
  }
  throw new Error(`expected a rejection, got ${String(value)}`)
}
