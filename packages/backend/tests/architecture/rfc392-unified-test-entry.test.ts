// RFC-392: prevent a second HTTP test graph, production test seams, or HTTP owners returning to the mount table.
import { expect, test } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { createGateCorpus } from './rfc294Gates'

const PREFIX = 'packages/backend/src/'
const GRAPH = PREFIX + 'bootstrap/daemonApplication.ts'
const HTTP = PREFIX + 'bootstrap/daemonHttpComposition.ts'
const PURPOSE = PREFIX + 'bootstrap/developmentPurposeRoot.ts'
const SESSION = PREFIX + 'bootstrap/daemonSession.ts'
// RFC-734: `server.ts` became these two files. The application takes the route table from the other one and nothing else
// from bootstrap; the route table takes nothing.
const APPLICATION = PREFIX + 'bootstrap/httpApplication.ts'
const ROUTES = PREFIX + 'bootstrap/httpRoutes.ts'
const ENTRY = 'packages/backend/tests/helpers/providerHttpApplication.ts'
const RETIRED = [
  'AppDeps',
  'RuntimeDiagnosticTestDependencies',
  'withIntegrationTriggerResources',
  'SqliteAppComposition',
  'composeSqliteAppDeps',
  'composeSqliteApplicationDeps',
  'createApp',
]
const SEAMS = [
  'schedulerDriver',
  'buildScheduleLaunch',
  'runtimeDiagnosticTestDependencies',
  'webhookDispatcher',
  'mcpRuntimeTestDependencies',
  // RFC-538: the MCP probe options this application's probes and MCP write clock read.
  'mcpProbeOptions',
  'intentTestDependencies',
  'workflowRuntime',
  'opencodeVersion',
  'codeHostFetch',
  'webhookTerminalControl',
  'systemOperations',
  // RFC-651: the fixture database's pre-RFC-221 daemon-token access, forwarded to the auth runtime.
  'legacyDaemonTestAccess',
].sort()
function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}
export function unifiedTestEntryViolations(units: readonly SourceUnit[]): string[] {
  const errors: string[] = []
  let entries = 0
  const locations = new Map<string, string[]>()
  for (const unit of units)
    walk(unit.source, (node) => {
      if (unit.path.startsWith(PREFIX) && ts.isIdentifier(node) && RETIRED.includes(node.text))
        errors.push('retired symbol: ' + node.text)
      if (ts.isFunctionDeclaration(node) && node.name) {
        const places = locations.get(node.name.text) ?? []
        places.push(unit.path)
        locations.set(node.name.text, places)
      }
      if (
        unit.path === ENTRY &&
        ts.isCallExpression(node) &&
        node.expression.getText(unit.source) === 'composeDaemonApplication'
      )
        entries++
      if (unit.path === APPLICATION || unit.path === ROUTES) {
        // A Worker entry is named by its URL, not by an import.
        if (
          ts.isNewExpression(node) &&
          node.arguments?.[1]?.getText(unit.source) === 'import.meta.url'
        )
          errors.push('server imports bootstrap')
        if (
          ts.isCallExpression(node) &&
          /^composeDaemon/.test(node.expression.getText(unit.source))
        )
          errors.push('server constructs bundle')
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
          /^deps\./.test(node.left.getText(unit.source))
        )
          errors.push('server test fallback')
      }
      if (unit.path === SESSION && ts.isIdentifier(node) && node.text === 'testSeams')
        errors.push('session supplies test seams')
    })
  // Every form of import (statement, re-export, `import()`, `require`), as the import graph resolves it.
  const halves = units.filter(({ path }) => path === APPLICATION || path === ROUTES)
  for (const { from, target } of createGateCorpus(halves).edges)
    if (
      target.startsWith(PREFIX + 'bootstrap/') &&
      !(from.path === APPLICATION && target.replace(/\.ts$/, '') === ROUTES.replace(/\.ts$/, ''))
    )
      errors.push('server imports bootstrap')
  if (entries !== 1) errors.push('test entry must compose exactly once')
  for (const [name, expected] of [
    ['composeProviderAppComposition', HTTP],
    ['composeDevelopmentPurposeRoot', PURPOSE],
  ] as const)
    if (JSON.stringify(locations.get(name)) !== JSON.stringify([expected]))
      errors.push('owner location: ' + name)
  const graph = units.find((unit) => unit.path === GRAPH)
  if (graph) {
    const contracts = graph.source.statements.filter(ts.isInterfaceDeclaration)
    const seams = contracts.find((node) => node.name.text === 'DaemonApplicationTestSeams')
    if (
      JSON.stringify(seams?.members.map((member) => member.name?.getText()).sort()) !==
      JSON.stringify(SEAMS)
    )
      errors.push('test seams contract')
    if (seams?.members.some((member) => !ts.isPropertySignature(member) || !member.questionToken))
      errors.push('required test seam')
    const input = contracts.find((node) => node.name.text === 'DaemonApplicationInput')
    const seamInput = input?.members.find((member) => member.name?.getText() === 'testSeams')
    if (!seamInput || !ts.isPropertySignature(seamInput) || !seamInput.questionToken)
      errors.push('test seams must be optional')
    // RFC-431: the configuration binding is required through the inherited `DeploymentSelections` contract
    // (the profile states it); `rfc431-standalone-selections` locks that partition.
    for (const key of ['log', 'taskLaunchConfiguration', 'sourceWriteWindow']) {
      const member = input?.members.find((member) => member.name?.getText() === key)
      if (!member || !ts.isPropertySignature(member) || member.questionToken)
        errors.push('required input: ' + key)
    }
    if (input?.members.some((member) => SEAMS.includes(member.name?.getText() ?? '')))
      errors.push('flat test seam')
  } else errors.push('application graph missing')
  return errors
}
const repo = resolve(import.meta.dir, '../../../..')
test('the entire production corpus and the common test entry obey the unified boundary', () => {
  const units = backendUnits(repo)
  expect(units.length).toBeGreaterThanOrEqual(2000)
  expect(
    unifiedTestEntryViolations([
      ...units,
      sourceUnit(ENTRY, readFileSync(resolve(repo, ENTRY), 'utf8')),
    ]),
  ).toEqual([])
  const reader = readFileSync(
    resolve(repo, 'packages/backend/tests/helpers/daemonGraphSource.ts'),
    'utf8',
  )
  expect(reader).not.toContain('daemonHttpComposition.ts')
}, 30_000)
test('negative fixtures exercise every retired-path and owner-location rejection', () => {
  for (const name of RETIRED)
    expect(unifiedTestEntryViolations([sourceUnit(APPLICATION, `interface ${name} {}`)])).toContain(
      'retired symbol: ' + name,
    )
  for (const [path, code, error] of [
    [APPLICATION, "import type { X } from '@/bootstrap/x'", 'server imports bootstrap'],
    [APPLICATION, "import { x } from './daemonStart'", 'server imports bootstrap'],
    [APPLICATION, "export * from './maintenanceWorkerEntries'", 'server imports bootstrap'],
    [APPLICATION, "const x = import('./maintenanceWorkerEntries')", 'server imports bootstrap'],
    [ROUTES, "const x = new URL('./worker.ts', import.meta.url)", 'server imports bootstrap'],
    [ROUTES, "import type { X } from '@/bootstrap/httpApplication'", 'server imports bootstrap'],
    [APPLICATION, 'composeDaemonMemoryModules({})', 'server constructs bundle'],
    [ROUTES, 'composeDaemonMemoryModules({})', 'server constructs bundle'],
    [APPLICATION, 'const x = deps.x ?? factory()', 'server test fallback'],
    [ROUTES, 'const x = deps.x ?? factory()', 'server test fallback'],
    [SESSION, 'composeDaemonApplication({testSeams: {}})', 'session supplies test seams'],
    [
      ENTRY,
      'composeDaemonApplication({}); composeDaemonApplication({})',
      'test entry must compose exactly once',
    ],
    [
      GRAPH,
      'function composeProviderAppComposition() {}',
      'owner location: composeProviderAppComposition',
    ],
    [
      ROUTES,
      'function composeDevelopmentPurposeRoot() {}',
      'owner location: composeDevelopmentPurposeRoot',
    ],
  ])
    expect(unifiedTestEntryViolations([sourceUnit(path!, code!)])).toContain(error!)
  expect(
    unifiedTestEntryViolations([
      sourceUnit(APPLICATION, "import { mountApiRoutes } from '@/bootstrap/httpRoutes'"),
    ]),
  ).not.toContain('server imports bootstrap')
})

// The selected deployment reaches the HTTP application as a required value; no deps fallback remains.
test('required deployment inputs and graph contracts have positive and negative controls', () => {
  // RFC-425: the deployment kind and the SPA marker reach the HTTP application as their own required values.
  const server = (fallback: string) =>
    sourceUnit(
      APPLICATION,
      `function createHttpRequestApp(deps) { return deps.frontendMarker }
  function createComposedApp(deps) { return deps.deploymentKind${fallback} }`,
    )
  expect(unifiedTestEntryViolations([server('')])).not.toContain('server test fallback')
  expect(unifiedTestEntryViolations([server(" ?? 'standalone'")])).toContain('server test fallback')
  const graph = `interface DaemonApplicationInput {
    log: unknown; taskLaunchConfiguration: unknown;
    sourceWriteWindow: unknown; testSeams?: DaemonApplicationTestSeams
  }
  interface DaemonApplicationTestSeams { ${SEAMS.map((key) => key + '?: unknown').join(';')} }`
  const errors = (source: string) => unifiedTestEntryViolations([sourceUnit(GRAPH, source)])
  expect(errors(graph)).not.toContain('test seams contract')
  expect(errors(graph)).not.toContain('test seams must be optional')
  for (const key of ['log', 'taskLaunchConfiguration', 'sourceWriteWindow'])
    expect(errors(graph.replace(key + ':', key + '?:'))).toContain('required input: ' + key)
  expect(errors(graph.replace('testSeams?:', 'testSeams:'))).toContain(
    'test seams must be optional',
  )
  expect(errors(graph.replace('codeHostFetch?:', 'codeHostFetch:'))).toContain('required test seam')
  expect(errors(graph.replace('codeHostFetch?: unknown', 'extra?: unknown'))).toContain(
    'test seams contract',
  )
})
