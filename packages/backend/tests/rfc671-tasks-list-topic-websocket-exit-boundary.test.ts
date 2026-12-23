// RFC-671 — the tasks-list channel is a topic the composition root builds; platform/websocket keeps the mechanism only
// (RFC-294 S18 step 2, part two: the WebSocket half of S18's exit gate).
//
// Why this guard exists: after RFC-669 the tasks-list channel (`/ws/tasks`, key `tasks-list`) was still a module-level
// singleton in `platform/websocket/broadcaster.ts` with its key, its three audience context types and a process-wide
// reset hook; `registry.ts` named the thirteen channel kinds and their wire types; nine publishers in four places
// (Task Execution, Collaboration, the composition root, Digital Employee's bundle) reached the singleton, and the two
// lifecycle alert frames were written three times. Locks:
// ① platform/websocket (corpus witness: its six files) declares no channel key, no business delivery-context type, no
//    module-level topic / broadcaster instance and no reset hook; registry.ts names no channel kind (the transport's own
//    field `authority` aside) and imports no channel wire type;
// ② one construction per application, every publisher anchored: Task Execution's factory builds the topic once (key
//    `tasks-list`), only `bootstrap/realtimeTopics.ts` calls it, the root reads `realtimeTopics.tasksList` exactly four
//    times (task bundle, digital-employee bundle, the boot step's delete recovery, the membership announcement), and
//    below them the projector, the deletion and its recovery, the two alert frame writers (the only code that writes a
//    lifecycle alert frame: the notices the runtime builds once for the routes and the automatic repair delegate to
//    them, the session relays a maintenance delta through them — not through the notices port, RFC-653's one-port
//    rule), the collaboration announcement (after the awaited revalidation) and the employee case frames (RFC-720:
//    digital-employee's case membership computes both audiences and announces through its port, the employee bundle
//    binds the port's two members to the topic);
// ③ frames: through the real topics (and the real channel table) the publishers deliver what HEAD f47a2d09 + RFC-669
//    delivered byte for byte (recorded through the module singleton, ids normalized) — the projector's list → task
//    interleaving, the three alert sources, deletion and boot recovery with their frozen audiences, the membership
//    change; the composed application's own publishers reach `opened.realtimeTopics.tasksList` and no other set;
// ④ negative controls: forged platform vocabulary, a second construction and mis-wired publishers are reported.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits } from './architecture/census'
import { ulid } from 'ulid'
import type { ServerWebSocket } from 'bun'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import type { DirectRequestAuthority } from '@/modules/identity-access/public/participants'
import { createRealtimeTopics } from '@/bootstrap/realtimeTopics'
import { relayLifecycleAlertDelta } from '@/bootstrap/daemonSession'
import { buildRealtimeWebSocketChannels } from '@/modules/runtime-management/composition'
import { createTaskLifecycleWsProjector } from '@/modules/task-execution/infrastructure/taskLifecycleWsProjector'
import { createTaskLifecycleAlertNotices } from '@/modules/task-execution/infrastructure/taskLifecycleAlertNotices'
import {
  mountTaskRoutes,
  type TaskRouteDependencies,
} from '@/modules/task-execution/inbound/http/taskRoutes'
import { Hono } from 'hono'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createWebSocketConnections } from '@/platform/websocket/connections'
import { erasedSpecOf, gatedSubscribe, type WsConnectionData } from '@/platform/websocket/registry'
import { buildActor, type Actor } from './helpers/auth/actor'
import { createSession } from './helpers/auth/sessionStore'
import {
  STUB_PRESENCE,
  stubIdentityAccessWs,
  TEST_DIRECT_AUTHORITY,
} from './helpers/identityAccessWs'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import type { OpenedProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import {
  STUB_REALTIME_CHANNELS,
  STUB_REALTIME_RUNTIME,
  stubRealtimeCredential,
} from './helpers/realtimeRuntime'
import { createUser } from './helpers/userFixture'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

const OWNER = 'modules/task-execution/infrastructure/realtimeTopics.ts'
const TOPICS_ROOT = 'bootstrap/realtimeTopics.ts'
const ROOT = 'bootstrap/daemonApplication.ts'
const SESSION = 'bootstrap/daemonSession.ts'
const TASK_BUNDLE = 'bootstrap/daemonModules/taskExecution.ts'
const EMPLOYEE_BUNDLE = 'bootstrap/daemonModules/digitalEmployee.ts'
const HTTP = 'bootstrap/daemonHttpComposition.ts'
const TE = 'modules/task-execution/'
const RUNTIME = `${TE}composition/providerRuntime.ts`
const NOTICES = `${TE}infrastructure/taskLifecycleAlertNotices.ts`
const TABLE = 'modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts'
// RFC-674: the membership use cases moved into collaboration's application.
const MEMBERSHIP = 'modules/collaboration/application/taskMembership.ts'
// RFC-720: the employee case membership use case (both case audiences) is digital-employee's application.
const CASE_MEMBERSHIP = 'modules/digital-employee/application/caseMembership.ts'

/** The thirteen channel kinds (each one's key too, but for the two parameterized families). */
const CHANNEL_KINDS = [
  'authority',
  'task',
  'tasks-list',
  'workflows',
  'workgroups',
  'repo-import',
  'memories',
  'memory-distill-jobs',
  'scheduled-tasks',
  'intent-sessions',
  'mcp-runtime-tests',
  'presence',
  'observation',
]
/** The `kind` of every delivery context a channel's frames have carried (HEAD 9a5c59bb and this step). */
const CONTEXT_KINDS = [
  'task.members-changed-audience',
  'task.deleted-audience',
  'employee-case.members-changed-audience',
  'workflow.deleted-audience',
  'workgroup.deleted-audience',
  'mcp-runtime-test-owner',
  'observation.job-watchers',
]
/** Names platform/websocket declared at HEAD f47a2d09 + RFC-669 for the tasks-list channel and the per-kind maps. */
const RETIRED_PLATFORM_NAMES = [
  'TASKS_LIST_CHANNEL',
  'tasksListBroadcaster',
  'resetBroadcastersForTests',
  'TaskMembersChangedAudienceContext',
  'TaskDeletedAudienceContext',
  'EmployeeCaseMembersChangedAudienceContext',
  'TasksListBroadcastContext',
  'ChannelParamsByKind',
  'ChannelMessageByKind',
  'WsChannelKind',
  'WsChannelContexts',
  'AnyChannelParams',
  'AnyChannelMessage',
  'WsOutboundMessage',
]
/** What registry.ts may still take from the shared contracts: the transport's control frames and the permission name. */
const REGISTRY_SHARED_IMPORTS = ['Permission', 'WsControlMessage']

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
const flat = (text: string) => text.replace(/\s+/g, '').replace(/,([}\])])/g, '$1')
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
const enclosingProperty = (node: ts.Node): string | null => {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent)
    if (ts.isPropertyAssignment(at) || ts.isMethodDeclaration(at))
      return ts.isIdentifier(at.name) ? at.name.text : at.name.getText()
  return null
}
const declaredName = (node: ts.Node): string | null =>
  (ts.isVariableDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isClassDeclaration(node)) &&
  node.name !== undefined &&
  ts.isIdentifier(node.name)
    ? node.name.text
    : ts.isExportSpecifier(node)
      ? node.name.text
      : null

/** ①: what a platform/websocket file must not declare or name (S18 exit gate, WebSocket half). */
export function platformExitFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const instances: string[] = []
  for (const { path, source } of units) {
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.initializer !== undefined &&
            ts.isNewExpression(declaration.initializer)
          )
            instances.push(`${path}:${declaration.name.text}`)
      if (
        path.endsWith('/registry.ts') &&
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const from = statement.moduleSpecifier.text
        if (from === './broadcaster') findings.push(`${path}: imports ./broadcaster`)
        const bindings = statement.importClause?.namedBindings
        if (
          from === '@agent-workflow/shared' &&
          bindings !== undefined &&
          ts.isNamedImports(bindings)
        )
          for (const element of bindings.elements)
            if (!REGISTRY_SHARED_IMPORTS.includes((element.propertyName ?? element.name).text))
              findings.push(`${path}: imports ${(element.propertyName ?? element.name).text}`)
      }
    }
    visitAll(source, (node) => {
      const declared = declaredName(node)
      if (declared !== null && RETIRED_PLATFORM_NAMES.includes(declared))
        findings.push(`${path}: declares ${declared}`)
      // A reset hook: a declared function / method / function-valued const whose name says it resets or is test-only.
      if (
        declared !== null &&
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          (ts.isVariableDeclaration(node) &&
            node.initializer !== undefined &&
            (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) &&
        /^(reset|clear)|For(Tests?|Testing)$/.test(declared)
      )
        findings.push(`${path}: reset hook ${declared}`)
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (CHANNEL_KINDS.includes(node.text)) findings.push(`${path}: channel '${node.text}'`)
        if (CONTEXT_KINDS.includes(node.text)) findings.push(`${path}: context '${node.text}'`)
        if (node.text.startsWith('task:') || node.text.startsWith('repo-import:'))
          findings.push(`${path}: key '${node.text}'`)
      }
      if (
        ts.isTemplateExpression(node) &&
        (node.head.text.startsWith('task:') || node.head.text.startsWith('repo-import:'))
      )
        findings.push(`${path}: key template '${node.head.text}…'`)
      if (
        path.endsWith('/registry.ts') &&
        (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) &&
        node.name !== undefined
      ) {
        const name =
          ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : ''
        // `authority` is the transport's own field (the connection's opaque authority), not the channel kind.
        if (name !== 'authority' && CHANNEL_KINDS.includes(name))
          findings.push(`${path}: per-kind member '${name}'`)
      }
      if (path.endsWith('/registry.ts') && ts.isIdentifier(node) && /WsMessage$/.test(node.text))
        findings.push(`${path}: names ${node.text}`)
    })
  }
  if (instances.length > 0) findings.push(`module-level instances: ${instances.sort().join(', ')}`)
  return [...new Set(findings)].sort()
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
    node.arguments.length === args.length &&
    args.every(
      (arg, index) =>
        arg === null ||
        (node.arguments[index] !== undefined &&
          flat(node.arguments[index]!.getText(source)) === flat(arg)),
    )
/** A call whose callee text (receiver included) and arguments are exactly these (`null`: any). */
const callOn =
  (callee: string, args: readonly (string | null)[], insideProperty?: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isCallExpression(node) &&
    flat(node.expression.getText(source)) === flat(callee) &&
    node.arguments.length === args.length &&
    args.every(
      (arg, index) =>
        arg === null ||
        (node.arguments[index] !== undefined &&
          flat(node.arguments[index]!.getText(source)) === flat(arg)),
    ) &&
    (insideProperty === undefined || enclosingProperty(node) === insideProperty)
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
/** A port literal typed with `satisfies <Port>` (the RFC-653 gate binds a literal's members only through it). */
const satisfiesPort =
  (port: string) =>
  (node: ts.Node, source: ts.SourceFile): boolean =>
    ts.isSatisfiesExpression(node) &&
    ts.isObjectLiteralExpression(node.expression) &&
    node.type.getText(source) === port

const TASK_DELETED = "{ type: 'task.deleted', taskId: audience.taskId }"
const TASK_DELETED_AUDIENCE =
  "{ kind: 'task.deleted-audience', taskId: audience.taskId, visibleUserIds: audience.visibleUserIds }"
/** Every wiring of the tasks-list topic below the composition root (RFC-671 design §0). */
export const ANCHORS: readonly Anchor[] = [
  {
    id: 'bootstrap builds it',
    file: TOPICS_ROOT,
    count: 1,
    match: prop('tasksList', 'createTasksListRealtimeTopic()'),
  },
  {
    id: 'root → task bundle',
    file: ROOT,
    count: 1,
    match: prop('tasksList', 'realtimeTopics.tasksList', 'composeDaemonTaskExecutionModules'),
  },
  {
    id: 'root → digital-employee bundle',
    file: ROOT,
    count: 1,
    match: prop('tasksList', 'realtimeTopics.tasksList', 'composeDaemonDigitalEmployeeModules'),
  },
  {
    id: 'root → boot delete recovery',
    file: ROOT,
    count: 1,
    match: call('recoverInterruptedTaskDeletes', [
      'input.db',
      'taskExecutionProvider.executionPermits',
      'undefined',
      'input.taskDeletionEffects',
      'createTaskDeletionCollaborationParticipantInTx',
      'realtimeTopics.tasksList',
      'statistics.deletion',
    ]),
  },
  {
    id: 'root → membership announcement',
    file: ROOT,
    count: 1,
    match: callOn(
      'realtimeTopics.tasksList.publish',
      [
        "{ type: 'task.members.changed', taskId }",
        "{ kind: 'task.members-changed-audience', taskId, visibleUserIds }",
      ],
      'announceMembersChanged',
    ),
  },
  {
    id: 'task bundle → provider runtime',
    file: TASK_BUNDLE,
    count: 1,
    match: prop('tasksList', 'input.tasksList', 'composeTaskExecutionProviderRuntime'),
  },
  {
    id: 'provider runtime → lifecycle projector',
    file: RUNTIME,
    count: 1,
    match: call('createDatabaseTaskLifecycleWsProjector', [
      'db',
      'dependencies.workflowName',
      'dependencies.realtime',
      'dependencies.tasksList',
    ]),
  },
  {
    id: 'provider runtime → route operations',
    file: RUNTIME,
    count: 1,
    // RFC-682: the provider runtime composes the route operations (`composition/taskRouteOperations.ts`).
    match: prop('tasksList', 'dependencies.tasksList', 'composeTaskRouteOperations'),
  },
  {
    id: 'provider runtime builds the alert notices',
    file: RUNTIME,
    count: 1,
    match: call('createTaskLifecycleAlertNotices', ['dependencies.tasksList']),
  },
  {
    id: 'provider runtime → automatic repair',
    file: RUNTIME,
    count: 1,
    match: prop('notices', 'lifecycleAlerts', 'automaticRepair'),
  },
  {
    id: 'provider runtime hands the notices out',
    file: RUNTIME,
    count: 1,
    match: shorthand('lifecycleAlerts', 'freeze'),
  },
  {
    id: 'route operations → deletion',
    // RFC-682: the composition binds the deletion it hands the application's factory as a port.
    // RFC-692: through the deletion's dependency factory (the use case is task-execution's application).
    file: `${TE}composition/taskRouteOperations.ts`,
    count: 1,
    match: prop('tasksList', 'dependencies.tasksList', 'createTaskDeletionDependencies'),
  },
  {
    id: 'deletion publishes on its input',
    // RFC-692: the deletion's store announces each deleted task (`infrastructure/taskDelete.ts` is deleted).
    file: `${TE}infrastructure/taskDeletionStore.ts`,
    count: 1,
    match: callOn('tasksList.publish', [TASK_DELETED, TASK_DELETED_AUDIENCE]),
  },
  {
    id: 'delete recovery publishes on its parameter',
    file: `${TE}infrastructure/taskDeleteRecovery.ts`,
    count: 1,
    match: callOn('tasksList.publish', [TASK_DELETED, TASK_DELETED_AUDIENCE]),
  },
  {
    id: 'lifecycle projector publishes its list frames',
    file: `${TE}infrastructure/taskLifecycleWsProjector.ts`,
    count: 2,
    match: callOn('tasksList.publish', [null]),
  },
  {
    id: 'the alert notices literal is typed for the RFC-653 gate',
    file: NOTICES,
    count: 1,
    match: satisfiesPort('TaskLifecycleAlertNotices'),
  },
  {
    id: 'HTTP composition → task routes',
    file: HTTP,
    count: 1,
    match: prop('lifecycleAlerts', 'taskExecutionProvider.lifecycleAlerts'),
  },
  {
    id: 'diagnose route reports through them',
    file: `${TE}inbound/http/taskRoutes.ts`,
    count: 1,
    match: callOn('diagnostics.diagnose', ["c.req.param('id')", 'lifecycleAlerts']),
  },
  {
    id: 'repair route reports through them',
    file: `${TE}inbound/http/taskRoutes.ts`,
    count: 1,
    match: prop('notices', 'lifecycleAlerts', 'applyRepair'),
  },
  {
    id: 'session relays maintenance deltas onto the application’s topic',
    file: SESSION,
    count: 1,
    match: call('relayLifecycleAlertDelta', ['delta', 'application.realtimeTopics.tasksList']),
  },
  {
    id: 'the notices write through the alert writer',
    file: NOTICES,
    count: 1,
    match: call('publishLifecycleAlert', ['tasksList', 'notice', 'transition']),
  },
  {
    id: 'the notices write through the resolution writer',
    file: NOTICES,
    count: 1,
    match: call('publishLifecycleAlertResolved', ['tasksList', 'taskId']),
  },
  {
    id: 'the session relay writes through the alert writer',
    file: SESSION,
    count: 1,
    match: call('publishLifecycleAlert', ['tasksList', 'alert', 'alert.transition']),
  },
  {
    id: 'the session relay writes through the resolution writer',
    file: SESSION,
    count: 1,
    match: call('publishLifecycleAlertResolved', ['tasksList', 'taskId']),
  },
  {
    id: 'collaboration announces through its port',
    file: MEMBERSHIP,
    count: 1,
    match: callOn('realtime.announceMembersChanged', ['task.id', 'visibleUserIds']),
  },
  {
    id: 'case membership announces a member change through its port',
    file: CASE_MEMBERSHIP,
    count: 1,
    match: callOn('deps.announcements.membersChanged', ['row.id', 'visibleUserIds']),
  },
  {
    id: 'case membership announces a case change through its port',
    file: CASE_MEMBERSHIP,
    count: 1,
    match: callOn('deps.announcements.caseChanged', ['caseId', 'visibleUserIds']),
  },
  {
    id: 'employee bundle → case membership → route persistence',
    file: EMPLOYEE_BUNDLE,
    count: 1,
    match: shorthand('caseMembership', 'composeDigitalEmployeeRoutePersistence'),
  },
  {
    id: 'employee bundle → case membership → graph design',
    file: EMPLOYEE_BUNDLE,
    count: 1,
    match: prop(
      'changed',
      '(caseId) => caseMembership.announceCaseChanged(module.runtime, caseId)',
      'composeGraphDevelopment',
    ),
  },
  {
    id: 'employee case changed frame',
    file: EMPLOYEE_BUNDLE,
    count: 1,
    match: callOn(
      'input.tasksList.publish',
      [
        "{ type: 'employee-case.changed', caseId }",
        "{ kind: 'employee-case.members-changed-audience', caseId, visibleUserIds }",
      ],
      'caseChanged',
    ),
  },
  {
    id: 'employee case members frame',
    file: EMPLOYEE_BUNDLE,
    count: 1,
    match: callOn(
      'input.tasksList.publish',
      [
        "{ type: 'employee-case.members.changed', caseId }",
        "{ kind: 'employee-case.members-changed-audience', caseId, visibleUserIds }",
      ],
      'membersChanged',
    ),
  },
  {
    id: 'channel table subscribes on it',
    file: TABLE,
    count: 1,
    match: prop('broadcaster', 'topics.tasksList'),
  },
  {
    id: 'channel table keys it through it',
    file: TABLE,
    count: 1,
    match: prop('channelKeyOf', '() => topics.tasksList.key'),
  },
]

/** Calls that may appear only at the anchored sites (a second one is a second instance or a stray writer). */
const ONLY_AT: Readonly<Record<string, readonly string[]>> = {
  createTasksListRealtimeTopic: [TOPICS_ROOT],
  createTaskLifecycleAlertNotices: [RUNTIME],
  relayLifecycleAlertDelta: [SESSION],
  publishLifecycleAlert: [NOTICES, SESSION],
  publishLifecycleAlertResolved: [NOTICES, SESSION],
}

/** The local names a file binds to platform's `RealtimeTopic` (aliases included: `import { X as Y }`). */
const topicNamesOf = (source: ts.SourceFile): ReadonlySet<string> => {
  const names = new Set(['RealtimeTopic'])
  for (const statement of source.statements)
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith('/websocket/broadcaster') &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const element of statement.importClause.namedBindings.elements)
        if ((element.propertyName ?? element.name).text === 'RealtimeTopic')
          names.add(element.name.text)
  return names
}

/** The statement of `body` that contains `node`. */
const statementIndex = (body: ts.Block, node: ts.Node): number =>
  body.statements.findIndex((statement) => statement.pos <= node.pos && node.end <= statement.end)

interface Rfc671UnitWiringFacts {
  readonly tasksListConstructions: number
  readonly onlyAtCalls: readonly string[]
  readonly rootTasksListReads: number
  readonly alertLiterals: number
}

const rfc671WiringFactsCache = new WeakMap<ts.SourceFile, Rfc671UnitWiringFacts>()
const RFC671_ONLY_AT_KEYS = Object.keys(ONLY_AT)

function extractRfc671UnitWiringFacts(source: ts.SourceFile): Rfc671UnitWiringFacts {
  const cached = rfc671WiringFactsCache.get(source)
  if (cached !== undefined) return cached
  let tasksListConstructions = 0
  const onlyAtCalls: string[] = []
  let rootTasksListReads = 0
  let alertLiterals = 0
  const text = source.text
  if (
    text.includes('RealtimeTopic') ||
    text.includes('realtimeTopics') ||
    text.includes('lifecycle.alert') ||
    text.includes('\\u') ||
    text.includes('\\x') ||
    RFC671_ONLY_AT_KEYS.some((key) => text.includes(key))
  ) {
    const topicNames = topicNamesOf(source)
    visitAll(source, (node) => {
      if (
        ts.isNewExpression(node) &&
        (ts.isIdentifier(node.expression)
          ? topicNames.has(node.expression.text)
          : ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'RealtimeTopic') &&
        node.arguments?.[0] !== undefined &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text === 'tasks-list'
      )
        tasksListConstructions += 1
      if (ts.isCallExpression(node)) {
        const name = calleeName(node)
        if (name !== null && name in ONLY_AT) onlyAtCalls.push(name)
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'tasksList' &&
        node.expression.getText(source) === 'realtimeTopics'
      )
        rootTasksListReads += 1
      // One alert builder: the only object literals that write a lifecycle alert frame are the notices'.
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === 'type' &&
        ts.isStringLiteralLike(node.initializer) &&
        (node.initializer.text === 'lifecycle.alert' ||
          node.initializer.text === 'lifecycle.alert.resolved')
      )
        alertLiterals += 1
    })
  }
  const facts: Rfc671UnitWiringFacts = {
    tasksListConstructions,
    onlyAtCalls,
    rootTasksListReads,
    alertLiterals,
  }
  rfc671WiringFactsCache.set(source, facts)
  return facts
}

/** ②: construction and wiring over the production source units (paths relative to src/). */
export function wiringFindings(units: readonly Unit[]): string[] {
  const findings: string[] = []
  const constructions: string[] = []
  const calls = new Map<string, string[]>()
  const alertLiterals: string[] = []
  const byPath = new Map<string, Unit>()
  let rootReads = 0
  for (const unitEntry of units) {
    const { path, source } = unitEntry
    byPath.set(path, unitEntry)
    const facts = extractRfc671UnitWiringFacts(source)
    for (let i = 0; i < facts.tasksListConstructions; i += 1) constructions.push(path)
    for (const name of facts.onlyAtCalls) {
      const list = calls.get(name)
      if (list) list.push(path)
      else calls.set(name, [path])
    }
    if (path === ROOT) rootReads += facts.rootTasksListReads
    for (let i = 0; i < facts.alertLiterals; i += 1) alertLiterals.push(path)
  }
  if (constructions.join() !== OWNER)
    findings.push(`tasks-list topic constructed in: ${constructions.join(', ') || '-'}`)
  for (const [name, files] of Object.entries(ONLY_AT)) {
    const at = [...(calls.get(name) ?? [])].sort()
    if (at.join() !== [...files].sort().join())
      findings.push(`${name}() called in: ${at.join(', ') || '-'}`)
  }
  if (rootReads !== 4) findings.push(`realtimeTopics.tasksList read ${rootReads} times in ${ROOT}`)
  if (alertLiterals.join() !== `${NOTICES},${NOTICES}`)
    findings.push(`lifecycle alert frames written in: ${alertLiterals.sort().join(', ') || '-'}`)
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
  // RFC-244: the membership announcement follows the awaited revalidation in the same body.
  const membership = byPath.get(MEMBERSHIP)
  if (membership !== undefined) {
    let ordered = false
    visitAll(membership.source, (node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name?.text === 'updateTaskMembers' &&
        node.body !== undefined
      ) {
        const body = node.body
        let revalidated = -1
        const announced: number[] = []
        visitAll(body, (inner) => {
          if (
            ts.isAwaitExpression(inner) &&
            flat(inner.expression.getText(membership.source)) === 'realtime.membersChanged()'
          )
            revalidated = statementIndex(body, inner)
          if (
            ts.isCallExpression(inner) &&
            flat(inner.expression.getText(membership.source)) === 'realtime.announceMembersChanged'
          )
            announced.push(statementIndex(body, inner))
        })
        // Every announcement comes after the awaited revalidation, in the function's own body.
        ordered =
          revalidated >= 0 &&
          announced.length > 0 &&
          announced.every((index) => index > revalidated)
      }
    })
    if (!ordered)
      findings.push('membership: the announcement does not follow the awaited revalidation')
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

describe('RFC-671 ① platform/websocket meets the S18 exit gate (WebSocket half)', () => {
  test('no channel key, delivery-context type, instance or reset hook; registry.ts is generic', () => {
    const units = platformUnits()
    // Corpus witness: an empty walk would make the findings vacuously empty.
    expect(units.map((u) => u.path).sort()).toEqual(
      ['broadcaster', 'connections', 'ports', 'registry', 'revalidation', 'server'].map(
        (name) => `platform/websocket/${name}.ts`,
      ),
    )
    expect(platformExitFindings(units)).toEqual([])
  })
})

describe('RFC-671 ② one tasks-list topic per application, wired to every publisher', () => {
  test('Task Execution builds it once, bootstrap once, and every publisher wiring is the anchored one', () => {
    const units = sourceUnits()
    expect(units.length).toBeGreaterThanOrEqual(3000)
    expect(wiringFindings(units)).toEqual([])
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// ③ frames — goldens recorded on HEAD f47a2d09 + RFC-669 through `tasksListBroadcaster` (ids normalized)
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
  transition(5, {
    previousStatus: 'running',
    status: 'failed',
    errorSummary: 'boom',
    nodeChanges: [
      { nodeRunId: 'nr-b', nodeId: 'n-b', status: 'canceled', cause: 'task-cancel' },
      { nodeRunId: 'nr-c', nodeId: 'n-c', status: 'failed', cause: null },
    ],
  }),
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

/** HEAD's projector timeline for LIFECYCLE_EVENTS: each event's list frame before its task frames. */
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

type Frame = readonly [string, string]
/** HEAD's frames (with the delivery context beside each, `-` for none) from the composed application's publishers. */
const GOLDEN_APPLICATION: Readonly<Record<string, readonly Frame[]>> = {
  projector: [['{"type":"task.status","taskId":"t-671","status":"failed"}', '-']],
  delete: [
    [
      '{"type":"task.deleted","taskId":"<root>"}',
      '{"kind":"task.deleted-audience","taskId":"<root>","visibleUserIds":["<owner>"]}',
    ],
    [
      '{"type":"task.deleted","taskId":"<child>"}',
      '{"kind":"task.deleted-audience","taskId":"<child>","visibleUserIds":["<member>","<owner>"]}',
    ],
  ],
  recovery: [
    [
      '{"type":"task.deleted","taskId":"<root>"}',
      '{"kind":"task.deleted-audience","taskId":"<root>","visibleUserIds":["<owner>"]}',
    ],
    [
      '{"type":"task.deleted","taskId":"<child>"}',
      '{"kind":"task.deleted-audience","taskId":"<child>","visibleUserIds":["<member>"]}',
    ],
  ],
  diagnose: [
    [
      '{"type":"lifecycle.alert","taskId":"<task>","rule":"R1","severity":"warning","transition":"new"}',
      '-',
    ],
  ],
  repair: [['{"type":"lifecycle.alert.resolved","taskId":"<task>"}', '-']],
  autoRepair: [
    ['{"type":"lifecycle.alert.resolved","taskId":"<task>"}', '-'],
    [
      '{"type":"lifecycle.alert","taskId":"<task>","rule":"S4","severity":"warning","transition":"new"}',
      '-',
    ],
  ],
  members: [
    [
      '{"type":"task.members.changed","taskId":"<task>"}',
      '{"kind":"task.members-changed-audience","taskId":"<task>","visibleUserIds":["<member>","<owner>"]}',
    ],
  ],
}

type Listen = (listener: (msg: unknown, context: unknown) => void) => () => void

function normalizer(map: ReadonlyMap<string, string>) {
  const replace = (text: string) => {
    let out = text
    for (const [from, to] of map) out = out.replaceAll(from, to)
    return out
  }
  return (msg: unknown, context: unknown): Frame => {
    const ctx =
      context === undefined
        ? '-'
        : JSON.stringify(context, (_key, value: unknown) =>
            value instanceof Set ? [...value].map((v) => replace(String(v))).sort() : value,
          )
    return [replace(JSON.stringify(msg)), replace(ctx)]
  }
}

async function capture(
  listen: Listen,
  map: ReadonlyMap<string, string>,
  keep: (msg: { readonly type: string; readonly taskId?: string }) => boolean,
  run: () => Promise<void>,
): Promise<Frame[]> {
  const frames: Frame[] = []
  const normalize = normalizer(map)
  const stop = listen((msg, context) => {
    if (keep(msg as { readonly type: string; readonly taskId?: string }))
      frames.push(normalize(msg, context))
  })
  try {
    await run()
  } finally {
    stop()
  }
  return frames
}

const DRIVER_TOKEN = 'd'.repeat(64)
const LINEAGE = (id: string) => ({
  executionLineageId: id,
  lineageSlotPathJson: JSON.stringify([
    { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
  ]),
})

async function seedDoneTask(
  db: PersistenceDb,
  over: Partial<Parameters<typeof taskFixture>[1]> = {},
  lineage = false,
): Promise<string> {
  const id = ulid()
  await workflowFixture(db, {
    id: `wf_${id}`,
    name: 'rfc671',
    description: '',
    definition: '{}',
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id,
    name: `task-${id}`,
    workflowId: `wf_${id}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/aw-rfc671',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'done',
    inputs: '{}',
    startedAt: Date.now(),
    ...(lineage ? LINEAGE(id) : {}),
    ...over,
  })
  return id
}

async function people(db: PersistenceDb) {
  const owner = await createUser(db, {
    username: 'rfc671-owner',
    displayName: 'Owner',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const member = await createUser(db, {
    username: 'rfc671-member',
    displayName: 'Member',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const admin = await createUser(db, {
    username: 'rfc671-admin',
    displayName: 'Admin',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  return {
    owner,
    member,
    ownerToken: (await createSession({ db, userId: owner.id })).token,
    adminToken: (await createSession({ db, userId: admin.id })).token,
  }
}

/**
 * The composed application's own tasks-list publishers, driven the way HEAD's golden was recorded (the same fixtures
 * and requests; HEAD read them through the module singleton, here `listen` is the application's topic).
 */
async function driveApplicationPublishers(
  db: PersistenceDb,
  opened: Pick<OpenedProviderHttpApplication, 'app' | 'runtime' | 'lifecycleSteps'>,
  listen: Listen,
): Promise<Readonly<Record<string, readonly Frame[]>>> {
  const out: Record<string, readonly Frame[]> = {}
  const who = await people(db)
  const lifecycleOf =
    (taskId: string) => (msg: { readonly type: string; readonly taskId?: string }) =>
      msg.type.startsWith('lifecycle.') && msg.taskId === taskId

  // L1 — the lifecycle projector (the list frame of a transition).
  out.projector = await capture(
    listen,
    new Map(),
    (msg) => msg.taskId === 't-671',
    async () => {
      await opened.runtime.taskExecution.lifecycleProjector.handle({
        ...transition(5, { previousStatus: 'running', status: 'failed', errorSummary: 'boom' }),
        eventId: 'e-671',
        eventGroupId: 'g-671',
        aggregate: { kind: 'task', id: 't-671', seq: 5 },
        operationRef: 'op-671',
        payload: {
          ...transition(5, {}).payload,
          taskId: 't-671',
          previousStatus: 'running',
          status: 'failed',
          errorSummary: 'boom',
        },
      } as never)
    },
  )

  // L2 — a root deletion announces every task of the tree with its frozen audience.
  {
    const { taskCollaborators } = tablesOf(db)
    const root = await seedDoneTask(db, { ownerUserId: who.owner.id })
    const child = await seedDoneTask(db, {
      ownerUserId: who.member.id,
      parentTaskId: root,
      invocationDepth: 1,
    })
    await insertOne(db, taskCollaborators, {
      taskId: child,
      userId: who.owner.id,
      role: 'collaborator',
      addedBy: who.member.id,
      addedAt: Date.now(),
    })
    const map = new Map([
      [root, '<root>'],
      [child, '<child>'],
      [who.owner.id, '<owner>'],
      [who.member.id, '<member>'],
    ])
    out.delete = await capture(
      listen,
      map,
      (msg) => msg.type === 'task.deleted',
      async () => {
        const res = await opened.app.request(`/api/tasks/${root}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${who.adminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ confirm: `task-${root}` }),
        })
        if (res.status !== 200) throw new Error(`delete ${res.status}`)
      },
    )
  }

  // L3 — the boot step resumes an interrupted deletion and announces the tree the same way.
  {
    const root = await seedDoneTask(db, { ownerUserId: who.owner.id })
    const child = await seedDoneTask(db, { ownerUserId: who.member.id, parentTaskId: root })
    const maintenance = opened.runtime.taskExecution.persistence.terminalMaintenance
    const members = await maintenance.snapshotTree(root)
    const claim = await maintenance.claim({
      rootTaskId: root,
      operation: 'delete',
      members,
      cleanupPlanJson: JSON.stringify({
        v: 2,
        taskId: root,
        parentTaskId: null,
        worktrees: [],
        directories: [],
      }),
      now: 50,
    })
    await maintenance.transition({ claim, to: 'io-complete', now: 51 })
    const map = new Map([
      [root, '<root>'],
      [child, '<child>'],
      [who.owner.id, '<owner>'],
      [who.member.id, '<member>'],
    ])
    const step = opened.lifecycleSteps['task-delete-recovery']
    if (typeof step !== 'function') throw new Error('task-delete-recovery not composed')
    out.recovery = await capture(
      listen,
      map,
      (msg) => msg.type === 'task.deleted',
      async () => {
        await step()
      },
    )
  }

  // L4 — the diagnose route reports the new R1 finding.
  {
    const def: WorkflowDefinition = {
      $schema_version: 2,
      inputs: [],
      nodes: [{ id: 'rev_1', kind: 'review' } as WorkflowNode],
      edges: [],
      outputs: [],
    }
    const taskId = `task_${ulid()}`
    await workflowFixture(db, { id: `wf_${taskId}`, name: 'wf', definition: JSON.stringify(def) })
    await taskFixture(db, {
      id: taskId,
      name: 't',
      workflowId: `wf_${taskId}`,
      workflowSnapshot: JSON.stringify(def),
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'awaiting_review',
      inputs: '{}',
      startedAt: Date.now(),
      ...LINEAGE(taskId),
    })
    const runId = ulid()
    await nodeRunFixture(db, {
      id: runId,
      taskId,
      nodeId: 'rev_1',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'awaiting_review',
      startedAt: Date.now(),
    })
    const { docVersions } = tablesOf(db)
    await insertOne(db, docVersions, {
      id: ulid(),
      taskId,
      reviewNodeId: 'rev_1',
      reviewNodeRunId: runId,
      sourceNodeId: 'doc',
      sourcePortName: 'docpath',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'dv/v1.md')),
      decision: 'approved',
      decidedAt: Date.now(),
    })
    out.diagnose = await capture(
      listen,
      new Map([[taskId, '<task>']]),
      lifecycleOf(taskId),
      async () => {
        const res = await opened.app.request(`/api/tasks/${taskId}/diagnose`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${DRIVER_TOKEN}` },
        })
        if (res.status !== 200) throw new Error(`diagnose ${res.status}`)
      },
    )
  }

  // L4 (repair) — the repair route resolves the S3 alert it acted on.
  {
    const def: WorkflowDefinition = {
      $schema_version: 4,
      inputs: [],
      nodes: [{ id: 'rev_1', kind: 'review' } as WorkflowNode],
      edges: [],
    }
    const taskId = ulid()
    const workflowId = ulid()
    await workflowFixture(db, { id: workflowId, name: 'w', definition: JSON.stringify(def) })
    await taskFixture(db, {
      id: taskId,
      name: 't',
      workflowId,
      workflowSnapshot: JSON.stringify(def),
      repoPath: '/tmp/r',
      worktreePath: mkdtempSync(join(tmpdir(), 'aw-rfc671-repair-')),
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
      ...LINEAGE(taskId),
    })
    await nodeRunFixture(db, {
      id: ulid(),
      taskId,
      nodeId: 'rev_1',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'interrupted',
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
    })
    const alertId = ulid()
    const { lifecycleAlerts } = tablesOf(db)
    await insertOne(db, lifecycleAlerts, {
      id: alertId,
      taskId,
      rule: 'S3',
      severity: 'warning',
      detail: JSON.stringify({ rule: 'S3' }),
      detectedAt: Date.now(),
      resolvedAt: null,
    })
    out.repair = await capture(
      listen,
      new Map([[taskId, '<task>']]),
      lifecycleOf(taskId),
      async () => {
        const res = await opened.app.request(`/api/tasks/${taskId}/alerts/${alertId}/repair`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${DRIVER_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ optionId: 'S3.demote-task', confirm: true }),
        })
        if (res.status !== 200) throw new Error(`repair ${res.status}`)
      },
    )
  }

  // L5 — the automatic repair loop kicks the stuck pending task and resolves its S4 alert.
  {
    const taskId = await seedDoneTask(
      db,
      {
        status: 'pending',
        startedAt: Date.now() - 600_000,
        // The kick resumes the task: its worktree must exist (RFC-108 T6).
        worktreePath: mkdtempSync(join(tmpdir(), 'aw-rfc671-kick-')),
      },
      true,
    )
    const { lifecycleAlerts } = tablesOf(db)
    await insertOne(db, lifecycleAlerts, {
      id: ulid(),
      taskId,
      rule: 'S4',
      severity: 'warning',
      detail: JSON.stringify({ pendingMs: 600000 }),
      detectedAt: Date.now() - 60000,
    })
    out.autoRepair = await capture(
      listen,
      new Map([[taskId, '<task>']]),
      lifecycleOf(taskId),
      async () => {
        await opened.runtime.taskExecution.lifecycleRepair.run({
          enabledRules: ['S4'],
          maxPerWindow: 10,
          windowMs: 60000,
        })
      },
    )
  }

  // L7 — a membership change is announced to the before ∪ after audience.
  {
    const taskId = await seedDoneTask(db, { ownerUserId: who.owner.id, status: 'running' })
    const map = new Map([
      [taskId, '<task>'],
      [who.owner.id, '<owner>'],
      [who.member.id, '<member>'],
    ])
    out.members = await capture(
      listen,
      map,
      (msg) => msg.type === 'task.members.changed',
      async () => {
        const res = await opened.app.request(`/api/tasks/${taskId}/members`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${who.ownerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ members: [{ userId: who.member.id, role: 'collaborator' }] }),
        })
        if (res.status !== 200) throw new Error(`members ${res.status}: ${await res.text()}`)
      },
    )
  }
  return out
}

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
const user = (id: string) =>
  buildActor({
    user: { id, username: id, displayName: id, role: 'user', status: 'active' },
    source: 'session',
  })
// sleep-ok: lets the tasks-list frame gate (async) settle; no database write is awaited.
const flush = () => new Promise((r) => setTimeout(r, 10))

/** The two alert frames HEAD wrote in three places (route notices, bootstrap's repair callbacks, the session). */
const ALERT_NEW =
  '{"type":"lifecycle.alert","taskId":"t-a","rule":"R1","severity":"warning","transition":"new"}'
const ALERT_PROMOTED =
  '{"type":"lifecycle.alert","taskId":"t-a","rule":"S4","severity":"error","transition":"promoted"}'
const ALERT_RESOLVED = '{"type":"lifecycle.alert.resolved","taskId":"t-a"}'

describe('RFC-671 ③ frames through the real topics and table are HEAD-identical', () => {
  test('lifecycle projector: each event’s tasks-list frame still before its task frames', async () => {
    const topics = createRealtimeTopics()
    const timeline: (readonly ['list' | 'task', string])[] = []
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

  test('one alert builder for the three sources; the table delivers its frames and gates the audience contexts', async () => {
    const topics = createRealtimeTopics()
    const table = buildRealtimeWebSocketChannels({
      channels: { ...STUB_REALTIME_CHANNELS, canViewTask: async () => true },
      presence: STUB_PRESENCE,
      topics,
    })
    expect(table['tasks-list'].channelKeyOf({ kind: 'tasks-list' })).toBe(topics.tasksList.key)
    expect(topics.tasksList.key).toBe('tasks-list')
    const watcher = fakeSocket(user('u-in'))
    const outsider = fakeSocket(user('u-out'))
    gatedSubscribe(watcher.ws, erasedSpecOf(table, 'tasks-list'), { kind: 'tasks-list' })
    gatedSubscribe(outsider.ws, erasedSpecOf(table, 'tasks-list'), { kind: 'tasks-list' })
    watcher.raw.length = 0
    outsider.raw.length = 0
    const notices = createTaskLifecycleAlertNotices(topics.tasksList)
    // The routes' and the automatic repair's path: an alert row leaves with its three public fields.
    notices.alert({ taskId: 't-a', rule: 'R1', severity: 'warning' }, 'new')
    notices.alert({ taskId: 't-a', rule: 'S4', severity: 'error' }, 'promoted')
    notices.resolved('t-a')
    // The session's path: a maintenance Worker delta, alerts first, through the same two writers.
    relayLifecycleAlertDelta(
      {
        kind: 'lifecycle-alerts',
        alerts: [
          { taskId: 't-a', rule: 'R1', severity: 'warning', transition: 'new' },
          { taskId: 't-a', rule: 'S4', severity: 'error', transition: 'promoted' },
        ],
        resolvedTaskIds: ['t-a'],
      },
      topics.tasksList,
    )
    // The deletion's audience context reaches the table's gate from the owner's topic.
    topics.tasksList.publish(
      { type: 'task.deleted', taskId: 't-d' },
      { kind: 'task.deleted-audience', taskId: 't-d', visibleUserIds: new Set(['u-in']) },
    )
    await flush()
    const expected = [ALERT_NEW, ALERT_PROMOTED, ALERT_RESOLVED]
    const deleted = '{"type":"task.deleted","taskId":"t-d"}'
    // The frame gate is asynchronous, so frames of different kinds may settle out of order (as at HEAD).
    expect(watcher.raw.filter((frame) => frame !== deleted)).toEqual([...expected, ...expected])
    expect(watcher.raw.filter((frame) => frame === deleted)).toEqual([deleted])
    expect(outsider.raw).toEqual([...expected, ...expected])
  })

  test('two applications never cross: a frame on one set reaches only its own subscribers', () => {
    const first = createRealtimeTopics()
    const second = createRealtimeTopics()
    expect(first.tasksList === second.tasksList).toBe(false)
    const seen: string[] = []
    const stop = first.tasksList.subscribe(first.tasksList.key, (m) => seen.push(JSON.stringify(m)))
    createTaskLifecycleAlertNotices(second.tasksList).resolved('t-x')
    expect(seen).toEqual([])
    createTaskLifecycleAlertNotices(first.tasksList).resolved('t-x')
    expect(seen).toEqual(['{"type":"lifecycle.alert.resolved","taskId":"t-x"}'])
    stop()
    createTaskLifecycleAlertNotices(first.tasksList).resolved('t-x')
    expect(seen).toHaveLength(1)
  })
})

describeEachProviderHttpApplication(
  'RFC-671 ③ the composed application publishes on the tasks-list topic it hands out',
  { token: DRIVER_TOKEN, opencodeVersion: '1.15.0', dbVersion: 1, tempPrefix: 'rfc671-' },
  (scope) => {
    test('projector, deletion, boot recovery, diagnose, repair, automatic repair and members: HEAD frames, own topic only', async () => {
      const opened = await scope.open()
      const elsewhere: unknown[] = []
      const other = createRealtimeTopics().tasksList
      const stopOther = other.subscribe(other.key, (m) => elsewhere.push(m))
      try {
        const frames = await driveApplicationPublishers(scope.harness.db, opened, (listener) =>
          opened.realtimeTopics.tasksList.subscribe(opened.realtimeTopics.tasksList.key, listener),
        )
        expect(frames).toEqual(GOLDEN_APPLICATION)
      } finally {
        stopOther()
      }
      expect(elsewhere).toEqual([])
    }, 60_000)

    test('the notices the runtime hands the routes and the session relay publish on the topic it hands out', async () => {
      const opened = await scope.open()
      const seen: string[] = []
      const topic = opened.realtimeTopics.tasksList
      const stop = topic.subscribe(topic.key, (m) => seen.push(JSON.stringify(m)))
      try {
        opened.runtime.taskExecution.lifecycleAlerts.alert(
          { taskId: 't-a', rule: 'R1', severity: 'warning' },
          'new',
        )
        opened.runtime.taskExecution.lifecycleAlerts.resolved('t-a')
        relayLifecycleAlertDelta(
          {
            kind: 'lifecycle-alerts',
            alerts: [{ taskId: 't-a', rule: 'R1', severity: 'warning', transition: 'new' }],
            resolvedTaskIds: ['t-a'],
          },
          topic,
        )
      } finally {
        stop()
      }
      expect(seen).toEqual([ALERT_NEW, ALERT_RESOLVED, ALERT_NEW, ALERT_RESOLVED])
    })
  },
)

describe('RFC-671 ③ the task routes take the application’s notices', () => {
  test('route composition fails closed without them (no module-level fallback)', () => {
    const unexpected = () => {
      throw new Error('route composition must not call unrelated dependencies')
    }
    const dependencies: Omit<TaskRouteDependencies, 'lifecycleAlerts'> = {
      workspaceQueries: new Proxy(
        {},
        { get: unexpected },
      ) as TaskRouteDependencies['workspaceQueries'],
      operations: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['operations'],
      diagnostics: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['diagnostics'],
      children: new Proxy({}, { get: unexpected }) as TaskRouteDependencies['children'],
      commandContexts: new Proxy(
        {},
        { get: unexpected },
      ) as TaskRouteDependencies['commandContexts'],
    }
    // @ts-expect-error Deliberately exercise a missing required composition dependency.
    expect(() => mountTaskRoutes(new Hono(), dependencies)).toThrow(
      'task-lifecycle-alerts-not-composed',
    )
  })
})

describe('RFC-671 ④ negative controls', () => {
  test('forged platform vocabulary, instances and reset hooks are reported', () => {
    const forged = unit(
      'platform/websocket/broadcaster.ts',
      [
        "export const TASKS_LIST_CHANNEL = 'tasks-list'",
        'export const tasksListBroadcaster = new TypedBroadcaster()',
        "export interface TaskDeletedAudienceContext { kind: 'task.deleted-audience' }",
        'export function resetBroadcastersForTests(): void {}',
        'class T { reset(): void {} }',
        'export const clearTopicsForTest = () => {}',
      ].join('\n'),
    )
    const registry = unit(
      'platform/websocket/registry.ts',
      [
        "import type { Permission, TaskWsMessage } from '@agent-workflow/shared'",
        "import { x } from './broadcaster'",
        'export interface ChannelMessageByKind { authority: unknown; task: TaskWsMessage }',
        'export interface WsConnectionData { authority: unknown }',
      ].join('\n'),
    )
    expect(platformExitFindings([forged, registry])).toEqual(
      [
        "platform/websocket/broadcaster.ts: channel 'tasks-list'",
        "platform/websocket/broadcaster.ts: context 'task.deleted-audience'",
        'platform/websocket/broadcaster.ts: declares TASKS_LIST_CHANNEL',
        'platform/websocket/broadcaster.ts: declares TaskDeletedAudienceContext',
        'platform/websocket/broadcaster.ts: declares resetBroadcastersForTests',
        'platform/websocket/broadcaster.ts: declares tasksListBroadcaster',
        'platform/websocket/broadcaster.ts: reset hook clearTopicsForTest',
        'platform/websocket/broadcaster.ts: reset hook reset',
        'platform/websocket/broadcaster.ts: reset hook resetBroadcastersForTests',
        'platform/websocket/registry.ts: declares ChannelMessageByKind',
        'platform/websocket/registry.ts: imports ./broadcaster',
        'platform/websocket/registry.ts: imports TaskWsMessage',
        'platform/websocket/registry.ts: names TaskWsMessage',
        "platform/websocket/registry.ts: per-kind member 'task'",
        'module-level instances: platform/websocket/broadcaster.ts:tasksListBroadcaster',
      ].sort(),
    )
  })

  test('a second construction, a fresh topic, a stray builder and mis-wired publishers are reported', () => {
    const units = sourceUnits()
    const swap = (path: string, from: string, to: string) =>
      units.map((u) => {
        if (u.path !== path) return u
        expect(u.source.text, `${path}: ${from}`).toContain(from)
        return unit(path, u.source.text.replace(from, to))
      })
    const aliased = [
      ...units,
      unit(
        'modules/collaboration/infrastructure/rogue.ts',
        "import { RealtimeTopic as Topic } from '@/platform/websocket/broadcaster'\nexport const t = new Topic<unknown>('tasks-list')\n",
      ),
    ]
    expect(
      wiringFindings(aliased).some((f) => f.startsWith('tasks-list topic constructed in:')),
    ).toBe(true)
    const twice = swap(
      TOPICS_ROOT,
      'tasksList: createTasksListRealtimeTopic(),',
      'tasksList: createTasksListRealtimeTopic(),\n    again: createTasksListRealtimeTopic(),',
    )
    expect(wiringFindings(twice)).toContain(
      `createTasksListRealtimeTopic() called in: ${TOPICS_ROOT}, ${TOPICS_ROOT}`,
    )
    const freshEmployee = swap(
      ROOT,
      'tasksList: realtimeTopics.tasksList,\n    graphAssist',
      'tasksList: createRealtimeTopics().tasksList,\n    graphAssist',
    )
    expect(wiringFindings(freshEmployee)).toEqual(
      expect.arrayContaining([
        'root → digital-employee bundle: 0 (want 1)',
        `realtimeTopics.tasksList read 3 times in ${ROOT}`,
      ]),
    )
    const freshNotices = swap(
      HTTP,
      'lifecycleAlerts: taskExecutionProvider.lifecycleAlerts',
      'lifecycleAlerts: createTaskLifecycleAlertNotices(createTasksListRealtimeTopic())',
    )
    expect(wiringFindings(freshNotices)).toEqual(
      expect.arrayContaining([
        'HTTP composition → task routes: 0 (want 1)',
        `createTaskLifecycleAlertNotices() called in: ${HTTP}, ${RUNTIME}`,
      ]),
    )
    const strayBuilder = swap(
      SESSION,
      'relayLifecycleAlertDelta(delta, application.realtimeTopics.tasksList)',
      "for (const taskId of delta.resolvedTaskIds) application.realtimeTopics.tasksList.publish({ type: 'lifecycle.alert.resolved', taskId })",
    )
    expect(wiringFindings(strayBuilder)).toEqual(
      expect.arrayContaining([
        'session relays maintenance deltas onto the application’s topic: 0 (want 1)',
        `lifecycle alert frames written in: ${[SESSION, NOTICES, NOTICES].sort().join(', ')}`,
      ]),
    )
    const freshRelay = swap(
      SESSION,
      'relayLifecycleAlertDelta(delta, application.realtimeTopics.tasksList)',
      'relayLifecycleAlertDelta(delta, createTasksListRealtimeTopic())',
    )
    expect(wiringFindings(freshRelay)).toEqual(
      expect.arrayContaining([
        'session relays maintenance deltas onto the application’s topic: 0 (want 1)',
        `createTasksListRealtimeTopic() called in: ${SESSION}, ${TOPICS_ROOT}`,
      ]),
    )
    const early = swap(
      MEMBERSHIP,
      '  await realtime.membersChanged()\n',
      '  realtime.announceMembersChanged(task.id, new Set())\n  await realtime.membersChanged()\n',
    )
    expect(wiringFindings(early)).toContain(
      'membership: the announcement does not follow the awaited revalidation',
    )
    const unawaited = swap(MEMBERSHIP, '  await realtime.membersChanged()\n', '')
    expect(wiringFindings(unawaited)).toContain(
      'membership: the announcement does not follow the awaited revalidation',
    )
    const recovery = swap(
      ROOT,
      '        realtimeTopics.tasksList,\n',
      '        createRealtimeTopics().tasksList,\n',
    )
    expect(wiringFindings(recovery)).toContain('root → boot delete recovery: 0 (want 1)')
    const table = swap(
      TABLE,
      'broadcaster: topics.tasksList,',
      'broadcaster: topics.task as never,',
    )
    expect(wiringFindings(table)).toContain('channel table subscribes on it: 0 (want 1)')
    // RFC-720: the case frames — a binding that publishes on a fresh topic, an announcement the use case drops.
    const freshCase = swap(
      EMPLOYEE_BUNDLE,
      '      caseChanged: (caseId, visibleUserIds) =>\n        input.tasksList.publish(',
      '      caseChanged: (caseId, visibleUserIds) =>\n        createTasksListRealtimeTopic().publish(',
    )
    expect(wiringFindings(freshCase)).toEqual(
      expect.arrayContaining([
        'employee case changed frame: 0 (want 1)',
        `createTasksListRealtimeTopic() called in: ${EMPLOYEE_BUNDLE}, ${TOPICS_ROOT}`,
      ]),
    )
    const silent = swap(
      CASE_MEMBERSHIP,
      '    deps.announcements.membersChanged(row.id, visibleUserIds)\n',
      '',
    )
    expect(wiringFindings(silent)).toContain(
      'case membership announces a member change through its port: 0 (want 1)',
    )
  }, 60_000)
})
