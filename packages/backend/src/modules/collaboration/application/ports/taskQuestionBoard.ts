// RFC-688 (RFC-294 S15 batch 7a) — the ports of the question board (`application/questions/taskQuestionBoard.ts`),
// implemented in `infrastructure/questions/taskQuestionBoardStore.ts`:
//   · the reads on the root handle — one member per HEAD a7c921f7f statement or task-execution participant call of
//     `infrastructure/taskQuestions.ts`, handed back as is (the answer projection whole);
//   · the store — the transaction runner (one member, forwarding inline to HEAD's `databaseSessionFor(db).transaction`,
//     the only primitive of the board's four transactions, opened with the session below, whose members are one HEAD
//     call each) and the three writes on the root handle (confirm, stage, unstage);
//   · the use cases' dependencies (the execution permits for the question write lock B; the command context factory the
//     manual question opens its gate on).
// The use cases read, decide and throw where HEAD did; the members decide nothing.
import type {
  ClarifySkipStatus,
  TaskQuestionDispatchEffects,
  TaskQuestionPhase,
  TaskQuestionRoleKind,
  TaskQuestionSourceKind,
  TaskStatus,
} from '@agent-workflow/shared'
import type { TaskExecutionPermits } from '@/modules/task-execution/public/participants'
import type {
  NodeRunFactSnapshot,
  TaskDispatchContext,
} from '@/modules/task-execution/public/queries'
import type { projectClarifyAnswers } from '../../domain/clarifyAnswers'
import type { CollaborationCommandContext } from '../../public/types'
import type { ClarifySealRound } from './clarifySeal'

/**
 * One task question entry: every column of `task_questions`, structurally. A type alias, not an interface;
 * `infrastructure/questions/taskQuestionBoardStore.ts` checks it against the table, key for key and both ways.
 */
export type TaskQuestionEntry = {
  readonly id: string
  readonly taskId: string
  readonly originNodeRunId: string
  readonly questionId: string
  readonly questionTitle: string
  readonly sourceKind: TaskQuestionSourceKind
  readonly roleKind: TaskQuestionRoleKind
  readonly iteration: number
  readonly loopIter: number
  readonly defaultTargetNodeId: string | null
  readonly overrideTargetNodeId: string | null
  readonly dispatchedAt: number | null
  readonly dispatchedBy: string | null
  readonly triggerRunId: string | null
  readonly stagedAt: number | null
  readonly stagedBy: string | null
  readonly autoDispatchDeferredAt: number | null
  readonly sealedAt: number | null
  readonly sealedBy: string | null
  readonly confirmation: 'open' | 'confirmed'
  readonly confirmedBy: string | null
  readonly confirmedByRole: string | null
  readonly confirmedAt: number | null
  readonly lastReassignedBy: string | null
  readonly lastReassignedAt: number | null
  readonly manualBody: string | null
  readonly manualCreatedBy: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** The clarify round the board reconciles and projects: the seal's `clarify_rounds` row (RFC-683), every column. */
export type TaskQuestionBoardRound = ClarifySealRound

/** What the board's answer summary takes from a round's answer projection. */
export type TaskQuestionAnswerProjection = Pick<
  ReturnType<typeof projectClarifyAnswers>,
  'firstAnswer'
>

export interface TaskQuestionDTO extends TaskQuestionDispatchEffects {
  id: string
  taskId: string
  /** The clarify/cross-clarify round's node-run id (the `/clarify/$id` page). NULL for a
   *  manual question (RFC-120 §15) — it has no clarify round / answer page. */
  originNodeRunId: string | null
  questionId: string
  questionTitle: string
  sourceKind: 'self' | 'cross' | 'manual'
  /** RFC-162: 'echo' 已删。default self/questioner；designer = 人工增派的修订 handler。 */
  roleKind: 'self' | 'questioner' | 'designer'
  /** The node that ASKED the question (round.askingNodeId) — drives the node badge.
   *  NULL for a manual question (no source node; the board shows "手动"). */
  sourceNodeId: string | null
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
  /** override ?? default — who currently handles it. */
  effectiveTargetNodeId: string | null
  phase: TaskQuestionPhase
  confirmation: 'open' | 'confirmed'
  confirmedBy: string | null
  /** staged into 待下发 but not yet dispatched. */
  staged: boolean
  /** RFC-140 W2 — queued for the scheduler's auto-serial redispatch: somebody has sent this entry,
   *  and it was held back (marker set, still undispatched, still staged; RFC-120 §18.5). The board
   *  shows a "自动下发排队中" badge so the deferral is visible without a manual re-click. */
  autoDispatchDeferred: boolean
  /** RFC-128 §10 — this (question × role) entry's answer is sealed/locked. Derived from
   *  `sealed_at != null` OR the whole round being answered (a pre-RFC-128 answered round
   *  needs no backfill). Manual questions are always sealed (the instruction IS the
   *  content). Drives the centralized-answer pane (which unsealed questions remain),
   *  the /clarify grey-out, and the stage gate — these must use `sealed`, NOT
   *  `answerSummary !== null`, since a partial round leaves `answerSummary` independent
   *  of round status (Codex design gate F3). */
  sealed: boolean
  reopenCount: number
  /** Brief of the human's answer for this question (null if not yet sealed). Computed
   *  per-question independent of the round's `status` (RFC-128 F3): a sealed question in
   *  a still-awaiting_human (partial) round still shows its answer. */
  answerSummary: string | null
  /** RFC-490 design §2.5 — the sealed answer is a deliberate skip ("decide later" or "not
   *  applicable"), not a choice. `answerSummary` is then the note the user left with it
   *  (null without one). Absent on every other entry. Board DTO only: it never enters an
   *  agent prompt. */
  answerSkip?: ClarifySkipStatus
  createdAt: number
  updatedAt: number
}

export interface TaskQuestionActor {
  userId: string
  /** task-relationship role snapshot (owner|user|admin). */
  role: string
}

export interface CreateManualTaskQuestionInput {
  title: string
  body: string
  /** REQUIRED handler agent node (RFC-120 §15 semantics: 人提问→指派 agent 处理 — a manual
   *  question is always posed TO a node). The row is created staged (待下发, ready for batch-
   *  dispatch). An absent / non-agent target is rejected. (Re-target later via reassign.) */
  targetNodeId?: string | null
}

/**
 * A run, where it is, in the wrapper run around it or in none, what it has read, and what tells how far a wrapper has come:
 * its round, whether it has brought back what it has, and whose body it goes on with.
 */
export type TaskRunPlace = Pick<
  NodeRunFactSnapshot,
  | 'id'
  | 'seq'
  | 'nodeId'
  | 'status'
  | 'containerRunId'
  | 'iteration'
  | 'parentNodeRunId'
  | 'wrapperProgressJson'
  | 'rerunCause'
  | 'mergeState'
  | 'supersededByReview'
  | 'consumedUpstreamRunsJson'
>

/**
 * What a person has to do before a node counts as done and what is behind it goes on. The scheduler goes by the same reads
 * (`infrastructure/holdingQuestions.ts`).
 */
export interface HoldingQuestions {
  /** The entries that hold their node back as long as they are not sent, sent ones included. */
  readonly entryIds: ReadonlySet<string>
  /** The runs that have asked something and have no answer yet. */
  readonly askingRunIds: ReadonlySet<string>
}

/**
 * The board's reads on the root handle: each member is one HEAD statement or task-execution participant call (or one
 * shared helper), handed back as is — a statement read runs when it is awaited.
 */
export interface TaskQuestionBoardReads {
  /** Every clarify round of the task, oldest first: the reconcile makes the entries in this order. */
  rounds(taskId: string): PromiseLike<readonly TaskQuestionBoardRound[]>
  /** The task's status (task-execution's gate context; empty when the task is gone). */
  taskStatuses(taskId: string): Promise<readonly Readonly<{ status: TaskStatus }>[]>
  /** Every task question entry of the task in the board's order: oldest first, one round's in the order asked. */
  entries(taskId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The task's node runs (task-execution's node-run read, `list({ taskId })`). */
  taskRuns(taskId: string): Promise<readonly NodeRunFactSnapshot[]>
  /** The same runs, each with no more than its state, the wrapper run around it and what it has read. */
  runPlaces(taskId: string): Promise<readonly TaskRunPlace[]>
  /** What the nodes of the task wait for a person with. */
  holdingQuestions(taskId: string): Promise<HoldingQuestions>
  /** The subset of the runs that produced an output (no read for an empty list). */
  runIdsWithOutput(runIds: string[]): Promise<Set<string>>
  /** The round's recorded answers (the answer projection, whole). */
  answerProjection(round: TaskQuestionBoardRound): Promise<TaskQuestionAnswerProjection>
  /** One entry by id (`LIMIT 1`); empty when it is not there. */
  entry(entryId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The round of an origin node run (`LIMIT 1`); empty when it is not there. */
  roundByOrigin(originNodeRunId: string): PromiseLike<readonly TaskQuestionBoardRound[]>
  /** One run id of the node in the task (`limit: 1`); empty when the node never ran. */
  nodeRunIds(taskId: string, nodeId: string): Promise<readonly Readonly<{ id: string }>[]>
  /** The task's frozen workflow snapshot (task-execution's definition context; empty when the task is gone). */
  definitionContexts(taskId: string): Promise<readonly Readonly<{ snapshot: string }>[]>
  /** The task's dispatch context (task-execution's; empty when the task is gone). */
  dispatchContexts(taskId: string): Promise<readonly TaskDispatchContext[]>
  /** The status of an origin node run's round (`LIMIT 1`); empty when there is none. */
  roundStatus(originNodeRunId: string): PromiseLike<readonly Readonly<{ status: string }>[]>
}

/** The undispatched designer handler row of one (origin, question), as the removal reads it. */
export type TaskQuestionDesignerState = Readonly<{ id: string; dispatchedAt: number | null }>

/** A manual entry's handler move (its override target), with the reassigner's audit stamp. */
export type TaskQuestionManualRetarget = Readonly<{
  entryId: string
  overrideTargetNodeId: string
  lastReassignedBy: string
  lastReassignedAt: number
  updatedAt: number
}>

/** An undispatched designer row's re-target (its default target; the override cleared). */
export type TaskQuestionDesignerRetarget = Readonly<{
  entryId: string
  defaultTargetNodeId: string
  lastReassignedBy: string
  lastReassignedAt: number
  updatedAt: number
}>

/** A designer handler row added by a reassign (the asker's sibling in its handler group). */
export type TaskQuestionDesignerInsert = Readonly<{
  id: string
  taskId: string
  originNodeRunId: string
  questionId: string
  questionTitle: string
  sourceKind: TaskQuestionSourceKind
  roleKind: 'designer'
  iteration: number
  loopIter: number
  defaultTargetNodeId: string
  sealedAt: number | null
  stagedAt: number | null
  stagedBy: string | null
  autoDispatchDeferredAt: number | null
  lastReassignedBy: string
  lastReassignedAt: number
  createdAt: number
  updatedAt: number
}>

/** One (origin, question) pair of the board. */
export type TaskQuestionKey = Readonly<{ originNodeRunId: string; questionId: string }>

/**
 * The board's statements inside one transaction (the list's per-round reconcile, reassign's three): each member is one
 * call of HEAD's transaction callback, verbatim. Reads hand back the pending query itself. The members decide nothing.
 */
export interface TaskQuestionBoardSession {
  /** The round's asker entries, upserted (the write protocol the clarify seal's session shares). */
  reconcileRoundEntries(round: TaskQuestionBoardRound): Promise<void>
  /** The entry when it is still undispatched (the manual move's CAS read). */
  undispatchedEntry(entryId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** Moves a still-undispatched manual entry to its new handler. */
  retargetManualEntry(retarget: TaskQuestionManualRetarget): PromiseLike<unknown>
  /** The designer handler row of one (origin, question): its id and dispatch stamp. */
  designerEntryState(key: TaskQuestionKey): PromiseLike<readonly TaskQuestionDesignerState[]>
  /** Deletes one entry. */
  deleteEntry(entryId: string): PromiseLike<unknown>
  /** The designer handler row of one (origin, question), whole. */
  designerEntry(key: TaskQuestionKey): PromiseLike<readonly TaskQuestionEntry[]>
  /** Re-targets one designer row. */
  retargetDesignerEntry(retarget: TaskQuestionDesignerRetarget): PromiseLike<unknown>
  /** Inserts a designer row (`ON CONFLICT DO NOTHING` on the entry identity). */
  insertDesignerEntry(row: TaskQuestionDesignerInsert): PromiseLike<unknown>
}

/** The board's transaction runner and its three writes on the root handle. */
export interface TaskQuestionBoardStore {
  /** Opens one board transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: TaskQuestionBoardSession) => Promise<T>): Promise<T>
  /** Confirms an open entry (已处理待确认 → 完成). */
  confirm(
    confirmation: Readonly<{
      entryId: string
      confirmedBy: string
      confirmedByRole: string
      confirmedAt: number
      updatedAt: number
    }>,
  ): PromiseLike<unknown>
  /** Stages a still-undispatched entry into 待下发 (and clears its deferral marker); the rows it changed. */
  stage(
    stage: Readonly<{ entryId: string; stagedAt: number; stagedBy: string; updatedAt: number }>,
  ): Promise<number>
  /**
   * Unstages every still-undispatched entry of the (origin, question) (and clears their deferral markers). Who did that is
   * written down (`wasTakenOut`).
   */
  unstage(
    unstage: TaskQuestionKey & Readonly<{ takenOutBy: string; updatedAt: number }>,
  ): PromiseLike<unknown>
}

/** Everything the board's use cases take, on the caller's handle (the adapters build one per call). */
export interface TaskQuestionBoardDependencies {
  readonly reads: TaskQuestionBoardReads
  readonly store: TaskQuestionBoardStore
  /** The question write lock B (`getTaskQuestionWriteSem`), the one the question dispatch holds. */
  readonly permits: TaskExecutionPermits
  /** The collaboration command context the manual question opens its gate on (HEAD built it per call, there). */
  commandContext(): CollaborationCommandContext
}
