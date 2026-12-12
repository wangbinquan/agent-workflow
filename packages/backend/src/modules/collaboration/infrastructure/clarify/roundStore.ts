// RFC-684 (RFC-294 S15 batch 5b) — the clarify round use cases' adapters (`application/ports/clarifyRounds.ts` and
// `humanGatePark.ts`; the use cases are `application/clarify/{openRound,designerReadiness,crossClarifyShortCircuit,
// workgroupClarify}.ts`):
//   · the reads on the root handle: each member is one statement or task-execution participant call of HEAD 752ef5deb's
//     `clarify/service.ts` / `collaborationWorkgroupClarify.ts`, verbatim, handed back as is; the round projection
//     (row read → answer projection → `rowToRound`) hands back the DTO;
//   · the transaction runner: the short circuit forwards, inline, to `withTaskExecutionWrite`, the autonomous dismissal
//     to `databaseSessionFor(db).transaction`, each opening its session on that transaction (one HEAD call per member);
//   · the human-gate park (task-execution's `parkPreparedHumanGate` with HEAD's argument object), the command context
//     factory (`createCollaborationCommandContext` with HEAD's input) and the broadcast on the application's task topic.
// It decides nothing: no business error is built or thrown here.
import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import {
  terminatedAsForStatus,
  type ClarifyQuestion,
  type ClarifyRoundKind,
  type ClarifyRoundStatus,
  type ClarifyTruncationWarning,
  type TaskWsMessage,
} from '@agent-workflow/shared'
import { parkPreparedHumanGate } from '@/modules/task-execution/public/commands'
import {
  fenceTaskWrite,
  withTaskExecutionWrite,
} from '@/modules/task-execution/public/participants'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { ContentStore } from '@/platform/content/contentStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type {
  AutonomousDismissalSession,
  ClarifyRoundDto,
  ClarifyRoundOpenDependencies,
  ClarifyRoundReads,
  ClarifyRoundTransactions,
  CrossClarifyShortCircuitDependencies,
  CrossClarifyShortCircuitSession,
  WorkgroupClarifyDependencies,
} from '../../application/ports/clarifyRounds'
import type { CollaborationTaskRolePolicy } from '../../application/ports/collaborationTaskRolePolicy'
import type { HumanGateParkPort } from '../../application/ports/humanGatePark'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import { decodeLegacyClarifyArray } from '../clarifyAnswerCodec'
import { readClarifyAnswerProjection } from '../clarifyAnswerQueries'
import { createClarifyAnswerWritePort } from '../clarifyAnswerWrite'
import { createClarifyDirectiveStore } from '../clarifyDirectiveStore'
import { createCollaborationCommandContext } from '../collaborationCommandContext'
import { createHumanGateOpenParticipantScope } from '../humanGateOpenFactory'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'

/** The ONE row→DTO mapper (replaces the 3+4 pair-copied self/cross mappers). */
export function rowToRound(
  r: PersistenceTables['clarifyRounds']['$inferSelect'],
  projection: Awaited<ReturnType<typeof readClarifyAnswerProjection>>,
): ClarifyRoundDto {
  const out: ClarifyRoundDto = {
    id: r.id,
    taskId: r.taskId,
    kind: r.kind as ClarifyRoundKind,
    askingNodeId: r.askingNodeId,
    askingNodeRunId: r.askingNodeRunId ?? '',
    askingShardKey: r.askingShardKey,
    intermediaryNodeId: r.intermediaryNodeId,
    intermediaryNodeRunId: r.intermediaryNodeRunId ?? '',
    targetConsumerNodeId: r.targetConsumerNodeId,
    loopIter: r.loopIter,
    iteration: r.iteration,
    questions: decodeLegacyClarifyArray<ClarifyQuestion>(r.questionsJson) ?? [],
    directive: r.directive,
    status: r.status as ClarifyRoundStatus,
    designerRunTriggeredAt: r.designerRunTriggeredAt,
    createdAt: r.createdAt,
    answeredAt: r.answeredAt,
    answeredBy: r.answeredBy,
    abandonedAt: r.abandonedAt,
    terminatedAs: terminatedAsForStatus(r.status as ClarifyRoundStatus),
  }
  const answers = projection.optionalAnswers
  if (answers !== undefined) out.answers = answers
  const warnings = decodeLegacyClarifyArray<ClarifyTruncationWarning>(r.truncationWarningsJson)
  if (warnings !== undefined && warnings.length > 0) out.truncationWarnings = warnings
  return out
}

const kindIs = (db: object, kind: ClarifyRoundKind) => {
  const { clarifyRounds } = tablesOf(db)
  return eq(clarifyRounds.kind, kind)
}
// RFC-354 — rounds are keyed by frame: the generation row the asking run hangs off (null = top scope).
const frameIs = (db: object, containerRunId: string | null) => {
  const { clarifyRounds } = tablesOf(db)
  return containerRunId === null
    ? isNull(clarifyRounds.containerRunId)
    : eq(clarifyRounds.containerRunId, containerRunId)
}

type Handle = Readonly<{
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
}>

/** The clarify round use cases' reads on the root handle. Statement reads hand back the pending query. */
export function createClarifyRoundReads(input: Handle): ClarifyRoundReads {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<ClarifyRoundReads>({
    selfGateRounds(round) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ intermediaryNodeRunId: clarifyRounds.intermediaryNodeRunId })
        .from(clarifyRounds)
        .where(
          and(
            kindIs(db, 'self'),
            eq(clarifyRounds.taskId, round.taskId),
            eq(clarifyRounds.intermediaryNodeId, round.intermediaryNodeId),
            eq(clarifyRounds.iteration, round.iteration),
            frameIs(db, round.containerRunId),
            round.shardKey === null
              ? isNull(clarifyRounds.askingShardKey)
              : eq(clarifyRounds.askingShardKey, round.shardKey),
          ),
        )
        .orderBy(asc(clarifyRounds.createdAt))
    },
    gateRuns(runId) {
      return taskExecutionParticipants.createNodeRunQueries(db).list({
        runIds: [runId],
        limit: 1,
      })
    },
    latestCrossIterations(round) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ iteration: clarifyRounds.iteration })
        .from(clarifyRounds)
        .where(
          and(
            kindIs(db, 'cross'),
            eq(clarifyRounds.taskId, round.taskId),
            eq(clarifyRounds.intermediaryNodeId, round.intermediaryNodeId),
            eq(clarifyRounds.loopIter, round.loopIter),
            frameIs(db, round.containerRunId),
          ),
        )
        .orderBy(desc(clarifyRounds.iteration))
        .limit(1)
    },
    taskDefinitionContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listDefinitionContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            name: row.name,
            workflowSnapshot: row.workflowSnapshot,
            lifecycleEventRevision: row.lifecycleEventRevision,
          })),
        )
    },
    async roundById(roundId) {
      const { clarifyRounds } = tablesOf(db)
      const storedRound = (
        await db.select().from(clarifyRounds).where(eq(clarifyRounds.id, roundId)).limit(1)
      )[0]
      if (storedRound === undefined) return undefined
      return rowToRound(storedRound, await readClarifyAnswerProjection(db, storedRound))
    },
    async latestCrossRound(round) {
      const { clarifyRounds } = tablesOf(db)
      const rawRows = await db
        .select()
        .from(clarifyRounds)
        .where(
          and(
            kindIs(db, 'cross'),
            eq(clarifyRounds.taskId, round.taskId),
            eq(clarifyRounds.intermediaryNodeId, round.intermediaryNodeId),
            eq(clarifyRounds.loopIter, round.loopIter),
            ...(round.containerRunId === undefined ? [] : [frameIs(db, round.containerRunId)]),
          ),
        )
        .orderBy(desc(clarifyRounds.iteration))
        .limit(1)
      return rawRows[0] === undefined
        ? undefined
        : rowToRound(rawRows[0], await readClarifyAnswerProjection(db, rawRows[0]))
    },
    questionerDirective(taskId, questionerNodeId) {
      return taskExecutionParticipants
        .createTaskClarifyDirectivePersistence(db)
        .getRow(taskId, questionerNodeId)
    },
    dispatchContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listDispatchContexts([taskId])
        .then((rows) => rows.map((row) => ({ config: row.workgroupConfig })))
    },
    askerDirective(asker) {
      return createClarifyDirectiveStore(
        taskExecutionParticipants.createTaskClarifyDirectivePersistence(db),
      ).get({
        taskId: asker.taskId,
        nodeId: asker.nodeId,
        shardKey: asker.shardKey,
      })
    },
    selfRoundAskers(taskId) {
      const { clarifyRounds } = tablesOf(db)
      return db
        .select({ nodeId: clarifyRounds.askingNodeId, shardKey: clarifyRounds.askingShardKey })
        .from(clarifyRounds)
        .where(and(eq(clarifyRounds.kind, 'self'), eq(clarifyRounds.taskId, taskId)))
    },
    // RFC-693: the workgroup ask gate's directive read, as HEAD fccd590's `workgroupClarifyAskGate.ts` made it.
    askGateDirective(taskId, nodeId, askerKey) {
      return taskExecutionParticipants
        .createTaskClarifyDirectivePersistence(db)
        .get(taskId, nodeId, askerKey)
    },
  })
}

/** The cross-clarify short circuit's statements on its write transaction. */
export function createCrossClarifyShortCircuitSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): CrossClarifyShortCircuitSession {
  return Object.freeze<CrossClarifyShortCircuitSession>({
    fence(input) {
      return fenceTaskWrite(tx, input)
    },
    setNodeRunStatus(request) {
      return taskExecutionParticipants
        .createHumanGateNodeRunStateParticipantInTx(tx)
        .setNodeRunStatus(request)
    },
  })
}

/** The autonomous dismissal's statements on its transaction (the answer write port built on the root handle, as HEAD). */
export function createAutonomousDismissalSession(
  db: PersistenceDb,
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): AutonomousDismissalSession {
  return Object.freeze<AutonomousDismissalSession>({
    openSelfRounds(taskId) {
      const { clarifyRounds } = tablesOf(tx)
      return tx
        .select({
          id: clarifyRounds.id,
          nodeRunId: clarifyRounds.intermediaryNodeRunId,
          nodeId: clarifyRounds.intermediaryNodeId,
          shardKey: clarifyRounds.askingShardKey,
        })
        .from(clarifyRounds)
        .where(
          and(
            eq(clarifyRounds.kind, 'self'),
            eq(clarifyRounds.taskId, taskId),
            eq(clarifyRounds.status, 'awaiting_human'),
          ),
        )
    },
    parkRunStatus(nodeRunId) {
      return taskExecutionParticipants.createNodeRunQueries(tx).readFields(nodeRunId, ['status'])
    },
    setNodeRunStatus(request) {
      return taskExecutionParticipants
        .createHumanGateNodeRunStateParticipantInTx(tx)
        .setNodeRunStatus(request)
    },
    cancelRound(roundId) {
      return createClarifyAnswerWritePort(db).transition(
        {
          roundId,
          kind: 'cancel',
          expectedStatus: 'awaiting_human',
        },
        tx,
      )
    },
    requeueAssignments(request) {
      return taskExecutionParticipants
        .createWorkgroupAssignmentRequeueParticipantInTx(tx)
        .requeueAwaitingHuman(request)
    },
  })
}

/** The two write transactions: each forwards inline to HEAD's primitive and opens its session on the transaction. */
export function createClarifyRoundTransactions(input: Handle): ClarifyRoundTransactions {
  const db = input.db
  return Object.freeze<ClarifyRoundTransactions>({
    shortCircuit: <T>(body: (session: CrossClarifyShortCircuitSession) => Promise<T>): Promise<T> =>
      withTaskExecutionWrite(db, async (tx) =>
        body(createCrossClarifyShortCircuitSession(tx, input.taskExecutionParticipants)),
      ),
    dismissal: <T>(body: (session: AutonomousDismissalSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createAutonomousDismissalSession(db, tx, input.taskExecutionParticipants)),
      ),
  })
}

/** Parks the task at a prepared human gate with HEAD's argument object (the root handle, the deployment's policies). */
export function createHumanGateParkPort(
  input: Handle &
    Readonly<{
      historyRestrictions: HistoryRestrictionPort
      content?: ContentStore
    }>,
): HumanGateParkPort {
  return Object.freeze<HumanGateParkPort>({
    park(request) {
      return parkPreparedHumanGate({
        humanGateOpen: createHumanGateOpenParticipantScope,
        db: input.db,
        historyRestrictions: input.historyRestrictions,
        workspacePresence: input.taskExecutionParticipants.workspacePresence,
        terminalWorkspacePrune: input.taskExecutionParticipants.terminalWorkspacePrune,
        content: input.content,
        prepared: request.prepared,
        ...(request.executionContext === undefined
          ? {}
          : { executionContext: request.executionContext }),
        ...(request.now === undefined ? {} : { now: request.now }),
      })
    },
  })
}

/** What opening a round takes, on the caller's handle (the runtime mechanics adapter builds it per call). */
export function createClarifyRoundOpenDependencies(
  input: Handle &
    Readonly<{
      historyRestrictions: HistoryRestrictionPort
      content?: ContentStore
      taskRolePolicy: CollaborationTaskRolePolicy
      taskLock: HumanGateTaskLockPort
    }>,
): ClarifyRoundOpenDependencies {
  return Object.freeze<ClarifyRoundOpenDependencies>({
    reads: createClarifyRoundReads(input),
    park: createHumanGateParkPort(input),
    commandContext: () =>
      createCollaborationCommandContext({
        taskExecutionParticipants: input.taskExecutionParticipants,
        db: input.db,
        historyRestrictions: input.historyRestrictions,
        content: input.content,
        taskRolePolicy: input.taskRolePolicy,
        taskLock: input.taskLock,
      }),
  })
}

/** What the cross-clarify short circuit takes, on the caller's handle. */
export function createCrossClarifyShortCircuitDependencies(
  input: Handle,
): CrossClarifyShortCircuitDependencies {
  return Object.freeze<CrossClarifyShortCircuitDependencies>({
    reads: createClarifyRoundReads(input),
    transactions: createClarifyRoundTransactions(input),
  })
}

/** What the workgroup clarify use cases take: the frames go out on the application's task topic (RFC-669). */
export function createWorkgroupClarifyDependencies(
  input: Handle & Readonly<{ realtime: RealtimeTopicFamily<TaskWsMessage> }>,
): WorkgroupClarifyDependencies {
  return Object.freeze<WorkgroupClarifyDependencies>({
    reads: createClarifyRoundReads(input),
    transactions: createClarifyRoundTransactions(input),
    broadcast: (taskId, frame) => input.realtime.publish(taskId, frame),
  })
}
