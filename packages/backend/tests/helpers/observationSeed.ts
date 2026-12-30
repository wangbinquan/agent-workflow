// RFC-630 §13.1 "装配" / "性能" (design/RFC-630-observability-scope-aspect-navigation/design.md) —
// what the assembled and the performance tests of the observation read model share:
//
//   - `composeObservation`: the read model composed exactly as the daemon binds it
//     (`bootstrap/daemonHttpComposition.ts`): `composeRunObservation` over the owners' real fact
//     factories — task-execution's task and workgroup facts, collaboration's gate facts (with the
//     node-run reads the bootstrap hands them), digital-employee's case facts, event-center's
//     subject events, the alert facts bootstrap joins (task-execution's lifecycle alerts and
//     system-operations' recovery events, RFC-656) — and the live account and workflow
//     name directories. Only the text-theme runner (never called by a read) and the runtime
//     directory (read by price lines only) are stubs;
//   - row builders and seeders that write the real tables the way their writers leave them:
//     tasks and node runs through the model fixtures, runtime calls with their model rows (a
//     call's totals are the sum of its model rows, as the recorder keeps them), review versions,
//     clarify rounds, operations, alerts, recovery events, digital employees, cases and rounds.
import { uncheckedRounds } from './jobOutcomes'
import { openApplicationWork } from './applicationWorkFixture'
import {
  TASK_DEFINITION_HOSTS,
  WORKFLOW_SCHEMA_VERSION,
  type ObservationTokens,
} from '@agent-workflow/shared'
import { buildActor, type Actor } from './auth/actor'
import { createProcessGateFacts } from '@/modules/collaboration/composition/processFacts'
import { createProcessEmployeeFacts } from '@/modules/digital-employee/composition/processFacts'
import {
  contentDigest,
  digitalEmployeeDefinitionContentSchema,
} from '@/modules/digital-employee/domain/model'
import { createProcessSubjectEvents } from '@/modules/event-center/composition/processFacts'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/composition'
import {
  composeRunObservation,
  type RunObservation,
} from '@/modules/run-observability/composition/runObservation'
import { composeProcessAlertFacts } from '@/bootstrap/processAlertFacts'
import {
  createProcessTaskFacts,
  createProcessWorkgroupFacts,
} from '@/modules/task-execution/composition/processFacts'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
  type NodeRunFixtureSpec,
  type TaskFixtureSpec,
} from './model'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import { processTaskMembership } from './taskMembershipFacts'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** The definition anchor a digital employee's internal host task is launched on. */
export const EMPLOYEE_HOST_WORKFLOW = TASK_DEFINITION_HOSTS['digital-employee'].id

// --- the read model -----------------------------------------------------------------------

/**
 * The digital-employee types the case facts ask for rework declarations and feedback
 * projections. No case of these fixtures is of a registered type, and no type package is stored:
 * every manifest is absent and the work items are named by their references, as for a type this
 * build does not know.
 */
const NO_EMPLOYEE_TYPES: Parameters<typeof createProcessEmployeeFacts>[1] = {
  typePackages: [],
  contextCodecs: [],
}

/**
 * RFC-633: the owners' fact implementations and directories the read model is composed with, as
 * `composeObservation` binds them — what a test projects the units with (the statistics are read
 * from the projection, `helpers/statisticsProjection.ts`).
 */
export function observationFactsOf(db: PersistenceDb, clock: () => number) {
  const owners = composeOwnerIdentityQueries(db)
  const workflows = createWorkflowExecutionQueries(db)
  return {
    tasks: createProcessTaskFacts(db, processTaskMembership, clock),
    workgroups: createProcessWorkgroupFacts(db),
    gates: createProcessGateFacts(db, taskExecutionParticipants),
    employees: createProcessEmployeeFacts(db, NO_EMPLOYEE_TYPES),
    events: createProcessSubjectEvents(db),
    alerts: composeProcessAlertFacts(db),
    identities: {
      identities: async (userIds: readonly string[]) => [
        ...(await owners.loadOwnerIdentities(userIds)).values(),
      ],
    },
    workflowNames: {
      names: async (workflowIds: readonly string[]) =>
        new Map((await workflows.summaries(workflowIds)).map((row) => [row.id, row.name])),
    },
  } satisfies Pick<
    Parameters<typeof composeRunObservation>[0],
    | 'tasks'
    | 'workgroups'
    | 'gates'
    | 'employees'
    | 'events'
    | 'alerts'
    | 'identities'
    | 'workflowNames'
  >
}

/** The read model as the daemon composes it, over one database and one clock. */
export function composeObservation(db: PersistenceDb, clock: () => number): RunObservation {
  return composeRunObservation({
    writable: () => true,
    work: openApplicationWork(),
    rounds: uncheckedRounds,
    db,
    runtimes: {
      async directory() {
        return { runtimes: [] }
      },
    },
    ...observationFactsOf(db, clock),
    runner: {
      async run() {
        return { ok: false, code: 'observation-fixture-no-model', message: 'no model here' }
      },
    },
    configuration: { read: async () => ({}) },
    clock,
    report: () => {},
  })
}

/** A signed-in account: an admin may read every task, a user its own. */
export function observer(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

// --- accounts, workflows, tasks, node runs -------------------------------------------------

export async function seedUsers(
  db: PersistenceDb,
  users: readonly { readonly id: string; readonly role: 'admin' | 'user' }[],
  createdAt: number,
): Promise<void> {
  const { users: table } = tablesOf(db)
  for (const user of users)
    await insertOne(db, table, {
      id: user.id,
      username: user.id,
      displayName: `Name of ${user.id}`,
      role: user.role,
      status: 'active' as const,
      createdAt,
      updatedAt: createdAt,
    })
}

/** A workflow definition document at the current schema version (nodes are read field by field). */
export function workflowDefinitionJson(nodes: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [],
    nodes,
    edges: [],
  })
}

export async function seedWorkflow(
  db: PersistenceDb,
  id: string,
  name: string,
  definition: string,
): Promise<void> {
  await workflowFixture(db, { id, name, definition })
}

export type SeedTask = Partial<TaskFixtureSpec> &
  Pick<TaskFixtureSpec, 'id' | 'status' | 'startedAt' | 'workflowId'>

/** A task through the model fixture: the same aggregate split production task creation writes. */
export async function seedTask(db: PersistenceDb, spec: SeedTask): Promise<void> {
  await taskFixture(db, {
    name: `task ${spec.id}`,
    workflowSnapshot: '{}',
    repoPath: '/tmp/never-read',
    worktreePath: '/tmp/never-read',
    baseBranch: 'main',
    branch: `agent-workflow/${spec.id}`,
    inputs: '{}',
    ...spec,
  })
}

/** The launch fields of a digital employee's internal host task of one round. */
export function internalHostOf(
  roundId: string,
  caseId: string | null,
): Pick<
  TaskFixtureSpec,
  'workflowId' | 'catalogVisibility' | 'digitalEmployeeRoundId' | 'digitalEmployeeCaseId'
> {
  return {
    workflowId: EMPLOYEE_HOST_WORKFLOW,
    catalogVisibility: 'internal',
    digitalEmployeeRoundId: roundId,
    digitalEmployeeCaseId: caseId,
  }
}

/** The launch fields of a workflow a digital employee runs as a tool in one round. */
export function toolWorkflowOf(
  roundId: string,
  caseId: string,
): Pick<TaskFixtureSpec, 'catalogVisibility' | 'digitalEmployeeRoundId' | 'digitalEmployeeCaseId'> {
  return {
    catalogVisibility: 'internal',
    digitalEmployeeRoundId: roundId,
    digitalEmployeeCaseId: caseId,
  }
}

/** The launch document of a workgroup task (field names as the workgroup launch stores them). */
export function workgroupConfigJson(input: {
  readonly workgroupId: string
  readonly workgroupName: string
  readonly completionGate: boolean
}): string {
  return JSON.stringify({
    workgroupId: input.workgroupId,
    workgroupName: input.workgroupName,
    mode: 'leader_worker',
    leaderMemberId: 'm-lead',
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 10,
    completionGate: input.completionGate,
    instructions: '',
    goal: 'ship it',
    members: [
      {
        id: 'm-lead',
        memberType: 'agent',
        agentName: 'planner',
        agentId: 'agent-lead',
        userId: null,
        displayName: 'Lead',
        roleDesc: '',
      },
    ],
  })
}

/** A node run through the model fixture (identity, lineage and selection as the minting path writes them). */
export async function seedRun(db: PersistenceDb, spec: NodeRunFixtureSpec): Promise<void> {
  await nodeRunFixture(db, spec)
}

// --- runtime calls ----------------------------------------------------------------------------

export interface SeedModel {
  readonly model: string
  readonly input: number
  readonly output?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  /** null: no price for this model. */
  readonly costNano: number | null
}

export interface SeedCall {
  readonly id: string
  readonly taskId: string | null
  readonly nodeRunId?: string | null
  readonly startedAt: number
  /** Default one minute; a running call has none. */
  readonly durationMs?: number
  readonly purpose?: 'task' | 'system'
  readonly systemKind?: string | null
  readonly ownerUserId?: string | null
  readonly agentId?: string | null
  readonly agentName: string
  readonly runtimeId?: string | null
  readonly runtimeName?: string | null
  readonly protocol?: string
  readonly status?: 'running' | 'done' | 'failed' | 'interrupted'
  readonly models: readonly SeedModel[]
}

const modelTokens = (row: SeedModel) =>
  row.input + (row.output ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0)

/** The four token classes of a call: the sum of its model rows. */
export function tokenClassesOfCall(call: SeedCall): ObservationTokens {
  const sum = (pick: (row: SeedModel) => number) =>
    call.models.reduce((total, row) => total + pick(row), 0)
  return {
    input: sum((row) => row.input),
    cacheRead: sum((row) => row.cacheRead ?? 0),
    cacheWrite: sum((row) => row.cacheWrite ?? 0),
    output: sum((row) => row.output ?? 0),
  }
}

export const tokensOfCall = (call: SeedCall): number =>
  call.models.reduce((total, row) => total + modelTokens(row), 0)

export const costOfCall = (call: SeedCall): number =>
  call.models.reduce((total, row) => total + (row.costNano ?? 0), 0)

/** The rows the recorder leaves for one call: the call with its totals, and one row per model. */
export function callRowsOf(call: SeedCall) {
  const status = call.status ?? 'done'
  const ended = status !== 'running'
  const classes = tokenClassesOfCall(call)
  const relevant = call.models.filter((row) => modelTokens(row) > 0)
  const costState =
    relevant.length === 0
      ? ('none' as const)
      : relevant.every((row) => row.costNano !== null)
        ? ('priced' as const)
        : relevant.every((row) => row.costNano === null)
          ? ('unpriced' as const)
          : ('partial' as const)
  return {
    call: {
      id: call.id,
      purpose: call.purpose ?? ('task' as const),
      taskId: call.taskId,
      nodeRunId: call.nodeRunId ?? null,
      systemKind: call.systemKind ?? null,
      systemLabel: null,
      ownerUserId: call.ownerUserId ?? null,
      agentId: call.agentId ?? null,
      agentName: call.agentName,
      runtimeId: call.runtimeId === undefined ? 'rt-1' : call.runtimeId,
      runtimeName: call.runtimeName === undefined ? 'claude-main' : call.runtimeName,
      protocol: call.protocol ?? 'claude-code',
      status,
      startedAt: call.startedAt,
      endedAt: ended ? call.startedAt + (call.durationMs ?? MINUTE) : null,
      usageState:
        call.models.length === 0
          ? ended
            ? ('none' as const)
            : ('pending' as const)
          : ended
            ? ('complete' as const)
            : ('partial' as const),
      inputTokens: classes.input,
      cacheReadTokens: classes.cacheRead,
      cacheWriteTokens: classes.cacheWrite,
      outputTokens: classes.output,
      reasoningTokens: 0,
      costNano: costOfCall(call),
      costState,
      updatedAt: call.startedAt,
    },
    models: call.models.map((row) => ({
      callId: call.id,
      model: row.model,
      inputTokens: row.input,
      cacheReadTokens: row.cacheRead ?? 0,
      cacheWriteTokens: row.cacheWrite ?? 0,
      outputTokens: row.output ?? 0,
      reasoningTokens: 0,
      priceId: null,
      costNano: row.costNano,
      costState:
        modelTokens(row) === 0
          ? ('none' as const)
          : row.costNano === null
            ? ('unpriced' as const)
            : ('priced' as const),
    })),
  }
}

export async function seedCalls(db: PersistenceDb, calls: readonly SeedCall[]): Promise<void> {
  const { observationCalls, observationCallModels } = tablesOf(db)
  for (const call of calls) {
    const rows = callRowsOf(call)
    await insertOne(db, observationCalls, rows.call)
    for (const model of rows.models) await insertOne(db, observationCallModels, model)
  }
}

// --- human gates, operations, alerts ------------------------------------------------------------

/** One version of a review round, as the review writers leave it (the facts never read its body). */
export function reviewVersionRowOf(input: {
  readonly id: string
  readonly taskId: string
  readonly reviewNodeId: string
  readonly reviewNodeRunId: string
  readonly sourceNodeId: string
  readonly createdAt: number
  readonly decision: 'pending' | 'approved' | 'rejected' | 'iterated'
  readonly decidedAt?: number | null
  readonly decidedBy?: string | null
}) {
  return {
    id: input.id,
    taskId: input.taskId,
    reviewNodeId: input.reviewNodeId,
    reviewNodeRunId: input.reviewNodeRunId,
    sourceNodeId: input.sourceNodeId,
    sourcePortName: 'docpath',
    versionIndex: 1,
    reviewIteration: 0,
    ...contentRowColumns(
      legacyContentRef('review-body-path', 'local-file', `doc_versions/${input.id}.md`),
    ),
    commentsJson: '[]',
    decision: input.decision,
    decisionReason: null,
    createdAt: input.createdAt,
    decidedAt: input.decidedAt ?? null,
    decidedBy: input.decidedBy ?? null,
  }
}

export async function seedReviewVersion(
  db: PersistenceDb,
  input: Parameters<typeof reviewVersionRowOf>[0],
): Promise<void> {
  const { docVersions } = tablesOf(db)
  await insertOne(db, docVersions, reviewVersionRowOf(input))
}

/** One clarify round with one question and its answer when it was answered. */
export async function seedClarifyRound(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly taskId: string
    readonly askingNodeId: string
    readonly askingNodeRunId: string
    readonly intermediaryNodeId: string
    readonly intermediaryNodeRunId: string
    readonly createdAt: number
    /** Absent: still waiting for an answer. */
    readonly answeredAt?: number
    readonly answeredBy?: string
  },
): Promise<void> {
  const answered = input.answeredAt !== undefined
  await clarifyRoundFixture(db, {
    id: input.id,
    taskId: input.taskId,
    kind: 'self',
    askingNodeId: input.askingNodeId,
    askingNodeRunId: input.askingNodeRunId,
    askingShardKey: null,
    intermediaryNodeId: input.intermediaryNodeId,
    intermediaryNodeRunId: input.intermediaryNodeRunId,
    questions: JSON.stringify([
      {
        id: 'q1',
        title: 'Which way?',
        kind: 'single',
        recommended: false,
        options: [
          { label: 'A', description: '', recommended: true, recommendationReason: '' },
          { label: 'B', description: '', recommended: false, recommendationReason: '' },
        ],
      },
    ]),
    ...(answered
      ? {
          answers: JSON.stringify([
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: ['A'],
              customText: '',
            },
          ]),
          status: 'answered' as const,
          directive: 'continue' as const,
          answeredAt: input.answeredAt,
          answeredBy: input.answeredBy ?? null,
        }
      : { status: 'awaiting_human' as const }),
    createdAt: input.createdAt,
  })
}

/** One operation a person performed, as the route registry records it. */
export async function seedOperation(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly action: string
    readonly subjectKind: 'task' | 'node-run' | 'employee-case'
    readonly subjectId: string
    readonly actorUserId: string
    readonly at: number
  },
): Promise<void> {
  const { observationOperations } = tablesOf(db)
  await insertOne(db, observationOperations, {
    id: input.id,
    action: input.action,
    subjectKind: input.subjectKind,
    subjectId: input.subjectId,
    actorUserId: input.actorUserId,
    transport: 'http' as const,
    firstAt: input.at,
    lastAt: input.at,
  })
}

export function alertRowOf(input: {
  readonly id: string
  readonly taskId: string
  readonly rule: string
  readonly severity?: string
  readonly detectedAt: number
  readonly resolvedAt?: number | null
}) {
  return {
    id: input.id,
    taskId: input.taskId,
    rule: input.rule,
    severity: input.severity ?? 'warn',
    detail: `detail of ${input.id}`,
    detectedAt: input.detectedAt,
    resolvedAt: input.resolvedAt ?? null,
  }
}

export async function seedAlert(
  db: PersistenceDb,
  input: Parameters<typeof alertRowOf>[0],
): Promise<void> {
  const { lifecycleAlerts } = tablesOf(db)
  await insertOne(db, lifecycleAlerts, alertRowOf(input))
}

export async function seedRecovery(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly taskId: string
    readonly kind: string
    readonly at: number
  },
): Promise<void> {
  const { recoveryEvents } = tablesOf(db)
  await insertOne(db, recoveryEvents, {
    id: input.id,
    taskId: input.taskId,
    nodeRunId: null,
    actor: 'system',
    kind: input.kind,
    reason: null,
    beforeJson: JSON.stringify({ status: 'running' }),
    afterJson: null,
    createdAt: input.at,
  })
}

// --- digital employees ---------------------------------------------------------------------------

export async function seedEmployee(
  db: PersistenceDb,
  input: {
    readonly id: string
    readonly name: string
    readonly typeId: string
    readonly at: number
  },
): Promise<void> {
  const { employeeDefinitions } = tablesOf(db)
  await insertOne(db, employeeDefinitions, {
    id: input.id,
    name: input.name,
    typeId: input.typeId,
    typeRevision: 1,
    configurationJson: '{}',
    createdAt: input.at,
    updatedAt: input.at,
  })
}

/** The revision of an employee that its cases were started with: a case is not shown without it. */
export async function seedEmployeeRevision(
  db: PersistenceDb,
  input: {
    readonly employeeId: string
    readonly name: string
    readonly typeId: string
    readonly at: number
  },
): Promise<void> {
  const { employeeDefinitionRevisions } = tablesOf(db)
  const content = digitalEmployeeDefinitionContentSchema.parse({
    schemaVersion: 1,
    typeRef: { typeId: input.typeId, revision: 1 },
    jobTemplateRef: { id: `${input.employeeId}-job`, revision: 1 },
    displayName: input.name,
    workScopeRef: { id: `${input.employeeId}-scope`, revision: 1 },
    workScopeSummary: 'seeded',
    exactToolBindings: [],
    exactCollaborationBindings: [],
    compiledClosureDigest: contentDigest({ seeded: input.employeeId }),
  })
  await insertOne(db, employeeDefinitionRevisions, {
    employeeId: input.employeeId,
    revision: 1,
    contentJson: JSON.stringify(content),
    contentDigest: contentDigest(content),
    createdAt: input.at,
  })
}

/** One case row as the runtime leaves it: created at `createdAt`, ended at `terminalAt` when given. */
export function caseRowOf(input: {
  readonly id: string
  readonly employeeId: string
  readonly typeId: string
  readonly ownerUserId: string | null
  readonly createdAt: number
  /** Absent: the case has not ended. */
  readonly terminalAt?: number
  readonly terminalKind?: string | null
}) {
  const ended = input.terminalAt !== undefined
  return {
    id: input.id,
    name: `case ${input.id}`,
    employeeId: input.employeeId,
    employeeRevision: 1,
    typeId: input.typeId,
    typeRevision: 1,
    primaryContextId: `${input.id}-context`,
    executionPolicyRevision: 1,
    ownerUserId: input.ownerUserId,
    launchOrigin: 'manual' as const,
    state: ended ? ('terminal' as const) : ('active' as const),
    terminalKind: ended ? (input.terminalKind ?? null) : null,
    blockReason: null,
    currentWorkItemRef: null,
    activeRoundId: null,
    revision: 1,
    writerGeneration: 1,
    createdAt: input.createdAt,
    updatedAt: input.terminalAt ?? input.createdAt,
    terminalAt: input.terminalAt ?? null,
  }
}

export async function seedCase(
  db: PersistenceDb,
  input: Parameters<typeof caseRowOf>[0],
): Promise<void> {
  const { employeeCases } = tablesOf(db)
  await insertOne(db, employeeCases, caseRowOf(input))
}

/** One reaction round of a case; settled (completed) at `settledAt` when given. */
export function roundRowOf(input: {
  readonly id: string
  readonly caseId: string
  readonly employeeId: string
  readonly workItemRef: string
  readonly createdAt: number
  readonly settledAt?: number
}) {
  const settled = input.settledAt !== undefined
  return {
    id: input.id,
    caseId: input.caseId,
    caseRevision: 1,
    inboxId: null,
    employeeId: input.employeeId,
    employeeRevision: 1,
    ruleId: 'fixture-rule',
    workItemRef: input.workItemRef,
    workContractId: 'fixture.contract',
    workContractVersion: 1,
    toolId: null,
    toolRevision: null,
    executionPolicyRevision: 1,
    inputContextRefsJson: '[]',
    planJson: '{}',
    state: settled ? ('completed' as const) : ('running' as const),
    executionRef: null,
    outputJson: settled ? '{}' : null,
    attemptOrdinal: 0,
    createdAt: input.createdAt,
    updatedAt: input.settledAt ?? input.createdAt,
    settledAt: input.settledAt ?? null,
  }
}

export async function seedRound(
  db: PersistenceDb,
  input: Parameters<typeof roundRowOf>[0],
): Promise<void> {
  const { employeeReactionRounds } = tablesOf(db)
  await insertOne(db, employeeReactionRounds, roundRowOf(input))
}
