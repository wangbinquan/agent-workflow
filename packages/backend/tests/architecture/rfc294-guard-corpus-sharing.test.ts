// RFC-294 R50 (review 2026-12-22) — the guards that scan the repository share one copy of it.
//
// CI runs about 90 guards in one process, and what a guard holds at module level stays until that process ends. By
// 2026-12-22 two of these processes, side by side on a 16 GB runner, peaked at 7 to 8 GB each. 38 guards kept a map of
// their own with the text of every production, test and e2e file (145 MB each), and a file was parsed again for every way
// a guard spells its path. `census.ts` now shares both, and lets go of the trees of test files after use: the same two
// processes peak at 3 to 4 GB.
//
// Locked here:
// ① one tree per repository file, whatever the spelling, named by its repo-relative path; an edited copy (a negative
//    control) and a made-up file get a tree of their own and never take the file's place;
// ② `repositoryText` hands every guard the same text, and reads a path outside the repository fresh;
// ③ the tree of a source file is held, the tree of a test file is parsed when asked for;
// ④ no test file fills a module-level map with file texts. Every test file is read; those that could do it are parsed;
// ⑤ `mayName`, the question that lets a guard leave a file unparsed, never says no to a name the parser would read.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import {
  backendUnits,
  cachedSourceUnit,
  mayName,
  portable,
  repoTsFiles,
  repositoryText,
  sourceUnit,
  type SourceUnit,
} from './census'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const TESTS = resolve(import.meta.dir, '..')
const CORPUS = repoTsFiles(TESTS)
const CORPUS_TIMEOUT = 60_000

const SOURCE = 'packages/backend/src/platform/workspace/materializingSpaces.ts'
const SCRIPT = 'scripts/depcheck.ts'
const OWN = 'packages/backend/tests/architecture/rfc294-guard-corpus-sharing.test.ts'
/** Every way a guard spells a backend source file. */
const spellings = (path: string): string[] => [
  resolve(REPO, path),
  path.slice('packages/backend/src/'.length, -'.ts'.length),
  path.slice('packages/backend/src/'.length),
  path.slice('packages/backend/'.length),
  path,
]

/**
 * The module-level maps of `unit` that take the text of a file: `MAP.set(key, <text>)`, where the text is a call of
 * `readFileSync` or of a module-level function that only returns one, written in place, assigned in place, or held in a
 * variable first.
 */
function privateTextMaps(unit: SourceUnit): string[] {
  const maps = new Set<string>()
  const readers = new Set(['readFileSync'])
  const isRead = (node: ts.Expression | undefined): boolean => {
    if (node === undefined) return false
    if (ts.isParenthesizedExpression(node)) return isRead(node.expression)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      return isRead(node.right)
    if (!ts.isCallExpression(node)) return false
    const callee = ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name
      : node.expression
    return ts.isIdentifier(callee) && readers.has(callee.text)
  }
  const onlyReturnsRead = (body: ts.ConciseBody | undefined): boolean => {
    if (body === undefined) return false
    if (!ts.isBlock(body)) return isRead(body)
    const [first] = body.statements
    return (
      body.statements.length === 1 &&
      first !== undefined &&
      ts.isReturnStatement(first) &&
      isRead(first.expression)
    )
  }
  for (const statement of unit.source.statements) {
    if (ts.isFunctionDeclaration(statement) && onlyReturnsRead(statement.body))
      readers.add(statement.name?.text ?? '')
    if (!ts.isVariableStatement(statement)) continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || initializer === undefined) continue
      if (
        ts.isNewExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        initializer.expression.text === 'Map'
      )
        maps.add(name.text)
      if (ts.isArrowFunction(initializer) && onlyReturnsRead(initializer.body))
        readers.add(name.text)
    }
  }
  const texts = new Set<string>()
  const filled = new Set<string>()
  const visit = (node: ts.Node, step: (node: ts.Node) => void): void => {
    step(node)
    ts.forEachChild(node, (child) => visit(child, step))
  }
  visit(unit.source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isRead(node.initializer))
      texts.add(node.name.text)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      isRead(node.right)
    )
      texts.add(node.left.text)
  })
  visit(unit.source, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'set' ||
      !ts.isIdentifier(node.expression.expression) ||
      !maps.has(node.expression.expression.text)
    )
      return
    const value = node.arguments[1]
    if (value === undefined) return
    if (isRead(value) || (ts.isIdentifier(value) && texts.has(value.text)))
      filled.add(node.expression.expression.text)
  })
  return [...filled].sort()
}

describe('RFC-294 R50 — guards share the texts and trees of the repository', () => {
  test('① every spelling of a repository file gives one tree, named by the repo-relative path', () => {
    for (const path of [SOURCE, SCRIPT]) {
      const spelled = path === SOURCE ? spellings(path) : [resolve(REPO, path), path]
      for (const name of spelled) {
        // a copy of the text, as a guard gets it that reads the file itself
        const unit = sourceUnit(name, readFileSync(resolve(REPO, path), 'utf8'))
        expect(unit.path).toBe(portable(name))
        expect(unit.source).toBe(cachedSourceUnit(resolve(REPO, path)).source)
        expect(unit.source.fileName).toBe(path)
      }
    }
    expect(backendUnits(REPO).find((unit) => unit.path === SOURCE)).toBe(
      cachedSourceUnit(resolve(REPO, SOURCE)),
    )
  }, 30_000)

  test('① an edited copy gets its own tree, is not kept and never takes the place of the file; a made-up file is kept', () => {
    const file = cachedSourceUnit(resolve(REPO, SOURCE))
    for (const name of spellings(SOURCE)) {
      const forged = `${file.text}\nexport const forged = 1\n`
      const edited = sourceUnit(name, forged)
      expect(edited.path).toBe(portable(name))
      expect(edited.source).not.toBe(file.source)
      expect(edited.source.text).toContain('forged')
      // not kept: a control uses its edited copy once, and hundreds of them would add up
      expect(sourceUnit(name, forged)).not.toBe(edited)
      expect(sourceUnit(name, file.text).source).toBe(file.source)
    }
    expect(file.source.text).not.toContain('forged')
    const madeUp = sourceUnit('packages/backend/src/platform/workspace/forged.ts', file.text)
    expect(madeUp.source).not.toBe(file.source)
    expect(madeUp.source.fileName).toBe('packages/backend/src/platform/workspace/forged.ts')
    expect(sourceUnit(madeUp.path, file.text)).toBe(madeUp)
  })

  test('② every reader gets the same text; a path outside the repository is read fresh', () => {
    const file = resolve(REPO, SOURCE)
    expect(repositoryText(file)).toBe(readFileSync(file, 'utf8'))
    expect(cachedSourceUnit(file).text).toBe(repositoryText(file))
    const outside = mkdtempSync(join(tmpdir(), 'aw-rfc294-corpus-'))
    try {
      const path = join(outside, 'sample.ts')
      writeFileSync(path, 'export const v = 1\n', 'utf8')
      expect(repositoryText(path)).toContain('v = 1')
      writeFileSync(path, 'export const v = 2\n', 'utf8')
      expect(repositoryText(path)).toContain('v = 2')
      expect(sourceUnit(path, 'export const v = 3\n').source.fileName).toBe(portable(path))
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('③ the tree of a source file is held, the tree of a test file is parsed when asked for', () => {
    const parsesOnDemand = (unit: SourceUnit) =>
      Object.getOwnPropertyDescriptor(unit, 'source')?.get !== undefined
    expect(parsesOnDemand(cachedSourceUnit(resolve(REPO, SOURCE)))).toBe(false)
    const own = cachedSourceUnit(resolve(REPO, OWN))
    expect(parsesOnDemand(own)).toBe(true)
    expect(own.source.fileName).toBe(OWN)
    expect(own.source.statements.length).toBeGreaterThan(10)
    // another spelling must not hold the tree either
    const respelled = sourceUnit('architecture/rfc294-guard-corpus-sharing.test.ts', own.text)
    expect(parsesOnDemand(respelled)).toBe(true)
    expect(respelled.source.fileName).toBe(OWN)
  })

  test(
    '④ no test file keeps the texts of the files it reads in a map of its own',
    () => {
      expect(CORPUS.length).toBeGreaterThan(3000)
      const found = CORPUS.filter((path) => {
        const text = repositoryText(path)
        return /\bnew Map\b/.test(text) && text.includes('readFileSync') && text.includes('.set(')
      }).flatMap((path) => {
        const unit = cachedSourceUnit(path)
        return privateTextMaps(unit).map((map) => `${unit.path}: ${map}`)
      })
      expect(found.sort()).toEqual([
        // the shared one: a guard that needs file texts takes them from `repositoryText`
        'packages/backend/tests/architecture/census.ts: canonicalTextCache',
        // the files two compiler hosts read, dependencies included; CI gives this test a process of its own
        'packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts: SHARED_TEXT_CACHE',
      ])
    },
    CORPUS_TIMEOUT,
  )

  test('⑤ a name is found in every spelling the parser reads as that name', () => {
    const spellings = [
      't\\u0061sks',
      't\\u{61}sks',
      't\\u{000061}sks',
      '\\u0074\\u0061\\u0073\\u006B\\u0073',
      "'t\\x61sks'",
      "'\\164asks'",
      "'ta\\sks'",
      "'ta\\\nsks'",
      "'ta\\\r\nsks'",
      "'\\\\' + 't\\x61sks'",
      "'\\ntasks'",
      'tasks',
    ]
    for (const spelling of spellings) {
      const text = `// C:\\\nconst value = ${spelling}\n`
      const names: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) names.push(node.text.trim())
        ts.forEachChild(node, visit)
      }
      visit(sourceUnit('forged-spelling.ts', text).source)
      // the parser is the authority: each of these really is the name
      expect([spelling, names.includes('tasks')]).toEqual([spelling, true])
      expect([spelling, mayName(text, /tasks/)]).toEqual([spelling, true])
    }
    // an escape that stands for a space or a line break ends the word before the name
    expect(mayName("'one\\nt\\x61sks'", /\btasks/)).toBe(true)
    // what cannot spell it is left out, or the question would save nothing
    for (const text of [
      'const value = task',
      "'t\\x62sks'",
      "'t\\\\x61sks'",
      "'t\\nasks'",
      "'t\\u{110000}sks'",
    ])
      expect([text, mayName(text, /tasks/)]).toEqual([text, false])
  })

  test('④ negative controls: the shapes the 38 guards had, and the ones next to them', () => {
    const maps = (text: string) => privateTextMaps(sourceUnit('forged.test.ts', text))
    expect(
      maps(`const TEXTS = new Map<string, string>()
const text = (path: string) => {
  let content = TEXTS.get(path)
  if (content === undefined) TEXTS.set(path, (content = readFileSync(path, 'utf8')))
  return content
}`),
    ).toEqual(['TEXTS'])
    expect(
      maps(`const read = (path: string) => readFileSync(join(SRC, path), 'utf8')
const CACHE = new Map<string, string>()
function sourceText(path: string): string {
  if (!CACHE.has(path)) CACHE.set(path, read(path))
  return CACHE.get(path)!
}`),
    ).toEqual(['CACHE'])
    expect(
      maps(`import fs from 'node:fs'
function read(path: string) { return fs.readFileSync(path, 'utf8') }
const files = new Map<string, string>()
export function load(path: string) {
  const text = read(path)
  files.set(path, text)
  return text
}`),
    ).toEqual(['files'])
    // what stays allowed: a map of results, a map that lives as long as one call, a text from the shared reader
    expect(
      maps(`const counts = new Map<string, number>()
const cached = new Map<string, string>()
export function scan(paths: string[]) {
  const texts = new Map<string, string>()
  for (const path of paths) {
    texts.set(path, readFileSync(path, 'utf8'))
    counts.set(path, readFileSync(path, 'utf8').length)
    cached.set(path, repositoryText(path).slice(0, 10))
  }
  return texts
}`),
    ).toEqual([])
  })
})
