// RFC-359 W31 / RFC-651 — the provider fixtures state their pre-RFC-221 daemon-token access on the application binding.
//
// Why this exists: until RFC-651 `createInMemoryDb`, `createTestDb` and the provider harness registered the exact fixture
// object in a module-level WeakSet of `db/client.ts`, and the auth runtime looked its handle up there. RFC-651 retired
// that registry: the harness binding carries `legacyDaemonTestAccess` (from `options.bootstrap`, on both engines), the
// HTTP helper forwards it through the daemon application's test seam. This file pins those three statements and
// rejects forged variants (wrong predicate, a literal, the property dropped, the wrong object bound).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const backendRoot = resolve(import.meta.dir, '..')
const harnessText = readFileSync(resolve(backendRoot, 'tests/helpers/eachProvider.ts'), 'utf8')
const httpText = readFileSync(
  resolve(backendRoot, 'tests/helpers/providerHttpApplication.ts'),
  'utf8',
)
const parse = (text: string) =>
  ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const compact = (node: ts.Node, source: ts.SourceFile) => node.getText(source).replace(/\s+/g, '')

function declaration(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const found = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  )
  if (found?.body === undefined) throw new Error(`missing fixture declaration: ${name}`)
  return found
}

function collect<T extends ts.Node>(
  node: ts.Node,
  predicate: (candidate: ts.Node) => candidate is T,
): T[] {
  const found: T[] = []
  const visit = (candidate: ts.Node) => {
    if (predicate(candidate)) found.push(candidate)
    ts.forEachChild(candidate, visit)
  }
  visit(node)
  return found
}

/** `{ name: text }` of every property assignment in the binding literal (shorthand as `name: name`). */
function properties(
  literal: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const property of literal.properties) {
    if (ts.isPropertyAssignment(property))
      out[property.name.getText(source)] = compact(property.initializer, source)
    else if (ts.isShorthandPropertyAssignment(property))
      out[property.name.text] = property.name.text
    else out[`<${ts.SyntaxKind[property.kind]}>`] = compact(property, source)
  }
  return out
}

/** The frozen binding literal a declaration builds, by its anchor (`state.applicationBinding =` / `applicationBinding:`). */
function bindingLiteral(text: string, owner: string, anchor: 'assignment' | 'property') {
  const source = parse(text)
  const literals = collect(declaration(source, owner), ts.isCallExpression)
    .filter((call) => compact(call.expression, source) === 'Object.freeze')
    .filter((call) => {
      const parent = call.parent
      return anchor === 'assignment'
        ? ts.isBinaryExpression(parent) &&
            compact(parent.left, source) === 'state.applicationBinding'
        : ts.isPropertyAssignment(parent) && parent.name.getText(source) === 'applicationBinding'
    })
  if (literals.length !== 1 || !ts.isObjectLiteralExpression(literals[0]!.arguments[0]!))
    throw new Error(`expected one binding literal in ${owner}`)
  return properties(literals[0]!.arguments[0] as ts.ObjectLiteralExpression, source)
}

const ACCESS = "options.bootstrap!=='required'"

function sqliteBinding(text: string): Record<string, string> {
  const binding = bindingLiteral(text, 'registerSqlite', 'assignment')
  if (
    binding.legacyDaemonTestAccess !== ACCESS ||
    binding.db !== 'db' ||
    binding.provider !== "'sqlite'"
  )
    throw new Error('SQLite binding must state the fixture access of its own database')
  return binding
}

function postgresqlBinding(text: string): Record<string, string> {
  const binding = bindingLiteral(text, 'createPostgresqlHarnessDatabase', 'property')
  if (binding.legacyDaemonTestAccess !== ACCESS || binding.db !== 'client')
    throw new Error('PostgreSQL binding must state the fixture access of its own client')
  return binding
}

function httpForwarding(text: string): string {
  const source = parse(text)
  const owner = declaration(source, 'createProviderHttpApplicationFromBinding')
  const seams = collect(owner, ts.isPropertyAssignment).filter(
    (property) => property.name.getText(source) === 'legacyDaemonTestAccess',
  )
  if (
    seams.length !== 1 ||
    !ts.isObjectLiteralExpression(seams[0]!.parent) ||
    !ts.isPropertyAssignment(seams[0]!.parent.parent) ||
    seams[0]!.parent.parent.name.getText(source) !== 'testSeams'
  )
    throw new Error('the HTTP helper must forward the access through testSeams once')
  const value = compact(seams[0]!.initializer, source)
  if (value !== 'legacyDaemonTestAccess??binding.legacyDaemonTestAccess??true')
    throw new Error(`unexpected forwarding: ${value}`)
  return value
}

/**
 * The PostgreSQL per-test reset loop (W31, kept by RFC-651): the database is reset (awaited), then its generation write
 * cache, and the state binds that database's own application binding — the binding is how the fixture access reaches a
 * PostgreSQL case. Returns the loop's statements in compact form, or throws.
 */
function postgresqlResetLoop(text: string): string[] {
  const source = parse(text)
  const loops = collect(source, ts.isForOfStatement).filter(
    (loop) => compact(loop.expression, source) === 'databases.entries()',
  )
  const body = loops.map((loop) => loop.statement).find((statement) => ts.isBlock(statement))
  if (body === undefined || !ts.isBlock(body))
    throw new Error('expected the per-database reset loop')
  const statements = body.statements.map((statement) => compact(statement, source))
  const reset = statements.findIndex(
    (statement) =>
      statement.startsWith('awaitrunProviderHarnessLifecycleStep(phase,') &&
      statement.includes("'fixture.reset'"),
  )
  if (reset < 0) throw new Error('missing the awaited fixture reset')
  if (
    statements[reset + 1] !==
    'resetPostgresqlGenerationWriteCacheForTests(database.applicationBinding.runtime)'
  )
    throw new Error('the generation write cache must reset right after the database')
  if (!statements.includes('state.applicationBinding=database.applicationBinding'))
    throw new Error('the state must bind the application binding of its own database')
  return statements
}

describe('RFC-651 — provider fixture bindings carry the daemon-token fixture access', () => {
  test('PostgreSQL: reset, then the generation write cache; the state binds its own database binding', () => {
    expect(postgresqlResetLoop(harnessText).length).toBeGreaterThan(3)
    const forged = harnessText.replace(
      'state.applicationBinding = database.applicationBinding',
      'state.applicationBinding = databases[0]!.applicationBinding',
    )
    expect(forged).not.toBe(harnessText)
    expect(() => postgresqlResetLoop(forged)).toThrow()
  })

  test('SQLite and PostgreSQL bindings derive it from options.bootstrap for their own database', () => {
    expect(sqliteBinding(harnessText).legacyDaemonTestAccess).toBe(ACCESS)
    expect(postgresqlBinding(harnessText).legacyDaemonTestAccess).toBe(ACCESS)
    // The harness no longer registers anything; the binding is the only carrier.
    expect(harnessText).not.toContain('registerLegacyDaemonTestFixture')
  })

  test('the HTTP helper forwards case value, then binding value, then the ready default', () => {
    expect(httpForwarding(httpText)).toBe(
      'legacyDaemonTestAccess??binding.legacyDaemonTestAccess??true',
    )
  })

  test('negative controls: forged harness and helper variants are rejected', () => {
    const forgedHarness = [
      harnessText.replace(
        "      db,\n      legacyDaemonTestAccess: options.bootstrap !== 'required',\n",
        "      db,\n      legacyDaemonTestAccess: options.bootstrap === 'required',\n",
      ),
      harnessText.replace(
        "      db,\n      legacyDaemonTestAccess: options.bootstrap !== 'required',\n",
        '      db,\n      legacyDaemonTestAccess: true,\n',
      ),
      harnessText.replace(
        "      db,\n      legacyDaemonTestAccess: options.bootstrap !== 'required',\n",
        '      db,\n',
      ),
    ]
    for (const candidate of forgedHarness) {
      expect(candidate === harnessText).toBe(false)
      expect(() => sqliteBinding(candidate)).toThrow()
    }
    const forgedPostgresql = [
      harnessText.replace(
        "        databaseConfig,\n        legacyDaemonTestAccess: options.bootstrap !== 'required',\n",
        '        databaseConfig,\n        legacyDaemonTestAccess: true,\n',
      ),
      harnessText.replace(
        "        databaseConfig,\n        legacyDaemonTestAccess: options.bootstrap !== 'required',\n",
        '        databaseConfig,\n',
      ),
      harnessText.replace(
        '        db: client,\n        runtime: applicationRuntime,',
        '        db: raw,\n        runtime: applicationRuntime,',
      ),
    ]
    for (const candidate of forgedPostgresql) {
      expect(candidate === harnessText).toBe(false)
      expect(() => postgresqlBinding(candidate)).toThrow()
    }
    for (const candidate of [
      httpText.replace(
        'legacyDaemonTestAccess: legacyDaemonTestAccess ?? binding.legacyDaemonTestAccess ?? true,',
        'legacyDaemonTestAccess: true,',
      ),
      httpText.replace(
        'legacyDaemonTestAccess: legacyDaemonTestAccess ?? binding.legacyDaemonTestAccess ?? true,',
        '',
      ),
    ]) {
      expect(candidate === httpText).toBe(false)
      expect(() => httpForwarding(candidate)).toThrow()
    }
  })
})
