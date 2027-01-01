/**
 * What `work` rejected with; a `work` that resolves is an error.
 *
 * Use it instead of `await expect(work).rejects…`, which waits in a nested event loop on Bun 1.4.3. When the work yields through
 * `setImmediate`, as every SQLite transaction does, that loop sleeps until the next live timer fires, often the test's own time
 * limit. And when a child process runs at the same time, its last output, or that it has ended, can be lost for good.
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
