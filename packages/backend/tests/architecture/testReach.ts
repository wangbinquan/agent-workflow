// RFC-735 (RFC-733 design §1.5) — how many test files import from inside two or more modules. Such a file has to follow when any
// of them moves a file. A number for the dated review, without a limit: a test that goes through a composition, a public contract
// or a fixture does not count, and one that must look inside two modules may.
import { posix } from 'node:path'
import ts from 'typescript'

const INSIDE =
  /^packages\/backend\/src\/modules\/([^/]+)\/(?:domain|application|engine|infrastructure|inbound)\//

/** The modules whose inside this file imports, by its own imports of every form. */
export function modulesReachedInto(path: string, text: string): string[] {
  const modules = new Set<string>()
  for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
    const target = fileName.startsWith('@/')
      ? `packages/backend/src/${fileName.slice(2)}`
      : fileName.startsWith('.')
        ? posix.normalize(posix.join(posix.dirname(path), fileName))
        : null
    const module = target === null ? undefined : INSIDE.exec(target)?.[1]
    if (module !== undefined) modules.add(module)
  }
  return [...modules].sort()
}

/** Test files and fixtures that reach into two or more modules, by path. */
export function testReach(files: readonly { readonly path: string; readonly text: string }[]): {
  readonly tests: string[]
  readonly fixtures: string[]
} {
  const far = files
    .filter(({ path, text }) => modulesReachedInto(path, text).length > 1)
    .map(({ path }) => path)
    .sort()
  return {
    tests: far.filter((path) => path.endsWith('.test.ts')),
    fixtures: far.filter((path) => !path.endsWith('.test.ts')),
  }
}
