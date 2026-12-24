// RFC-737: a fact is matched against the response rules of this context and against the selectors other contexts keep.
// The service asks one directory; the order of the given ones is the order of the answer.
import type { EventRoutingSubscriptionDirectoryPort } from '../composition/required-ports'

export function joinRoutingDirectories(
  directories: readonly EventRoutingSubscriptionDirectoryPort[],
): EventRoutingSubscriptionDirectoryPort {
  return {
    async list() {
      const joined = []
      for (const directory of directories) joined.push(...(await directory.list()))
      return joined
    },
    async match(observation) {
      const joined = []
      for (const directory of directories) joined.push(...(await directory.match(observation)))
      return joined
    },
  }
}
