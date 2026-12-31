// RFC-616 §3.2 — neutral contracts for the facts process metrics are computed from.
// RFC-630 §3.2 — extended for scopes of several capability types (units of the three
// task kinds, open units, task lineage) and for lifecycle alerts and recovery events.
//
// Process metrics (run-observability) read facts that other contexts own.
// In the target dependency graph only task-execution may import
// run-observability, so the contracts cannot live there: collaboration,
// digital-employee, event-center and system-operations would have no legal way
// to name them. They live here instead. Owners implement an interface in their
// own infrastructure and hand a factory out through their composition; the
// composition root binds them; run-observability depends on this file only.
//
// Types only. Every `…Ids` argument holds at most PROCESS_FACT_ID_BATCH ids;
// callers chunk, implementations throw a RangeError beyond it.

import type {
  NodeRunStatus,
  ProcessOrigin,
  ProcessTextSource,
  TaskStatus,
  WorkflowDefinition,
  WorkgroupMode,
} from '@agent-workflow/shared'

export const PROCESS_FACT_ID_BATCH = 500

/** Who is asking. Owners apply their own visibility rule to it. */
export interface ProcessViewer {
  readonly userId: string
  /** The account may read every task (`tasks:read:all`). */
  readonly canReadAll: boolean
}

export interface ProcessWindow {
  readonly from: number
  readonly to: number
}

// --- task-execution: tasks and node runs ------------------------------------

/** The task subject kinds whose tasks are units of their own capability. */
export type ProcessTaskUnitKind = 'workflow' | 'workgroup' | 'agent'

export interface ProcessTaskUnitRow {
  readonly taskId: string
  readonly name: string
  readonly subjectKind: ProcessTaskUnitKind
  /** `task_definitions.source_id`; null when the task has no source. */
  readonly subjectId: string | null
  /**
   * Workgroup tasks carry the group name frozen at launch, agent tasks the agent
   * name frozen at launch (`task_definitions.source_name`); workflow tasks carry none.
   */
  readonly subjectName: string | null
  readonly subjectRevision: number | null
  /** `dag`, `workgroup-turns` or `dw-generate`. */
  readonly engineKind: string
  readonly status: TaskStatus
  readonly errorSummary: string | null
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly startedAt: number
  readonly finishedAt: number | null
  /**
   * Effective running time: time in status `running` minus the time call nodes
   * spent waiting for people inside child tasks. null when an ended task has no
   * running-time record.
   */
  readonly autoMs: number | null
}

/**
 * What `unit` finds for a task id. A digital employee's internal host task
 * (`subject_kind = 'digital-employee'`) is not a unit: it belongs to its case,
 * and the caller is pointed there. The host of an agent or script action
 * carries only its round reference.
 */
export type ProcessTaskUnitLookup =
  | { readonly unit: ProcessTaskUnitRow }
  | {
      readonly employeeHost: { readonly caseId: string | null; readonly roundId: string | null }
    }

/**
 * RFC-633 §4 step 2 — what the statistics projection finds for a task id. It reads every task
 * (no viewer). `unit`: a task of a unit kind, with its row as `units` lists it (any status);
 * `employee-host`: a digital employee's internal host task (the case and round it serves;
 * `caseId` null for the host of an agent or script action); `other`: a task of a retired or
 * unknown kind, which belongs to no unit.
 */
export type ProcessTaskProjectionLookup =
  | { readonly taskId: string; readonly kind: 'unit'; readonly unit: ProcessTaskUnitRow }
  | ({ readonly taskId: string; readonly kind: 'employee-host' } & ProcessTaskProjectionBasics & {
        readonly caseId: string | null
        readonly roundId: string | null
      })
  | ({ readonly taskId: string; readonly kind: 'other' } & ProcessTaskProjectionBasics & {
        readonly subjectKind: string
      })

/** What every looked-up task carries. */
export interface ProcessTaskProjectionBasics {
  readonly ownerUserId: string | null
  readonly startedAt: number
  /** Raw task status: task-execution's terminal statuses include `interrupted`. */
  readonly status: TaskStatus
  readonly finishedAt: number | null
}

/** RFC-633 §3.3 — who may see a unit: the rule the fact ports apply to viewers. */
export interface ProcessUnitViewerRow {
  /** The task id, or the case id. */
  readonly unitId: string
  readonly userId: string
  readonly role: 'owner' | 'collaborator' | 'observer' | 'member'
}

/** Where a task belongs, for attributing what it consumed. */
export interface ProcessTaskLineageRow {
  readonly taskId: string
  /** The task's own name (`tasks.name`), for references to tasks a unit started. */
  readonly name: string
  /** Raw `task_definitions.subject_kind` (also `digital-employee`, `code-round`, `unknown`). */
  readonly subjectKind: string
  readonly subjectId: string | null
  readonly subjectName: string | null
  readonly subjectRevision: number | null
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly startedAt: number
  readonly employeeRoundId: string | null
  readonly employeeCaseId: string | null
  /** The viewer may read this task. */
  readonly visible: boolean
  /** Soft-deleted. */
  readonly deleted: boolean
}

/** A task reached from `unitTaskId` through call nodes. */
export interface ProcessDescendantRow {
  readonly unitTaskId: string
  readonly taskId: string
  /** The call node of `unitTaskId` the descendant hangs under; null when unknown. */
  readonly callNodeId: string | null
  /** The run of that call node (a node run of `unitTaskId`) that started the branch. */
  readonly callNodeRunId: string | null
}

/** Node runs of one (task, node, rerun cause, wrapper run that drove them, workgroup round). */
export interface ProcessExecutionRow {
  readonly taskId: string
  readonly nodeId: string
  /** The raw rerun cause; classification happens in the engine. */
  readonly rerunCause: string | null
  /** The run of the wrapper around them that drove them; null outside of wrappers. */
  readonly containerRunId: string | null
  readonly wgRound: number | null
  readonly runs: number
  /** Rows with both a start and a finish time. */
  readonly endedRuns: number
  readonly failedRuns: number
  readonly interruptedRuns: number
  /** Summed finish − start of the ended rows. */
  readonly activeMs: number
}

/**
 * One row on a wrapper's slot (loop, fan-out, git). Usually an invocation; a
 * manual retry aimed at the wrapper leaves a placeholder there too, told apart
 * by its rerun cause. A wrapper that goes on after it had finished has one row
 * more, and both rows share one body.
 */
export interface ProcessWrapperRow {
  readonly taskId: string
  readonly runId: string
  readonly nodeId: string
  /** The raw rerun cause of the wrapper's own row; classification happens in the engine. */
  readonly rerunCause: string | null
  /** The run of the wrapper around it that drove it; null at the top. */
  readonly containerRunId: string | null
  readonly iteration: number
  readonly seq: number
  readonly status: NodeRunStatus
  readonly startedAt: number | null
  readonly finishedAt: number | null
  /** A later row went on with its body: whoever counts loops counts the last of them only. */
  readonly wentOnLater: boolean
  /** Rounds of the body, all of its rows together; 0 when nothing ran inside, or when counts were not asked for. */
  readonly rounds: number
  /** Distinct shard keys in the body; 0 when counts were not asked for. */
  readonly shards: number
}

/** One non-container node run. */
export interface ProcessNodeRunRow {
  readonly taskId: string
  readonly nodeRunId: string
  readonly nodeId: string
  readonly rerunCause: string | null
  /** The run of the wrapper around it that drove it; null outside of wrappers. */
  readonly containerRunId: string | null
  readonly wgRound: number | null
  readonly shardKey: string | null
  readonly agentOverrideId: string | null
  readonly status: NodeRunStatus
  readonly failureCode: string | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly seq: number
}

/** Which execution of its node a node run is. */
export interface ProcessAttemptRow {
  readonly taskId: string
  readonly nodeRunId: string
  readonly nodeId: string
  /**
   * The retry index recorded for the run: 0 for the first execution of its node. Runs
   * converted from older data keep the index they had; null when none is known.
   */
  readonly retryIndex: number | null
}

export interface ProcessTaskFacts {
  /**
   * Visible, not deleted tasks of the given subject kinds (non-empty) that started
   * in the window, newest first. Internal tasks and child tasks are included.
   * `subjectId` narrows to one subject (meaningful with one kind); `null` selects
   * tasks without a source id.
   */
  units(
    viewer: ProcessViewer,
    query: ProcessWindow & {
      readonly kinds: readonly ProcessTaskUnitKind[]
      readonly subjectId?: string | null
      readonly limit: number
    },
  ): Promise<readonly ProcessTaskUnitRow[]>
  /**
   * Visible, not deleted tasks of the given subject kinds that have not ended,
   * whenever they started, newest first, at most `limit` rows. `open`: pending,
   * running, awaiting review or awaiting a person; `interrupted`: interrupted.
   */
  activeUnits(
    viewer: ProcessViewer,
    query: {
      readonly kinds: readonly ProcessTaskUnitKind[]
      readonly subjectId?: string | null
      readonly phase: 'open' | 'interrupted'
      readonly limit: number
    },
  ): Promise<readonly ProcessTaskUnitRow[]>
  /**
   * One visible, not deleted task: a unit when its subject kind is workflow,
   * workgroup or agent (a workflow a digital employee runs as a tool included);
   * the case and round it serves when it is a digital employee's internal host
   * task; null otherwise.
   */
  unit(viewer: ProcessViewer, taskId: string): Promise<ProcessTaskUnitLookup | null>
  /**
   * Where each existing task belongs, deleted ones included and flagged; ids with
   * no task row are absent. Visibility does not filter: `visible` reports it.
   */
  lineage(
    viewer: ProcessViewer,
    taskIds: readonly string[],
  ): Promise<readonly ProcessTaskLineageRow[]>
  /** Every task reached from the given tasks through call nodes, at any depth. */
  descendants(taskIds: readonly string[]): Promise<readonly ProcessDescendantRow[]>
  /** Grouped node runs, container rows excluded. */
  executions(taskIds: readonly string[]): Promise<readonly ProcessExecutionRow[]>
  /**
   * The rows on wrapper slots. With `counts: false` the rows carry what says why each was
   * minted and how it ended, and `rounds` and `shards` are 0: no inner row is read.
   */
  wrappers(
    taskIds: readonly string[],
    options?: { readonly counts: boolean },
  ): Promise<readonly ProcessWrapperRow[]>
  /** Non-container node runs; `nodeIds` narrows to those nodes. */
  nodeRuns(
    taskIds: readonly string[],
    filter?: { readonly nodeIds?: readonly string[] },
  ): Promise<readonly ProcessNodeRunRow[]>
  /**
   * Which execution of its node each node run of the tasks is, in mint order. Read through the
   * node-run history, so a run converted from older data answers with the index it was
   * recorded with. For the call tables: one page of calls names few tasks.
   */
  attempts(taskIds: readonly string[]): Promise<readonly ProcessAttemptRow[]>
  /** The task's frozen workflow definition; null when absent or unreadable. */
  definition(taskId: string): Promise<WorkflowDefinition | null>
  /**
   * Host tasks of digital-employee rounds, oldest first per round. `subjectKind`
   * is the host task's raw `task_definitions.subject_kind`: `digital-employee` for
   * the internal host, `workflow` for a workflow the employee runs as a tool.
   */
  reactionHostTasks(roundIds: readonly string[]): Promise<
    readonly {
      readonly roundId: string
      readonly taskId: string
      readonly subjectKind: string
    }[]
  >

  // RFC-633 — what the statistics projection reads. No viewer: it projects every task, and
  // applies visibility itself when it is read (`observation_unit_viewers`).

  /** Where each task belongs (design §4 step 2); ids with no task row (or a soft-deleted one) are absent. */
  projectionLookup(taskIds: readonly string[]): Promise<readonly ProcessTaskProjectionLookup[]>
  /** Owner, collaborators and observers of each task (`taskAuthorization.ts` visibility rule). */
  viewers(taskIds: readonly string[]): Promise<readonly ProcessUnitViewerRow[]>
  /** The tasks above each task, nearest first; a root task has none. */
  ancestors(
    taskIds: readonly string[],
  ): Promise<readonly { readonly taskId: string; readonly ancestorIds: readonly string[] }[]>
  /**
   * Every task (any kind, child tasks included), newest first by (started_at, id), strictly
   * before the cursor, none that started before `notBefore` (design §6).
   */
  page(query: {
    readonly before: { readonly startedAt: number; readonly taskId: string } | null
    readonly notBefore: number
    readonly limit: number
  }): Promise<readonly { readonly taskId: string; readonly startedAt: number }[]>
  /** Tasks in status `running` (design §5.3), by id after `after`, at most `limit`. */
  runningTaskIds(limit: number, after?: string | null): Promise<readonly string[]>
  /**
   * RFC-633 §6 — when the oldest task that started at or after `notBefore` started; null when
   * there is none. What the history backfill has to cover, so its progress can be told.
   */
  oldestStartedAt(notBefore: number): Promise<number | null>
  /**
   * RFC-633 §2.3 — the task each node run belongs to (a human operation recorded against a node
   * run changes the facts of its task); node runs that do not exist are absent.
   */
  tasksOfNodeRuns(
    nodeRunIds: readonly string[],
  ): Promise<readonly { readonly nodeRunId: string; readonly taskId: string }[]>
  /** Tasks not in a terminal status (`interrupted` is terminal), any age, by id after `after`. */
  unfinishedTaskIds(after: string | null, limit: number): Promise<readonly string[]>
  /** Tasks in status `interrupted`, any age, by id after `after` (they are in "当前" until archived). */
  interruptedTaskIds(after: string | null, limit: number): Promise<readonly string[]>
  /** Tasks whose terminal moment (`finished_at` of a terminal status) is in [from, to), oldest first. */
  terminalBetween(query: {
    readonly from: number
    readonly to: number
    readonly after: { readonly at: number; readonly taskId: string } | null
    readonly limit: number
  }): Promise<readonly { readonly taskId: string; readonly terminalAt: number }[]>
}

// --- task-execution: workgroup ----------------------------------------------------

export interface ProcessWorkgroupMember {
  readonly id: string
  readonly memberType: 'agent' | 'human'
  readonly displayName: string | null
  readonly agentId: string | null
  readonly agentName: string | null
  /** Human members: the account. */
  readonly userId: string | null
  /** The role description the group gives the member. */
  readonly roleNote: string | null
}

export interface ProcessWorkgroupRosterRow {
  readonly taskId: string
  readonly mode: WorkgroupMode | null
  readonly leaderMemberId: string | null
  /** Members of the running configuration (it can change mid-task). */
  readonly members: readonly ProcessWorkgroupMember[]
  /** Round limit (leader mode) or member-run limit (free collaboration). */
  readonly maxRounds: number | null
  readonly pauseReason: string | null
  /** Revisions of the running configuration; 1 means it never changed. */
  readonly configRevision: number
  /** Dynamic workflow: how often the generated plan was rejected. */
  readonly planRejections: number
}

export interface ProcessWorkgroupAssignmentRow {
  readonly taskId: string
  readonly assignmentId: string
  readonly round: number
  readonly source: 'leader' | 'human' | 'self_claim' | 'system'
  readonly assigneeMemberId: string | null
  readonly status: string
  readonly createdAt: number
  readonly updatedAt: number
  /** Delivery message of an assignment a human member delivered. */
  readonly deliveredAt: number | null
  readonly deliveredByUserId: string | null
}

/** The holder run of a completion gate or a plan confirmation. */
export interface ProcessWorkgroupGateRunRow {
  readonly taskId: string
  readonly nodeRunId: string
  readonly kind: 'completion' | 'plan-confirm'
  readonly openedAt: number
  readonly closedAt: number | null
  /** The round the gate was opened in. */
  readonly round: number | null
  /** The task ended while the gate waited: the platform closed the holder, nobody decided. */
  readonly canceled: boolean
}

/** One decision on the completion gate, as written to the room. */
export interface ProcessWorkgroupGateDecisionRow {
  readonly taskId: string
  readonly at: number
  readonly userId: string | null
  readonly approved: boolean
}

export interface ProcessWorkgroupActivityRow {
  readonly taskId: string
  /** Chat and dispatch messages written by people. */
  readonly humanMessages: number
}

export interface ProcessWorkgroupFacts {
  rosters(taskIds: readonly string[]): Promise<readonly ProcessWorkgroupRosterRow[]>
  assignments(taskIds: readonly string[]): Promise<readonly ProcessWorkgroupAssignmentRow[]>
  gateRuns(taskIds: readonly string[]): Promise<readonly ProcessWorkgroupGateRunRow[]>
  gateDecisions(taskIds: readonly string[]): Promise<readonly ProcessWorkgroupGateDecisionRow[]>
  activity(taskIds: readonly string[]): Promise<readonly ProcessWorkgroupActivityRow[]>
  /** People's chat and dispatch messages, and completion-gate rejection comments. */
  texts(taskIds: readonly string[]): Promise<readonly ProcessTextItem[]>
}

// --- collaboration: review and clarify ------------------------------------------------

/** Counts carried by a gate round. Absent keys are zero. */
export type ProcessGateMeasure =
  | 'comments'
  | 'commenters'
  | 'documents'
  | 'documentsAccepted'
  | 'questions'
  | 'questionsInitial'
  | 'questionsFollowup'
  | 'followupRequests'
  | 'depthSum'
  | 'depthMax'
  | 'answersRecommended'
  | 'answersOther'
  | 'answersCustom'
  | 'answersSkipped'
  | 'questionsWithRecommendation'
  | 'maturityDecided'
  | 'maturityProvisional'
  | 'maturityUnmarked'

export interface ProcessGatePerson {
  readonly userId: string
  readonly comments: number
  readonly answers: number
}

export interface ProcessTaskGateRoundRow {
  readonly taskId: string
  readonly kind: 'review' | 'clarify'
  /** The review node, or the clarify mediator node. */
  readonly stageNodeId: string
  /** The reviewed node, or the asking node. */
  readonly relatedNodeId: string | null
  /** Workgroup clarify: the shard key of the asking host run. */
  readonly askingShardKey: string | null
  /** The node run human operations are recorded against. */
  readonly gateNodeRunId: string
  /** Rounds of one instance are numbered together: a review node run, or an asking node in a frame. */
  readonly instanceKey: string
  /** 1-based among the instance's non-void rounds, by ready time; 0 for a void round. */
  readonly ordinal: number
  /**
   * Void rounds count toward waiting time only: superseded or system-voided
   * review versions, canceled or abandoned clarify rounds.
   */
  readonly void: boolean
  readonly openedAt: number
  readonly closedAt: number | null
  /** `approved` / `iterated` / `rejected`, `continue` / `stop`, or the void status. */
  readonly outcome: string | null
  readonly deciderUserId: string | null
  /** Clarify in mindmap mode. */
  readonly mindmap: boolean
  /** Empty when the caller asked for intervals only. */
  readonly measures: Readonly<Partial<Record<ProcessGateMeasure, number>>>
  readonly people: readonly ProcessGatePerson[]
  /**
   * A mindmap round counted with its measures: the top-level categories its questions fall
   * under, by name. Nothing restricts a question to the categories its node configures, so
   * coverage is judged by the reader against the configured names, not by this list's length.
   */
  readonly categories?: readonly string[]
}

export interface ProcessGateFacts {
  /**
   * Review and clarify rounds of the tasks. With `measures: false` the rows
   * carry intervals, ordinals and outcomes only, and no stored JSON is parsed.
   */
  rounds(
    taskIds: readonly string[],
    options: { readonly measures: boolean },
  ): Promise<readonly ProcessTaskGateRoundRow[]>
  /** Review comments and send-back reasons; clarify questions with their answers. */
  texts(
    taskIds: readonly string[],
    sources: readonly ('review' | 'clarify')[],
  ): Promise<readonly ProcessTextItem[]>
}

/** One piece of text a person wrote, for theme analysis. */
export interface ProcessTextItem {
  readonly source: ProcessTextSource
  /** The task the text belongs to; null for text attached to a digital employee's case. */
  readonly taskId: string | null
  readonly caseId: string | null
  /** Node id, member id or work item the text is about. */
  readonly stageRef: string | null
  readonly at: number
  readonly text: string
}

// --- digital-employee ----------------------------------------------------------------------

export interface ProcessEmployeeCaseRow {
  readonly caseId: string
  readonly name: string
  readonly employeeId: string
  /** The employee's current name; null when the employee no longer exists. */
  readonly employeeName: string | null
  /**
   * The type and revision the employee is on now, under which its type's page lists it. A case
   * keeps the revision it was created under (`typeId`/`typeRevision`), so after the employee moves
   * to a newer revision the two differ. Both null when the employee no longer exists or is
   * archived (no type page lists it then).
   */
  readonly employeeTypeId: string | null
  readonly employeeTypeRevision: number | null
  readonly employeeRevision: number
  readonly typeId: string
  readonly typeRevision: number
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly state: 'active' | 'waiting' | 'blocked' | 'terminal'
  readonly terminalKind: string | null
  /** Set only while the case is blocked. */
  readonly blockReason: string | null
  readonly createdAt: number
  readonly terminalAt: number | null
}

export interface ProcessEmployeeRoundRow {
  readonly caseId: string
  readonly roundId: string
  readonly workItemRef: string
  readonly state: 'planned' | 'running' | 'settling' | 'completed' | 'failed' | 'obsolete'
  /** Attempts beyond the first. */
  readonly attemptOrdinal: number
  readonly createdAt: number
  readonly settledAt: number | null
}

export interface ProcessEmployeeMeteringRow {
  readonly caseId: string
  readonly roundId: string
  readonly durationMs: number
  readonly totalTokens: number
}

export interface ProcessEmployeeTransitionRow {
  readonly caseId: string
  readonly at: number
  readonly from: 'active' | 'waiting' | 'blocked' | 'terminal' | null
  readonly to: 'active' | 'waiting' | 'blocked' | 'terminal'
}

export interface ProcessEmployeeApprovalRow {
  readonly caseId: string
  readonly submittedAt: number
  /** When a final status was observed; null while pending. */
  readonly settledAt: number | null
  readonly status: string
}

export interface ProcessEmployeeFeedbackCountRow {
  readonly caseId: string
  /** null: the employee type provides no human feedback. */
  readonly items: number | null
}

export interface ProcessBilingual {
  readonly 'zh-CN': string
  readonly 'en-US': string
}

export interface ProcessEmployeeManifest {
  readonly typeId: string
  readonly typeRevision: number
  readonly regions: readonly {
    readonly regionId: string
    readonly label: ProcessBilingual
    readonly order: number
    readonly lanes: readonly {
      readonly laneId: string
      readonly label: ProcessBilingual
      readonly order: number
      readonly kind: 'spine' | 'branch'
    }[]
  }[]
  readonly workItems: readonly {
    readonly workItemRef: string
    readonly regionId: string
    readonly laneId: string
    readonly order: number
    readonly label: ProcessBilingual
    readonly nodeKind: 'business-tool' | 'system' | 'collaboration'
  }[]
  /** Work items the type declares as rework; null when it declares none. */
  readonly reworkWorkItemRefs: readonly string[] | null
}

/** One event of a subject, as stored by the event center. */
export interface ProcessSubjectEventRow {
  readonly subjectRef: string
  readonly occurredAt: number
  readonly eventTypeId: string
  /** The stored summary document, verbatim. */
  readonly summaryJson: string
}

/** The case a reaction round belongs to. */
export interface ProcessRoundCaseRow {
  readonly roundId: string
  readonly caseId: string
  readonly employeeId: string
  /** The case's creation time, which is when a case counts as started. */
  readonly caseStartedAt: number
  /** What a filter on whole runs reads of a case: how it was started, by whom, at which employee revision. */
  readonly origin: ProcessOrigin
  readonly ownerUserId: string | null
  readonly employeeRevision: number
  /** The viewer may read the case. */
  readonly visible: boolean
}

export interface ProcessEmployeeFacts {
  /** Visible cases created in the window, newest first. `employeeId` narrows to one employee. */
  cases(
    viewer: ProcessViewer,
    query: ProcessWindow & { readonly employeeId?: string; readonly limit: number },
  ): Promise<readonly ProcessEmployeeCaseRow[]>
  /**
   * Visible cases that have not reached a terminal state, whenever they were
   * created, newest first, at most `limit` rows. `employeeId` narrows to one employee.
   */
  activeCases(
    viewer: ProcessViewer,
    query: { readonly employeeId?: string; readonly limit: number },
  ): Promise<readonly ProcessEmployeeCaseRow[]>
  /** One visible case; null when it does not exist or is not visible. */
  case(viewer: ProcessViewer, caseId: string): Promise<ProcessEmployeeCaseRow | null>
  /**
   * The case of each reaction round that exists, visible or not (`visible` says);
   * ids that name no reaction round are absent.
   */
  casesOfRounds(
    viewer: ProcessViewer,
    roundIds: readonly string[],
  ): Promise<readonly ProcessRoundCaseRow[]>
  rounds(caseIds: readonly string[]): Promise<readonly ProcessEmployeeRoundRow[]>
  metering(caseIds: readonly string[]): Promise<readonly ProcessEmployeeMeteringRow[]>
  /** Read case lifecycle events as state changes, oldest first per case. Pure. */
  transitions(events: readonly ProcessSubjectEventRow[]): readonly ProcessEmployeeTransitionRow[]
  approvals(caseIds: readonly string[]): Promise<readonly ProcessEmployeeApprovalRow[]>
  humanFeedbackCounts(
    caseIds: readonly string[],
  ): Promise<readonly ProcessEmployeeFeedbackCountRow[]>
  /** The responsibility map of an employee type revision; null when it is not available. */
  manifest(typeId: string, typeRevision: number): Promise<ProcessEmployeeManifest | null>
  /** Feedback people wrote, through the type's own projection. */
  texts(caseIds: readonly string[]): Promise<readonly ProcessTextItem[]>

  // RFC-633 — what the statistics projection reads (no viewer; see ProcessTaskFacts).

  /** Cases by id, any state; ids that name no case are absent. */
  casesByIds(caseIds: readonly string[]): Promise<readonly ProcessEmployeeCaseRow[]>
  /** Owner and members of each case (`processEmployeeFacts.ts` visibility rule), role `owner` / `member`. */
  caseViewers(caseIds: readonly string[]): Promise<readonly ProcessUnitViewerRow[]>
  /**
   * Case ids newest first by primary key (a ULID: the order of creation), strictly before
   * `before`, none created before `notBefore` (design §6).
   */
  casePage(query: {
    readonly before: string | null
    readonly notBefore: number
    readonly limit: number
  }): Promise<readonly { readonly caseId: string; readonly createdAt: number }[]>
  /** Cases in state `active` (design §5.3), by id after `after`, at most `limit`. */
  activeCaseIds(limit: number, after?: string | null): Promise<readonly string[]>
  /** RFC-633 §6 — when the oldest case created at or after `notBefore` was created; null when none. */
  oldestCaseCreatedAt(notBefore: number): Promise<number | null>
  /** Cases not terminal, any age, by id after `after`. */
  unfinishedCaseIds(after: string | null, limit: number): Promise<readonly string[]>
  /** Cases whose `terminal_at` is in [from, to), oldest first. */
  caseTerminalBetween(query: {
    readonly from: number
    readonly to: number
    readonly after: { readonly at: number; readonly caseId: string } | null
    readonly limit: number
  }): Promise<readonly { readonly caseId: string; readonly terminalAt: number }[]>
  /**
   * Cases whose lifecycle outbox still holds an entry not yet published to the event center: their
   * state history may still change (design §4 step 6), so they are not final.
   */
  outboxPending(caseIds: readonly string[]): Promise<ReadonlySet<string>>
}

/** The subject type case lifecycle events are published under. */
export const PROCESS_EMPLOYEE_CASE_SUBJECT = 'digital-employee.case'

// --- event-center -----------------------------------------------------------------------------

export interface ProcessSubjectEvents {
  /** Events of the subjects, oldest first per subject. */
  history(
    subjectType: string,
    subjectRefs: readonly string[],
  ): Promise<readonly ProcessSubjectEventRow[]>
}

// --- system-operations: lifecycle alerts and recovery events ---------------------------------

export interface ProcessAlertRow {
  readonly id: string
  readonly taskId: string
  readonly rule: string
  readonly severity: string
  readonly detectedAt: number
  /** null while the alert is open. */
  readonly resolvedAt: number | null
}

/** One recovery action the platform (or a person) took on a task. */
export interface ProcessRecoveryEventRow {
  readonly id: string
  readonly taskId: string
  /** The node run the action was about; null for an action on the whole task. */
  readonly nodeRunId: string | null
  /** The raw kind (`auto-resume`, `limit-cancel`, …); classification happens in the engine. */
  readonly kind: string
  /** `system`, or the account of the person who triggered it. */
  readonly actor: string
  readonly reason: string | null
  readonly at: number
}

/**
 * Takes no viewer: the reader applies visibility itself, through
 * `ProcessTaskFacts.lineage`, to the task ids these rows carry.
 */
export interface ProcessAlertFacts {
  /** Open and resolved alerts of the tasks, oldest first per task. */
  alerts(taskIds: readonly string[]): Promise<readonly ProcessAlertRow[]>
  /** Unresolved alerts, newest first, at most `limit` rows, and how many unresolved alerts exist in all. */
  openAlerts(
    limit: number,
  ): Promise<{ readonly rows: readonly ProcessAlertRow[]; readonly total: number }>
  /** Recovery events of the tasks, oldest first per task. */
  recoveryEvents(taskIds: readonly string[]): Promise<readonly ProcessRecoveryEventRow[]>
}
