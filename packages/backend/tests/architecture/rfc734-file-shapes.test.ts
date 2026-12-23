// RFC-734 (RFC-733 design §1.3, §1.6) — two kinds of file that are known by their shape.
//
// ① A file that only passes names on belongs where a contract or an assembly is: a module's `public/`, `composition.ts` and
//    `composition/`, a platform mechanism's composition, and `application/{ports,adapters}`, which give a foreign contract this
//    module's name. Anywhere else an importer names the file that declares what it uses. There were 21 such files; the ones left
//    are named below with the reason. (How many names pass through a file that also declares something is RFC-735's.)
// ② An `*Entry.ts` in a module's `infrastructure/` is what an adapter loads with one `import()`: it binds a use case to the
//    dependencies it needs, statically, and starts it in the call (RFC-685: with a second deferred import the node lock is asked
//    for nine microtask turns later, and another review mutation of the task gets in first). Hence its shape: imports, types and
//    functions; a function holds `const`s and returns one call; an exported one starts one use case. What decides something
//    belongs in `application/`, what reads or writes rows in a store.
//
// Coverage: every production file of the backend for ①; every `*Entry.ts` below a module's `infrastructure/` for ②. The entry
// files of workers and child processes (`bootstrap/`, `platform/execution/local/`) are main files and out of scope.
import { describe, expect, test } from 'bun:test'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const SRC = 'packages/backend/src/'
/** The first scan reads and parses every production file. */
const CORPUS_TIMEOUT = 30_000

// ── ① files that only pass names on ──────────────────────────────────────────────────────────────────────────────────

const FORWARDING_PLACES: readonly RegExp[] = [
  /^modules\/[^/]+\/public\//,
  /^modules\/[^/]+\/application\/(?:ports|adapters)\//,
  /^(?:modules|platform)\/[^/]+\/composition(?:\.ts$|\/)/,
]
const NAMED_FORWARDING_FILES: Readonly<Record<string, string>> = {
  'platform/persistence/persistenceDb.ts':
    'the one name of the two handle types (`PersistenceDb`, `PersistenceTx`) that every module reads; `querySurface.ts` beside it derives them from the drivers',
  'platform/persistence/migration/legacy/schemaContract.ts':
    'the frozen surface of the released migration chain: it changes with no refactoring',
}

const isExported = (statement: ts.Statement): boolean =>
  ts.canHaveModifiers(statement) &&
  (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

function importedNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const { name, namedBindings } = statement.importClause ?? {}
    if (name !== undefined) names.add(name.text)
    if (namedBindings === undefined) continue
    if (ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text)
    else for (const element of namedBindings.elements) names.add(element.name.text)
  }
  return names
}

/** Every statement is an import, a re-export, or a line that gives an imported name another name. */
export function forwardsOnly(source: ts.SourceFile): boolean {
  const imported = importedNames(source)
  const isImported = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    (ts.isIdentifier(node)
      ? imported.has(node.text)
      : ts.isQualifiedName(node)
        ? isImported(node.left)
        : ts.isPropertyAccessExpression(node) && isImported(node.expression))
  /** The other names a line gives, exported or not; none when it declares something of its own. */
  const renamed = (statement: ts.Statement): readonly ts.Node[] => {
    if (ts.isTypeAliasDeclaration(statement)) {
      const { name, type } = statement
      const passes =
        (ts.isTypeReferenceNode(type) && isImported(type.typeName)) || ts.isImportTypeNode(type)
      return passes && type.typeArguments === undefined ? [name] : []
    }
    if (ts.isInterfaceDeclaration(statement)) {
      const parents = statement.heritageClauses?.flatMap(({ types }) => [...types]) ?? []
      const passes =
        parents.length === 1 &&
        isImported(parents[0]!.expression) &&
        parents[0]!.typeArguments === undefined &&
        statement.members.length === 0
      return passes ? [statement.name] : []
    }
    if (!ts.isVariableStatement(statement)) return []
    const { declarations } = statement.declarationList
    return declarations.every((d) => isImported(d.initializer))
      ? declarations.map((d) => d.name)
      : []
  }
  let passedOn = 0
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) continue
    if (
      ts.isExportDeclaration(statement) ||
      (ts.isExportAssignment(statement) && isImported(statement.expression))
    ) {
      passedOn += 1
      continue
    }
    const names = renamed(statement)
    if (names.length === 0) return false
    for (const name of names) if (ts.isIdentifier(name)) imported.add(name.text)
    if (isExported(statement)) passedOn += 1
  }
  return passedOn > 0
}

const misplacedForwardingFiles = (units: readonly SourceUnit[]): string[] =>
  units
    .map((unit) => ({ rel: unit.path.slice(SRC.length), source: unit.source }))
    .filter(({ rel }) => !FORWARDING_PLACES.some((place) => place.test(rel)))
    .filter(({ source }) => forwardsOnly(source))
    .map(({ rel }) => rel)
    .sort()

describe('RFC-734 ① a file that only passes names on', () => {
  test(
    'stands with a contract or an assembly, the named ones excepted',
    () => {
      const units = backendUnits(REPO_ROOT)
      expect(units.length).toBeGreaterThanOrEqual(3000)
      // Exact both ways: a named file that is gone, or that declares something by now, leaves the list.
      expect(misplacedForwardingFiles(units)).toEqual(Object.keys(NAMED_FORWARDING_FILES).sort())
    },
    CORPUS_TIMEOUT,
  )

  const forwarding: ReadonlyArray<readonly [string, string]> = [
    ['re-exports a name', "export { a } from './a'"],
    ['re-exports everything', "// moved\nexport * from './a'"],
    ['re-exports a type', "export type { A } from './a'"],
    ['imports first, exports after', "import { a } from './a'\nexport { a }"],
    ['renames an imported type', "import type { A } from './a'\nexport type B = A"],
    ['renames a type of a namespace', "import type * as a from './a'\nexport type B = a.A"],
    ['names a type inside an import(…)', "export type B = import('./a').A"],
    ['renames an imported value', "import { a } from './a'\nexport const b = a"],
    ['renames first, exports after', "import { a } from './a'\nconst b = a\nexport { b }"],
    ['extends a type by nothing', "import type { A } from './a'\nexport interface B extends A {}"],
    ['passes a default on', "import a from './a'\nexport default a"],
  ]
  for (const [form, text] of forwarding) {
    test(`negative control: ${form} — reported outside its places, not inside`, () => {
      const at = (rel: string) => misplacedForwardingFiles([sourceUnit(SRC + rel, text)])
      expect(at('modules/x/domain/a.ts')).toEqual(['modules/x/domain/a.ts'])
      expect(at('modules/x/infrastructure/index.ts')).toEqual(['modules/x/infrastructure/index.ts'])
      expect(at('platform/content/contentLease.ts')).toEqual(['platform/content/contentLease.ts'])
      for (const place of [
        'modules/x/public/types.ts',
        'modules/x/composition.ts',
        'modules/x/composition/schema.ts',
        'modules/x/application/ports/a.ts',
        'modules/x/application/adapters/a.ts',
        'platform/content/composition.ts',
        'platform/content/composition/schema.ts',
      ])
        expect(at(place)).toEqual([])
    })
  }

  test('what declares something of its own is not one', () => {
    for (const text of [
      "export { a } from './a'\nexport const b = 1",
      "import type { A } from './a'\nexport type B = Readonly<{ a: A }>",
      "import type { A } from './a'\nexport type B = A<string>",
      "export type B = import('./a').A<string>",
      "import type { A } from './a'\nexport interface B extends A { b: 1 }",
      "import type { A, B } from './a'\nexport interface C extends A, B {}",
      "import { a } from './a'\nexport const b = a()",
      "import { a } from './a'\nconst b = a\nuse(b)",
      "import { a } from './a'\nexport function b() { return a }",
      "import './a'",
      '',
    ])
      expect([text, forwardsOnly(sourceUnit(`${SRC}modules/x/domain/a.ts`, text).source)]).toEqual([
        text,
        false,
      ])
  })
})

// ── ② entry modules ──────────────────────────────────────────────────────────────────────────────────────────────────

const ENTRY = /^packages\/backend\/src\/(modules\/[^/]+\/)infrastructure\/(?:.+\/)?[^/]+Entry\.ts$/
const isEntry = (unit: SourceUnit): boolean => ENTRY.test(unit.path)
const words = (node: ts.Node) => node.getText().replace(/\s+/g, ' ').slice(0, 80)

const comparesWithUndefined = (node: ts.Expression): boolean =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
  [node.left, node.right].some((side) => ts.isIdentifier(side) && side.text === 'undefined')

/** What an entry module holds beside imports, types, and functions that build dependencies and start one use case. */
export function entryShapeProblems(unit: SourceUnit): string[] {
  const module = ENTRY.exec(unit.path)?.[1]
  if (module === undefined) throw new Error(`not an entry module: ${unit.path}`)
  const problems: string[] = []
  /** Values of the module's application (what an entry starts) and of its infrastructure (what builds the dependencies). */
  const useCases = new Set<string>()
  const builders = new Set<string>()
  const functions: ts.FunctionDeclaration[] = []

  for (const statement of unit.source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      const bindings = clause?.namedBindings
      const specifier = (statement.moduleSpecifier as ts.StringLiteral).text
      const from = specifier.startsWith('.')
        ? posix.join(posix.dirname(unit.path), specifier)
        : specifier.replace(/^@\//, SRC)
      const home = from.startsWith(`${SRC}${module}application/`)
        ? useCases
        : from.startsWith(`${SRC}${module}infrastructure/`)
          ? builders
          : null
      if (clause?.isTypeOnly === true) continue
      if (clause === undefined || clause.name !== undefined || !ts.isNamedImports(bindings!)) {
        problems.push(`import: ${words(statement)}`)
        continue
      }
      for (const element of bindings.elements)
        if (element.isTypeOnly) continue
        else if (home === null) problems.push(`takes ${element.name.text} from elsewhere`)
        else home.add(element.name.text)
    } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      functions.push(statement)
      if (!isExported(statement)) builders.add(statement.name.text)
    } else if (!ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement))
      problems.push(`top level: ${words(statement)}`)
  }

  for (const fn of functions) {
    const report = (what: string) => problems.push(`${fn.name!.text}: ${what}`)
    /** A value handed on: names, their members, objects of them, a call that builds a dependency, an optional one passed on. */
    const handedOn = (node: ts.Expression): void => {
      if (ts.isIdentifier(node)) {
        if (useCases.has(node.text)) report(`a second use case, ${node.text}`)
      } else if (ts.isPropertyAccessExpression(node) && node.questionDotToken === undefined)
        handedOn(node.expression)
      else if (ts.isParenthesizedExpression(node)) handedOn(node.expression)
      else if (ts.isObjectLiteralExpression(node))
        for (const property of node.properties)
          if (ts.isShorthandPropertyAssignment(property)) handedOn(property.name)
          else if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name))
            handedOn(property.initializer)
          else if (ts.isSpreadAssignment(property)) handedOn(property.expression)
          else report(words(property))
      else if (ts.isConditionalExpression(node) && comparesWithUndefined(node.condition)) {
        handedOn(node.whenTrue)
        handedOn(node.whenFalse)
      } else if (
        ts.isCallExpression(node) &&
        node.questionDotToken === undefined &&
        ts.isIdentifier(node.expression) &&
        (builders.has(node.expression.text) || useCases.has(node.expression.text))
      ) {
        if (useCases.has(node.expression.text)) report(`a second use case, ${node.expression.text}`)
        node.arguments.forEach(handedOn)
      } else report(words(node))
    }

    if (fn.asteriskToken !== undefined) report('a generator')
    if ((ts.getModifiers(fn) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
      report('async: the use case would not start in the call')
    for (const parameter of fn.parameters)
      if (parameter.initializer !== undefined) report(`a default, ${words(parameter)}`)
    const statements = fn.body?.statements ?? []
    const last = statements.at(-1)
    for (const statement of statements) {
      if (statement === last) continue
      const list = ts.isVariableStatement(statement) ? statement.declarationList : undefined
      if (list === undefined || (list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const)
        report(words(statement))
      else
        for (const { name, initializer } of list.declarations)
          if (!ts.isIdentifier(name) || initializer === undefined) report(words(statement))
          else handedOn(initializer)
    }
    const returned = last !== undefined && ts.isReturnStatement(last) ? last.expression : undefined
    if (returned === undefined) report('does not end in one returned call')
    else if (!isExported(fn)) handedOn(returned)
    else if (
      ts.isCallExpression(returned) &&
      returned.questionDotToken === undefined &&
      ts.isIdentifier(returned.expression) &&
      useCases.has(returned.expression.text)
    )
      returned.arguments.forEach(handedOn)
    else report(`returns no use case, ${words(returned)}`)
  }
  if (!functions.some(isExported)) problems.push('starts nothing')
  return problems
}

describe('RFC-734 ② an entry module binds one use case per function and decides nothing', () => {
  test(
    'every *Entry.ts below a module’s infrastructure/ has the shape',
    () => {
      const entries = backendUnits(REPO_ROOT).filter(isEntry)
      expect(entries.map((unit) => unit.path)).toContain(
        `${SRC}modules/collaboration/infrastructure/review/reviewRouteEntry.ts`,
      )
      expect(
        entries.flatMap((unit) => entryShapeProblems(unit).map((p) => `${unit.path}: ${p}`)),
      ).toEqual([])
    },
    CORPUS_TIMEOUT,
  )

  const probe = (body: string) =>
    entryShapeProblems(
      sourceUnit(
        `${SRC}modules/x/infrastructure/things/thingEntry.ts`,
        [
          "import type { PersistenceDb } from '@/platform/persistence/persistenceDb'",
          "import { runThing, stopThing, type ThingArgs } from '../../application/things/thing'",
          "import { createThingStore } from './thingStore'",
          body,
        ].join('\n'),
      ),
    )
  const entry = (statements: string, signature = 'input: { db: PersistenceDb }, args: ThingArgs') =>
    probe(`export function thing(${signature}) {\n${statements}\n}`)

  test('the shape itself: consts, one returned use case, a local builder, an optional dependency passed on', () => {
    expect(entry('return runThing(createThingStore(input), args)')).toEqual([])
    expect(
      entry('const store = createThingStore(input)\nreturn runThing({ store }, args)'),
    ).toEqual([])
    expect(
      probe(
        [
          'export type ThingInput = Readonly<{ db: PersistenceDb; reader?: object }>',
          'function dependencies(input: ThingInput) {',
          '  return { store: createThingStore(input), ...(input.reader === undefined ? {} : { reader: input.reader }) }',
          '}',
          'export function thing(input: ThingInput, args: ThingArgs) { return runThing(dependencies(input), args) }',
          'export function stop(input: ThingInput, request: { id: string }) { return stopThing(dependencies(input), request.id) }',
        ].join('\n'),
      ),
    ).toEqual([])
  })

  const reported: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
    [
      'an if',
      entry('if (args === undefined) return null\nreturn runThing(createThingStore(input), args)'),
      ['thing: if (args === undefined) return null'],
    ],
    [
      'a loop',
      entry('for (const one of args) runThing(input, one)\nreturn runThing(input, args)'),
      ['thing: for (const one of args) runThing(input, one)'],
    ],
    [
      'a try',
      entry('try { return runThing(input, args) } catch { return null }'),
      ['thing: does not end in one returned call'],
    ],
    ['a throw', entry("throw new Error('no')"), ['thing: does not end in one returned call']],
    [
      'a let',
      entry('let store = createThingStore(input)\nreturn runThing(store, args)'),
      ['thing: let store = createThingStore(input)'],
    ],
    [
      'a statement on the database',
      entry('const rows = input.db.select()\nreturn runThing(createThingStore(input), rows)'),
      ['thing: input.db.select()'],
    ],
    [
      'SQL',
      entry('return runThing(createThingStore(input), sql`select 1`)'),
      ['thing: sql`select 1`'],
    ],
    [
      'an await',
      entry('const store = await createThingStore(input)\nreturn runThing(store, args)'),
      ['thing: await createThingStore(input)'],
    ],
    [
      'an async function',
      probe('export async function thing(input: object) { return runThing(input) }'),
      ['thing: async: the use case would not start in the call'],
    ],
    [
      'a second use case',
      entry('const first = stopThing(input)\nreturn runThing(createThingStore(input), first)'),
      ['thing: a second use case, stopThing'],
    ],
    [
      'a use case handed to another',
      entry('return runThing(createThingStore(input), stopThing)'),
      ['thing: a second use case, stopThing'],
    ],
    [
      'a function that returns something else',
      entry('return createThingStore(input)'),
      ['thing: returns no use case, createThingStore(input)'],
    ],
    [
      'a condition that decides',
      entry('return runThing(args.fast ? createThingStore(input) : input, args)'),
      ['thing: args.fast ? createThingStore(input) : input'],
    ],
    [
      'a default',
      entry('return runThing(createThingStore(input), args ?? 1)'),
      ['thing: args ?? 1'],
    ],
    [
      'a default in the signature',
      entry('return runThing(input, args)', 'input: object, args = 1'),
      ['thing: a default, args = 1'],
    ],
    [
      'a callback',
      entry('return runThing(createThingStore(input), () => args)'),
      ['thing: () => args'],
    ],
    [
      'a value at the top level',
      probe(
        'const cache = new Map()\nexport function thing(input: object) { return runThing(input) }',
      ),
      ['top level: const cache = new Map()'],
    ],
    [
      'a value from elsewhere',
      probe(
        "import { tablesOf } from '@/platform/persistence/sessionTables'\nexport function thing(input: object) { return runThing(tablesOf(input)) }",
      ),
      ['takes tablesOf from elsewhere', 'thing: tablesOf(input)'],
    ],
    [
      'nothing exported',
      probe('function thing(input: object) { return { input } }'),
      ['starts nothing'],
    ],
  ]
  for (const [form, found, expected] of reported)
    test(`negative control: ${form}`, () => {
      expect(found).toEqual([...expected])
    })

  test('only an *Entry.ts below a module’s infrastructure/ is one', () => {
    const at = (path: string) => isEntry(sourceUnit(path, ''))
    expect(at(`${SRC}modules/x/infrastructure/thingEntry.ts`)).toBe(true)
    expect(at(`${SRC}modules/x/infrastructure/a/b/thingEntry.ts`)).toBe(true)
    expect(at(`${SRC}bootstrap/maintenanceWorkerEntry.ts`)).toBe(false)
    expect(at(`${SRC}platform/execution/local/processEntry.ts`)).toBe(false)
    expect(at(`${SRC}modules/x/application/thingEntry.ts`)).toBe(false)
  })
})
