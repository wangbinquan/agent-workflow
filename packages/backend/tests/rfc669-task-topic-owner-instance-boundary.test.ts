// RFC-669 — the task channel is a topic Task Execution owns and the composition root builds (RFC-294 S18 step 2, part one).
//
// Why this guard exists: after RFC-668 the task channel (`/ws/tasks/:id`, key `task:<taskId>`) was still a module-level
// singleton in `platform/websocket/broadcaster.ts`, reached by eight publishers in three contexts — two of them in the
// Agent run families a deployment selection builds outside the application — so every application in a process shared
// one fan-out. RFC-669 moves it to the RFC-668 shape. Locks:
// ① platform/websocket declares no task key or instance (RFC-671 took the last module-level instance, tasks-list's, out);
// ② one construction per application, the same instance everywhere: Task Execution's factory builds the family once
//    (key `task:*`), only `bootstrap/realtimeTopics.ts` calls it, the root hands `realtimeTopics.task` to the
//    task-execution bundle and the HTTP composition, the session's collaboration projector takes
//    `application.realtimeTopics.task`, and every wiring below them is anchored (lifecycle projector, runtime
//    participants → node status port → drive options → eight node-execution port sites in seven files, the wrapper
//    publisher and the workgroup hooks, the drive's owners → both Agent run families, collaboration mechanics, route
//    operations, room);
// ③ frames: the real publishers through a real topic set (and the real channel table) deliver what HEAD 7993f137
//    delivered byte for byte, with the lifecycle projector's tasks-list / task interleaving, synchronously on the
//    gate-free task channel; both run families hand each run the drive's node status port (two applications driving
//    through one selection each get their own); the autonomous dismissal
//    through a real database; the composed application's own lifecycle projector and workgroup room publish on
//    `opened.realtimeTopics.task` and nowhere else;
// ④ negative controls: forged platform vocabulary, a second construction and mis-wired publishers are reported.
import { describe, expect, test } from 'bun:test'
import { createScriptDepsBuilds } from '@/modules/task-execution/composition/localTaskScriptRunFamily'
import { resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits } from './architecture/census'
import { ulid } from 'ulid'
import type { ServerWebSocket } from 'bun'
import type { TaskWsMessage } from '@agent-workflow/shared'
import type { DirectRequestAuthority } from '@/modules/identity-access/public/participants'
import { createRealtimeTopics } from '@/bootstrap/realtimeTopics'
import { buildRealtimeWebSocketChannels } from '@/modules/runtime-management/composition'
import { createTaskLifecycleWsProjector } from '@/modules/task-execution/infrastructure/taskLifecycleWsProjector'
import { createNodeStatusEvents } from '@/modules/task-execution/infrastructure/nodeStatusEvents'
import { createWrapperStatusPublisher } from '@/modules/task-execution/composition/wrapperRuntime'
import { buildNodeExecutionWorkgroupHooks } from '@/modules/task-execution/composition/nodeExecution'
import { bindTaskRunRootSelection } from '@/modules/task-execution/composition/taskRunSelection'
import { composeLocalTaskRunSelection } from '@/modules/task-execution/composition/localTaskRunSelection'
import { composeCrewStationTaskRunSelection } from '@/modules/task-execution/composition/crewstationTaskRunSelection'
import { localTaskAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import { createCollaborationWsProjector } from '@/modules/collaboration/infrastructure/collaborationCommittedEventWsProjector'
import {
  createClarifyFollowupEvents,
  createCollaborationClarifyDraftEventPublisher,
} from '@/modules/collaboration/infrastructure/collaborationClarifyDraftEventPublisher'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { mintNodeRun } from '@/modules/task-execution/infrastructure/legacyNodeRunMint'
import { createWebSocketConnections } from '@/platform/websocket/connections'
import { erasedSpecOf, gatedSubscribe, type WsConnectionData } from '@/platform/websocket/registry'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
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
import { captureTaskFrames } from './helpers/realtimeTopics'
import { describeEachProvider } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { createSession } from './helpers/auth/sessionStore'
import { taskFixture, workflowFixture } from './helpers/model'
import { withTargetMintIdentity } from './helpers/rfc395Mint'
import { insertClarifyRoundRaw } from './clarify-fixtures'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

const OWNER = 'modules/task-execution/infrastructure/realtimeTopics.ts'
const TOPICS_ROOT = 'bootstrap/realtimeTopics.ts'
const ROOT = 'bootstrap/daemonApplication.ts'
const SESSION = 'bootstrap/daemonSession.ts'
const TASK_BUNDLE = 'bootstrap/daemonModules/taskExecution.ts'
const HTTP = 'bootstrap/daemonHttpComposition.ts'
const TE = 'modules/task-execution/'
const COLLABORATION = 'modules/collaboration/'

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
const flat = (text: string) => text.replace(/\s+/g, '')
const calleeName = (call: ts.CallExpression | ts.NewExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null
const enclosingCall = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isCallExpression(at)) return calleeName(at)
  return null
}

/** ①: what a platform/websocket file must not declare. */
export function platformTaskFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const instances: string[] = []
  for (const { path, source } of units) {
    for (const statement of source.statements)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.initializer !== undefined &&
            ts.isNewExpression(declaration.initializer)
          )
            instances.push(declaration.name.text)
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
      if (declared === 'TASK_CHANNEL' || declared === 'taskBroadcaster')
        findings.push(`${path}: declares ${declared}`)
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        node.text.startsWith('task:')
      )
        findings.push(`${path}: key '${node.text}'`)
      if (ts.isTemplateExpression(node) && node.head.text.startsWith('task:'))
        findings.push(`${path}: key template '${node.head.text}…'`)
    })
  }
  if (instances.length > 0) findings.push(`module-level instances: ${instances.sort().join(', ')}`)
  return findings.sort()
}

/** One anchored wiring: `count` matches of `match` in `file` (src-relative). */
interface Anchor {
  readonly id: string
  readonly file: string
  readonly count: number
  readonly match: (node: ts.Node, source: ts.SourceFile) => boolean
}
const call =
  (callee: string, args: readonly (string | null)[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    calleeName(node) === callee &&
    args.every(
      (arg, index) =>
        arg === null ||
        (node.arguments[index] !== undefined &&
          flat(node.arguments[index]!.getText(source)) === flat(arg)),
    )
/** A call whose callee text (receiver included) and leading arguments are exactly these. */
const callOn =
  (callee: string, args: readonly string[]) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    flat(node.expression.getText(source)) === flat(callee) &&
    args.every(
      (arg, index) =>
        node.arguments[index] !== undefined &&
        flat(node.arguments[index]!.getText(source)) === flat(arg),
    )
const prop =
  (name: string, value: string, inside?: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isPropertyAssignment(node) &&
    node.name.getText(source) === name &&
    flat(node.initializer.getText(source)) === flat(value) &&
    (inside === undefined || enclosingCall(node) === inside)
const shorthand =
  (name: string, inside?: string) =>
  (node: ts.Node): boolean =>
    ts.isShorthandPropertyAssignment(node) &&
    node.name.text === name &&
    (inside === undefined || enclosingCall(node) === inside)

/**
 * A port literal typed with `satisfies <Port>`: the RFC-653 gate binds an object literal's members to the port only through
 * its contextual type, and a bare `Object.freeze({ … })` argument has none (the design gate measured both node-status
 * probes going blind without it, and HEAD's follow-up events were blind for that reason).
 */
const satisfiesPort =
  (port: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isSatisfiesExpression(node) &&
    ts.isObjectLiteralExpression(node.expression) &&
    node.type.getText(source) === port
const STATUS = 'state.opts.nodeStatus'
/** Every wiring of the task topic below the composition root (RFC-669 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'bootstrap builds it',
    file: TOPICS_ROOT,
    count: 1,
    match: prop('task', 'createTaskRealtimeTopic()'),
  },
  {
    id: 'root → task bundle',
    file: ROOT,
    count: 1,
    match: prop('realtime', 'realtimeTopics.task', 'composeDaemonTaskExecutionModules'),
  },
  {
    id: 'root → HTTP',
    file: ROOT,
    count: 1,
    match: prop('taskRealtime', 'realtimeTopics.task', 'composeProviderAppComposition'),
  },
  {
    id: 'session → collaboration projector',
    file: SESSION,
    count: 1,
    match: call('createCollaborationWsProjector', [null, 'application.realtimeTopics.task']),
  },
  {
    id: 'bundle → provider runtime',
    file: TASK_BUNDLE,
    count: 1,
    match: prop('realtime', 'input.realtime', 'composeTaskExecutionProviderRuntime'),
  },
  {
    id: 'bundle → collaboration mechanics',
    file: TASK_BUNDLE,
    count: 1,
    match: prop('realtime', 'input.realtime', 'createCollaborationRuntimeMechanics'),
  },
  {
    id: 'HTTP → collaboration routes',
    file: HTTP,
    count: 1,
    match: prop('realtime', 'input.taskRealtime', 'composeCollaborationRouteOperations'),
  },
  {
    id: 'HTTP → workgroup room',
    file: HTTP,
    count: 1,
    match: callOn('input.taskRealtime.publish', ['taskId', '{ id: -1, ...event }']),
  },
  {
    id: 'provider runtime → lifecycle projector',
    file: `${TE}composition/providerRuntime.ts`,
    count: 1,
    match: call('createDatabaseTaskLifecycleWsProjector', [
      'db',
      'dependencies.workflowName',
      'dependencies.realtime',
    ]),
  },
  {
    id: 'provider runtime → participants',
    file: `${TE}composition/providerRuntime.ts`,
    count: 1,
    match: prop('realtime', 'dependencies.realtime', 'bindProviderTaskRunParticipantsInput'),
  },
  {
    id: 'participants build the node status port',
    file: `${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
    count: 1,
    match: call('createNodeStatusEvents', ['input.realtime']),
  },
  {
    id: 'participants → drive options (topic)',
    file: `${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
    count: 1,
    match: prop('realtime', 'input.realtime'),
  },
  {
    id: 'participants → drive options (port)',
    file: `${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
    count: 1,
    match: shorthand('nodeStatus'),
  },
  {
    id: 'participants → drive owners',
    file: `${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
    count: 1,
    match: prop('nodeStatus', 'driveOptions.nodeStatus', 'bind'),
  },
  {
    id: 'agent node ports',
    file: `${TE}composition/agentNodeExecution.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'child-call node ports',
    file: `${TE}composition/childCallNodeExecution.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'code-host node ports',
    file: `${TE}composition/codeHostNodeExecution.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'cross-clarify node ports',
    file: `${TE}composition/humanGateNodeExecution.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'branch activation ports',
    file: `${TE}composition/nodeBranchActivation.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'script node ports',
    file: `${TE}composition/scriptNodeExecution.ts`,
    count: 1,
    match: prop('status', STATUS),
  },
  {
    id: 'input / output node ports',
    file: `${TE}composition/virtualIoNodeExecution.ts`,
    count: 2,
    match: prop('status', STATUS),
  },
  {
    id: 'wrapper status publisher',
    file: `${TE}composition/wrapperRuntime.ts`,
    count: 1,
    match: call('createWrapperStatusPublisher', ['state.opts.realtime']),
  },
  {
    id: 'workgroup engine hooks',
    file: `${TE}composition/nodeExecution.ts`,
    count: 1,
    match: call('publishNodeStatus', ['state.opts.realtime']),
  },
  {
    id: 'local bridge → family binding',
    file: `${TE}composition/localTaskRunSelection.ts`,
    count: 1,
    match: prop('nodeStatus', 'binding.nodeStatus'),
  },
  {
    id: 'local family binding → family',
    file: `${TE}composition/localTaskAgentRunFamily.ts`,
    count: 1,
    match: prop('nodeStatus', 'binding.nodeStatus'),
  },
  {
    id: 'local family → run purpose',
    file: `${TE}infrastructure/local/taskAgentRunFamily.ts`,
    count: 1,
    match: prop('status', 'input.nodeStatus'),
  },
  {
    id: 'hosted family → run purpose',
    file: `${TE}infrastructure/crewstation/taskAgentRunScope.ts`,
    count: 1,
    match: prop('status', 'run.binding.nodeStatus'),
  },
  {
    id: 'node status port literal is typed for the RFC-653 gate',
    file: `${TE}infrastructure/nodeStatusEvents.ts`,
    count: 1,
    match: satisfiesPort('NodeStatusEvents'),
  },
  {
    id: 'follow-up events literal is typed for the RFC-653 gate',
    file: `${COLLABORATION}infrastructure/collaborationClarifyDraftEventPublisher.ts`,
    count: 1,
    match: satisfiesPort('ClarifyFollowupEvents'),
  },
  {
    id: 'collaboration routes → draft events',
    file: `${COLLABORATION}composition/collaborationRouteOperations.ts`,
    count: 1,
    match: call('createCollaborationClarifyDraftEventPublisher', ['input.realtime']),
  },
  {
    id: 'collaboration routes → follow-up events',
    file: `${COLLABORATION}composition/collaborationRouteOperations.ts`,
    count: 1,
    match: call('createClarifyFollowupEvents', ['input.realtime']),
  },
  {
    // RFC-684: the dismissal moved to collaboration's application; its frames go through the broadcast dependency the
    // round store builds over the mechanics' topic.
    id: 'collaboration mechanics → dismissal',
    file: `${COLLABORATION}infrastructure/collaborationRuntimeMechanics.ts`,
    count: 1,
    match: prop('realtime', 'dependencies.realtime', 'createWorkgroupClarifyDependencies'),
  },
  {
    id: 'collaboration round store → dismissal broadcast',
    file: `${COLLABORATION}infrastructure/clarify/roundStore.ts`,
    count: 1,
    match: callOn('input.realtime.publish', ['taskId', 'frame']),
  },
]

/** Calls that may appear only at the anchored sites (a second one is a second instance or a stray port). */
const ONLY_AT: Readonly<Record<string, readonly string[]>> = {
  createTaskRealtimeTopic: [TOPICS_ROOT],
  createNodeStatusEvents: [`${TE}infrastructure/taskExecutionRuntimeParticipants.ts`],
  createWrapperStatusPublisher: [`${TE}composition/wrapperRuntime.ts`],
  createCollaborationWsProjector: [SESSION],
  createCollaborationClarifyDraftEventPublisher: [
    `${COLLABORATION}composition/collaborationRouteOperations.ts`,
  ],
  createClarifyFollowupEvents: [`${COLLABORATION}composition/collaborationRouteOperations.ts`],
  publishNodeStatus: [
    `${TE}composition/nodeExecution.ts`,
    `${TE}composition/wrapperRuntime.ts`,
    `${TE}infrastructure/nodeStatusEvents.ts`,
  ],
}

/** The local names a file binds to platform's `RealtimeTopicFamily` (aliases included: `import { X as Y }`). */
const familyNamesOf = (source: ts.SourceFile): ReadonlySet<string> => {
  const names = new Set(['RealtimeTopicFamily'])
  for (const statement of source.statements)
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith('/websocket/broadcaster') &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const element of statement.importClause.namedBindings.elements)
        if ((element.propertyName ?? element.name).text === 'RealtimeTopicFamily')
          names.add(element.name.text)
  return names
}
const constructsFamily = (node: ts.NewExpression, names: ReadonlySet<string>): boolean =>
  ts.isIdentifier(node.expression)
    ? names.has(node.expression.text)
    : ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'RealtimeTopicFamily'

interface Rfc669UnitWiringFacts {
  readonly taskConstructions: number
  readonly onlyAtCalls: readonly string[]
  readonly rootTaskAccesses: number
  readonly broadcastNodeStatusBindings: number
}

const rfc669WiringFactsCache = new WeakMap<ts.SourceFile, Rfc669UnitWiringFacts>()
const RFC669_ONLY_AT_KEYS = Object.keys(ONLY_AT)

function extractRfc669UnitWiringFacts(source: ts.SourceFile): Rfc669UnitWiringFacts {
  const cached = rfc669WiringFactsCache.get(source)
  if (cached !== undefined) return cached
  let taskConstructions = 0
  const onlyAtCalls: string[] = []
  let rootTaskAccesses = 0
  let broadcastNodeStatusBindings = 0
  const text = source.text
  if (
    text.includes('RealtimeTopicFamily') ||
    text.includes('realtimeTopics') ||
    text.includes('broadcastNodeStatus') ||
    text.includes('\\u') ||
    RFC669_ONLY_AT_KEYS.some((key) => text.includes(key))
  ) {
    const familyNames = familyNamesOf(source)
    visitAll(source, (node) => {
      if (ts.isNewExpression(node) && constructsFamily(node, familyNames)) {
        const argument = node.arguments?.[0]
        if (
          argument !== undefined &&
          ts.isArrowFunction(argument) &&
          ts.isTemplateExpression(argument.body) &&
          argument.body.head.text === 'task:'
        )
          taskConstructions += 1
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name !== null && name in ONLY_AT) onlyAtCalls.push(name)
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'task' &&
        node.expression.getText(source) === 'realtimeTopics'
      )
        rootTaskAccesses += 1
      // The HEAD binding form: `status: { broadcastNodeStatus }` (the module-level function) must not come back.
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'broadcastNodeStatus')
        broadcastNodeStatusBindings += 1
    })
  }
  const facts: Rfc669UnitWiringFacts = {
    taskConstructions,
    onlyAtCalls,
    rootTaskAccesses,
    broadcastNodeStatusBindings,
  }
  rfc669WiringFactsCache.set(source, facts)
  return facts
}

/** ②: construction and wiring over the production source units (paths relative to src/). */
export function wiringFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const constructions: string[] = []
  const calls = new Map<string, string[]>()
  const byPath = new Map<string, Unit>()
  let rootAccesses = 0
  for (const unitEntry of units) {
    const { path, source } = unitEntry
    byPath.set(path, unitEntry)
    const facts = extractRfc669UnitWiringFacts(source)
    for (let i = 0; i < facts.taskConstructions; i += 1) constructions.push(path)
    for (const name of facts.onlyAtCalls) {
      const list = calls.get(name)
      if (list) list.push(path)
      else calls.set(name, [path])
    }
    if (path === ROOT) rootAccesses += facts.rootTaskAccesses
    for (let i = 0; i < facts.broadcastNodeStatusBindings; i += 1) {
      findings.push(`${path}: binds a module-level broadcastNodeStatus`)
    }
  }
  if (constructions.join() !== OWNER)
    findings.push(`task topic constructed in: ${constructions.join(', ') || '-'}`)
  for (const [name, files] of Object.entries(ONLY_AT)) {
    const at = [...(calls.get(name) ?? [])].sort()
    if (at.some((file) => !files.includes(file)) || at.length === 0)
      findings.push(`${name}() called in: ${at.join(', ') || '-'}`)
  }
  const once = calls.get('createTaskRealtimeTopic') ?? []
  if (once.length !== 1) findings.push(`createTaskRealtimeTopic() called ${once.length} times`)
  if (rootAccesses !== 2) findings.push(`realtimeTopics.task read ${rootAccesses} times in ${ROOT}`)
  for (const anchor of ANCHORS) {
    const target = byPath.get(anchor.file)
    if (target === undefined) {
      findings.push(`${anchor.id}: missing ${anchor.file}`)
      continue
    }
    let count = 0
    visitAll(target.source, (node) => {
      if (anchor.match(node, target.source)) count += 1
    })
    if (count !== anchor.count) findings.push(`${anchor.id}: ${count} (want ${anchor.count})`)
  }
  return findings.sort()
}

const sourceUnits = (): Unit[] =>
  backendUnits(REPO_ROOT).map((u) => ({
    path: u.path.replace(/^packages\/backend\/src\//, ''),
    source: u.source,
  }))
const platformUnits = (): Unit[] =>
  sourceUnits().filter((u) => u.path.startsWith('platform/websocket/'))

describe('RFC-669 ① platform/websocket holds no task channel', () => {
  test('no task key or instance; no module-level instance at all (RFC-671)', () => {
    const units = platformUnits()
    // Corpus witness: an empty walk would make the findings vacuously empty.
    expect(units.map((u) => u.path).sort()).toEqual(
      ['broadcaster', 'connections', 'ports', 'registry', 'revalidation', 'server'].map(
        (name) => `platform/websocket/${name}.ts`,
      ),
    )
    expect(platformTaskFindings(units)).toEqual([])
  })
})

describe('RFC-669 ② one task topic per application, wired to every publisher', () => {
  test('Task Execution builds it once, bootstrap once, and every publisher wiring is the anchored one', () => {
    const units = sourceUnits()
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(wiringFindings(units)).toEqual([])
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// ③ frames
// ---------------------------------------------------------------------------------------------------------------------

const TASK = 't-669'
const NOW = '2026-12-08T00:00:00.000Z'
const envelope = (type: string, seq: number, payload: Record<string, unknown>) => ({
  eventId: `e-${seq}`,
  eventGroupId: `g-${seq}`,
  eventGroupOrdinal: 0,
  type,
  schemaVersion: 1,
  producer: 'task-execution',
  family: 'task-lifecycle',
  aggregate: { kind: 'task', id: TASK, seq },
  operationRef: `op-${seq}`,
  correlationRef: null,
  causationRef: null,
  occurredAt: NOW,
  payload,
})
const transition = (seq: number, payload: Record<string, unknown>) =>
  envelope('task.lifecycle-transitioned.v1', seq, {
    taskId: TASK,
    lifecycleRevision: seq,
    updatedAt: NOW,
    errorSummary: null,
    nodeChanges: [],
    workspacePruneClaim: null,
    sourceTerminationEffectRef: null,
    continuationHandoff: false,
    ...payload,
  })
const FAILED = transition(5, {
  previousStatus: 'running',
  status: 'failed',
  errorSummary: 'boom',
  nodeChanges: [
    { nodeRunId: 'nr-b', nodeId: 'n-b', status: 'canceled', cause: 'task-cancel' },
    { nodeRunId: 'nr-c', nodeId: 'n-c', status: 'failed', cause: null },
  ],
})
const LIFECYCLE_EVENTS = [
  envelope('task.created.v1', 1, {
    taskId: TASK,
    lifecycleRevision: 1,
    previousStatus: null,
    status: 'pending',
    createdAt: NOW,
    errorSummary: null,
  }),
  transition(2, { previousStatus: 'pending', status: 'running' }),
  envelope('task.node-statuses-transitioned.v1', 3, {
    taskId: TASK,
    reason: 'human-gate',
    nodeChanges: [{ nodeRunId: 'nr-a', nodeId: 'n-a', status: 'awaiting_human', cause: null }],
    updatedAt: NOW,
  }),
  transition(4, { previousStatus: 'running', status: 'interrupted', continuationHandoff: true }),
  FAILED,
]
const CREATED_TASK = {
  id: TASK,
  name: 'rfc669',
  workflowId: 'wf-669',
  workflowName: 'wf',
  status: 'pending',
  startedAt: 1,
  finishedAt: null,
  errorSummary: null,
}
const PROJECTION_FRAMES = [
  {
    id: -1,
    type: 'cross-clarify.answered',
    nodeRunId: 'nr-x',
    sessionId: 's-x',
    iteration: 2,
    directive: 'continue',
  },
  {
    id: -1,
    type: 'cross-clarify.rejected',
    nodeRunId: 'nr-x',
    sessionId: 's-x',
    questionerNodeRunId: 'nr-q',
  },
]
const GATE_OPENED = {
  eventId: 'ce-1',
  eventGroupId: 'cg-1',
  eventGroupOrdinal: 0,
  type: 'collaboration.human-gate-opened.v1',
  schemaVersion: 1,
  producer: 'collaboration',
  family: 'review',
  aggregate: { kind: 'review-round', id: 'round-1', seq: 1 },
  operationRef: 'cop-1',
  correlationRef: null,
  causationRef: null,
  occurredAt: NOW,
  payload: {
    gate: {
      taskId: TASK,
      nodeRunId: 'nr-g',
      gateKind: 'review',
      gateId: 'gate-1',
      roundId: 'round-1',
    },
    gateStatus: 'open',
    projectionFrames: [],
  },
}

/** What HEAD 7993f137 delivered for the inputs above, recorded through the module singletons (byte for byte). */
const GOLDEN_LIFECYCLE: readonly (readonly ['list' | 'task', string])[] = [
  [
    'list',
    '{"type":"task.created","task":{"id":"t-669","name":"rfc669","workflowId":"wf-669","workflowName":"wf","status":"pending","startedAt":1,"finishedAt":null,"errorSummary":null}}',
  ],
  ['list', '{"type":"task.status","taskId":"t-669","status":"running"}'],
  ['task', '{"id":-1,"type":"task.status","status":"running"}'],
  [
    'task',
    '{"id":-1,"type":"node.status","nodeRunId":"nr-a","nodeId":"n-a","status":"awaiting_human"}',
  ],
  ['list', '{"type":"task.status","taskId":"t-669","status":"interrupted"}'],
  ['task', '{"id":-1,"type":"task.status","status":"interrupted"}'],
  ['list', '{"type":"task.status","taskId":"t-669","status":"failed"}'],
  ['task', '{"id":-1,"type":"task.status","status":"failed","errorSummary":"boom"}'],
  ['task', '{"id":-1,"type":"task.done","status":"failed"}'],
  ['task', '{"id":-1,"type":"node.status","nodeRunId":"nr-b","nodeId":"n-b","status":"canceled"}'],
  ['task', '{"id":-1,"type":"node.status","nodeRunId":"nr-c","nodeId":"n-c","status":"failed"}'],
]
const GOLDEN_TASK_FRAMES: readonly string[] = [
  // collaboration committed-event projector
  '{"id":-1,"type":"cross-clarify.answered","nodeRunId":"nr-x","sessionId":"s-x","iteration":2,"directive":"continue"}',
  '{"id":-1,"type":"cross-clarify.rejected","nodeRunId":"nr-x","sessionId":"s-x","questionerNodeRunId":"nr-q"}',
  // node status port, wrapper status publisher, workgroup engine hooks
  '{"id":-1,"type":"node.status","nodeRunId":"nr-3","nodeId":"n-3","status":"running"}',
  '{"id":-1,"type":"node.status","nodeRunId":"nr-4","nodeId":"n-4","status":"done"}',
  '{"id":-1,"type":"node.status","nodeRunId":"nr-5","nodeId":"n-5","status":"awaiting_review"}',
  // clarify draft and follow-up events
  '{"id":-1,"type":"clarify.draft.updated","nodeRunId":"nr-6","roundId":"r-6","questionId":"q-6","editor":{"userId":"u-6","displayName":"U6","role":"owner"},"ts":1700000000000}',
  '{"id":-1,"type":"clarify.followup.updated","nodeRunId":"nr-7","roundId":"r-7","ts":1700000000001}',
]
const GOLDEN_DISMISSAL: readonly string[] = [
  '{"id":-1,"type":"node.status","nodeRunId":"<run>","nodeId":"__wg_clarify__","status":"canceled"}',
  '{"id":-1,"type":"wg.assignment.updated","assignmentId":"asg-669","status":"dispatched"}',
]
const GOLDEN_ROOM: readonly string[] = [
  '{"id":-1,"type":"wg.message.created","messageId":"<message>","kind":"chat"}',
]

type Data = WsConnectionData<Actor, DirectRequestAuthority>
function fakeSocket(actor: Actor): { ws: ServerWebSocket<Data>; raw: string[] } {
  const raw: string[] = []
  const data: Data = {
    lifecycle: createWebSocketConnections(),
    channel: { kind: 'task', taskId: TASK },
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

describe('RFC-669 ③ frames through the real topic and table are HEAD-identical', () => {
  test('lifecycle projector: same frames, the tasks-list frame of each event still before its task frames', async () => {
    const topics = createRealtimeTopics()
    const timeline: (readonly ['list' | 'task', string])[] = []
    // RFC-671: the list frames go to the application's tasks-list topic (HEAD: the module singleton).
    const offList = topics.tasksList.subscribe(topics.tasksList.key, (m) =>
      timeline.push(['list', JSON.stringify(m)]),
    )
    const offTask = topics.task.subscribe(topics.task.keyOf(TASK), (m) =>
      timeline.push(['task', JSON.stringify(m)]),
    )
    try {
      const projector = createTaskLifecycleWsProjector(
        { findCreatedTask: async () => CREATED_TASK as never },
        topics.task,
        topics.tasksList,
      )
      for (const event of LIFECYCLE_EVENTS) await projector.handle(event as never)
    } finally {
      offList()
      offTask()
    }
    expect(timeline).toEqual([...GOLDEN_LIFECYCLE])
  })

  test('every other publisher, through the channel table, synchronously on the gate-free task channel', async () => {
    const topics = createRealtimeTopics()
    const table = buildRealtimeWebSocketChannels({
      channels: STUB_REALTIME_CHANNELS,
      presence: STUB_PRESENCE,
      topics,
    })
    const socket = fakeSocket(admin('u-669'))
    gatedSubscribe(socket.ws, erasedSpecOf(table, 'task'), { kind: 'task', taskId: TASK })
    socket.raw.length = 0
    const delivered = () => socket.raw.length

    await createCollaborationWsProjector(
      { frames: async () => PROJECTION_FRAMES as never },
      topics.task,
    ).handle(GATE_OPENED as never)
    expect(delivered()).toBe(2)
    createNodeStatusEvents(topics.task).broadcastNodeStatus(TASK, 'nr-3', 'n-3', 'running')
    expect(delivered()).toBe(3)
    createWrapperStatusPublisher(topics.task).publish({
      taskId: TASK,
      nodeRunId: 'nr-4',
      nodeId: 'n-4',
      kind: 'wrapper-loop',
      status: 'done',
    })
    expect(delivered()).toBe(4)
    buildNodeExecutionWorkgroupHooks(
      { taskId: TASK, opts: { realtime: topics.task } } as never,
      (() => {}) as never,
      new Map(),
    ).broadcastNodeStatus!('nr-5', 'n-5', 'awaiting_review')
    expect(delivered()).toBe(5)
    void createCollaborationClarifyDraftEventPublisher(topics.task).publish({
      taskId: TASK,
      nodeRunId: 'nr-6',
      roundId: 'r-6',
      questionId: 'q-6',
      editor: { userId: 'u-6', displayName: 'U6', role: 'owner' },
      occurredAt: 1_700_000_000_000,
    })
    expect(delivered()).toBe(6)
    const before = Date.now()
    createClarifyFollowupEvents(topics.task).changed({
      taskId: TASK,
      nodeRunId: 'nr-7',
      roundId: 'r-7',
    })
    const after = Date.now()
    const normalizedFrames = [...socket.raw]
    const lastFrame = JSON.parse(normalizedFrames[normalizedFrames.length - 1]!) as { ts: number }
    expect(Number.isInteger(lastFrame.ts)).toBe(true)
    expect(lastFrame.ts).toBeGreaterThanOrEqual(before)
    expect(lastFrame.ts).toBeLessThanOrEqual(after)
    normalizedFrames[normalizedFrames.length - 1] = JSON.stringify({
      ...lastFrame,
      ts: 1_700_000_000_001,
    })
    expect(normalizedFrames).toEqual([...GOLDEN_TASK_FRAMES])
    // The channel table keys the task channel through the same topic.
    expect(table.task.channelKeyOf({ kind: 'task', taskId: TASK })).toBe(topics.task.keyOf(TASK))
    expect(topics.task.keyOf(TASK)).toBe('task:t-669')
  })

  test('both Agent run families hand each run the drive’s node status port (the drive’s owners)', async () => {
    // The deployment selections are built once per daemon start and outlive a provider switch (`daemonStart.ts:337`
    // reuses them for the candidate session), so two applications drive through the same selection: each drive's runs
    // must get that drive's port, never one a selection kept from an earlier drive.
    const first = createRealtimeTopics()
    const second = createRealtimeTopics()
    const ports = [createNodeStatusEvents(first.task), createNodeStatusEvents(second.task)] as const
    const ownersOf = (nodeStatus: (typeof ports)[number]) => ({
      nodeRunRuntime: {} as never,
      runtimeRegistry: {} as never,
      nodeStatus,
    })
    const request = {
      taskId: TASK,
      appHome: '/tmp/rfc669-home',
      executionContext: {} as never,
      signal: new AbortController().signal,
    }
    const scope = {
      taskId: TASK,
      nodeRunId: 'nr-9',
      workspaceRef: 'ws-669',
      material: { skills: [], plugins: [] } as never,
      runtimeBinding: undefined,
      taskMountRefs: () => [],
    } as never
    const localSelection = composeLocalTaskRunSelection({
      nodeRunPrompts: { store: async () => undefined, read: async () => null } as never,
      portArtifacts: { archive: async () => [], read: async () => null } as never,
      taskAgentProviders: localTaskAgentRunProviders,
      scriptDepsBuilds: createScriptDepsBuilds(),
    })
    const hostedSelection = composeCrewStationTaskRunSelection({
      nodeRunPrompts: { store: async () => undefined, read: async () => null },
      portArtifacts: { archive: async () => [], read: async () => null },
      workspaces: { ensure: async () => ({ businessTaskId: 'biz-669' }) },
      runtimeBindingsFor: () => ({}) as never,
      // RFC-725: Source Control's last-hop interpretation (it replaced the `locate` / `reference` closures).
      locations: {
        resolve: (reference: string) => ({
          kind: 'volume',
          owner: TASK,
          path: `/work/${reference}`,
          relative: reference,
        }),
        reference: (taskId: string, path: string) => `ref:${taskId}:${path}`,
      },
    } as never)
    const hostedRuns = []
    for (const nodeStatus of ports) {
      // One root binding per application (as each composed application binds its selection), one drive each.
      const local = await bindTaskRunRootSelection(localSelection).drive.bind(
        request,
        ownersOf(nodeStatus),
      )
      expect(local.taskAgentRuns.open(scope).status).toBe(nodeStatus)
      const hosted = await bindTaskRunRootSelection(hostedSelection).drive.bind(
        request,
        ownersOf(nodeStatus),
      )
      const purpose = hosted.taskAgentRuns.open(scope)
      expect(purpose.status).toBe(nodeStatus)
      hostedRuns.push(purpose)
    }
    // A frame through the second application's hosted run reaches that application's topic and not the first one's.
    const onFirst = captureTaskFrames(first.task, TASK)
    const onSecond = captureTaskFrames(second.task, TASK)
    hostedRuns[1]!.status.broadcastNodeStatus(TASK, 'nr-9', 'n-9', 'running')
    onFirst.stop()
    onSecond.stop()
    expect(onFirst.messages).toEqual([])
    expect(onSecond.messages.map((m) => JSON.stringify(m))).toEqual([
      '{"id":-1,"type":"node.status","nodeRunId":"nr-9","nodeId":"n-9","status":"running"}',
    ])
  })

  test('two applications never cross: a task frame on one set reaches only its own subscribers', () => {
    const first = createRealtimeTopics()
    const second = createRealtimeTopics()
    expect(first.task === second.task).toBe(false)
    const one = captureTaskFrames(first.task, TASK)
    createNodeStatusEvents(second.task).broadcastNodeStatus(TASK, 'nr', 'n', 'running')
    expect(one.messages).toEqual([])
    createNodeStatusEvents(first.task).broadcastNodeStatus(TASK, 'nr', 'n', 'running')
    expect(one.messages).toHaveLength(1)
    one.stop()
    createNodeStatusEvents(first.task).broadcastNodeStatus(TASK, 'nr', 'n', 'running')
    expect(one.messages).toHaveLength(1)
  })
})

describeEachProvider(
  'RFC-669 ③ the autonomous dismissal publishes on the mechanics’ topic',
  (harness) => {
    test('node.status{canceled} + wg.assignment.updated, HEAD-identical', async () => {
      const db = harness.db
      const taskId = ulid()
      const workflowId = ulid()
      await workflowFixture(db, {
        id: workflowId,
        name: `wf-${taskId}`,
        definition: '{}',
        builtin: true,
      })
      await taskFixture(db, {
        id: taskId,
        name: 'rfc669-dismissal',
        workflowId,
        workflowSnapshot: '{}',
        repoPath: '/tmp/never-read',
        worktreePath: '/tmp/never-read-wt',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'awaiting_human',
        inputs: '{}',
        startedAt: Date.now(),
        workgroupId: 'wg-669',
        workgroupConfigJson: JSON.stringify({ members: [{ memberType: 'agent' }] }),
      })
      const shard = 'asg-669'
      const { workgroupAssignments } = tablesOf(db)
      await insertOne(db, workgroupAssignments, {
        id: shard,
        taskId,
        round: 1,
        source: 'leader',
        assigneeMemberId: 'm-coder',
        title: 'blocked-on-question',
        briefMd: 'ask first',
        status: 'awaiting_human',
        createdAt: Date.now(),
      })
      const clarifyRunId = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'synthetic',
          syntheticKind: 'workgroup-host',
          taskId,
          nodeId: '__wg_clarify__',
          status: 'awaiting_human',
          cause: 'clarify-park',
          overrides: { identity: { shardKey: shard, startedAt: Date.now() } },
        }),
      )
      await insertClarifyRoundRaw(db, {
        id: ulid(),
        taskId,
        kind: 'self',
        askingNodeId: '__wg_member__',
        askingNodeRunId: clarifyRunId,
        askingShardKey: shard,
        intermediaryNodeId: '__wg_clarify__',
        intermediaryNodeRunId: clarifyRunId,
        loopIter: 0,
        iteration: 0,
        questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
        status: 'awaiting_human',
        createdAt: Date.now(),
      })
      const topics = createRealtimeTopics()
      const frames = captureTaskFrames(topics.task, taskId)
      await createCollaborationRuntimeMechanics(db, {
        portArtifactReaderFor: (appHome: string) =>
          composePortArtifactOperations(createFilePortArtifactContent(appHome)),
        taskExecutionParticipants,
        taskRolePolicy: composeCollaborationTaskRolePolicy(),
        ...epoch2RuntimeTestPorts(db),
        taskLock: o2Ports(db).taskLock,
        upstreamAgents: o2Ports(db).upstreamAgents,
        realtime: topics.task,
      }).dismissOpenClarifyParksForAutonomous({ taskId, mode: 'leader_worker' })
      frames.stop()
      expect(
        frames.messages.map((m) => JSON.stringify(m).replaceAll(clarifyRunId, '<run>')),
      ).toEqual([...GOLDEN_DISMISSAL])
    })
  },
)

describeEachProviderHttpApplication(
  'RFC-669 ③ the composed application publishes on the task topic it hands out',
  { token: 'c'.repeat(64), opencodeVersion: null, dbVersion: 1, tempPrefix: 'rfc669-' },
  (scope) => {
    test('its lifecycle projector reaches application.realtimeTopics.task, not another set', async () => {
      const opened = await scope.open()
      const mine = captureTaskFrames(opened.realtimeTopics.task, TASK)
      const other = captureTaskFrames(createRealtimeTopics().task, TASK)
      try {
        await opened.runtime.taskExecution.lifecycleProjector.handle(FAILED as never)
      } finally {
        mine.stop()
        other.stop()
      }
      expect(mine.messages.map((m) => JSON.stringify(m))).toEqual(
        GOLDEN_LIFECYCLE.slice(-4).map(([, frame]) => frame),
      )
      expect(other.messages).toEqual([])
    })

    test('its workgroup room reaches application.realtimeTopics.task (HEAD frame)', async () => {
      const opened = await scope.open()
      const db = scope.harness.db
      const user = await createUser(db, {
        username: 'rfc669-owner',
        displayName: 'RFC-669 owner',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const { token } = await createSession({ db, userId: user.id })
      const workflowId = ulid()
      const taskId = ulid()
      await workflowFixture(db, { id: workflowId, name: `wf-${workflowId}`, definition: '{}' })
      await taskFixture(db, {
        id: taskId,
        name: 'room-task',
        workflowId,
        workflowSnapshot: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
        repoPath: '/tmp/x',
        worktreePath: '/tmp/x-wt',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'running',
        inputs: '{}',
        startedAt: Date.now(),
        ownerUserId: user.id,
        workgroupId: 'wg1',
        workgroupConfigJson: JSON.stringify({
          workgroupId: 'wg1',
          workgroupName: 'squad',
          mode: 'leader_worker',
          leaderMemberId: 'm-lead',
          switches: { shareOutputs: true, directMessages: false, blackboard: false },
          maxRounds: 10,
          completionGate: false,
          instructions: '',
          goal: 'g',
          members: [
            {
              id: 'm-lead',
              memberType: 'agent',
              agentName: 'planner',
              userId: null,
              displayName: 'planner',
              roleDesc: '',
            },
          ],
        }),
      })
      const frames = captureTaskFrames(opened.realtimeTopics.task, taskId)
      const response = await opened.app.request(`/api/workgroup-tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'plain note' }),
      })
      frames.stop()
      expect(response.status).toBe(201)
      const { messageId } = (await response.json()) as { messageId: string }
      expect(
        frames.messages.map((m: TaskWsMessage) =>
          JSON.stringify(m).replaceAll(messageId, '<message>'),
        ),
      ).toEqual([...GOLDEN_ROOM])
    })
  },
)

describe('RFC-669 ④ negative controls', () => {
  test('forged platform vocabulary and instances are reported', () => {
    const forged = unit(
      'platform/websocket/broadcaster.ts',
      [
        'export const TASK_CHANNEL = (taskId: string) => `task:${taskId}`',
        'export const taskBroadcaster = new TypedBroadcaster()',
        'export const tasksListBroadcaster = new TypedBroadcaster()',
        "const KEY = 'task:x'",
      ].join('\n'),
    )
    expect(platformTaskFindings([forged])).toEqual(
      [
        "platform/websocket/broadcaster.ts: key 'task:x'",
        "platform/websocket/broadcaster.ts: key template 'task:…'",
        'platform/websocket/broadcaster.ts: declares TASK_CHANNEL',
        'platform/websocket/broadcaster.ts: declares taskBroadcaster',
        'module-level instances: taskBroadcaster, tasksListBroadcaster',
      ].sort(),
    )
  })

  test('a second construction, a fresh topic and a mis-wired publisher are reported', () => {
    const units = sourceUnits()
    const swap = (path: string, from: string, to: string) =>
      units.map((u) => {
        if (u.path !== path) return u
        expect(u.source.text, `${path}: ${from}`).toContain(from)
        return unit(path, u.source.text.replace(from, to))
      })
    const rogue = [
      ...units,
      unit(
        'modules/collaboration/infrastructure/rogue.ts',
        "import { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'\nexport const t = new RealtimeTopicFamily((id: string) => `task:${id}`)\n",
      ),
    ]
    expect(wiringFindings(rogue).some((f) => f.startsWith('task topic constructed in:'))).toBe(true)
    const aliased = [
      ...units,
      unit(
        'modules/collaboration/infrastructure/rogue.ts',
        "import { RealtimeTopicFamily as Family } from '@/platform/websocket/broadcaster'\nexport const t = new Family<unknown>((id: string) => `task:${id}`)\n",
      ),
    ]
    expect(wiringFindings(aliased).some((f) => f.startsWith('task topic constructed in:'))).toBe(
      true,
    )
    const freshHttp = swap(
      ROOT,
      'taskRealtime: realtimeTopics.task',
      'taskRealtime: createRealtimeTopics().task',
    )
    expect(wiringFindings(freshHttp)).toContain('root → HTTP: 0 (want 1)')
    // RFC-671: the session also reads `application.realtimeTopics.tasksList` (earlier in the file), so the swap names the
    // projector's argument line exactly.
    const freshSession = swap(
      SESSION,
      'application.realtimeTopics.task,',
      'createTaskRealtimeTopic(),',
    )
    expect(wiringFindings(freshSession)).toContain('session → collaboration projector: 0 (want 1)')
    const freshPort = swap(
      `${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
      'createNodeStatusEvents(input.realtime)',
      'createNodeStatusEvents(createTaskRealtimeTopic())',
    )
    expect(wiringFindings(freshPort)).toContain(
      'participants build the node status port: 0 (want 1)',
    )
    const legacy = swap(
      `${TE}composition/scriptNodeExecution.ts`,
      'status: state.opts.nodeStatus',
      'status: { broadcastNodeStatus }',
    )
    expect(wiringFindings(legacy)).toEqual(
      expect.arrayContaining([
        'script node ports: 0 (want 1)',
        `${TE}composition/scriptNodeExecution.ts: binds a module-level broadcastNodeStatus`,
      ]),
    )
    const hosted = swap(
      `${TE}infrastructure/crewstation/taskAgentRunScope.ts`,
      'status: run.binding.nodeStatus',
      'status: createNodeStatusEvents(createTaskRealtimeTopic())',
    )
    expect(wiringFindings(hosted)).toEqual(
      expect.arrayContaining([
        'hosted family → run purpose: 0 (want 1)',
        `createNodeStatusEvents() called in: ${TE}infrastructure/crewstation/taskAgentRunScope.ts, ${TE}infrastructure/taskExecutionRuntimeParticipants.ts`,
      ]),
    )
    const twice = swap(
      TOPICS_ROOT,
      'task: createTaskRealtimeTopic(),',
      'task: createTaskRealtimeTopic(),\n    again: createTaskRealtimeTopic(),',
    )
    expect(wiringFindings(twice)).toContain('createTaskRealtimeTopic() called 2 times')
  }, 60_000)
})
