// RFC-739: what an assembly does with something it opened. Who closes it is decided where it is opened; how the closing is
// written down is the same everywhere, so it is written here once.

export interface Closable {
  close(): void | Promise<void>
}

/** Builds on an opened resource. It stays open for what was built, and is closed when building fails. */
export async function closeOnFailure<Resource extends Closable, Built>(
  resource: Resource,
  build: (resource: Resource) => Built | Promise<Built>,
): Promise<Built> {
  try {
    return await build(resource)
  } catch (error) {
    await resource.close()
    throw error
  }
}

/** Uses an opened resource and closes it, whatever came of the use. */
export async function closeAfter<Resource extends Closable, Result>(
  resource: Resource,
  use: (resource: Resource) => Result | Promise<Result>,
): Promise<Result> {
  try {
    return await use(resource)
  } finally {
    await resource.close()
  }
}

/** Runs both pieces of work, the second even when the first fails, and passes the first failure on. */
export async function settleBoth(
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<void> {
  const results = await Promise.allSettled([first(), second()])
  for (const result of results) if (result.status === 'rejected') throw result.reason
}
