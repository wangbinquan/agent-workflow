// RFC-521 / RFC-737 / RFC-739 — 装配里“没给就用别的顶上”的地方逐条登记（RFC-294 S12 第 1 项；RFC-737 design §3.3）。
//
// 少给一块零件，装配应当编译不过，不该悄悄换成别的、让行为少一块。本门覆盖全部装配文件（`wiringFiles.ts`：各模块的 `composition.ts` 与
// `composition/`，以及 `bootstrap/` 里除登记的程序文件之外的全部），把“没给也继续”的每一处与下面的登记表逐条相等：清单外的与清单里已不存在的都报红。认得的
// 写法见 `assemblyDefaults.ts` 开头。每一条带一个类别，说明为什么它不是替身；替身没有类别可登——把那块零件改成必填，由调用方点名交入。
//
// 认不出的写法：放在展开前面的缺省（`{ report, ...input }`），以及藏在被调函数里的缺省。application 与 infrastructure 里“没给就当没有”的
// 可选依赖不在范围内（RFC-737 proposal §3）。
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { defaultsOf } from './assemblyDefaults'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { isWiringFile } from './wiringFiles'

const ROOT = resolve(import.meta.dir, '../../../..')
const SOURCE = 'packages/backend/src/'
const UNITS = backendUnits(ROOT)

/** Why a default is not a stand-in for a part that somebody forgot to give. */
const CLASSES = {
  clock: 'the current time when no clock was given',
  id: 'a fresh id when none was given',
  logger: 'a logger for the composed object',
  path: 'a path of this installation, or one derived from an injected root',
  limit: 'the stated limit that holds while its setting is absent',
  empty: 'no options, or no entries, were given',
  value: 'what an absent field of a stored row, or of the request itself, means',
  memo: 'memoised construction of an object this composition owns',
  injected: 'one of two shapes the caller injected, or a call of an injected factory',
  option: 'an option decides which path runs; the absent branch is the main path',
  pure: 'a pure computation over the injected inputs',
  'process-local': 'an in-process limiter, the same in every profile',
  effect: "a caller's own further effect, for the callers that have one",
} as const
type Entry = readonly [text: string, why: keyof typeof CLASSES]

/** Every default of every assembly file (paths under `packages/backend/src/`), both sorted. */
const REGISTERED: Readonly<Record<string, readonly Entry[]>> = {
  // The test seams: what an unstarted application or a test gives in place of the daemon's own part.
  'bootstrap/daemonApplication.ts': [
    ['() => undefined', 'empty'],
    ['composeMrTerminalControl', 'option'],
    ['createWebhookDispatcher', 'option'],
    ['input.mcpDiagnostics', 'option'],
    ['selectedCore', 'option'],
    ['{}', 'empty'],
  ],
  'bootstrap/daemonHttpComposition.ts': [
    ['Object.freeze', 'empty'],
    ['taskExecutionProvider.trigger.buildScheduleLaunch', 'option'],
    ['{}', 'empty'],
  ],
  'bootstrap/daemonModules/digitalEmployee.ts': [['{}', 'empty']],
  'bootstrap/daemonModules/intent.ts': [['observation.intentHttpSystemAgentBinding', 'option']],
  'bootstrap/daemonModules/observation.ts': [
    ['input.appHome', 'path'],
    ['{}', 'empty'],
  ],
  'bootstrap/daemonModules/resourceCatalog.ts': [['0', 'value']],
  'bootstrap/daemonModules/taskExecution.ts': [
    ["'digital-employee-catalog-authority-not-admitted'", 'value'],
  ],
  // Standalone has no platform that asks for tasks to be recovered.
  'bootstrap/daemonSession.ts': [['[]', 'empty']],
  // An installation without a settings file runs with the shipped ones.
  'bootstrap/databaseCompaction.ts': [['DEFAULT_CONFIG', 'value']],
  // Standalone has no platform that sends events.
  'bootstrap/httpRoutes.ts': [['() => undefined', 'empty']],
  // Without an effects descriptor (standalone) the worker builds these families itself; a hosted one must give every one
  // (`HostedMaintenanceWorkerEffects`).
  'bootstrap/maintenanceWorkerGraph.ts': [
    ['standalone.contentStore', 'option'],
    ['standalone.intentArtifactContent', 'option'],
    ['standalone.intentScratch', 'option'],
    ['standalone.pluginGenerationGc', 'option'],
    ['standalone.resourcePackageRecovery', 'option'],
    ['standalone.taskArchive', 'option'],
    ['standalone.workspaceMaintenance', 'option'],
  ],
  'bootstrap/persistenceHead.ts': [
    [
      "() => schemaHistoryFiles(resolve(import.meta.dir, '../../db/schema-history/epoch2'))",
      'path',
    ],
  ],
  'modules/development-automation/composition.ts': [
    ['deps.appHome', 'path'],
    ['deps.appHome', 'path'],
  ],
  'modules/development-automation/composition/configOperations.ts': [['Date.now', 'clock']],
  'modules/development-automation/composition/digitalEmployeePlatformWorkItems.ts': [
    ['Date.now', 'clock'],
  ],
  'modules/development-automation/composition/digitalEmployeeWorkspace.ts': [['Date.now', 'clock']],
  'modules/digital-employee/composition.ts': [['Date.now', 'clock']],
  'modules/event-center/composition.ts': [['service.initialize', 'memo']],
  'modules/identity-access/composition.ts': [
    ['Date.now', 'clock'],
    ['ulid', 'id'],
  ],
  'modules/integration/composition/codeHostConnections.ts': [
    ['{}', 'empty'],
    ['{}', 'empty'],
  ],
  'modules/integration/composition/crewstationEvents.ts': [['[]', 'empty']],
  'modules/integration/composition/developmentAdapterConfigOperations.ts': [
    ['() => Date.now()', 'clock'],
  ],
  'modules/integration/composition/webhookIngress.ts': [
    ['composeDirectIngress', 'option'],
    ['createWebhookRateLimiters', 'process-local'],
  ],
  'modules/intent/composition/apply.ts': [['join', 'path']],
  'modules/intent/composition/applyMaintenance.ts': [['createLogger', 'logger']],
  'modules/intent/composition/maintenance.ts': [
    ['INTENT_SCRATCH_DIRNAME', 'path'],
    ['createLogger', 'logger'],
  ],
  'modules/memory/composition.ts': [['{}', 'empty']],
  'modules/resource-catalog/composition/mcpOperations.ts': [
    ['Date.now', 'clock'],
    ['ulid', 'id'],
  ],
  'modules/resource-catalog/composition/mcpProbeOperations.ts': [['Date.now', 'clock']],
  'modules/resource-catalog/composition/pluginGenerationGc.ts': [['DEFAULT_GRACE_MS', 'limit']],
  'modules/resource-catalog/composition/pluginOperations.ts': [
    ['Date.now', 'clock'],
    ['ulid', 'id'],
  ],
  'modules/resource-catalog/composition/resourceAcl.ts': [
    ['options.afterCommit?.()', 'effect'],
    ['{}', 'empty'],
    ['{}', 'empty'],
  ],
  'modules/resource-catalog/composition/resourcePackageMaintenance.ts': [
    ['createLogger', 'logger'],
    ['createLogger', 'logger'],
  ],
  'modules/resource-catalog/composition/resourcePackageOperations.ts': [['ulid', 'id']],
  'modules/resource-catalog/composition/workgroupOperations.ts': [
    ['Date.now', 'clock'],
    ['Date.now', 'clock'],
    ['Date.now', 'clock'],
    ['ulid', 'id'],
    ['ulid', 'id'],
  ],
  'modules/run-observability/composition/runObservation.ts': [
    ['Date.now', 'clock'],
    ['Date.now', 'clock'],
    ['Date.now', 'clock'],
  ],
  'modules/source-control/composition.ts': [
    ['module', 'memo'],
    ['new WeakMap', 'memo'],
    ['{}', 'empty'],
  ],
  'modules/source-control/composition/repositoryCandidate.ts': [['{}', 'empty']],
  'modules/source-control/composition/repositoryMirrors.ts': [['Date.now', 'clock']],
  'modules/system-operations/composition.ts': [
    ['Object.freeze', 'injected'],
    ['Paths.root', 'path'],
    ['Paths.root', 'path'],
    ['Paths.root', 'path'],
    ['buildPostgresqlSchemaPlan', 'pure'],
    ['join', 'path'],
    ['join', 'path'],
    ['repositoryBackupPreparationFactory', 'injected'],
    ['repositoryBackupPreparationFactory', 'injected'],
    ['sqliteRuntime.openClient', 'memo'],
  ],
  'modules/system-operations/composition/databaseMigration.ts': [
    ['Paths.databaseGenerationPointer', 'path'],
    ['Paths.databaseMigrationsDir', 'path'],
    ['Paths.db', 'path'],
  ],
  'modules/system-operations/composition/maintenanceDisk.ts': [
    ['Paths.root', 'path'],
    ['Paths.root', 'path'],
  ],
  'modules/task-execution/composition/agentNodeExecution.ts': [
    ['state.log', 'logger'],
    ['state.log', 'logger'],
    ['state.log', 'logger'],
    ['state.log', 'logger'],
  ],
  'modules/task-execution/composition/childCallNodeExecution.ts': [
    ['0', 'value'],
    ['8', 'limit'],
  ],
  'modules/task-execution/composition/commitPushBinding.ts': [['[]', 'empty']],
  'modules/task-execution/composition/digitalEmployeeExecution.ts': [['Date.now', 'clock']],
  'modules/task-execution/composition/executionWorkspaceBinding.ts': [
    ['createTaskWorkspaceSession', 'memo'],
  ],
  'modules/task-execution/composition/localTaskAgentRunFamily.ts': [
    ['binding.request.operationConfiguration', 'injected'],
  ],
  'modules/task-execution/composition/nodeExecution.ts': [['created', 'memo']],
  'modules/task-execution/composition/providerRuntime.ts': [['composedRuntime', 'option']],
  'modules/task-execution/composition/systemAgentObservations.ts': [
    ['request.feature', 'value'],
    ['ulid', 'id'],
  ],
  'modules/task-execution/composition/taskArchiveMaintenance.ts': [['command', 'option']],
  'modules/task-execution/composition/taskEngineApplication.ts': [
    ['4', 'limit'],
    ['4', 'limit'],
    ['4', 'limit'],
    ['8', 'limit'],
    ['createLogger', 'logger'],
  ],
  'modules/task-execution/composition/taskRouteOperations.ts': [['Paths.root', 'path']],
  'modules/task-execution/composition/wrapperMechanics.ts': [['256', 'limit']],
}

/** Defaults outside the register, and registered ones no longer found (each entry counts once). */
function gate(
  units: readonly SourceUnit[],
  registered: Readonly<Record<string, readonly Entry[]>> = REGISTERED,
): { unregistered: string[]; stale: string[] } {
  const unregistered: string[] = []
  const left = new Map(
    Object.entries(registered).map(([file, entries]) => [file, entries.map(([text]) => text)]),
  )
  for (const unit of units) {
    if (!isWiringFile(unit.path)) continue
    const file = unit.path.slice(SOURCE.length)
    const expected = left.get(file) ?? []
    for (const text of defaultsOf(unit.source)) {
      const index = expected.indexOf(text)
      if (index === -1) unregistered.push(`${file}: ${text}`)
      else expected.splice(index, 1)
    }
  }
  const stale = [...left].flatMap(([file, texts]) => texts.map((text) => `${file}: ${text}`))
  return { unregistered: unregistered.sort(), stale: stale.sort() }
}

test('live corpus: every default of an assembly file is registered with the reason it is no stand-in', () => {
  expect(UNITS.length).toBeGreaterThanOrEqual(2000)
  expect(UNITS.filter((unit) => isWiringFile(unit.path)).length).toBeGreaterThanOrEqual(330)
  expect(gate(UNITS)).toEqual({ unregistered: [], stale: [] })
  const files = Object.keys(REGISTERED)
  expect([...files].sort()).toEqual(files)
  for (const [file, entries] of Object.entries(REGISTERED)) {
    const keys = entries.map((entry) => entry.join('\u0000'))
    expect([file, [...keys].sort()]).toEqual([file, keys])
  }
  // Every class is in use: one nobody needs any more goes with its last entry.
  const used = new Set(
    Object.values(REGISTERED).flatMap((entries) => entries.map(([, why]) => why)),
  )
  expect([...used].sort()).toEqual((Object.keys(CLASSES) as Entry[1][]).sort())
})

const FILE = SOURCE + 'modules/probe/composition/fabricated.ts'
const found = (body: string) => defaultsOf(sourceUnit(FILE, body).source)

test('negative fixtures: a part made on the spot is found in every form a default takes', () => {
  for (const [body, text] of [
    ['export const f = (x?: object) => x ?? createLocalThing()', 'createLocalThing'],
    ['export function f(o: { x?: object }) { o.x ??= createLocalThing() }', 'createLocalThing'],
    ["export const f = (x?: object) => x || createFileThing({ root: '/' })", 'createFileThing'],
    ['export function f(o: { x?: object }) { o.x ||= createFileThing() }', 'createFileThing'],
    [
      'export const f = (x?: object) => (x === undefined ? composeLocalThing() : x)',
      'composeLocalThing',
    ],
    [
      'export const f = (x?: object) => (undefined === x ? composeLocalThing() : x)',
      'composeLocalThing',
    ],
    ['export const f = (x?: object | null) => (x == null ? localThing() : x)', 'localThing'],
    [
      "export const f = (x?: object) => (typeof x === 'undefined' ? createLocalThing() : x)",
      'createLocalThing',
    ],
    [
      "export const f = (x?: object) => (typeof x !== 'undefined' ? x : createLocalThing())",
      'createLocalThing',
    ],
    [
      "export const f = (x?: object) => (x !== undefined ? x : new FileStore('/'))",
      'new FileStore',
    ],
    ['export const f = (x?: object) => (x ? x : createLocalThing())', 'createLocalThing'],
    ['export const f = (o: any) => (!o.x ? createLocalThing() : o.x)', 'createLocalThing'],
    [
      'export function f(x?: object) { if (x === undefined) x = createLocalThing(); return x }',
      'createLocalThing',
    ],
    ['export function f(x = createLocalThing()) { return x }', 'createLocalThing'],
    [
      'export function f({ x = createLocalThing() }: { x?: object }) { return x }',
      'createLocalThing',
    ],
    [
      "export const f = (x?: object) => x ?? createFileConfiguration('/c').read()",
      'createFileConfiguration().read',
    ],
    ['export const f = async (x?: object) => x ?? (await createLocalThing())', 'createLocalThing'],
    ['export const f = (x?: object) => x ?? (createLocalThing() as object)', 'createLocalThing'],
    ['export const f = (o: { now?: () => number }) => o.now?.() ?? Date.now()', 'Date.now'],
    [
      'export function f(x?: object) { if (x === undefined) return createLocalThing(); return x }',
      'createLocalThing',
    ],
    [
      "export function f(x?: object) { if (x !== undefined) return x; const root = '/'; return createFileThing(root) }",
      'createFileThing',
    ],
    [
      'export const f = (x?: object, p?: string) => x ?? (p === undefined ? undefined : createFileThing(p))',
      'createFileThing',
    ],
    [
      "export function f(o: { x?: object }) { if (o.x === undefined) { const root = '/'; o.x = createFileThing(root) } return o.x }",
      'createFileThing',
    ],
  ] as const)
    expect(found(body), body).toEqual([text])
})

test('negative fixtures: so is one that was there already, and a call that is passed over', () => {
  for (const [body, texts] of [
    // a name, and a member of one
    ['export const f = (x?: object) => x ?? localThing', ['localThing']],
    ['export const f = (x: any) => x.kill ?? processTree.kill', ['processTree.kill']],
    // an object with methods, a function, nothing, a list without entries, a literal
    [
      'export const f = (x?: object) => x ?? { get() { return null }, all: () => [] }',
      ['{ get, all }'],
    ],
    ['export const f = (x: any) => ({ report: x.report ?? (() => {}) })', ['() => {}']],
    ['export const f = (x?: object) => x ?? {}', ['{}']],
    ['export const f = (x?: readonly string[]) => x ?? []', ['[]']],
    ['export const f = (x?: number) => x ?? 4', ['4']],
    ["export const f = (x: any) => x.mode || 'local'", ["'local'"]],
    // the default of a parameter
    ['export const f = (x?: object, fallback: object = {}) => x ?? fallback', ['fallback', '{}']],
    ["export const f = { get(id: string, code = 'gone') { return [id, code] } }", ["'gone'"]],
    // a call only made when its part is there
    ['export const f = (o: any) => o.report?.(1)', ['o.report?.()']],
    ['export const f = (o: any) => { o.events?.changed(1) }', ['o.events?.changed()']],
    [
      'export const f = async (o: any) => { await o.events?.on.changed(1) }',
      ['o.events?.on.changed()'],
    ],
  ] as const)
    expect(found(body), body).toEqual([...texts])
})

test('a part that stays absent, a question about something else, and a part that is required are none', () => {
  for (const body of [
    'export const f = (x?: object) => x ?? undefined',
    'export const f = (x: any) => ({ id: x.id ?? null })',
    'export const f = (x?: object) => (x === undefined ? undefined : createLocalThing())',
    'export const f = (x?: number) => (x === 1 ? createLocalThing() : x)',
    'export function f(x?: object) { if (x !== undefined) return x; return undefined }',
    "export function f(x?: object) { if (x === undefined) throw new Error('missing'); return x }",
    'export const f = (x: object) => createLocalThing(x)',
    // a member that is left out, and two questions in one condition
    'export const f = (x: any) => createLocalThing({ ...(x.now === undefined ? {} : { now: x.now }) })',
    'export const f = (x: any) => createLocalThing({ on: x.a === undefined || x.b === undefined })',
    // a read of what may be absent, which hands the absence on
    'export const f = (x: any) => createLocalThing(x.config?.limit)',
  ])
    expect(found(body), body).toEqual([])
})

test('the register is compared entry by entry, in every assembly file and nowhere else', () => {
  const fallback = 'export const f = (x?: object) => x ?? createLocalThing()'
  for (const inside of [
    FILE,
    SOURCE + 'modules/probe/composition.ts',
    SOURCE + 'bootstrap/daemonModules/probe.ts',
    SOURCE + 'bootstrap/probe.ts',
  ])
    expect(gate([sourceUnit(inside, fallback)], {})).toEqual({
      unregistered: [`${inside.slice(SOURCE.length)}: createLocalThing`],
      stale: [],
    })
  for (const outside of [
    SOURCE + 'modules/probe/application/x.ts',
    SOURCE + 'modules/probe/infrastructure/composition.ts',
    SOURCE + 'bootstrap/daemonStart.ts',
  ])
    expect(gate([sourceUnit(outside, fallback)], {}).unregistered, outside).toEqual([])
  // An entry counts once: a second identical default is unregistered; one that is gone, with its file or without, is stale.
  const listed = 'modules/probe/composition/listed.ts'
  const fabricated: Readonly<Record<string, readonly Entry[]>> = {
    [listed]: [['createLocalThing', 'memo']],
  }
  const twice =
    'export const f = (x?: object, y?: object) => [x ?? createLocalThing(), y ?? createLocalThing()]'
  expect(gate([sourceUnit(SOURCE + listed, twice)], fabricated)).toEqual({
    unregistered: [`${listed}: createLocalThing`],
    stale: [],
  })
  for (const units of [[sourceUnit(SOURCE + listed, 'export const f = 1')], []])
    expect(gate(units, fabricated)).toEqual({
      unregistered: [],
      stale: [`${listed}: createLocalThing`],
    })
})
