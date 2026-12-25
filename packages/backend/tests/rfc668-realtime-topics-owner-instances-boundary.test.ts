// RFC-668 — realtime topics are owner-declared instances the composition root builds (RFC-294 S18 step 1).
//
// Why this guard exists: `platform/websocket/broadcaster.ts` declared every business channel key, the business audience /
// context types and a module-level broadcaster per channel, so every application in a process shared one fan-out per
// channel and a new channel had to edit platform. RFC-668 moves eleven channels (all but task and tasks-list, which are
// S18 step 2's) to topics their owners declare and the composition root builds once per daemon application. Locks:
// ① platform/websocket declares none of the eleven keys, their context types or instances; the only module-level
//    instances left there were the two step-2 singletons (ratchet; RFC-669 and RFC-671 removed both), and registry.ts
//    reads no business type;
// ② each topic is constructed exactly once, by its owner's factory, with the HEAD key; every factory is called only by
//    `bootstrap/realtimeTopics.ts`; `createRealtimeTopics()` runs once, in `bootstrap/daemonApplication.ts`, and that one
//    const reaches the channel table (`topics:`), every publisher wiring (`realtimeTopics.<name>`) and the application
//    handle; the session relays run observation from `application.realtimeTopics.observation`;
// ③ frames: through a real topic set and the real channel table, the owners' real publishers deliver the frames HEAD
//    9a5c59bb delivered byte for byte (golden), synchronously where no frame gate applies — repo-import through the real
//    cached-repository batch import (ids and times normalized); two sets never cross; the composed application's own
//    publishers reach the topics the application hands out (memory catalog, scheduled tasks, and presence through the
//    root's projection of a real session lease);
// ④ negative controls: forged vocabulary, a second construction and a mis-wired publisher are reported.
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits } from './architecture/census'
import type { ServerWebSocket } from 'bun'
import type { DirectRequestAuthority } from '@/modules/identity-access/public/participants'
import { createRealtimeTopics } from '@/bootstrap/realtimeTopics'
import { relayObservationFrames } from '@/modules/run-observability/composition/runObservation'
import { buildRealtimeWebSocketChannels } from '@/modules/runtime-management/composition'
import { workflowBroadcastEvents } from '@/modules/resource-catalog/composition/workflowOperations'
import { createWorkgroupEvents } from '@/modules/resource-catalog/composition/workgroupOperations'
import { createIntentSessionWsPublisher } from '@/modules/intent/infrastructure/intentSessionWsProjector'
import { composeScheduledTaskRuntime } from '@/modules/integration/composition/scheduledTasks'
import { DrizzleMemoryDistillWorkStore } from '@/modules/memory/infrastructure/memoryDistillWorkStore'
import { createLocalMcpDiagnosticsEffects } from '@/modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects'
import { composeCachedRepositoryOperations } from '@/modules/source-control/infrastructure/cachedRepositoryOperations'
import { createRepositoryBatchImports } from '@/modules/source-control/infrastructure/local/repositoryBatchImport'
import { createWebSocketConnections } from '@/platform/websocket/connections'
import { erasedSpecOf, gatedSubscribe, type WsConnectionData } from '@/platform/websocket/registry'
import type {
  RealtimeChannelKind,
  RealtimeChannelParams,
} from './helpers/realtimeWebSocketChannels'
import { buildActor, type Actor } from './helpers/auth/actor'
import {
  STUB_PRESENCE,
  stubIdentityAccessWs,
  TEST_DIRECT_AUTHORITY,
} from './helpers/identityAccessWs'
import {
  STUB_REALTIME_CHANNELS,
  STUB_REALTIME_RUNTIME,
  stubRealtimeCredential,
} from './helpers/realtimeRuntime'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { captureTopic } from './helpers/realtimeTopics'
import { eventually } from './helpers/eventually'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { createUser } from './helpers/userFixture'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

/** The eleven channels this step moved, with the key HEAD used for each (the pre-registry strings). */
const KEYS = {
  authority: 'authority',
  workflows: 'workflows',
  workgroups: 'workgroups',
  memories: 'memories',
  memoryDistillJobs: 'memory-distill-jobs',
  scheduledTasks: 'scheduled-tasks',
  intentSessions: 'intent-sessions',
  mcpRuntimeTests: 'mcp-runtime-tests',
  presence: 'presence',
  observation: 'observation',
  // RFC-671: the tasks-list channel (its construction is checked like the others').
  tasksList: 'tasks-list',
} as const
const REPO_IMPORT_PREFIX = 'repo-import:'

/** The names platform/websocket declared at HEAD for these eleven channels — none may come back. */
const RETIRED_PLATFORM_NAMES = [
  'AUTHORITY_CHANNEL',
  'WORKFLOWS_CHANNEL',
  'WORKGROUPS_CHANNEL',
  'REPO_IMPORT_CHANNEL',
  'MEMORY_CHANNEL',
  'MEMORY_DISTILL_JOB_CHANNEL',
  'SCHEDULED_TASK_CHANNEL',
  'INTENT_SESSIONS_CHANNEL',
  'MCP_RUNTIME_TESTS_CHANNEL',
  'PRESENCE_CHANNEL',
  'OBSERVATION_CHANNEL',
  'authorityBroadcaster',
  'workflowsBroadcaster',
  'workgroupsBroadcaster',
  'repoImportsBroadcaster',
  'memoryBroadcaster',
  'memoryDistillJobBroadcaster',
  'scheduledTaskBroadcaster',
  'intentSessionsBroadcaster',
  'mcpRuntimeTestsBroadcaster',
  'presenceBroadcaster',
  'observationBroadcaster',
  'WorkflowDeletedAudienceContext',
  'WorkflowsBroadcastContext',
  'WorkgroupDeletedAudienceContext',
  'WorkgroupsBroadcastContext',
  'McpRuntimeTestBroadcastContext',
  'ObservationJobWatchersContext',
  'ObservationBroadcastContext',
  'ChannelBroadcastContextByKind',
]
/**
 * The module-level instances platform may hold — a ratchet: RFC-669 moved the task channel out and RFC-671 the tasks-list
 * one, so none is left (rfc671's guard locks the whole S18 exit gate).
 */
const STEP_TWO_SINGLETONS: readonly string[] = []

/** owner factory → the one owner file that defines it. */
const FACTORIES: Readonly<Record<string, string>> = {
  createAuthorityRealtimeTopic: 'modules/runtime-management/infrastructure/realtimeTopics.ts',
  createPresenceRealtimeTopic: 'modules/runtime-management/infrastructure/realtimeTopics.ts',
  createObservationRealtimeTopic: 'modules/runtime-management/infrastructure/realtimeTopics.ts',
  createWorkflowsRealtimeTopic: 'modules/resource-catalog/infrastructure/realtimeTopics.ts',
  createWorkgroupsRealtimeTopic: 'modules/resource-catalog/infrastructure/realtimeTopics.ts',
  createMcpRuntimeTestsRealtimeTopic: 'modules/resource-catalog/infrastructure/realtimeTopics.ts',
  createMemoriesRealtimeTopic: 'modules/memory/infrastructure/realtimeTopics.ts',
  createMemoryDistillJobsRealtimeTopic: 'modules/memory/infrastructure/realtimeTopics.ts',
  createScheduledTasksRealtimeTopic: 'modules/integration/infrastructure/realtimeTopics.ts',
  createIntentSessionsRealtimeTopic: 'modules/intent/infrastructure/intentSessionWsProjector.ts',
  createRepoImportRealtimeTopic: 'modules/source-control/infrastructure/realtimeTopics.ts',
  // RFC-669 (S18 step 2, part one): the task channel joins the same shape; its own locks are rfc669's guard.
  createTaskRealtimeTopic: 'modules/task-execution/infrastructure/realtimeTopics.ts',
  // RFC-671 (part two): the tasks-list channel, the same owner file; its own locks are rfc671's guard.
  createTasksListRealtimeTopic: 'modules/task-execution/infrastructure/realtimeTopics.ts',
}
const ROOT = 'bootstrap/daemonApplication.ts'
const TOPICS_ROOT = 'bootstrap/realtimeTopics.ts'
const SESSION = 'bootstrap/daemonSession.ts'
/** Every `realtimeTopics.<name>` the application root hands a publisher (authority has none: it rides `topics:` only). */
const WIRED = [
  'intentSessions',
  'mcpRuntimeTests',
  'memories',
  'memoryDistillJobs',
  'presence',
  'repoImport',
  'scheduledTasks',
  // RFC-669: the task-execution module bundle and the HTTP composition.
  'task',
  // RFC-671: the task-execution and digital-employee bundles, the boot step's delete recovery, the membership port.
  'tasksList',
  'workflows',
  'workgroups',
]

interface Unit {
  readonly path: string
  readonly source: ts.SourceFile
}
const unit = (path: string, text: string): Unit => ({
  path,
  source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true),
})
const visitAll = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node)
  ts.forEachChild(node, (child) => visitAll(child, visit))
}
/** A type, or a member name (the per-kind maps in registry.ts name the kinds; step 2 makes them generic). */
const inTypePosition = (node: ts.Node): boolean => {
  const parent = node.parent
  if (
    parent !== undefined &&
    (ts.isPropertySignature(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === node
  )
    return true
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if (ts.isTypeNode(at)) return true
    if (ts.isStatement(at) || ts.isExpression(at)) return false
  }
  return false
}

/** ①: what a platform/websocket file must not declare. */
export function platformVocabularyFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const instances: string[] = []
  const keys = new Set<string>(Object.values(KEYS))
  for (const { path, source } of units) {
    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        path.endsWith('/registry.ts') &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === './broadcaster'
      )
        findings.push(`${path}: registry reads ./broadcaster`)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.initializer !== undefined &&
            ts.isNewExpression(declaration.initializer)
          )
            instances.push(declaration.name.text)
    }
    visitAll(source, (node) => {
      const declared =
        (ts.isVariableDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isClassDeclaration(node)) &&
        node.name !== undefined &&
        ts.isIdentifier(node.name)
          ? node.name.text
          : ts.isExportSpecifier(node)
            ? node.name.text
            : null
      if (declared !== null && RETIRED_PLATFORM_NAMES.includes(declared))
        findings.push(`${path}: declares ${declared}`)
      if (ts.isStringLiteral(node) && !inTypePosition(node) && keys.has(node.text))
        findings.push(`${path}: key '${node.text}'`)
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text.startsWith(REPO_IMPORT_PREFIX)
      )
        findings.push(`${path}: key '${node.text}'`)
      if (ts.isTemplateExpression(node) && node.head.text.startsWith(REPO_IMPORT_PREFIX))
        findings.push(`${path}: key template '${node.head.text}…'`)
    })
  }
  const extra = instances.filter((name) => !STEP_TWO_SINGLETONS.includes(name))
  if (extra.length > 0) findings.push(`module-level instances: ${extra.sort().join(', ')}`)
  return findings.sort()
}

const calleeName = (call: ts.CallExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null

interface Rfc668UnitWiringFacts {
  readonly rootCalls: number
  readonly factoryCalls: readonly string[]
  readonly constructions: readonly string[]
}

const rfc668WiringFactsCache = new WeakMap<ts.SourceFile, Rfc668UnitWiringFacts>()

function extractRfc668UnitWiringFacts(source: ts.SourceFile): Rfc668UnitWiringFacts {
  const cached = rfc668WiringFactsCache.get(source)
  if (cached !== undefined) return cached
  let rootCalls = 0
  const factoryCalls: string[] = []
  const constructions: string[] = []
  const text = source.text
  if (
    text.includes('createRealtimeTopics') ||
    text.includes('RealtimeTopic') ||
    text.includes('\\u')
  ) {
    visitAll(source, (node) => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name === 'createRealtimeTopics') rootCalls += 1
        if (name !== null && name in FACTORIES) factoryCalls.push(name)
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'RealtimeTopic' || node.expression.text === 'RealtimeTopicFamily')
      ) {
        const argument = node.arguments?.[0]
        const key =
          argument === undefined
            ? '?'
            : ts.isStringLiteral(argument)
              ? argument.text
              : ts.isArrowFunction(argument) && ts.isTemplateExpression(argument.body)
                ? `${argument.body.head.text}*`
                : '?'
        constructions.push(`${node.expression.text}(${key})`)
      }
    })
  }
  const facts: Rfc668UnitWiringFacts = { rootCalls, factoryCalls, constructions }
  rfc668WiringFactsCache.set(source, facts)
  return facts
}

/** ②: construction and wiring over the production source units (paths relative to src/). */
export function wiringFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const factoryCalls = new Map<string, string[]>()
  const roots: string[] = []
  const constructions: string[] = []
  const byPath = new Map<string, Unit>()
  for (const unitEntry of units) {
    const { path, source } = unitEntry
    byPath.set(path, unitEntry)
    const facts = extractRfc668UnitWiringFacts(source)
    for (let i = 0; i < facts.rootCalls; i += 1) roots.push(path)
    for (const name of facts.factoryCalls) {
      const list = factoryCalls.get(name)
      if (list) list.push(path)
      else factoryCalls.set(name, [path])
    }
    for (const item of facts.constructions) constructions.push(`${path}:${item}`)
  }
  if (roots.join() !== ROOT) findings.push(`createRealtimeTopics() called in: ${roots.join(', ')}`)
  for (const name of Object.keys(FACTORIES)) {
    const at = factoryCalls.get(name) ?? []
    if (at.join() !== TOPICS_ROOT) findings.push(`${name}() called in: ${at.join(', ') || '-'}`)
  }
  const expected = [
    ...Object.entries(FACTORIES).map(([name, file]) => {
      const key = name
        .replace(/^create|RealtimeTopic$/g, '')
        .replace(/^./, (first) => first.toLowerCase())
      return key === 'repoImport'
        ? `${file}:RealtimeTopicFamily(${REPO_IMPORT_PREFIX}*)`
        : key === 'task'
          ? `${file}:RealtimeTopicFamily(task:*)`
          : `${file}:RealtimeTopic(${KEYS[key as keyof typeof KEYS]})`
    }),
  ].sort()
  if (JSON.stringify([...constructions].sort()) !== JSON.stringify(expected))
    findings.push(`constructions: ${[...constructions].sort().join(' | ')}`)

  const root = byPath.get(ROOT)
  if (root === undefined) findings.push(`missing ${ROOT}`)
  else {
    const wired = new Set<string>()
    let tableGetsTopics = false
    let handleCarriesTopics = false
    let boundToRoot = false
    visitAll(root.source, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'realtimeTopics' &&
        node.initializer !== undefined &&
        ts.isCallExpression(node.initializer) &&
        calleeName(node.initializer) === 'createRealtimeTopics'
      )
        boundToRoot = true
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'realtimeTopics'
      )
        wired.add(node.name.text)
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(root.source) === 'topics' &&
        ts.isIdentifier(node.initializer) &&
        node.initializer.text === 'realtimeTopics'
      ) {
        for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
          if (ts.isCallExpression(at) && calleeName(at) === 'buildRealtimeWebSocketChannels') {
            tableGetsTopics = true
            break
          }
      }
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'realtimeTopics')
        handleCarriesTopics = true
    })
    if (!boundToRoot) findings.push('realtimeTopics is not the createRealtimeTopics() result')
    if (!tableGetsTopics) findings.push('channel table does not get topics: realtimeTopics')
    if (!handleCarriesTopics) findings.push('application handle does not carry realtimeTopics')
    if (JSON.stringify([...wired].sort()) !== JSON.stringify(WIRED))
      findings.push(`publisher wiring: ${[...wired].sort().join(', ')}`)
  }
  const session = byPath.get(SESSION)
  const relays: string[] = []
  if (session !== undefined)
    visitAll(session.source, (node) => {
      if (ts.isCallExpression(node) && calleeName(node) === 'relayObservationFrames')
        relays.push(node.arguments[1]?.getText(session.source) ?? '-')
    })
  if (relays.join() !== 'application.realtimeTopics.observation')
    findings.push(`observation relay: ${relays.join(', ') || '-'}`)
  return findings.sort()
}

const sourceUnits = (): Unit[] =>
  backendUnits(REPO_ROOT).map((u) => ({
    path: u.path.replace(/^packages\/backend\/src\//, ''),
    source: u.source,
  }))
const platformUnits = (): Unit[] =>
  sourceUnits().filter((u) => u.path.startsWith('platform/websocket/'))

describe('RFC-668 ① platform/websocket keeps only the mechanism', () => {
  test('no key, context type or instance of the eleven channels; no module-level instance at all (RFC-671)', () => {
    const units = platformUnits()
    // Corpus witness: an empty walk would make the findings vacuously empty.
    expect(units.map((u) => u.path).sort()).toEqual(
      ['broadcaster', 'connections', 'ports', 'registry', 'revalidation', 'server'].map(
        (name) => `platform/websocket/${name}.ts`,
      ),
    )
    expect(platformVocabularyFindings(units)).toEqual([])
  })
})

describe('RFC-668 ② one construction per application, the same instance everywhere', () => {
  test('owner factories build every topic once, bootstrap calls them once, the root hands the same set out', () => {
    const units = sourceUnits()
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(wiringFindings(units)).toEqual([])
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// ③ frames
// ---------------------------------------------------------------------------------------------------------------------

/** What HEAD 9a5c59bb delivered for the same inputs (recorded through the module singletons; byte for byte). */
const GOLDEN: readonly (readonly [RealtimeChannelKind, string])[] = [
  ['workflows', '{"type":"workflow.created","workflowId":"wf-1","name":"wf-name","version":3}'],
  [
    'workflows',
    '{"type":"workflow.updated","workflowId":"wf-1","clientMutationId":"cm-1","version":4,"snapshotHash":"h-1","updatedAt":99}',
  ],
  [
    'workflows',
    '{"type":"workflow.deleted","workflowId":"wf-1","clientMutationId":"cm-2","deletedVersion":4}',
  ],
  ['workgroups', '{"type":"workgroup.created","workgroupId":"wg-1","name":"wg-name","version":2}'],
  [
    'workgroups',
    '{"type":"workgroup.updated","workgroupId":"wg-1","clientMutationId":"cm-3","version":3,"snapshotHash":"h-2","updatedAt":77}',
  ],
  [
    'workgroups',
    '{"type":"workgroup.deleted","workgroupId":"wg-1","clientMutationId":"cm-4","deletedVersion":3}',
  ],
  ['intent-sessions', '{"type":"intent.session.updated","sessionId":"s1","ownerUserId":"u1"}'],
  ['scheduled-tasks', '{"type":"scheduled.updated","id":"sched-1","ownerUserId":"owner-1"}'],
  ['memories', '{"type":"memory.deleted","memoryId":"m-1"}'],
  ['memory-distill-jobs', '{"type":"distill.queued","jobId":"j-1","debounceKey":"k-1"}'],
  [
    'mcp-runtime-tests',
    '{"type":"mcp-runtime-test.updated","sessionId":"sess-1","sessionVersion":5,"inFlightTurnId":"t-9","turnStatus":"running","eventCursor":12,"captureState":"live"}',
  ],
  ['observation', '{"type":"observation.changed","changed":[{"scope":"all","version":3}],"at":10}'],
  [
    'observation',
    '{"type":"observation.job","id":"job-1","state":"running","done":1,"total":4,"step":null}',
  ],
]

/**
 * What HEAD 9a5c59bb's batch import delivered for the steps of the repo-import case (recorded through the module
 * singleton; batch / row ids and ISO times normalized). The first row's `cloning` frame goes out before the case can
 * subscribe (the batch id is minted inside the call), so the list starts at its `done`.
 */
const REPO_IMPORT_GOLDEN: readonly string[] = [
  '{"type":"row.update","row":{"rowId":"<row-a>","inputUrl":"https://example.com/a/b.git","inputUrlRedacted":"https://example.com/a/b.git","status":"done","cold":true,"fetchOk":null,"verifiedOnly":true,"cachedRepoId":"cr-1","errorCode":null,"message":"remote verified; registered","queuedAt":"<ts>","startedAt":"<ts>","finishedAt":"<ts>"}}',
  '{"type":"batch.completed","batchId":"<batch>","completedAt":"<ts>"}',
  '{"type":"row.update","row":{"rowId":"<row-b>","inputUrl":"still bad","inputUrlRedacted":"still bad","status":"failed","cold":null,"fetchOk":null,"cachedRepoId":null,"errorCode":"repo-url-invalid","message":"unsupported or malformed Git URL","queuedAt":"<ts>","startedAt":null,"finishedAt":"<ts>"}}',
  '{"type":"row.update","row":{"rowId":"<row-b>","inputUrl":"https://example.com/c/d.git","inputUrlRedacted":"https://example.com/c/d.git","status":"queued","cold":null,"fetchOk":null,"cachedRepoId":null,"errorCode":null,"message":null,"queuedAt":"<ts>","startedAt":null,"finishedAt":null}}',
  '{"type":"row.update","row":{"rowId":"<row-b>","inputUrl":"https://example.com/c/d.git","inputUrlRedacted":"https://example.com/c/d.git","status":"cloning","cold":null,"fetchOk":null,"cachedRepoId":null,"errorCode":null,"message":null,"queuedAt":"<ts>","startedAt":"<ts>","finishedAt":null}}',
  '{"type":"row.update","row":{"rowId":"<row-b>","inputUrl":"https://example.com/c/d.git","inputUrlRedacted":"https://example.com/c/d.git","status":"done","cold":true,"fetchOk":null,"verifiedOnly":true,"cachedRepoId":"cr-1","errorCode":null,"message":"remote verified; registered","queuedAt":"<ts>","startedAt":"<ts>","finishedAt":"<ts>"}}',
  '{"type":"batch.completed","batchId":"<batch>","completedAt":"<ts>"}',
]

type Data = WsConnectionData<Actor, DirectRequestAuthority>
function fakeSocket(actor: Actor): { ws: ServerWebSocket<Data>; raw: string[] } {
  const raw: string[] = []
  const data: Data = {
    lifecycle: createWebSocketConnections(),
    channel: { kind: 'tasks-list' },
    spec: undefined as unknown as Data['spec'],
    actor,
    authority: TEST_DIRECT_AUTHORITY,
    accountFence: stubIdentityAccessWs(actor.authorityRevision ?? 0).accountFence,
    credentials: STUB_REALTIME_RUNTIME.credentials,
    credential: stubRealtimeCredential({ kind: 'daemon' }),
    closing: false,
    revalidating: false,
    upgradeEpoch: 0,
    unsubscribe: () => {},
    visibilityCache: new Map(),
  }
  const ws = {
    data,
    send(payload: string) {
      raw.push(payload)
      return payload.length
    },
  } as unknown as ServerWebSocket<Data>
  return { ws, raw }
}

const admin = (id: string) =>
  buildActor({
    user: { id, username: id, displayName: id, role: 'admin', status: 'active' },
    source: 'session',
  })
// sleep-ok: lets the async frame gates (scheduled, intent, MCP, observation) settle; no database write is awaited.
const flush = () => new Promise((r) => setTimeout(r, 10))

describe('RFC-668 ③ frames through the real topics and table are HEAD-identical', () => {
  test('the owners’ publishers deliver the golden frames on their channels', async () => {
    const topics = createRealtimeTopics()
    const table = buildRealtimeWebSocketChannels({
      channels: STUB_REALTIME_CHANNELS,
      presence: STUB_PRESENCE,
      topics,
    })
    const received: (readonly [RealtimeChannelKind, string])[] = []
    const kinds: readonly [RealtimeChannelKind, RealtimeChannelParams, string][] = [
      ['workflows', { kind: 'workflows' }, 'u-mcp'],
      ['workgroups', { kind: 'workgroups' }, 'u-mcp'],
      ['intent-sessions', { kind: 'intent-sessions' }, 'u1'],
      ['scheduled-tasks', { kind: 'scheduled-tasks' }, 'owner-1'],
      ['memories', { kind: 'memories' }, 'u-mcp'],
      ['memory-distill-jobs', { kind: 'memory-distill-jobs' }, 'u-mcp'],
      ['mcp-runtime-tests', { kind: 'mcp-runtime-tests' }, 'u-mcp'],
      ['observation', { kind: 'observation' }, 'u-1'],
    ]
    const sockets = kinds.map(([kind, params, userId]) => {
      const socket = fakeSocket(admin(userId))
      gatedSubscribe(socket.ws, erasedSpecOf(table, kind), params)
      socket.raw.length = 0 // drop the hello frame
      return [kind, socket] as const
    })

    const workflows = workflowBroadcastEvents(topics.workflows)
    workflows.created({ id: 'wf-1', name: 'wf-name', version: 3 } as never)
    workflows.updated({
      clientMutationId: 'cm-1',
      revision: { workflowId: 'wf-1', version: 4, snapshotHash: 'h-1', updatedAt: 99 },
    } as never)
    workflows.deleted('wf-1', 4, { clientMutationId: 'cm-2' } as never, {
      visibility: 'public',
      ownerUserId: null,
      grantedUserIds: new Set<string>(),
    })
    const workgroups = createWorkgroupEvents(topics.workgroups)
    workgroups.created({ id: 'wg-1', name: 'wg-name', version: 2 } as never)
    workgroups.updated({
      clientMutationId: 'cm-3',
      revision: { workgroupId: 'wg-1', version: 3, snapshotHash: 'h-2', updatedAt: 77 },
    } as never)
    workgroups.deleted({
      receipt: { id: 'wg-1', clientMutationId: 'cm-4', deletedVersion: 3 },
      audience: {
        kind: 'workgroup.deleted-audience',
        workgroupId: 'wg-1',
        visibility: 'public',
        ownerUserId: null,
        grantedUserIds: new Set<string>(),
      },
    } as never)
    createIntentSessionWsPublisher(topics.intentSessions).publish({
      type: 'intent.session.updated',
      sessionId: 's1',
      ownerUserId: 'u1',
    })
    composeScheduledTaskRuntime({
      persistence: {} as never,
      integrationTriggerResources: {} as never,
      validation: {} as never,
      resourceAclChanged: () => {},
      realtime: topics.scheduledTasks,
    }).operations.notifications.notify({
      type: 'scheduled.updated',
      id: 'sched-1',
      ownerUserId: 'owner-1',
    })
    const store = new DrizzleMemoryDistillWorkStore(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { memories: topics.memories, distillJobs: topics.memoryDistillJobs },
      () => ({}) as never,
    )
    store.events.memory({ type: 'memory.deleted', memoryId: 'm-1' })
    store.events.distillJob({ type: 'distill.queued', jobId: 'j-1', debounceKey: 'k-1' })
    createLocalMcpDiagnosticsEffects(
      { updates: topics.mcpRuntimeTests } as never,
      {} as never,
    ).broadcast('sess-1', {
      ownerUserId: 'u-mcp',
      sessionVersion: 5,
      inFlightTurnId: 't-9',
      turnStatus: 'running',
      eventCursor: 12,
      captureState: 'live',
    } as never)
    let relay: ((frame: unknown, audience: unknown) => void) | null = null
    relayObservationFrames(
      {
        subscribe: (listener: (frame: unknown, audience: unknown) => void) => {
          relay = listener
          return () => {}
        },
      } as never,
      topics.observation,
    )
    relay!({ type: 'observation.changed', changed: [{ scope: 'all', version: 3 }], at: 10 }, {})
    relay!(
      { type: 'observation.job', id: 'job-1', state: 'running', done: 1, total: 4, step: null },
      { jobWatchers: ['u-1'] },
    )

    // Gate-free channels (and the permission short-circuit) delivered inside publish: no await happened yet.
    const synchronous = sockets
      .filter(([kind]) =>
        ['workflows', 'workgroups', 'memories', 'memory-distill-jobs'].includes(kind),
      )
      .map(([kind, socket]) => [kind, socket.raw.length] as const)
    expect(synchronous.every(([, count]) => count > 0)).toBe(true)

    await flush()
    for (const [kind, socket] of sockets)
      for (const frame of socket.raw) received.push([kind, frame])
    const order = (rows: readonly (readonly [RealtimeChannelKind, string])[]) =>
      [...rows].sort((a, b) => a[0].localeCompare(b[0]))
    expect(order(received)).toEqual(order(GOLDEN))
  })

  test('repo-import: the cached-repository operations publish a batch on the topic the table subscribes', async () => {
    const topics = createRealtimeTopics()
    const table = buildRealtimeWebSocketChannels({
      channels: STUB_REALTIME_CHANNELS,
      presence: STUB_PRESENCE,
      topics,
    })
    // The remote registration holds the first clone until the case has subscribed: a batch's id is minted inside the
    // call, so no subscriber can be there for its first frames.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let registrations = 0
    const operations = composeCachedRepositoryOperations({
      work: openApplicationWork(),
      store: {} as never,
      mirrors: {
        registration: {
          kind: 'remote',
          async register() {
            registrations += 1
            await held
            return { cachedRepoId: 'cr-1', created: true }
          },
          refresh: () => Promise.reject(new Error('unused')),
        },
      } as never,
      configuration: { read: () => ({}) },
      batchImports: createRepositoryBatchImports(),
      realtime: topics.repoImport,
    })
    const started = await operations.startBatchImport(
      { urls: ['https://example.com/a/b.git', 'not a url'] },
      { userId: 'u-mcp' },
    )
    await eventually(
      () => Promise.resolve(registrations),
      (count) => count === 1,
      { what: 'the first clone' },
    )
    const socket = fakeSocket(admin('u-mcp'))
    gatedSubscribe(socket.ws, erasedSpecOf(table, 'repo-import'), {
      kind: 'repo-import',
      batchId: started.batchId,
    })
    socket.raw.length = 0 // drop the hello frame
    const completed = () =>
      eventually(
        () => Promise.resolve(operations.batchSnapshot(started.batchId)?.state),
        (state) => state === 'completed',
        { what: 'the batch to complete' },
      )
    release() // start path: the held clone finishes on the subscribed topic
    await completed()
    const [cloned, invalid] = started.rows
    // Retry path: an invalid override fails inside the call, so its frame is delivered before the call returns.
    operations.retryBatchRow(started.batchId, invalid!.rowId, { url: 'still bad' })
    expect(socket.raw).toHaveLength(3)
    operations.retryBatchRow(started.batchId, invalid!.rowId, {
      url: 'https://example.com/c/d.git',
    })
    await completed()
    const normalized = socket.raw.map((frame) =>
      frame
        .replaceAll(started.batchId, '<batch>')
        .replaceAll(cloned!.rowId, '<row-a>')
        .replaceAll(invalid!.rowId, '<row-b>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<ts>'),
    )
    expect(normalized).toEqual([...REPO_IMPORT_GOLDEN])
  }, 30_000)

  test('two applications never cross: a frame on one set reaches only its own subscribers', () => {
    const first = createRealtimeTopics()
    const second = createRealtimeTopics()
    for (const name of Object.keys(first) as (keyof typeof first)[])
      expect(first[name] === second[name], name).toBe(false)
    const one = captureTopic(first.workflows)
    second.workflows.publish({ type: 'workflow.acl.updated', workflowId: 'w' })
    expect(one.messages).toEqual([])
    first.workflows.publish({ type: 'workflow.acl.updated', workflowId: 'w' })
    expect(one.messages).toEqual([{ type: 'workflow.acl.updated', workflowId: 'w' }])
    one.stop()
    first.workflows.publish({ type: 'workflow.acl.updated', workflowId: 'w' })
    expect(one.messages).toHaveLength(1)
  })
})

describeEachProviderHttpApplication(
  'RFC-668 ③ the composed application publishes on the topics it hands out',
  { token: 'rfc668-daemon-token', opencodeVersion: null, dbVersion: 1, tempPrefix: 'rfc668-' },
  (scope) => {
    test('memory catalog and scheduled-task notifications reach application.realtimeTopics', async () => {
      const opened = await scope.open()
      const memories = captureTopic(opened.realtimeTopics.memories)
      const scheduled = captureTopic(opened.realtimeTopics.scheduledTasks)
      try {
        const created = await opened.modules.memory.memoryCatalog.commands.createManual({
          scopeType: 'global',
          scopeId: null,
          title: 'rfc668',
          bodyMd: 'body',
        })
        opened.runtime.scheduledTasks.operations.notifications.notify({
          type: 'scheduled.updated',
          id: 'sched-668',
          ownerUserId: 'owner-668',
        })
        expect(memories.messages.map((message) => message.type)).toEqual([
          'memory.candidate.created',
        ])
        expect(JSON.stringify(memories.messages[0])).toContain(`"id":"${created.id}"`)
        expect(scheduled.messages).toEqual([
          { type: 'scheduled.updated', id: 'sched-668', ownerUserId: 'owner-668' },
        ])
      } finally {
        memories.stop()
        scheduled.stop()
      }
    })

    test('presence: session leases reach application.realtimeTopics.presence through the root projection', async () => {
      const opened = await scope.open()
      const admitted: { userId: string; authority: DirectRequestAuthority }[] = []
      for (const username of ['rfc668-presence', 'rfc668-presence-too']) {
        const user = await createUser(scope.harness.db, {
          username,
          displayName: `RFC-668 ${username}`,
          role: 'user',
          password: 'longEnoughPassword',
        })
        const identity = await admitTestDirectAuthority(opened.identityAccess.directAuthority, {
          userId: user.id,
          source: 'session',
        })
        admitted.push({ userId: user.id, authority: identity!.authority })
      }
      const presence = captureTopic(opened.realtimeTopics.presence)
      const leases = admitted.map(({ authority }) =>
        opened.identityAccess.presenceConnections.open(authority),
      )
      try {
        expect(leases).not.toContain(null)
        // The tracker batches a window (500 ms) before the application root's projection publishes it: one frame for both.
        await eventually(
          () => Promise.resolve(presence.messages.length),
          (count) => count > 0,
          { what: 'the presence frame' },
        )
        expect(presence.messages.map((message) => JSON.stringify(message))).toEqual([
          JSON.stringify({
            type: 'presence.changed',
            changes: admitted.map(({ userId }) => ({ userId, online: true })),
          }),
        ])
      } finally {
        for (const lease of leases) lease?.release()
        presence.stop()
      }
    }, 30_000)
  },
)

describe('RFC-668 ④ negative controls', () => {
  test('forged platform vocabulary and instances are reported', () => {
    const forged = unit(
      'platform/websocket/broadcaster.ts',
      [
        "export const WORKFLOWS_CHANNEL = 'workflows'",
        'export const observationBroadcaster = new TypedBroadcaster()',
        "export interface WorkflowsBroadcastContext { kind: 'x' }",
        'export const REPO = (id: string) => `repo-import:${id}`',
        'export const taskBroadcaster = new TypedBroadcaster()',
      ].join('\n'),
    )
    const registry = unit(
      'platform/websocket/registry.ts',
      "import type { X } from './broadcaster'\nexport interface P { kind: 'workflows' }\n",
    )
    expect(platformVocabularyFindings([forged, registry])).toEqual([
      'module-level instances: observationBroadcaster, taskBroadcaster',
      'platform/websocket/broadcaster.ts: declares WORKFLOWS_CHANNEL',
      'platform/websocket/broadcaster.ts: declares WorkflowsBroadcastContext',
      'platform/websocket/broadcaster.ts: declares observationBroadcaster',
      "platform/websocket/broadcaster.ts: key 'workflows'",
      "platform/websocket/broadcaster.ts: key template 'repo-import:…'",
      'platform/websocket/registry.ts: registry reads ./broadcaster',
    ])
  })

  test('a second construction, a rogue topic and a mis-wired publisher are reported', () => {
    const units = sourceUnits()
    const swap = (path: string, edit: (text: string) => string) =>
      units.map((u) => (u.path === path ? unit(path, edit(u.source.text)) : u))
    const rogue = [
      ...units,
      unit(
        'modules/memory/infrastructure/rogue.ts',
        "import { RealtimeTopic } from '@/platform/websocket/broadcaster'\nexport const t = new RealtimeTopic('memories')\n",
      ),
    ]
    expect(wiringFindings(rogue).some((f) => f.startsWith('constructions:'))).toBe(true)
    const twice = swap(TOPICS_ROOT, (text) =>
      text.replace(
        'memories: createMemoriesRealtimeTopic(),',
        'memories: createMemoriesRealtimeTopic(),\n    again: createMemoriesRealtimeTopic(),',
      ),
    )
    expect(wiringFindings(twice)).toContain(
      `createMemoriesRealtimeTopic() called in: ${TOPICS_ROOT}, ${TOPICS_ROOT}`,
    )
    const freshTable = swap(ROOT, (text) =>
      text.replace('topics: realtimeTopics,', 'topics: createRealtimeTopics(),'),
    )
    expect(wiringFindings(freshTable)).toContain(
      'channel table does not get topics: realtimeTopics',
    )
    const misWired = swap(ROOT, (text) =>
      text.replace(
        'realtime: realtimeTopics.scheduledTasks,',
        'realtime: createRealtimeTopics().scheduledTasks,',
      ),
    )
    expect(wiringFindings(misWired).some((f) => f.startsWith('publisher wiring:'))).toBe(true)
    const relay = swap(SESSION, (text) =>
      text.replace('application.realtimeTopics.observation', 'createObservationRealtimeTopic()'),
    )
    expect(wiringFindings(relay).some((f) => f.startsWith('observation relay:'))).toBe(true)
  }, 60_000)
})
