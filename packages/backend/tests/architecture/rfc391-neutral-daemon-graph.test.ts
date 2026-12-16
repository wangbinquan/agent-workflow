// RFC-391 / RFC-376: one application graph, one session graph and exactly one provider adapter table.
import { expect, test } from 'bun:test'
import ts from 'typescript'
import { resolve } from 'node:path'
import { backendUnits, sourceUnit, type SourceUnit } from './census'

const PREFIX = 'packages/backend/src/'
const APPLICATION = PREFIX + 'bootstrap/daemonApplication.ts'
const SESSION = PREFIX + 'bootstrap/daemonSession.ts'
const ADAPTERS = PREFIX + 'bootstrap/daemonSessionAdapters.ts'
// RFC-426: `scheduledBackup` left the table — the scheduled backup belongs to the System Operations module.
const FIELDS = [
  'open',
  'core',
  'taskExecution',
  'afterCore',
  'maintenance',
  'statisticsDatabase',
  'recoveryProofGeneration',
].sort()
const RETIRED = [
  'composeSqliteProviderSession',
  'composePostgresqlProviderSession',
  'composeDaemonProviderSession',
  'composePostgresqlDaemonApplication',
  'composePostgresqlApplication',
]
function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isSatisfiesExpression(node) || ts.isAsExpression(node) ? unwrap(node.expression) : node
}
export function neutralDaemonViolations(units: readonly SourceUnit[]): string[] {
  const errors: string[] = []
  for (const [name, path] of [
    ['composeDaemonApplication', APPLICATION],
    ['composeDaemonSession', SESSION],
  ] as const) {
    const definitions: string[] = []
    for (const unit of units)
      walk(unit.source, (node) => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === name) definitions.push(unit.path)
      })
    if (definitions.length !== 1 || definitions[0] !== path) errors.push(`unique graph: ${name}`)
  }
  const lifecycle: string[] = []
  const tables: ts.ObjectLiteralExpression[] = []
  for (const unit of units) {
    if (unit.path === PREFIX + 'cli/postgresqlDaemonApplication.ts') errors.push('retired file')
    walk(unit.source, (node) => {
      if (ts.isFunctionDeclaration(node) && RETIRED.includes(node.name?.text ?? ''))
        errors.push('retired function')
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(unit.source) === 'composeDaemonLifecycle'
      )
        lifecycle.push(unit.path)
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(unit.source) === 'DAEMON_SESSION_ADAPTERS'
      ) {
        const value = node.initializer && unwrap(node.initializer)
        if (unit.path !== ADAPTERS || !value || !ts.isObjectLiteralExpression(value))
          errors.push('adapter table location')
        else tables.push(value)
      }
      if (
        [
          APPLICATION,
          SESSION,
          ADAPTERS,
          PREFIX + 'bootstrap/daemonHttpComposition.ts',
          PREFIX + 'bootstrap/developmentPurposeRoot.ts',
        ].includes(unit.path)
      ) {
        if (
          ts.isBinaryExpression(node) &&
          [
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken,
            ts.SyntaxKind.EqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsToken,
          ].includes(node.operatorToken.kind) &&
          [node.left, node.right].some(
            (value) => ts.isStringLiteral(value) && ['sqlite', 'postgresql'].includes(value.text),
          )
        )
          errors.push('provider comparison')
        if (
          ts.isCaseClause(node) &&
          ts.isStringLiteral(node.expression) &&
          ['sqlite', 'postgresql'].includes(node.expression.text)
        )
          errors.push('provider comparison')
      }
    })
  }
  if (lifecycle.length !== 1 || lifecycle[0] !== SESSION) errors.push('unique lifecycle')
  if (tables.length !== 1) errors.push('unique adapter table')
  for (const table of tables) {
    if (
      table.properties
        .map((entry) => entry.name?.getText())
        .sort()
        .join(',') !== 'postgresql,sqlite'
    )
      errors.push('adapter providers')
    for (const entry of table.properties) {
      if (
        !ts.isPropertyAssignment(entry) ||
        !ts.isObjectLiteralExpression(entry.initializer) ||
        entry.initializer.properties
          .map((field) => field.name?.getText())
          .sort()
          .join(',') !== FIELDS.join(',')
      )
        errors.push('adapter fields')
    }
  }
  return errors
}
const unit = (path: string, text: string) => sourceUnit(path, text)
const valid = () => [
  unit(APPLICATION, 'export function composeDaemonApplication() {}'),
  unit(SESSION, 'export function composeDaemonSession() { composeDaemonLifecycle({}) }'),
  unit(
    ADAPTERS,
    `const DAEMON_SESSION_ADAPTERS = { sqlite: {${FIELDS.map((field) => `${field}: x`).join(',')}}, postgresql: {${FIELDS.map((field) => `${field}: x`).join(',')}} } satisfies Table`,
  ),
]
test('complete production corpus has one graph pair, one lifecycle and the exact adapter entries', () => {
  const units = backendUnits(resolve(import.meta.dir, '../../../..'))
  expect(units.length).toBeGreaterThanOrEqual(2000)
  expect(neutralDaemonViolations(units)).toEqual([])
  const application = units.find((unit) => unit.path === APPLICATION)!.text
  const session = units.find((unit) => unit.path === SESSION)!.text
  expect(application).toContain('DAEMON_BOOT_STEPS.find')
  expect(application).toContain('!declaration.providers.includes(provider)')
  // RFC-710: the session hands the profile's lease table (its host state) beside its drivers.
  expect(session.replace(/\s+/g, '')).toContain(
    'snapshotMaintenanceTaskIds(runtime.taskExecutionModules.activeTaskIds,input.hostState.materializingSpaces,)',
  )
  expect(session).toContain('...materializingSpaces.keys()')
  // 48.2 s on the macOS nightly (run 46898864471, shard 2/6) against the 30 s this had; the whole
  // file takes 2.6 s on Ubuntu. The macOS runner was paging: its 7 GB did not hold the 4.5 GB
  // shared unit next to the other workers (see `splitMemoryHeavyUnits` in
  // scripts/ci/run-backend-shard.ts, which removes that cause). The limit stays generous: it is a
  // limit for a case that reads the whole source tree, not an expectation.
}, 120_000)
test('compliant fixtures and every structural rejection use the same detector', () => {
  expect(neutralDaemonViolations(valid())).toEqual([])
  for (const [path, source, violation] of [
    [
      'other.ts',
      'function composeDaemonApplication() {}',
      'unique graph: composeDaemonApplication',
    ],
    ['other.ts', 'function composeDaemonSession() {}', 'unique graph: composeDaemonSession'],
    [PREFIX + 'cli/postgresqlDaemonApplication.ts', '', 'retired file'],
    [SESSION, 'function composeSqliteProviderSession() {}', 'retired function'],
    [APPLICATION, 'composeDaemonLifecycle({})', 'unique lifecycle'],
    [APPLICATION, "if (provider === 'sqlite') run()", 'provider comparison'],
    [ADAPTERS, "switch(provider) { case 'postgresql': run() }", 'provider comparison'],
    ['other.ts', 'const DAEMON_SESSION_ADAPTERS = {}', 'adapter table location'],
  ])
    expect(neutralDaemonViolations([...valid(), unit(path!, source!)])).toContain(violation!)
  expect(neutralDaemonViolations([])).toContain('unique lifecycle')
  expect(neutralDaemonViolations([])).toContain('unique adapter table')
  expect(neutralDaemonViolations(valid().slice(0, 2))).toContain('unique adapter table')
  expect(
    neutralDaemonViolations([
      ...valid().slice(0, 2),
      unit(ADAPTERS, 'const DAEMON_SESSION_ADAPTERS = {sqlite: {open: x}}'),
    ]),
  ).toEqual(['adapter providers', 'adapter fields'])
})
