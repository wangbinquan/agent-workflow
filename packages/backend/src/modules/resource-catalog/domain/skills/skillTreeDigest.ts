import { createHash } from 'node:crypto'

const NUL = '\x00'

/**
 * The one digest of a skill's files: each relative path, in the order `Array.prototype.sort()` gives, followed by its
 * bytes, NUL-separated. The disk and the database feed the same function, so a tree has the same digest wherever it is
 * kept, and one recorded long ago can still be compared.
 */
export function digestSortedTree(
  sortedPaths: readonly string[],
  read: (path: string) => Uint8Array,
): string {
  const hash = createHash('sha256')
  for (const path of sortedPaths) {
    hash.update(path)
    hash.update(NUL)
    hash.update(read(path))
    hash.update(NUL)
  }
  return hash.digest('hex')
}
