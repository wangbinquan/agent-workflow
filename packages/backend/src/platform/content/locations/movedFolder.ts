import { isAbsolute, join, relative, sep } from 'node:path'

/** Where a path below a folder is after the folder has been moved or copied; any other path stays what it is. */
export function pathInMovedFolder(path: string, was: string, is: string): string {
  const below = relative(was, path)
  const elsewhere = isAbsolute(below) || below === '..' || below.startsWith(`..${sep}`)
  return elsewhere ? path : join(is, below)
}
