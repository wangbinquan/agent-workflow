// RFC-735: a queue or a lock that forgets to drop an entry keeps that entry's promise for ever. Production offers no count of its
// entries; the process says what it still holds.
import { heapStats } from 'bun:jsc'

/** How many promises are alive after a collection. Compare two counts; a handful more or less means nothing. */
export function livePromises(): number {
  Bun.gc(true)
  return heapStats().objectTypeCounts.Promise ?? 0
}
