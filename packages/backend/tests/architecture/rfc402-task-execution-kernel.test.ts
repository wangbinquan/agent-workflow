import { buildTaskOwnedEffectEntries } from './rfc328TaskExecutionLedger'
// RFC-402: imports and construction sites are checked from source, without loading production.
// RFC-739: so is the direction of the whole execution chain, not only that of its innermost part.
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { createGateCorpus } from './rfc294Gates'

const ROOT = resolve(import.meta.dir, '../../../..')
const PREFIX = 'packages/backend/src/'
const TE = PREFIX + 'modules/task-execution/'
const KERNEL = TE + 'engine/kernel/'
const SCRIPT = TE + 'engine/node/script/'
const UNITS = backendUnits(ROOT)

/**
 * RFC-294 design §5.2: TaskEngine → WrapperRuntime → NodeExecutor → ExecutionKernel. The driver of a scope stands beside the
 * wrappers: each calls the other, through a port and never by an import.
 */
const CHAIN: Readonly<Record<string, number>> = {
  task: 3,
  scope: 2,
  wrapper: 2,
  node: 1,
  kernel: 0,
}

/** Imports of the engine that do not go inward, a type as well as a value; and what stands in no part of the chain. */
function chainViolations(units: readonly SourceUnit[]): string[] {
  const partOf = (path: string): string | null =>
    path.startsWith(TE + 'engine/') ? path.slice((TE + 'engine/').length).split('/')[0]! : null
  const violations = units.flatMap(({ path }) => {
    const part = partOf(path)
    return part === null || Object.hasOwn(CHAIN, part) ? [] : [`no part of the chain: ${path}`]
  })
  for (const { from, target, kind } of createGateCorpus(units).edges) {
    const outer = partOf(from.path)
    const inner = partOf(target)
    if (outer === null || inner === null || outer === inner) continue
    if ((CHAIN[inner] ?? Infinity) >= (CHAIN[outer] ?? -Infinity))
      violations.push(`${outer} -> ${inner} (${kind}): ${from.path}`)
  }
  return violations.sort()
}

function boundaryViolations(units: readonly SourceUnit[]): string[] {
  const corpus = createGateCorpus(units)
  const violations: string[] = []
  for (const unit of units) {
    if (unit.path.startsWith(SCRIPT) && /\b(?:TaskMechanicsState|legacyArgs)\b/.test(unit.text))
      violations.push('script-bag:' + unit.path)
  }
  for (const edge of corpus.edges) {
    const target = edge.target
    if (
      edge.from.path.startsWith(KERNEL) &&
      ![TE + 'domain/', TE + 'application/ports/', KERNEL, PREFIX + 'platform/contracts/'].some(
        (prefix) => target.startsWith(prefix),
      ) &&
      target !== '@agent-workflow/shared' &&
      !target.startsWith('packages/shared/src/') &&
      !target.startsWith('node:')
    )
      violations.push('kernel-import:' + edge.from.path + ' -> ' + target)
    if (
      edge.from.path.startsWith(SCRIPT) &&
      /(?:^|\/)(?:composition|infrastructure)\//.test(target)
    )
      violations.push('script-import:' + edge.from.path + ' -> ' + target)
  }
  return violations.sort()
}

function permitViolations(units: readonly SourceUnit[]): string[] {
  const violations: string[] = []
  for (const unit of units) {
    const factoryNames = new Set(['createExecutionPermitRegistry'])
    for (const statement of unit.source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings))
          for (const entry of bindings.elements) {
            if ((entry.propertyName ?? entry.name).text === 'createExecutionPermitRegistry')
              factoryNames.add(entry.name.text)
          }
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ''
        if (factoryNames.has(name) && !unit.path.startsWith(PREFIX + 'bootstrap/'))
          violations.push('registry-construction:' + unit.path)
      }
      ts.forEachChild(node, visit)
    }
    visit(unit.source)
    if (unit.path === KERNEL + 'permits.ts') {
      // All maps and semaphores must be created inside the factory, not in a module initializer.
      const moduleState = (node: ts.Node) => {
        if (ts.isFunctionLike(node)) return
        if (ts.isNewExpression(node) || ts.isCallExpression(node))
          violations.push('module-permit-state:' + unit.path)
        ts.forEachChild(node, moduleState)
      }
      for (const statement of unit.source.statements)
        if (ts.isVariableStatement(statement)) moduleState(statement)
    }
  }
  return violations.sort()
}

test('live corpus: kernel imports stay inward, script owns its execution', () => {
  expect(UNITS.length).toBeGreaterThanOrEqual(2000)
  // RFC-413: + mergeRecovery.ts and wrapperIsolation.ts (pre-drive merge recovery, wrapper iso create / merge-back).
  // RFC-130 D19: + isolationTakeover.ts (a run goes on in the folder of the run whose session it goes on in).
  expect(UNITS.filter((unit) => unit.path.startsWith(KERNEL))).toHaveLength(10)
  expect(UNITS.filter((unit) => unit.path.startsWith(SCRIPT))).toHaveLength(4)
  expect(boundaryViolations(UNITS)).toEqual([])
  expect(permitViolations(UNITS)).toEqual([])
})

test('live corpus: the execution chain goes inward only', () => {
  const engine = UNITS.filter((unit) => unit.path.startsWith(TE + 'engine/'))
  expect(engine.length).toBeGreaterThanOrEqual(60)
  expect(chainViolations(UNITS)).toEqual([])
  // Not empty for want of imports: each step of the chain that is taken by an import today is seen.
  const steps = createGateCorpus(UNITS).edges.flatMap(({ from, target }) => {
    const [outer, inner] = [from.path, target].map((path) =>
      path.startsWith(TE + 'engine/') ? path.slice((TE + 'engine/').length).split('/')[0] : null,
    )
    return outer && inner && outer !== inner ? [`${outer} -> ${inner}`] : []
  })
  expect([...new Set(steps)].sort()).toEqual([
    'node -> kernel',
    'task -> scope',
    'wrapper -> kernel',
  ])
})

test('negative fixtures: a part of the chain that takes one further out, or beside it, is rejected', () => {
  const imports = (from: string, specifier: string, type = false) =>
    chainViolations([
      sourceUnit(TE + 'engine/' + from, `import ${type ? 'type ' : ''}{ X } from '${specifier}'`),
    ])
  const at = '@/modules/task-execution/engine/'
  for (const [from, to] of [
    ['kernel/a.ts', 'node/agent-single/b'],
    ['node/review/a.ts', 'wrapper/b'],
    ['node/review/a.ts', 'scope/b'],
    ['wrapper/a.ts', 'task/dag/b'],
    ['scope/a.ts', 'task/dag/b'],
    // beside it
    ['scope/a.ts', 'wrapper/b'],
    ['wrapper/a.ts', 'scope/b'],
  ] as const) {
    const [outer, inner] = [from, to].map((path) => path.split('/')[0])
    expect(imports(from, at + to)).toEqual([`${outer} -> ${inner} (value): ${TE}engine/${from}`])
    expect(imports(from, at + to, true)).toEqual([
      `${outer} -> ${inner} (type): ${TE}engine/${from}`,
    ])
  }
  expect(imports('node/review/a.ts', '../../task/dag/b')).toHaveLength(1)
  // inward, and inside its own part
  expect(imports('task/dag/a.ts', at + 'kernel/b')).toEqual([])
  expect(imports('node/review/a.ts', at + 'node/shared/b')).toEqual([])
  // what stands beside the parts
  expect(chainViolations([sourceUnit(TE + 'engine/helpers/a.ts', '')])).toEqual([
    `no part of the chain: ${TE}engine/helpers/a.ts`,
  ])
})

test('negative fixtures: every forbidden kernel target and nested script owner is rejected', () => {
  for (const target of [
    'composition/x',
    'infrastructure/x',
    'public/participants',
    'engine/node/script/x',
  ]) {
    const fixture = sourceUnit(
      KERNEL + 'nested/bad.ts',
      `import type { X } from '@/modules/task-execution/${target}'`,
    )
    expect(boundaryViolations([fixture]).some((item) => item.startsWith('kernel-import:'))).toBe(
      true,
    )
  }
  for (const target of ['@/platform/workspace/local/isolation', 'some-package']) {
    expect(
      boundaryViolations([sourceUnit(KERNEL + 'bad.ts', `export * from '${target}'`)]).length,
    ).toBe(1)
  }
  for (const target of ['composition/x', 'infrastructure/x']) {
    expect(
      boundaryViolations([
        sourceUnit(
          SCRIPT + 'nested/bad.ts',
          `import { x } from '@/modules/task-execution/${target}'`,
        ),
      ]).length,
    ).toBe(1)
  }
  for (const source of ['const state: TaskMechanicsState = x', 'legacyArgs(state, request)'])
    expect(boundaryViolations([sourceUnit(SCRIPT + 'nested/bad.ts', source)]).length).toBe(1)
})

test('negative fixtures: aliased constructors and a stray lock map remain visible', () => {
  expect(
    permitViolations([
      sourceUnit(
        TE + 'composition/bad.ts',
        `import { createExecutionPermitRegistry as make } from '../engine/kernel/permits'; const r = make()`,
      ),
    ]),
  ).toHaveLength(1)
  expect(
    permitViolations([sourceUnit(KERNEL + 'permits.ts', 'const locks = new Map()')]),
  ).toHaveLength(1)
  expect(
    permitViolations([
      sourceUnit(
        KERNEL + 'permits.ts',
        'export function createExecutionPermitRegistry() { const locks = new Map(); return locks }',
      ),
    ]),
  ).toEqual([])
  expect(
    permitViolations([
      sourceUnit(
        PREFIX + 'bootstrap/example.ts',
        'const permits = createExecutionPermitRegistry()',
      ),
    ]),
  ).toEqual([])
})

test('script effect census counts the attempt policy once and rejects broken resource forwarding', () => {
  const attemptPath = SCRIPT + 'runOneScriptAttempt.ts'
  const bindingPath = TE + 'composition/scriptNodeExecution.ts'
  const units = UNITS.filter((unit) => [attemptPath, bindingPath].includes(unit.path))
  expect(units).toHaveLength(2)
  const observed = buildTaskOwnedEffectEntries(units)
  expect(observed.unknown).toEqual([])
  expect(observed.entries).toHaveLength(1)
  expect(observed.entries[0]!.file).toBe(attemptPath)
  expect(observed.entries[0]!.symbol).toBe('runOneScriptAttempt')
  const mutated = (path: string, from: string, to: string) =>
    units.map((unit) => (unit.path === path ? sourceUnit(path, unit.text.replace(from, to)) : unit))
  expect(
    buildTaskOwnedEffectEntries(mutated(bindingPath, 'input.resources', '[]')).unknown.length,
  ).toBeGreaterThan(0)
  expect(
    buildTaskOwnedEffectEntries(mutated(bindingPath, 'description.resourceKeys', '[]')).unknown
      .length,
  ).toBeGreaterThan(0)
  expect(
    buildTaskOwnedEffectEntries(
      mutated(attemptPath, 'resources: a.isReadonly', 'missingResources: a.isReadonly'),
    ).unknown.length,
  ).toBeGreaterThan(0)
  expect(
    buildTaskOwnedEffectEntries(
      mutated(
        attemptPath,
        'ports.effect.createProcessEffectAttemptObserver',
        'ports.effect.missingObserver',
      ),
    ).entries,
  ).toEqual([])
})

test('kernel effect census counts isolation create, merge and cleanup once each and rejects a rewritten forwarder', () => {
  const bindingPath = TE + 'infrastructure/executionKernelBinding.ts'
  const paths = [
    KERNEL + 'isolation.ts',
    KERNEL + 'merge.ts',
    KERNEL + 'isolationCleanup.ts',
    bindingPath,
  ]
  const units = UNITS.filter((unit) => paths.includes(unit.path))
  expect(units).toHaveLength(4)
  const sites = (observed: ReturnType<typeof buildTaskOwnedEffectEntries>) =>
    observed.entries
      .map((entry) => `${entry.file.slice(KERNEL.length)}#${entry.symbol}#${entry.effectKind}`)
      .sort()
  const observed = buildTaskOwnedEffectEntries(units)
  expect(observed.unknown).toEqual([])
  expect(sites(observed)).toEqual([
    'isolation.ts#createIsoUnderLock#isolation-create',
    'isolationCleanup.ts#discardNodeIso#workspace-cleanup',
    'merge.ts#mergeBackAndSettle#isolation-merge',
  ])
  const mutated = (path: string, from: string, to: string) =>
    units.map((unit) => {
      if (unit.path !== path) return unit
      expect(unit.text).toContain(from)
      return sourceUnit(path, unit.text.replace(from, to))
    })
  // The forwarder may not set an act-site field, drop the caller's policy or add one of its own.
  for (const broken of [
    mutated(
      bindingPath,
      '{ ...request, persistence: input.effects }',
      "{ ...request, kind: 'isolation-other', persistence: input.effects }",
    ),
    mutated(
      bindingPath,
      '{ ...request, persistence: input.effects }',
      '{ ...other, persistence: input.effects }',
    ),
    mutated(
      bindingPath,
      'persistence: context.persistence.effects,',
      'persistence: context.persistence.effects, resourceKeys: [],',
    ),
  ]) {
    expect(buildTaskOwnedEffectEntries(broken).unknown.length).toBeGreaterThan(0)
  }
  expect(
    buildTaskOwnedEffectEntries(mutated(KERNEL + 'merge.ts', 'resourceKeys: [', 'missingKeys: ['))
      .unknown.length,
  ).toBeGreaterThan(0)
  expect(
    sites(
      buildTaskOwnedEffectEntries(
        mutated(
          KERNEL + 'isolation.ts',
          'args.binding.createLocalEffectAttemptObserver',
          'args.binding.missingObserver',
        ),
      ),
    ),
  ).not.toContain('isolation.ts#createIsoUnderLock#isolation-create')
})
