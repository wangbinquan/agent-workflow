// RFC-739 (design §6) — every Worker of the daemon is opened through `workerEntry({ compiled, source })`. The two forms belong
// to two builds, so a compiled name that does not fit its file is green in every test run from source and ModuleNotFound in the
// released binary (`docs/dev-gotchas.md`, "四处同改"). RFC-457 and RFC-633 each locked one Worker against that; the maintenance
// Workers and the logical source Worker had text locks at most. Locked here for all of them together:
//   - both forms of a call name the same existing file;
//   - the files named are exactly the extra entries the binary is built with, no more and no less;
//   - nobody chooses between the two builds for a Worker by hand, and nobody starts one from a path written in the same file.
// Not seen: `Worker` or `workerEntry` under another name, and a path that comes from another file.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { binaryEntries } from './architectureReport'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { walk } from './rfc294Gates'

const REPO = resolve(import.meta.dir, '../../../..')
const SRC = 'packages/backend/src/'
const BUILD = readFileSync(resolve(REPO, 'scripts/build-binary.ts'), 'utf8')
/** Entries of the binary that are programs of their own, not Workers. */
const PROGRAMS = [
  'main.ts',
  'platform/execution/local/managedProcessLauncherEntry.ts',
  'platform/execution/local/gitCredentialHelper.ts',
]
/** Who may ask in which build it runs: the function of this RFC, and the launcher, which starts executables. */
const ASKS_FOR_THE_BUILD = [
  'platform/execution/local/managedProcessLauncher.ts',
  'platform/execution/workerEntry.ts',
]

const text = (node: ts.Expression | undefined): string | undefined =>
  node !== undefined && ts.isStringLiteral(node) ? node.text : undefined

/** `./x.ts` below `from`, for `new URL('./x.ts', import.meta.url)`. */
function fileUrl(node: ts.Expression | undefined, from: string, source: ts.SourceFile) {
  if (
    node === undefined ||
    !ts.isNewExpression(node) ||
    node.expression.getText(source) !== 'URL' ||
    node.arguments?.[1]?.getText(source) !== 'import.meta.url'
  )
    return undefined
  const path = text(node.arguments[0])
  return path === undefined ? undefined : posix.join(posix.dirname(from), path)
}

/** The two forms of every `workerEntry` call of a file, relative to `src/`; a form that cannot be read is `undefined`. */
function entriesOf(
  unit: SourceUnit,
): { compiled: string | undefined; source: string | undefined }[] {
  const found: { compiled: string | undefined; source: string | undefined }[] = []
  walk(unit.source, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isIdentifier(node.expression) ||
      node.expression.text !== 'workerEntry'
    )
      return
    const stated = node.arguments[0]
    const property = (name: string): ts.Expression | undefined =>
      stated !== undefined && ts.isObjectLiteralExpression(stated)
        ? stated.properties
            .filter(ts.isPropertyAssignment)
            .find((each) => each.name.getText(unit.source) === name)?.initializer
        : undefined
    const compiled = text(property('compiled'))
    found.push({
      compiled: compiled?.startsWith('./') ? compiled.slice(2) : undefined,
      source: fileUrl(property('source'), unit.path.slice(SRC.length), unit.source),
    })
  })
  return found
}

export function workerEntryIssues(units: readonly SourceUnit[], build: string): string[] {
  const issues: string[] = []
  const paths = new Set(units.map((unit) => unit.path))
  const started: string[] = []
  for (const unit of units) {
    const from = unit.path.slice(SRC.length)
    for (const { compiled, source } of entriesOf(unit)) {
      if (compiled === undefined || source === undefined || compiled !== source)
        issues.push(`${from}: compiled ${compiled}, source ${source}`)
      else if (!paths.has(SRC + compiled)) issues.push(`${from}: no such file ${compiled}`)
      else started.push(compiled)
    }
    if (unit.text.includes('AW_COMPILED_BUILD') && !ASKS_FOR_THE_BUILD.includes(from))
      issues.push(`${from}: chooses between the builds itself`)
    if (!unit.text.includes('Worker(')) continue
    const named = new Map<string, ts.Expression>()
    walk(unit.source, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      )
        named.set(node.name.text, node.initializer)
    })
    walk(unit.source, (node) => {
      if (
        !ts.isNewExpression(node) ||
        !/^(?:globalThis\.)?Worker$/.test(node.expression.getText(unit.source)) ||
        node.arguments?.[0] === undefined
      )
        return
      /** What `workerEntry` answered, or an entry that was given: a parameter, a member, one or the other of two. */
      const isStated = (path: ts.Expression): boolean => {
        if (ts.isBinaryExpression(path)) return isStated(path.left) && isStated(path.right)
        if (ts.isCallExpression(path)) return path.expression.getText(unit.source) === 'workerEntry'
        return ts.isIdentifier(path) || ts.isPropertyAccessExpression(path)
      }
      const given = node.arguments[0]
      if (!isStated(ts.isIdentifier(given) ? (named.get(given.text) ?? given) : given))
        issues.push(`${from}: starts a Worker from a path of its own`)
    })
  }
  const built = binaryEntries(build)
    .map((path) => path.slice(SRC.length))
    .filter((path) => !PROGRAMS.includes(path))
  for (const entry of new Set(started))
    if (!built.includes(entry)) issues.push(`${entry}: started, but not built into the binary`)
  for (const entry of built)
    if (!started.includes(entry)) issues.push(`${entry}: built into the binary, but never started`)
  return issues.sort()
}

const UNITS = backendUnits(REPO)

test('every Worker names one existing file in both forms, and the binary is built with exactly those', () => {
  expect(UNITS.length).toBeGreaterThanOrEqual(2000)
  expect(workerEntryIssues(UNITS, BUILD)).toEqual([])
  expect(UNITS.flatMap(entriesOf)).toHaveLength(5)
})

test('each way a Worker can go wrong only in the binary is reported', () => {
  const entry = (compiled: string, source: string) =>
    `export const ENTRY = workerEntry({ compiled: ${compiled}, source: ${source} })`
  const good = entry("'./platform/a/worker.ts'", "new URL('./worker.ts', import.meta.url)")
  const build = (...paths: readonly string[]) =>
    `const mainEntry = join(backendSrc, 'main.ts')
     const WORKER_ENTRIES = [${paths.map((path) => `join(backendSrc, ${path})`).join(', ')}]`
  const built = build("'platform', 'a', 'worker.ts'")
  const issues = (code: string, script = built) =>
    workerEntryIssues(
      [
        sourceUnit(`${SRC}platform/a/supervisor.ts`, code),
        sourceUnit(`${SRC}platform/a/worker.ts`, ''),
      ],
      script,
    )
  expect(issues(good)).toEqual([])
  const never = 'platform/a/worker.ts: built into the binary, but never started'
  // The compiled name fits another file than the one that runs from source.
  expect(issues(good.replace("'./platform/a/worker.ts'", "'./platform/worker.ts'"))).toEqual([
    'platform/a/supervisor.ts: compiled platform/worker.ts, source platform/a/worker.ts',
    never,
  ])
  // Relative to the file that starts it, which is where the bundler no longer is.
  expect(issues(good.replace("'./platform/a/worker.ts'", "'../a/worker.ts'"))).toEqual([
    'platform/a/supervisor.ts: compiled undefined, source platform/a/worker.ts',
    never,
  ])
  expect(issues(good.replace("'./worker.ts', import.meta.url", 'path'))).toEqual([
    'platform/a/supervisor.ts: compiled platform/a/worker.ts, source undefined',
    never,
  ])
  // Both forms agree on a file that is not there.
  expect(issues(good.replaceAll('worker.ts', 'moved.ts'))).toEqual([
    'platform/a/supervisor.ts: no such file platform/a/moved.ts',
    never,
  ])
  // The build script was not told, or still builds what nobody starts.
  expect(issues(good, build())).toEqual([
    'platform/a/worker.ts: started, but not built into the binary',
  ])
  expect(issues('export {}')).toEqual([never])
  // The two forms chosen by hand, and a Worker started without either.
  expect(issues(`${good}\nexport const OTHER = AW_COMPILED_BUILD ? './a.ts' : './b.ts'`)).toEqual([
    'platform/a/supervisor.ts: chooses between the builds itself',
  ])
  for (const path of ["'./worker.ts'", "new URL('./worker.ts', import.meta.url)", '`./${name}`'])
    for (const start of [
      `new Worker(${path})`,
      `new globalThis.Worker(${path})`,
      `{ const at = ${path}; return new Worker(at) }`,
    ])
      expect(issues(`${good}\nexport const start = () => ${start}`), start).toEqual([
        'platform/a/supervisor.ts: starts a Worker from a path of its own',
      ])
  for (const stated of ['ENTRY', 'input.entry', 'entry', 'input.hosted?.entry ?? input.entry'])
    expect(
      issues(`${good}\nexport const start = () => { const at = ${stated}; return new Worker(at) }`),
      stated,
    ).toEqual([])
  expect(
    issues(`${good}\nexport const start = () => new Worker(input.entry ?? './worker.ts')`),
  ).toHaveLength(1)
})
