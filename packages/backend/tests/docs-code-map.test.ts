// `docs/code-map.md` tells a newcomer which module owns what and which file to read first. It is prose, so nothing else
// notices when a module is added or a named file moves: this test does. It checks presence only, never the wording.

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..')
const SRC = join(REPO_ROOT, 'packages', 'backend', 'src')
const codeMap = readFileSync(join(REPO_ROOT, 'docs', 'code-map.md'), 'utf8')

const foldersOf = (parent: string): string[] =>
  readdirSync(join(SRC, parent), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

/** First cells of the table rows that name exactly one folder of `parent`. */
export const rowsOf = (markdown: string, parent: string): string[] =>
  [...markdown.matchAll(new RegExp(`^\\| \`${parent}/([a-z0-9-]+)\`\\s*\\|`, 'gm'))]
    .map((match) => match[1]!)
    .sort()

/** Every backend source path the page names in backticks, plus the `packages/…` ones. */
export const pathsOf = (markdown: string): string[] => [
  ...new Set(
    [
      ...markdown.matchAll(
        /`((?:main\.ts|(?:cli|bootstrap|modules|platform|packages)\/)[^`\s]*)`/g,
      ),
    ].map((match) => match[1]!),
  ),
]

const resolved = (path: string): string =>
  path.startsWith('packages/') ? join(REPO_ROOT, path) : join(SRC, path)

describe('docs/code-map.md', () => {
  test('has exactly one row for every module and every platform folder', () => {
    for (const parent of ['modules', 'platform']) {
      expect(foldersOf(parent).length).toBeGreaterThan(10)
      expect(rowsOf(codeMap, parent)).toEqual(foldersOf(parent))
    }
  })

  test('names only paths that exist', () => {
    const paths = pathsOf(codeMap)
    expect(paths.length).toBeGreaterThan(50)
    expect(paths.filter((path) => !existsSync(resolved(path)))).toEqual([])
  })

  test('the two readers see a missing row, a duplicate row and a path that is gone', () => {
    const page =
      '| `modules/a` | x |\n| `modules/b`   | see `modules/a/gone.ts` |\n| `modules/a` | y |\n'
    expect(rowsOf(page, 'modules')).toEqual(['a', 'a', 'b'])
    expect(rowsOf(page, 'platform')).toEqual([])
    expect(pathsOf(page)).toEqual(['modules/a', 'modules/b', 'modules/a/gone.ts'])
    expect(existsSync(resolved('modules/a/gone.ts'))).toBe(false)
  })
})
