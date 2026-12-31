// RFC-633 §14 items 1 and 8 (design/RFC-633-observability-complete-live-statistics/design.md;
// proposal AC-1, AC-2, AC-6, AC-10) — what the oracle tests of the statistics projection share:
//
//   - `buildOracleWorld`: a seeded world of workflow and agent units (a few hundred) with what the
//     fact ports report for them — statuses of every class, stages inside loops and fan-outs,
//     loops that went on after they had finished,
//     review rounds sent back and reworked, questions (mind maps among them) with follow-up
//     generation, failures retried automatically and by hand, interrupted and running work,
//     operations, several agents (one renamed), runtimes and models, system work, child tasks
//     started through a call node (their review rounds inherited), calls that belong to no task,
//     calls of deleted tasks and of a retired task kind, alerts open and resolved, owners and
//     collaborators;
//   - `installOracleWorld`: its calls written to the real call ledger (`observation_calls`, with
//     their model rows as the recorder leaves them) and the other facts served by the in-memory
//     fact ports of `processMetricsFakes.ts` — so both engines read the very same facts;
//   - `projectAll`: every unit projected through the real projector and projection store (claim,
//     assemble, flatten, compare-and-write), versions moved as the drain loop moves them;
//   - `oracleEngines`: the oracle — the in-memory engine of RFC-630 (`createObservationQueries`)
//     — and the projected engine composed as `composition/runObservation.ts` binds it (no result
//     cache, no statistic jobs: the numbers themselves are compared);
//   - `differences`: a field-by-field comparison. Integers compare exactly; numbers that are not
//     whole compare to a relative 1e-12, since a mean of ratios summed in the database can differ
//     from the in-memory order of addition in the last bits (`gateQueries.ts`).
//
// Nothing here is random at run time: the same seed builds the same world.
import {
  type ObservationCoverage,
  type ObservationPosition,
  type ProcessIdentity,
  type ProcessOrigin,
  type TaskStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { NodeRunStatus } from '@agent-workflow/shared'
import { createActualSpend } from '@/modules/run-observability/application/process/actualSpend'
import type { ObservationQueries } from '@/modules/run-observability/application/process/observationApi'
import { createObservationQueries } from '@/modules/run-observability/application/process/observationQueries'
import { createScopeLoader } from '@/modules/run-observability/application/process/scopeLoader'
import type { CallStore } from '@/modules/run-observability/application/ports/callStore'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import type {
  CaseKindAssembler,
  TaskKindAssembler,
} from '@/modules/run-observability/application/projection/assembly'
import { employeeAssembler } from '@/modules/run-observability/application/projection/employeeAssembly'
import { coverageOf } from '@/modules/run-observability/application/projection/jobs'
import type {
  ProjectionStore,
  UnitMark,
} from '@/modules/run-observability/application/projection/ports'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import { workgroupAssembler } from '@/modules/run-observability/application/projection/workgroupAssembly'
import { scopeKeyOf } from '@/modules/run-observability/application/statistics/coverage'
import { workflowStatistics } from '@/modules/run-observability/application/statistics/kinds'
import { createProjectedLists } from '@/modules/run-observability/application/statistics/lists/lists'
import { createProjectedSummary } from '@/modules/run-observability/application/statistics/summary'
import type { ProcessOperation } from '@/modules/run-observability/domain/process/model'
import { createCallPersistence } from '@/modules/run-observability/infrastructure/callPersistence'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import { createProjectedListQueries } from '@/modules/run-observability/infrastructure/statistics/lists/listQueries'
import { createProjectionQueries } from '@/modules/run-observability/infrastructure/statistics/statisticsQueries'
import type {
  ProcessAlertRow,
  ProcessDescendantRow,
  ProcessGateMeasure,
  ProcessNodeRunRow,
  ProcessTaskGateRoundRow,
  ProcessWrapperRow,
} from '@/platform/contracts/processFacts'
import { insertInBatches } from '@/platform/persistence/batchInsert'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  fakeProcessSources,
  taskUnit,
  workflowDefinition,
  type FakeHostTask,
  type FakeProcessData,
  type FakeTask,
} from './processMetricsFakes'
import { seedCompleteStatisticsCoverage } from './statisticsCoverage'

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR
/** The statistics retention period (`PROJECTION_RETENTION_MS`). */
export const RETENTION_MS = 366 * DAY

// --- a seeded generator ----------------------------------------------------------------------

export interface Rng {
  /** In [0, 1). */
  next(): number
  /** An integer in [lo, hi]. */
  int(lo: number, hi: number): number
  pick<T>(items: readonly T[]): T
  chance(probability: number): boolean
  weighted<T>(entries: readonly (readonly [T, number])[]): T
}

/** mulberry32: small, fast, and the same sequence for the same seed on every platform. */
export function seededRandom(seed: number): Rng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (items) => items[Math.floor(next() * items.length)]!,
    chance: (probability) => next() < probability,
    weighted: (entries) => {
      const total = entries.reduce((sum, [, weight]) => sum + weight, 0)
      let roll = next() * total
      for (const [value, weight] of entries) {
        roll -= weight
        if (roll < 0) return value
      }
      return entries[entries.length - 1]![0]
    },
  }
}

// --- the vocabulary of the world --------------------------------------------------------------

export const USERS = ['alice', 'bob', 'carol'] as const
export const ADMIN_ID = 'root'

export const IDENTITIES: readonly ProcessIdentity[] = [
  { id: 'alice', username: 'alice', displayName: 'Alice' },
  { id: 'bob', username: 'bob', displayName: 'Bob' },
  { id: 'carol', username: 'carol', displayName: 'Carol' },
  { id: ADMIN_ID, username: ADMIN_ID, displayName: 'Root' },
]

export interface WorldAgent {
  readonly agentId: string | null
  readonly name: string
}

/** The agents the world's calls are made by; a call without an agent id is keyed `~name`. */
export const AGENTS = {
  design: { agentId: 'agent-design', name: 'Designer' },
  critic: { agentId: 'agent-review', name: 'Critic' },
  build: { agentId: 'agent-build', name: 'Builder' },
  scratch: { agentId: null, name: 'Scratch' },
  followup: { agentId: 'aw-followup', name: 'Follow-up' },
  git: { agentId: 'aw-git', name: 'Git helper' },
  helper: { agentId: 'agent-helper', name: 'Helper' },
  legacyBot: { agentId: null, name: 'Legacy bot' },
  memory: { agentId: 'aw-memory', name: 'Memory' },
  intent: { agentId: 'aw-intent', name: 'Intent' },
} as const satisfies Record<string, WorldAgent>

/** `agent-build` was renamed: units that started after this long before now call it so. */
export const RENAMED_AFTER_MS = 20 * DAY
export const RENAMED_BUILDER = 'Builder 2'

export interface WorldRuntime {
  readonly runtimeId: string | null
  readonly runtimeName: string | null
  readonly protocol: string
  readonly models: readonly (readonly string[])[]
}

/** Two runtimes: a registered one with two models, a built-in one (`builtin:opencode`) with one. */
export const RUNTIMES = {
  claude: {
    runtimeId: 'rt-claude',
    runtimeName: 'Claude main',
    protocol: 'claude-code',
    models: [['sonnet'], ['sonnet', 'haiku'], ['haiku'], ['sonnet'], ['']],
  },
  open: {
    runtimeId: null,
    runtimeName: null,
    protocol: 'opencode',
    models: [['gpt-x'], ['gpt-x'], ['']],
  },
} as const satisfies Record<string, WorldRuntime>

/** The workflows of the world, with the names the directory knows them by (`wf-gone` is deleted). */
export const WORKFLOW_NAMES: ReadonlyMap<string, string> = new Map([
  ['wf-review', 'Review flow'],
  ['wf-fan', 'Fan-out flow'],
  ['wf-child', 'Child flow'],
])

const node = (fields: Record<string, unknown>) => fields

/**
 * The review flow, by revision. The node titles and the mind-map categories are the same in every
 * revision that has the node: what changes is which nodes exist (`legacy` was removed, the loop
 * and the call node were added) and the loop's limit.
 */
export function reviewFlowDefinition(revision: 1 | 2 | 3): WorkflowDefinition {
  const design = node({
    id: 'design',
    kind: 'agent-single',
    title: 'Design',
    agentId: 'agent-design',
  })
  const review = node({ id: 'review', kind: 'review', title: 'Review' })
  // No title: its label is its id, whether the newest definition still has it or not.
  const legacy = node({ id: 'legacy', kind: 'agent-single' })
  const ask = node({
    id: 'ask',
    kind: 'clarify',
    title: 'Ask',
    interactionMode: 'mindmap',
    mindmap: { categories: ['Scope', 'Risk', 'Cost'] },
  })
  const loop = (maxIterations: number) =>
    node({
      id: 'loop',
      kind: 'wrapper-loop',
      title: 'Polish loop',
      nodeIds: ['work'],
      maxIterations,
      continueOnMaxIterations: true,
    })
  const work = node({ id: 'work', kind: 'agent-single', title: 'Work', agentId: 'agent-build' })
  const call = node({
    id: 'call',
    kind: 'call-workflow',
    title: 'Call child',
    workflowName: 'Child flow',
  })
  switch (revision) {
    case 1:
      return workflowDefinition([design, review, legacy, ask])
    case 2:
      return workflowDefinition([design, review, ask, loop(2), work])
    case 3:
      return workflowDefinition([design, review, ask, loop(3), work, call])
  }
}

export const FAN_FLOW = workflowDefinition([
  node({ id: 'prep', kind: 'agent-single', title: 'Prepare', agentId: 'agent-design' }),
  node({ id: 'fan', kind: 'wrapper-fanout', title: 'Fan out', nodeIds: ['shard'] }),
  node({ id: 'shard', kind: 'agent-single', title: 'Shard', agentId: 'agent-build' }),
  // Named by its agent: no title.
  node({ id: 'merge', kind: 'agent-single', agentName: 'Merger' }),
])

export const CHILD_FLOW = workflowDefinition([
  node({ id: 'build', kind: 'agent-single', title: 'Build', agentId: 'agent-build' }),
  node({ id: 'check', kind: 'review', title: 'Check' }),
])

export const GONE_FLOW = workflowDefinition([
  node({ id: 'step', kind: 'agent-single', title: 'Only step' }),
])

// --- the world ----------------------------------------------------------------------------------

export interface WorldModel {
  readonly model: string
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  /** null: no price for this model. */
  readonly costNano: number | null
}

/** One runtime call, as the recorder leaves it. */
export interface WorldCall {
  readonly id: string
  readonly taskId: string | null
  readonly nodeRunId: string | null
  readonly purpose: 'task' | 'system'
  readonly systemKind: string | null
  readonly ownerUserId: string | null
  readonly agentId: string | null
  readonly agentName: string
  readonly runtimeId: string | null
  readonly runtimeName: string | null
  readonly protocol: string
  readonly status: 'running' | 'done' | 'failed' | 'interrupted'
  readonly startedAt: number
  /** null while it runs. */
  readonly endedAt: number | null
  readonly models: readonly WorldModel[]
}

export interface WorldUnit {
  readonly taskId: string
  readonly kind: 'workflow' | 'agent'
  readonly capability: string
  readonly status: TaskStatus
  readonly startedAt: number
  readonly ownerUserId: string | null
  readonly collaborators: readonly string[]
}

export interface OracleWorld {
  readonly now: number
  /** What the in-memory fact ports serve. */
  readonly facts: Partial<FakeProcessData>
  /** What the call ledger holds. */
  readonly calls: readonly WorldCall[]
  readonly units: readonly WorldUnit[]
  /** Every task the projection holds a row for: the units, a task of a retired kind, deleted tasks. */
  readonly projectTaskIds: readonly string[]
}

type StepEnd = 'closed' | 'open' | 'interrupted'

/** One piece of a unit's course, laid out on its time line by weight. */
interface Step {
  readonly weight: number
  /** What the step is when a unit that has not ended stops in it; null: it cannot be the end. */
  readonly openAs: 'running' | 'review' | 'clarify' | null
  emit(from: number, to: number, end: StepEnd): void
}

interface UnitContext {
  readonly taskId: string
  readonly start: number
  /** Calls are on record (the unit started after the oldest recorded call). */
  readonly recording: boolean
  /** `agent-build` is called by its newer name. */
  readonly renamed: boolean
  readonly owner: string | null
}

const pad = (value: number, width = 3) => String(value).padStart(width, '0')

class WorldBuilder {
  readonly tasks: FakeTask[] = []
  readonly units: WorldUnit[] = []
  readonly nodeRuns: ProcessNodeRunRow[] = []
  readonly wrappers: ProcessWrapperRow[] = []
  readonly gateRounds: ProcessTaskGateRoundRow[] = []
  readonly descendants: ProcessDescendantRow[] = []
  readonly definitions = new Map<string, WorkflowDefinition>()
  readonly operations: ProcessOperation[] = []
  readonly alerts: ProcessAlertRow[] = []
  readonly hostTasks: FakeHostTask[] = []
  readonly calls: WorldCall[] = []
  readonly extraTaskIds: string[] = []
  private readonly seqs = new Map<string, number>()
  private readonly callCounts = new Map<string, number>()
  private alertCount = 0
  private platformCount = 0

  constructor(
    readonly rng: Rng,
    readonly now: number,
    /** The start of the oldest recorded call: units before it have no call on record. */
    readonly usageFrom: number,
  ) {}

  private seq(taskId: string): number {
    const next = (this.seqs.get(taskId) ?? 0) + 1
    this.seqs.set(taskId, next)
    return next
  }

  private callIdOf(taskId: string): string {
    const next = (this.callCounts.get(taskId) ?? 0) + 1
    this.callCounts.set(taskId, next)
    return `c-${taskId}-${pad(next, 2)}`
  }

  private agentName(agent: WorldAgent, unit: UnitContext | null): string {
    return agent.agentId === AGENTS.build.agentId && unit?.renamed === true
      ? RENAMED_BUILDER
      : agent.name
  }

  modelsOf(runtime: WorldRuntime, running: boolean): WorldModel[] {
    const { rng } = this
    // A call whose usage was never reported has no model row.
    if (rng.chance(running ? 0.3 : 0.05)) return []
    return rng.pick(runtime.models).map((model) => {
      const input = rng.int(40, 4_000)
      const output = rng.int(10, 1_500)
      const cacheRead = rng.chance(0.4) ? rng.int(0, 3_000) : 0
      const cacheWrite = rng.chance(0.2) ? rng.int(0, 400) : 0
      const priced = !rng.chance(0.1)
      return {
        model,
        input,
        output,
        cacheRead,
        cacheWrite,
        costNano: priced ? (input * 3 + output * 15 + cacheRead + cacheWrite * 4) * 1_000 : null,
      }
    })
  }

  /** One call; `endedAt` null: still running. */
  call(input: {
    readonly taskId: string | null
    readonly unit: UnitContext | null
    readonly nodeRunId: string | null
    readonly purpose: 'task' | 'system'
    readonly systemKind: string | null
    readonly agent: WorldAgent
    readonly startedAt: number
    readonly endedAt: number | null
    readonly status?: WorldCall['status']
    readonly ownerUserId?: string | null
    readonly runtime?: WorldRuntime
  }): void {
    const runtime = input.runtime ?? (this.rng.chance(0.7) ? RUNTIMES.claude : RUNTIMES.open)
    const status = input.endedAt === null ? 'running' : (input.status ?? 'done')
    const id =
      input.taskId === null ? `p-${pad(++this.platformCount, 4)}` : this.callIdOf(input.taskId)
    // Nothing happens after now: the projection's snapshot is taken now (design §8.1).
    const startedAt = Math.min(input.startedAt, this.now - 2_000)
    const endedAt =
      input.endedAt === null ? null : Math.min(Math.max(input.endedAt, startedAt), this.now - 1_000)
    this.calls.push({
      id,
      taskId: input.taskId,
      nodeRunId: input.nodeRunId,
      purpose: input.purpose,
      systemKind: input.systemKind,
      ownerUserId: input.ownerUserId ?? null,
      agentId: input.agent.agentId,
      agentName: this.agentName(input.agent, input.unit),
      runtimeId: runtime.runtimeId,
      runtimeName: runtime.runtimeName,
      protocol: runtime.protocol,
      status,
      startedAt,
      endedAt,
      models: this.modelsOf(runtime, endedAt === null),
    })
  }

  /** A moment of a unit's course, never after now. */
  private clampOpen(at: number): number {
    return Math.min(at, this.now - 5_000)
  }

  private clampClose(at: number, from: number): number {
    return Math.min(Math.max(at, from), this.now - 1_000)
  }

  /** `count` calls of one agent laid out over [from, to]; the last one open while the run is. */
  callsOver(input: {
    readonly unit: UnitContext
    readonly nodeRunId: string | null
    readonly purpose: 'task' | 'system'
    readonly systemKind: string | null
    readonly agent: WorldAgent
    readonly from: number
    readonly to: number
    readonly count: number
    readonly end: StepEnd
    /** The run failed: its last call may have too. */
    readonly failed?: boolean
  }): void {
    if (!input.unit.recording || input.count <= 0) return
    const slot = Math.max(3_000, Math.floor((input.to - input.from) / input.count))
    for (let index = 0; index < input.count; index++) {
      const last = index === input.count - 1
      const startedAt = input.from + index * slot + 1_000
      const open = last && input.end === 'open'
      const endedAt = open
        ? null
        : Math.max(startedAt + 500, input.from + (index + 1) * slot - 1_000)
      const status: WorldCall['status'] =
        last && input.end === 'interrupted'
          ? 'interrupted'
          : last && input.failed === true && this.rng.chance(0.6)
            ? 'failed'
            : this.rng.chance(0.03)
              ? 'failed'
              : 'done'
      this.call({
        taskId: input.unit.taskId,
        unit: input.unit,
        nodeRunId: input.nodeRunId,
        purpose: input.purpose,
        systemKind: input.systemKind,
        agent: input.agent,
        startedAt,
        endedAt,
        status,
      })
    }
  }

  /** One node run; a placeholder (`retry-node`) never started. */
  run(
    unit: UnitContext,
    input: {
      readonly nodeId: string
      readonly rerunCause: string | null
      readonly from: number | null
      readonly to: number | null
      readonly status: NodeRunStatus
      readonly failureCode?: string | null
      readonly containerRunId?: string | null
      readonly shardKey?: string | null
      readonly runId?: string
    },
  ): string {
    const seq = this.seq(unit.taskId)
    const nodeRunId = input.runId ?? `${unit.taskId}:r${pad(seq, 2)}`
    const startedAt = input.from === null ? null : this.clampOpen(input.from)
    this.nodeRuns.push({
      taskId: unit.taskId,
      nodeRunId,
      nodeId: input.nodeId,
      rerunCause: input.rerunCause,
      containerRunId: input.containerRunId ?? null,
      wgRound: null,
      shardKey: input.shardKey ?? null,
      agentOverrideId: null,
      status: input.status,
      failureCode: input.failureCode ?? null,
      startedAt,
      finishedAt:
        input.to === null || startedAt === null ? input.to : this.clampClose(input.to, startedAt),
      seq,
    })
    return nodeRunId
  }

  /** A run with its calls as one step of a unit's course. */
  runStep(
    unit: UnitContext,
    input: {
      readonly nodeId: string
      readonly rerunCause: string | null
      readonly weight: number
      readonly agent: WorldAgent | null
      readonly calls?: number
      readonly fails?: { readonly code: string } | null
      /** Calls made for the run are system work of this kind (a platform session). */
      readonly systemKind?: string
      readonly containerRunId?: string | null
      readonly shardKey?: string | null
      readonly canEnd?: boolean
    },
  ): Step {
    const callCount = input.calls ?? (input.agent === null ? 0 : this.rng.int(1, 2))
    return {
      weight: input.weight,
      openAs: input.canEnd === false ? null : 'running',
      emit: (from, to, end) => {
        const status: NodeRunStatus =
          end === 'open'
            ? 'running'
            : end === 'interrupted'
              ? 'interrupted'
              : input.fails != null
                ? 'failed'
                : 'done'
        const nodeRunId = this.run(unit, {
          nodeId: input.nodeId,
          rerunCause: input.rerunCause,
          from,
          to: end === 'open' ? null : to,
          status,
          failureCode: status === 'failed' ? (input.fails?.code ?? null) : null,
          containerRunId: input.containerRunId ?? null,
          shardKey: input.shardKey ?? null,
        })
        if (input.agent !== null)
          this.callsOver({
            unit,
            nodeRunId,
            purpose: input.systemKind === undefined ? 'task' : 'system',
            systemKind: input.systemKind ?? null,
            agent: input.agent,
            from,
            to: end === 'open' ? Math.max(from + 5_000, this.now - 2_000) : to,
            count: callCount,
            end,
            failed: status === 'failed',
          })
      },
    }
  }

  /** A manual retry's placeholder: never started, failed, one manual retry. */
  placeholderStep(unit: UnitContext, nodeId: string): Step {
    return {
      weight: 0.05,
      openAs: null,
      emit: () => {
        this.run(unit, { nodeId, rerunCause: 'retry-node', from: null, to: null, status: 'failed' })
      },
    }
  }

  private reviewMeasures(): {
    measures: Partial<Record<ProcessGateMeasure, number>>
    commenters: number
    comments: number
  } {
    const { rng } = this
    const comments = rng.weighted([
      [0, 3],
      [1, 2],
      [2, 2],
      [4, 1],
      [6, 1],
    ] as const)
    const commenters = comments === 0 ? 0 : rng.int(1, Math.min(3, comments))
    const documents = rng.int(0, 2)
    return {
      comments,
      commenters,
      measures: {
        comments,
        commenters,
        documents,
        documentsAccepted: rng.int(0, documents),
      },
    }
  }

  private viewOperation(
    action: 'review.view' | 'clarify.view',
    gateNodeRunId: string,
    userId: string,
    openedAt: number,
    closedAt: number,
  ): void {
    const firstAt = openedAt + Math.floor((closedAt - openedAt) * this.rng.next() * 0.6)
    this.operations.push({
      action,
      subjectKind: 'node-run',
      subjectId: gateNodeRunId,
      actorUserId: userId,
      firstAt,
      lastAt: Math.min(closedAt, firstAt + this.rng.int(1_000, 60_000)),
    })
  }

  /** A review round (and, on the first round sometimes, a void version superseded early). */
  reviewStep(
    unit: UnitContext,
    input: {
      readonly stageNodeId: string
      readonly relatedNodeId: string
      readonly ordinal: number
      readonly outcome: 'approved' | 'iterated' | 'rejected'
      readonly withVoid: boolean
      readonly weight: number
    },
  ): Step {
    const gateNodeRunId = `${unit.taskId}:${input.stageNodeId}-gate`
    const { comments, commenters, measures } = this.reviewMeasures()
    const decider = this.rng.pick(USERS)
    return {
      weight: input.weight,
      openAs: 'review',
      emit: (start, finish, end) => {
        const open = end !== 'closed'
        const from = this.clampOpen(start)
        const to = this.clampClose(finish, from)
        if (input.withVoid) {
          this.gateRounds.push({
            taskId: unit.taskId,
            kind: 'review',
            stageNodeId: input.stageNodeId,
            relatedNodeId: input.relatedNodeId,
            askingShardKey: null,
            gateNodeRunId,
            instanceKey: gateNodeRunId,
            ordinal: 0,
            void: true,
            openedAt: from,
            closedAt: from + Math.max(1_000, Math.floor((to - from) / 3)),
            outcome: 'superseded',
            deciderUserId: null,
            mindmap: false,
            measures: {},
            people: [],
          })
        }
        const people: { userId: string; comments: number; answers: number }[] = []
        if (!open && commenters > 0) {
          const others = USERS.filter((user) => user !== decider)
          const names = [decider, ...others].slice(0, commenters)
          let left = comments
          names.forEach((userId, index) => {
            const share = index === names.length - 1 ? left : Math.max(1, Math.floor(left / 2))
            left -= share
            people.push({ userId, comments: share, answers: 0 })
          })
        }
        this.gateRounds.push({
          taskId: unit.taskId,
          kind: 'review',
          stageNodeId: input.stageNodeId,
          relatedNodeId: input.relatedNodeId,
          askingShardKey: null,
          gateNodeRunId,
          instanceKey: gateNodeRunId,
          ordinal: input.ordinal,
          void: false,
          openedAt: from,
          closedAt: open ? null : to,
          outcome: open ? null : input.outcome,
          deciderUserId: open ? null : decider,
          mindmap: false,
          measures: open ? {} : measures,
          people,
        })
        if (!open && this.rng.chance(0.75))
          this.viewOperation('review.view', gateNodeRunId, decider, from, to)
      },
    }
  }

  /** A question round at a clarify stage; a mind map with follow-up generation now and then. */
  clarifyStep(
    unit: UnitContext,
    input: {
      readonly stageNodeId: string
      readonly relatedNodeId: string
      readonly ordinal: number
      readonly mindmap: boolean
      readonly weight: number
    },
  ): Step {
    const { rng } = this
    const gateNodeRunId = `${unit.taskId}:${input.stageNodeId}-gate`
    const questions = rng.int(1, 5)
    const recommended = rng.int(0, questions)
    const custom = rng.int(0, questions - recommended)
    const skipped = rng.int(0, questions - recommended - custom)
    const other = questions - recommended - custom - skipped
    const measures: Partial<Record<ProcessGateMeasure, number>> = {
      questions,
      questionsWithRecommendation: rng.int(recommended, questions),
      answersRecommended: recommended,
      answersOther: other,
      answersCustom: custom,
      answersSkipped: skipped,
      ...(input.mindmap
        ? {
            depthSum: questions + rng.int(0, questions * 2),
            depthMax: rng.int(1, 4),
            followupRequests: rng.int(0, 3),
            questionsInitial: Math.max(1, questions - 1),
            questionsFollowup: Math.min(1, questions),
            maturityDecided: rng.int(0, questions),
            maturityProvisional: rng.int(0, 2),
            maturityUnmarked: rng.int(0, 1),
          }
        : {}),
    }
    const categories = input.mindmap
      ? ['Scope', 'Risk', 'Cost', 'Extra'].filter(() => rng.chance(0.5))
      : undefined
    const decider = rng.pick(USERS)
    const followups = input.mindmap ? rng.int(0, 3) : 0
    const stop = rng.chance(0.2)
    return {
      weight: input.weight,
      openAs: 'clarify',
      emit: (start, finish, end) => {
        const open = end !== 'closed'
        const from = this.clampOpen(start)
        const to = this.clampClose(finish, from)
        const closedAt = open ? null : to
        this.gateRounds.push({
          taskId: unit.taskId,
          kind: 'clarify',
          stageNodeId: input.stageNodeId,
          relatedNodeId: input.relatedNodeId,
          askingShardKey: null,
          gateNodeRunId,
          instanceKey: gateNodeRunId,
          ordinal: input.ordinal,
          void: false,
          openedAt: from,
          closedAt,
          outcome: open ? null : stop ? 'stop' : 'continue',
          deciderUserId: open ? null : decider,
          mindmap: input.mindmap,
          measures: open ? {} : measures,
          people: open ? [] : [{ userId: decider, comments: 0, answers: questions }],
          ...(categories === undefined || open ? {} : { categories }),
        })
        if (!open && rng.chance(0.7))
          this.viewOperation('clarify.view', gateNodeRunId, decider, from, to)
        // Follow-up generation while the round is open; every one of them has ended (a call still
        // running would be placed by the projection only at its next run, see the rules tests).
        const last = open ? Math.max(from + 2_000, this.now - 60_000) : to
        for (let index = 0; index < followups && unit.recording; index++) {
          const startedAt = from + Math.floor(((last - from) * (index + 1)) / (followups + 2))
          this.call({
            taskId: unit.taskId,
            unit,
            nodeRunId: null,
            purpose: 'system',
            systemKind: 'clarify-followup',
            agent: AGENTS.followup,
            startedAt,
            endedAt: Math.min(last, startedAt + rng.int(1_000, 20_000)),
          })
        }
      },
    }
  }

  /** A loop invocation with its inner runs (one per round). */
  loopStep(
    unit: UnitContext,
    input: {
      readonly rerunCause: string
      readonly rounds: number
      readonly status: 'done' | 'exhausted' | 'failed'
      readonly weight: number
    },
  ): Step {
    return {
      weight: input.weight,
      openAs: 'running',
      emit: (start, finish, end) => {
        const seq = this.seq(unit.taskId)
        const runId = `${unit.taskId}:loop${pad(seq, 2)}`
        const open = end === 'open'
        const from = this.clampOpen(start)
        const to = this.clampClose(finish, from)
        const rounds = end === 'closed' ? input.rounds : Math.max(1, input.rounds - 1)
        this.wrappers.push({
          taskId: unit.taskId,
          runId,
          nodeId: 'loop',
          rerunCause: input.rerunCause,
          containerRunId: null,
          iteration: 0,
          seq,
          status: open ? 'running' : end === 'interrupted' ? 'interrupted' : input.status,
          startedAt: from,
          finishedAt: open ? null : to,
          wentOnLater: false,
          rounds,
          shards: 0,
        })
        const slot = Math.max(4_000, Math.floor((to - from) / rounds))
        for (let round = 0; round < rounds; round++) {
          const last = round === rounds - 1
          const innerEnd: StepEnd = last ? end : 'closed'
          const failed = last && end === 'closed' && input.status === 'failed'
          this.runStep(unit, {
            nodeId: 'work',
            rerunCause: 'initial',
            weight: 1,
            agent: AGENTS.build,
            fails: failed ? { code: 'loop-step-failed' } : null,
            containerRunId: runId,
          }).emit(
            from + round * slot + 500,
            Math.min(to, from + (round + 1) * slot) - 500,
            innerEnd,
          )
        }
      },
    }
  }

  /**
   * The loop of the step before goes on after it had finished: the node in it that was given a question runs again, and
   * another run of the wrapper takes the body up to `rounds`. It draws nothing from the generator: the rest of the world
   * stays.
   */
  goesOnStep(unit: UnitContext, rounds: number): Step {
    return {
      weight: 1,
      openAs: null,
      emit: (start, finish) => {
        const at = this.wrappers.length - 1
        const before = this.wrappers[at]!
        const from = this.clampOpen(start)
        const to = this.clampClose(finish, from)
        const slot = Math.floor((to - from) / (rounds - before.rounds + 1))
        const work = (rerunCause: string, index: number, containerRunId: string) =>
          this.run(unit, {
            nodeId: 'work',
            rerunCause,
            from: from + index * slot,
            to: from + (index + 1) * slot,
            status: 'done',
            containerRunId,
          })
        // It is started with the question, before the wrapper takes the body over.
        work('cross-clarify-answer', 0, before.runId)
        const seq = this.seq(unit.taskId)
        const runId = `${unit.taskId}:loop${pad(seq, 2)}`
        this.wrappers[at] = { ...before, wentOnLater: true, rounds }
        this.wrappers.push({
          ...before,
          runId,
          rerunCause: 'wrapper-goes-on',
          seq,
          startedAt: from,
          finishedAt: to,
          rounds,
        })
        for (let index = 1; index <= rounds - before.rounds; index++) work('initial', index, runId)
      },
    }
  }

  /** A fan-out invocation with one run per shard. */
  fanStep(unit: UnitContext, input: { readonly shards: number; readonly failing: number }): Step {
    return {
      weight: 2,
      openAs: 'running',
      emit: (start, finish, end) => {
        const seq = this.seq(unit.taskId)
        const runId = `${unit.taskId}:fan${pad(seq, 2)}`
        const open = end === 'open'
        const from = this.clampOpen(start)
        const to = this.clampClose(finish, from)
        this.wrappers.push({
          taskId: unit.taskId,
          runId,
          nodeId: 'fan',
          rerunCause: 'wrapper-init',
          containerRunId: null,
          iteration: 0,
          seq,
          status: open
            ? 'running'
            : end === 'interrupted'
              ? 'interrupted'
              : input.failing > 0
                ? 'failed'
                : 'done',
          startedAt: from,
          finishedAt: open ? null : to,
          wentOnLater: false,
          rounds: 1,
          shards: input.shards,
        })
        for (let shard = 0; shard < input.shards; shard++) {
          const last = shard === input.shards - 1
          this.runStep(unit, {
            nodeId: 'shard',
            rerunCause: 'fanout-shard',
            weight: 1,
            agent: this.rng.chance(0.7) ? AGENTS.build : AGENTS.scratch,
            fails: end === 'closed' && shard < input.failing ? { code: 'shard-error' } : null,
            containerRunId: runId,
            shardKey: `s${shard + 1}`,
          }).emit(from + 500, to - 500, last ? end : 'closed')
        }
      },
    }
  }

  /**
   * Lay a unit's steps out over [start, start + span] by weight, each at least two seconds; the
   * last one ends as `end` (an open one at now). The course fits the span within a few seconds;
   * an ended unit's span leaves two minutes before now (`planUnit`).
   */
  layout(steps: readonly Step[], start: number, span: number, end: StepEnd): number {
    if (steps.length === 0) return start
    const total = steps.reduce((sum, step) => sum + step.weight, 0)
    const gap = Math.max(500, Math.floor((span * 0.08) / (steps.length + 1)))
    const room = Math.max(steps.length * 2_000, span - gap * (steps.length + 1))
    let cursor = start + gap
    steps.forEach((step, index) => {
      const last = index === steps.length - 1
      const duration = Math.max(2_000, Math.floor((room * step.weight) / total))
      const from = last && end === 'open' ? Math.min(cursor, this.now - 10_000) : cursor
      const to = last && end === 'open' ? this.now : cursor + duration
      step.emit(from, to, last ? end : 'closed')
      cursor = to + gap
    })
    return Math.min(cursor, this.now - 30_000)
  }

  /** Alerts of a task: open on a unit that has not ended, resolved (or left open) on others. */
  alertsOf(taskId: string, start: number, end: number | null): void {
    const { rng } = this
    const rules = ['stuck', 'slow', 'quota'] as const
    const severity = () => rng.pick(['warning', 'critical'] as const)
    if (end === null) {
      if (!rng.chance(0.3)) return
      this.alerts.push({
        id: `alert-${pad(++this.alertCount, 4)}`,
        taskId,
        rule: rng.pick(rules),
        severity: severity(),
        detectedAt: start + Math.floor((this.now - start) * rng.next() * 0.8),
        resolvedAt: null,
      })
      return
    }
    if (rng.chance(0.14)) {
      const detectedAt = start + Math.floor((end - start) * rng.next() * 0.5)
      this.alerts.push({
        id: `alert-${pad(++this.alertCount, 4)}`,
        taskId,
        rule: rng.pick(rules),
        severity: severity(),
        detectedAt,
        resolvedAt: rng.chance(0.85)
          ? Math.min(this.now - 1_000, detectedAt + rng.int(MIN, Math.max(MIN, end - detectedAt)))
          : null,
      })
    }
  }

  /** Calls beside a unit's graph: memory distillation, a change narrative, an unattributed call. */
  besideTheGraph(unit: UnitContext, end: number): void {
    if (!unit.recording) return
    const { rng } = this
    const at = () => unit.start + Math.floor((end - unit.start) * (0.1 + rng.next() * 0.8))
    const ended = (startedAt: number) => Math.min(end, startedAt + rng.int(1_000, 30_000))
    if (rng.chance(0.2)) {
      const startedAt = at()
      this.call({
        taskId: unit.taskId,
        unit,
        nodeRunId: null,
        purpose: 'system',
        systemKind: 'memory-distill',
        agent: AGENTS.memory,
        startedAt,
        endedAt: ended(startedAt),
      })
    }
    if (rng.chance(0.1)) {
      const startedAt = at()
      this.call({
        taskId: unit.taskId,
        unit,
        nodeRunId: null,
        purpose: 'system',
        systemKind: 'change-narrative',
        agent: AGENTS.critic,
        startedAt,
        endedAt: ended(startedAt),
      })
    }
    if (rng.chance(0.05)) {
      const startedAt = at()
      this.call({
        taskId: unit.taskId,
        unit,
        nodeRunId: null,
        purpose: 'task',
        systemKind: null,
        agent: AGENTS.scratch,
        startedAt,
        endedAt: ended(startedAt),
      })
    }
  }

  /** The operations a person did on the task itself. */
  taskOperations(taskId: string, status: TaskStatus, start: number, end: number | null): void {
    const { rng } = this
    const at = (end ?? this.now) - rng.int(1_000, 60_000)
    const add = (action: ProcessOperation['action']) =>
      this.operations.push({
        action,
        subjectKind: 'task',
        subjectId: taskId,
        actorUserId: rng.pick(USERS),
        firstAt: Math.max(start, at),
        lastAt: Math.max(start, at) + 1_000,
      })
    if (status === 'canceled' && rng.chance(0.6)) add('task.cancel')
    if (rng.chance(0.05)) add('task.resume')
    if (rng.chance(0.03)) add('task.repair')
    if (rng.chance(0.02)) add('task.sync-workflow')
  }

  addTask(task: FakeTask, unit: WorldUnit): void {
    this.tasks.push(task)
    this.units.push(unit)
  }
}

// --- the unit kinds -------------------------------------------------------------------------------

interface UnitPlan {
  readonly taskId: string
  readonly start: number
  /** The planned length of the course of an ended (or interrupted) unit. */
  readonly span: number
  readonly ending:
    | { readonly kind: 'ended'; readonly status: 'done' | 'failed' | 'canceled' }
    | { readonly kind: 'open' }
    | { readonly kind: 'pending' }
    | { readonly kind: 'interrupted' }
  readonly owner: string | null
  readonly collaborators: readonly string[]
  readonly origin: ProcessOrigin
}

const ORIGINS: readonly (readonly [ProcessOrigin, number])[] = [
  ['manual', 50],
  ['scheduled', 15],
  ['event', 10],
  ['webhook', 15],
  ['api', 10],
]

function planUnit(b: WorldBuilder, taskId: string, start: number): UnitPlan {
  const { rng, now } = b
  const age = now - start
  const owner = rng.weighted<string | null>([
    ['alice', 40],
    ['bob', 30],
    ['carol', 20],
    [null, 10],
  ])
  const collaborators = rng.chance(0.2) ? [rng.pick(USERS.filter((user) => user !== owner))] : []
  const origin = rng.weighted(ORIGINS)
  const active = age < 20 * MIN || (age < 3 * HOUR ? rng.chance(0.3) : rng.chance(0.04))
  if (active) {
    return {
      taskId,
      start,
      span: age,
      ending: rng.chance(0.12) ? { kind: 'pending' } : { kind: 'open' },
      owner,
      collaborators,
      origin,
    }
  }
  const span = Math.min(rng.int(15 * MIN, 8 * HOUR), age - 2 * MIN)
  if (rng.chance(0.06))
    return { taskId, start, span, ending: { kind: 'interrupted' }, owner, collaborators, origin }
  const status = rng.weighted<'done' | 'failed' | 'canceled'>([
    ['done', 78],
    ['failed', 12],
    ['canceled', 10],
  ])
  return { taskId, start, span, ending: { kind: 'ended', status }, owner, collaborators, origin }
}

/** The start of a unit, denser toward now; a few share their start with the one before. */
function startOf(b: WorldBuilder, previous: number | null): number {
  const { rng, now } = b
  if (previous !== null && rng.chance(0.05)) return previous
  const band = rng.weighted<readonly [number, number]>([
    [[5 * MIN, 30 * HOUR], 35],
    [[30 * HOUR, 7 * DAY], 30],
    [[7 * DAY, 35 * DAY], 20],
    [[35 * DAY, 200 * DAY], 15],
  ])
  return now - rng.int(band[0], band[1])
}

/**
 * Lay the steps out and write the task row: the unit stops where its plan says (an open unit in
 * a step that can be its end, an interrupted one in a run), and its status follows.
 */
function finishUnit(
  b: WorldBuilder,
  plan: UnitPlan,
  context: UnitContext,
  steps: Step[],
  task: {
    readonly kind: 'workflow' | 'agent'
    readonly subjectId: string | null
    readonly subjectName: string | null
    readonly subjectRevision: number | null
    readonly capability: string
    readonly name: string
    readonly origin?: ProcessOrigin
  },
): { readonly status: TaskStatus; readonly end: number | null } {
  const { rng, now } = b
  let status: TaskStatus
  let kept = steps
  let end: number | null
  let finishedAt: number | null
  if (plan.ending.kind === 'pending') {
    kept = []
    status = 'pending'
    end = null
    finishedAt = null
  } else if (plan.ending.kind === 'open' || plan.ending.kind === 'interrupted') {
    const candidates = steps.flatMap((step, index) =>
      step.openAs !== null && (plan.ending.kind === 'open' || step.openAs === 'running')
        ? [index]
        : [],
    )
    const at = candidates.length === 0 ? -1 : rng.pick(candidates)
    if (at < 0) {
      kept = []
      status = 'pending'
      end = null
      finishedAt = null
    } else {
      kept = steps.slice(0, at + 1)
      const openAs = steps[at]!.openAs!
      if (plan.ending.kind === 'interrupted') {
        status = 'interrupted'
        end = null
        finishedAt = b.layout(kept, plan.start, plan.span, 'interrupted')
      } else {
        status =
          openAs === 'review'
            ? 'awaiting_review'
            : openAs === 'clarify'
              ? 'awaiting_human'
              : 'running'
        end = null
        finishedAt = null
        b.layout(kept, plan.start, now - plan.start, 'open')
      }
    }
  } else {
    status = plan.ending.status
    const last = b.layout(kept, plan.start, plan.span, 'closed')
    finishedAt = Math.min(now - 30_000, Math.max(last, plan.start + MIN))
    end = finishedAt
  }
  const lead = (finishedAt ?? now) - plan.start
  const autoMs =
    status === 'pending'
      ? null
      : rng.chance(0.1)
        ? null
        : Math.floor(lead * (0.2 + rng.next() * 0.7))
  b.addTask(
    {
      kind: task.kind,
      row: taskUnit({
        taskId: plan.taskId,
        name: task.name,
        subjectKind: task.kind,
        subjectId: task.subjectId,
        subjectName: task.subjectName,
        subjectRevision: task.subjectRevision,
        status,
        errorSummary:
          status === 'canceled' && rng.chance(0.5)
            ? rng.pick(['task-time-limit-exceeded', 'task-token-limit-exceeded'])
            : null,
        origin: task.origin ?? plan.origin,
        ownerUserId: plan.owner,
        startedAt: plan.start,
        finishedAt,
        autoMs,
      }),
      ...(plan.collaborators.length === 0 ? {} : { collaborators: plan.collaborators }),
    },
    {
      taskId: plan.taskId,
      kind: task.kind,
      capability: task.capability,
      status,
      startedAt: plan.start,
      ownerUserId: plan.owner,
      collaborators: plan.collaborators,
    },
  )
  if (status !== 'pending') b.besideTheGraph(context, end ?? finishedAt ?? now - MIN)
  b.alertsOf(plan.taskId, plan.start, end)
  b.taskOperations(plan.taskId, status, plan.start, finishedAt)
  return { status, end }
}

function contextOf(b: WorldBuilder, plan: UnitPlan): UnitContext {
  return {
    taskId: plan.taskId,
    start: plan.start,
    recording: plan.start >= b.usageFrom,
    renamed: plan.start >= b.now - RENAMED_AFTER_MS,
    owner: plan.owner,
  }
}

const reviewFlowRevisionOf = (b: WorldBuilder, start: number): 1 | 2 | 3 => {
  const age = b.now - start
  if (age > 35 * DAY) return 1
  if (age > 8 * DAY) return b.rng.chance(0.2) ? 1 : 2
  return b.rng.chance(0.25) ? 2 : 3
}

const unitName = (b: WorldBuilder, index: number) =>
  b.rng.weighted<string>([
    [`Review MR !${index}`, 55],
    [`评审 MR-${index}`, 25],
    [`HOTFIX MR-${index}`, 20],
  ])

/** A task of the review flow, with a child of the child flow when its call node ran. */
function reviewFlowUnit(b: WorldBuilder, index: number, start: number): void {
  const { rng } = b
  const plan = planUnit(b, `wr-${pad(index)}`, start)
  const unit = contextOf(b, plan)
  const revision = reviewFlowRevisionOf(b, start)
  const steps: Step[] = []
  if (rng.chance(0.6))
    steps.push(
      b.runStep(unit, { nodeId: '__repo_prep__', rerunCause: 'initial', weight: 0.3, agent: null }),
    )
  const designFails = rng.chance(0.15)
  steps.push(
    b.runStep(unit, {
      nodeId: 'design',
      rerunCause: rng.chance(0.05) ? null : 'initial',
      weight: 1,
      agent: AGENTS.design,
      fails: designFails ? { code: rng.pick(['model-error', 'timeout']) } : null,
    }),
  )
  if (designFails)
    steps.push(
      b.runStep(unit, {
        nodeId: 'design',
        rerunCause: 'process-retry',
        weight: 1,
        agent: AGENTS.design,
      }),
    )
  if (rng.chance(0.08)) {
    steps.push(b.placeholderStep(unit, 'design'))
    steps.push(
      b.runStep(unit, {
        nodeId: 'design',
        rerunCause: 'revival',
        weight: 0.8,
        agent: AGENTS.design,
      }),
    )
  }
  if (rng.chance(0.03))
    steps.push(
      b.runStep(unit, {
        nodeId: 'design',
        rerunCause: 'stale-redispatch',
        weight: 0.5,
        agent: AGENTS.design,
      }),
    )
  if (revision === 1 && rng.chance(0.7))
    steps.push(
      b.runStep(unit, {
        nodeId: 'legacy',
        rerunCause: 'initial',
        weight: 0.6,
        agent: AGENTS.scratch,
      }),
    )
  const rounds = rng.weighted<number>([
    [1, 60],
    [2, 30],
    [3, 10],
  ])
  for (let ordinal = 1; ordinal <= rounds; ordinal++) {
    const last = ordinal === rounds
    const outcome = last
      ? rng.chance(0.85)
        ? 'approved'
        : 'rejected'
      : rng.chance(0.75)
        ? 'iterated'
        : 'rejected'
    steps.push(
      b.reviewStep(unit, {
        stageNodeId: 'review',
        relatedNodeId: 'design',
        ordinal,
        outcome,
        withVoid: ordinal === 1 && rng.chance(0.1),
        weight: rng.pick([0.5, 1, 2, 4]),
      }),
    )
    if (!last)
      steps.push(
        b.runStep(unit, {
          nodeId: 'design',
          rerunCause: outcome === 'iterated' ? 'review-iterate' : 'review-reject',
          weight: 0.8,
          agent: AGENTS.design,
        }),
      )
  }
  if (revision >= 2 && rng.chance(0.7)) {
    const cap = revision === 2 ? 2 : 3
    const loopRounds = rng.int(1, cap)
    const loopStatus = rng.chance(0.08)
      ? 'failed'
      : loopRounds === cap && rng.chance(0.3)
        ? 'exhausted'
        : 'done'
    steps.push(
      b.loopStep(unit, {
        rerunCause: 'wrapper-init',
        rounds: loopRounds,
        status: loopStatus,
        weight: 2,
      }),
    )
    if (index % 3 === 0 && loopStatus === 'done' && loopRounds < cap)
      steps.push(b.goesOnStep(unit, cap))
    if (rng.chance(0.1))
      steps.push(
        b.loopStep(unit, { rerunCause: 'review-iterate', rounds: 1, status: 'done', weight: 1 }),
      )
  }
  if (rng.chance(0.4)) {
    const mindmap = rng.chance(0.5)
    const clarifyRounds = rng.int(1, 2)
    for (let ordinal = 1; ordinal <= clarifyRounds; ordinal++) {
      steps.push(
        b.clarifyStep(unit, {
          stageNodeId: 'ask',
          relatedNodeId: 'design',
          ordinal,
          mindmap,
          weight: rng.pick([0.5, 1, 3]),
        }),
      )
      steps.push(
        b.runStep(unit, {
          nodeId: 'design',
          rerunCause: 'clarify-answer',
          weight: 0.6,
          agent: AGENTS.design,
        }),
      )
    }
  }
  if (revision === 3 && rng.chance(0.6)) steps.push(callStep(b, unit, plan, index))
  if (rng.chance(0.3))
    steps.push(
      b.runStep(unit, {
        nodeId: '__commit_push__:1',
        rerunCause: 'commit-push-session',
        weight: 0.4,
        agent: AGENTS.git,
        calls: 1,
        systemKind: 'commit-push',
      }),
    )
  if (rng.chance(0.08))
    steps.push(
      b.runStep(unit, {
        nodeId: '__merge_resolve__',
        rerunCause: 'merge-resolve',
        weight: 0.4,
        agent: AGENTS.git,
        calls: 1,
        systemKind: 'merge-resolve',
      }),
    )
  b.definitions.set(plan.taskId, reviewFlowDefinition(revision))
  finishUnit(b, plan, unit, steps, {
    kind: 'workflow',
    subjectId: 'wf-review',
    subjectName: null,
    subjectRevision: revision,
    capability: 'wf-review',
    name: unitName(b, index),
  })
}

/** The call node: a run of its own and a child task of the child flow inside it. */
function callStep(b: WorldBuilder, parent: UnitContext, parentPlan: UnitPlan, index: number): Step {
  return {
    weight: 3,
    openAs: 'running',
    emit: (from, to, end) => {
      const callRunId = b.run(parent, {
        nodeId: 'call',
        rerunCause: 'initial',
        from,
        to: end === 'open' ? null : to,
        status: end === 'open' ? 'running' : end === 'interrupted' ? 'interrupted' : 'done',
      })
      const childId = `wc-${pad(index)}`
      const childStart = from + Math.max(1_000, Math.floor((to - from) * 0.05))
      const plan: UnitPlan = {
        taskId: childId,
        start: childStart,
        span: Math.max(30_000, Math.floor((to - childStart) * 0.9)),
        ending:
          end === 'open'
            ? { kind: 'open' }
            : end === 'interrupted'
              ? { kind: 'interrupted' }
              : { kind: 'ended', status: b.rng.chance(0.9) ? 'done' : 'failed' },
        owner: parentPlan.owner,
        collaborators: parentPlan.collaborators,
        origin: 'subtask',
      }
      const child = contextOf(b, plan)
      const steps: Step[] = [
        b.runStep(child, {
          nodeId: 'build',
          rerunCause: 'initial',
          weight: 1,
          agent: AGENTS.build,
        }),
      ]
      const rounds = b.rng.int(1, 2)
      for (let ordinal = 1; ordinal <= rounds; ordinal++) {
        const last = ordinal === rounds
        steps.push(
          b.reviewStep(child, {
            stageNodeId: 'check',
            relatedNodeId: 'build',
            ordinal,
            outcome: last ? 'approved' : 'iterated',
            withVoid: false,
            weight: 1,
          }),
        )
        if (!last)
          steps.push(
            b.runStep(child, {
              nodeId: 'build',
              rerunCause: 'review-iterate',
              weight: 1,
              agent: AGENTS.build,
            }),
          )
      }
      b.definitions.set(childId, CHILD_FLOW)
      b.descendants.push({
        unitTaskId: parent.taskId,
        taskId: childId,
        callNodeId: 'call',
        callNodeRunId: callRunId,
      })
      finishUnit(b, plan, child, steps, {
        kind: 'workflow',
        subjectId: 'wf-child',
        subjectName: null,
        subjectRevision: 1,
        capability: 'wf-child',
        name: `Child build ${index}`,
        origin: 'subtask',
      })
    },
  }
}

function fanFlowUnit(b: WorldBuilder, index: number, start: number): void {
  const { rng } = b
  const plan = planUnit(b, `wf-${pad(index)}`, start)
  const unit = contextOf(b, plan)
  const failing =
    plan.ending.kind === 'ended' && plan.ending.status === 'failed' ? rng.int(1, 2) : 0
  const steps: Step[] = [
    b.runStep(unit, { nodeId: 'prep', rerunCause: 'initial', weight: 1, agent: AGENTS.design }),
    b.fanStep(unit, { shards: rng.int(2, 4), failing }),
  ]
  if (failing === 0)
    steps.push(
      b.runStep(unit, { nodeId: 'merge', rerunCause: 'initial', weight: 1, agent: AGENTS.design }),
    )
  if (rng.chance(0.25))
    steps.push(
      b.runStep(unit, {
        nodeId: '__commit_push__:1',
        rerunCause: 'commit-push-session',
        weight: 0.4,
        agent: AGENTS.git,
        calls: 1,
        systemKind: 'commit-push',
      }),
    )
  b.definitions.set(plan.taskId, FAN_FLOW)
  finishUnit(b, plan, unit, steps, {
    kind: 'workflow',
    subjectId: 'wf-fan',
    subjectName: null,
    subjectRevision: 1,
    capability: 'wf-fan',
    name: `Fan job ${index}`,
  })
}

/** A task of a workflow that was deleted since (`wf-gone`), or of no workflow at all (`-`). */
function plainUnit(b: WorldBuilder, index: number, start: number, sourced: boolean): void {
  const { rng } = b
  const plan = planUnit(b, `${sourced ? 'wg' : 'ws'}-${pad(index)}`, start)
  const unit = contextOf(b, plan)
  const fails = plan.ending.kind === 'ended' && plan.ending.status === 'failed'
  const steps: Step[] = [
    b.runStep(unit, {
      nodeId: 'step',
      rerunCause: 'initial',
      weight: 1,
      agent: AGENTS.scratch,
      fails: fails ? { code: 'step-error' } : null,
    }),
  ]
  if (fails && rng.chance(0.5))
    steps.push(
      b.runStep(unit, {
        nodeId: 'step',
        rerunCause: 'process-retry',
        weight: 1,
        agent: AGENTS.scratch,
      }),
    )
  // A task without a source carries no definition the projection could save by workflow.
  if (sourced) b.definitions.set(plan.taskId, GONE_FLOW)
  finishUnit(b, plan, unit, steps, {
    kind: 'workflow',
    subjectId: sourced ? 'wf-gone' : null,
    subjectName: null,
    subjectRevision: sourced ? 1 : null,
    capability: sourced ? 'wf-gone' : '-',
    name: sourced ? `Old flow run ${index}` : `Ad-hoc run ${index}`,
  })
}

/** A task that runs one agent directly; legacy ones have no agent id (`~Legacy bot`). */
function agentUnit(b: WorldBuilder, index: number, start: number, legacy: boolean): void {
  const { rng } = b
  const plan = planUnit(b, `${legacy ? 'al' : 'ah'}-${pad(index)}`, start)
  const unit = contextOf(b, plan)
  const agent = legacy ? AGENTS.legacyBot : AGENTS.helper
  const fails = rng.chance(0.12)
  const steps: Step[] = [
    b.runStep(unit, {
      nodeId: '__agent_main__',
      rerunCause: 'initial',
      weight: 1,
      agent,
      fails: fails ? { code: 'agent-error' } : null,
    }),
  ]
  if (fails)
    steps.push(
      b.runStep(unit, { nodeId: '__agent_main__', rerunCause: 'process-retry', weight: 1, agent }),
    )
  if (!legacy && rng.chance(0.3)) {
    steps.push(
      b.clarifyStep(unit, {
        stageNodeId: '__agent_clarify__',
        relatedNodeId: '__agent_main__',
        ordinal: 1,
        mindmap: false,
        weight: 1,
      }),
    )
    steps.push(
      b.runStep(unit, {
        nodeId: '__agent_main__',
        rerunCause: 'clarify-answer',
        weight: 0.6,
        agent,
      }),
    )
  }
  if (rng.chance(0.2))
    steps.push(
      b.runStep(unit, {
        nodeId: '__commit_push__:1',
        rerunCause: 'commit-push-session',
        weight: 0.4,
        agent: AGENTS.git,
        calls: 1,
        systemKind: 'commit-push',
      }),
    )
  finishUnit(b, plan, unit, steps, {
    kind: 'agent',
    subjectId: legacy ? null : 'ag-helper',
    subjectName: legacy ? 'Legacy bot' : 'Helper',
    subjectRevision: null,
    capability: legacy ? '~Legacy bot' : 'ag-helper',
    name: legacy ? `Legacy ask ${index}` : `Helper ask ${index}`,
  })
}

/** Calls of no task: platform work of every kind, owned by an account or by none. */
function platformCalls(b: WorldBuilder, count: number): void {
  const { rng, now } = b
  // The oldest recorded call of the installation: units that started before it have no record.
  b.call({
    taskId: null,
    unit: null,
    nodeRunId: null,
    purpose: 'system',
    systemKind: 'memory-distill',
    agent: AGENTS.memory,
    startedAt: b.usageFrom,
    endedAt: b.usageFrom + 5_000,
    ownerUserId: 'alice',
  })
  let previous: number | null = null
  for (let index = 0; index < count; index++) {
    const kind = rng.weighted<string | null>([
      ['memory-distill', 40],
      ['intent', 40],
      [null, 20],
    ])
    // Two calls now and then start at the same moment.
    const startedAt: number =
      previous !== null && rng.chance(0.05)
        ? previous
        : now - rng.int(MIN, rng.chance(0.6) ? 8 * DAY : 140 * DAY)
    previous = startedAt
    const running = now - startedAt < 10 * MIN && rng.chance(0.5)
    b.call({
      taskId: null,
      unit: null,
      nodeRunId: null,
      purpose: 'system',
      systemKind: kind,
      agent: kind === 'intent' ? AGENTS.intent : AGENTS.memory,
      startedAt,
      endedAt: running ? null : startedAt + rng.int(1_000, 40_000),
      status: rng.chance(0.06) ? 'failed' : 'done',
      ownerUserId: rng.weighted<string | null>([
        ['alice', 40],
        ['bob', 30],
        [null, 30],
      ]),
    })
  }
}

/**
 * Calls of tasks that are no unit: two tasks whose rows are gone (deleted: the projection keeps a
 * tombstone) and a task of a retired kind (a non-unit row), owned by alice.
 */
function detachedCalls(b: WorldBuilder): void {
  const { rng, now } = b
  const fake: UnitContext = { taskId: '', start: 0, recording: true, renamed: false, owner: null }
  for (const [taskId, count] of [
    ['gone-1', 3],
    ['gone-2', 2],
    ['code-1', 2],
  ] as const) {
    for (let index = 0; index < count; index++) {
      const startedAt = now - rng.int(HOUR, 6 * DAY)
      b.call({
        taskId,
        unit: { ...fake, taskId },
        nodeRunId: null,
        purpose: 'task',
        systemKind: null,
        agent: AGENTS.critic,
        startedAt,
        endedAt: startedAt + rng.int(1_000, 30_000),
      })
    }
    b.extraTaskIds.push(taskId)
  }
  b.hostTasks.push({
    roundId: 'no-round',
    taskId: 'code-1',
    subjectKind: 'code-review',
    caseId: null,
    name: 'Retired code review',
    ownerUserId: 'alice',
    startedAt: now - 7 * DAY,
    status: 'done',
    finishedAt: now - 6 * DAY,
  })
  // An alert on a task that is no unit is in no list.
  b.alerts.push({
    id: 'alert-9999',
    taskId: 'code-1',
    rule: 'stuck',
    severity: 'warning',
    detectedAt: now - 5 * DAY,
    resolvedAt: null,
  })
}

export interface OracleWorldOptions {
  readonly seed: number
  readonly now: number
  /** Units of the review flow; the other kinds scale with it. */
  readonly reviewUnits?: number
}

/** The world of the oracle tests: about 2.3 units per review-flow unit, all kinds mixed. */
export function buildOracleWorld(options: OracleWorldOptions): OracleWorld {
  const rng = seededRandom(options.seed)
  const usageFrom = options.now - 150 * DAY
  const b = new WorldBuilder(rng, options.now, usageFrom)
  const reviewUnits = options.reviewUnits ?? 90
  const plan: { kind: 'review' | 'fan' | 'gone' | 'plain' | 'agent' | 'legacy'; count: number }[] =
    [
      { kind: 'review', count: reviewUnits },
      { kind: 'fan', count: Math.round(reviewUnits / 3) },
      { kind: 'gone', count: Math.round(reviewUnits / 9) },
      { kind: 'plain', count: Math.round(reviewUnits / 15) },
      { kind: 'agent', count: Math.round(reviewUnits / 3.6) },
      { kind: 'legacy', count: Math.round(reviewUnits / 11) },
    ]
  let previous: number | null = null
  for (const { kind, count } of plan) {
    for (let index = 1; index <= count; index++) {
      const start = startOf(b, previous)
      previous = start
      switch (kind) {
        case 'review':
          reviewFlowUnit(b, index, start)
          break
        case 'fan':
          fanFlowUnit(b, index, start)
          break
        case 'gone':
          plainUnit(b, index, start, true)
          break
        case 'plain':
          plainUnit(b, index, start, false)
          break
        case 'agent':
          agentUnit(b, index, start, false)
          break
        case 'legacy':
          agentUnit(b, index, start, true)
          break
      }
    }
  }
  platformCalls(b, 45)
  detachedCalls(b)
  return worldOf(b)
}

function worldOf(b: WorldBuilder): OracleWorld {
  return {
    now: b.now,
    facts: {
      tasks: b.tasks,
      descendants: b.descendants,
      nodeRuns: b.nodeRuns,
      wrappers: b.wrappers,
      definitions: b.definitions,
      hostTasks: b.hostTasks,
      gateRounds: b.gateRounds,
      operations: b.operations,
      identities: [...IDENTITIES],
      workflowNames: new Map(WORKFLOW_NAMES),
      alerts: b.alerts,
    },
    calls: b.calls,
    units: b.units,
    projectTaskIds: [...b.tasks.map((task) => task.row.taskId), ...b.extraTaskIds],
  }
}

/**
 * RFC-633 §14 item 8 — a world past every limit the old engine had: more capabilities than the
 * 200 rows a breakdown kept, more open rounds and alerts than the 50 "right now" listed, more
 * resolved alerts than the 50 a summary listed, calls and units over many pages.
 */
export function buildWideWorld(options: {
  readonly seed: number
  readonly now: number
  readonly capabilities: number
}): OracleWorld {
  const rng = seededRandom(options.seed)
  const b = new WorldBuilder(rng, options.now, options.now - 300 * DAY)
  const names = new Map<string, string>()
  const now = options.now
  for (let index = 1; index <= options.capabilities; index++) {
    const workflowId = `cap-${pad(index)}`
    names.set(workflowId, `Capability ${pad(index)}`)
    const taskId = `wide-${pad(index)}`
    const start = now - rng.int(HOUR, 6 * DAY)
    // Every fourth one waits on a review, every seventh is interrupted, every ninth runs.
    const waiting = index % 4 === 0
    const interrupted = !waiting && index % 7 === 0
    const running = !waiting && !interrupted && index % 9 === 0
    const unit: UnitContext = {
      taskId,
      start,
      recording: true,
      renamed: true,
      owner: rng.pick(USERS),
    }
    const steps: Step[] = [
      b.runStep(unit, {
        nodeId: 'step',
        rerunCause: 'initial',
        weight: 1,
        agent: AGENTS.design,
        calls: 2,
      }),
    ]
    if (waiting)
      steps.push(
        b.reviewStep(unit, {
          stageNodeId: 'review',
          relatedNodeId: 'step',
          ordinal: 1,
          outcome: 'approved',
          withVoid: false,
          weight: 1,
        }),
      )
    let status: TaskStatus
    let finishedAt: number | null
    if (waiting || running) {
      b.layout(steps, start, now - start, 'open')
      status = waiting ? 'awaiting_review' : 'running'
      finishedAt = null
    } else if (interrupted) {
      finishedAt = b.layout(steps, start, Math.floor((now - start) / 2), 'interrupted')
      status = 'interrupted'
    } else {
      finishedAt = Math.min(
        now - MIN,
        b.layout(steps, start, Math.floor((now - start) / 3), 'closed'),
      )
      status = 'done'
    }
    b.definitions.set(
      taskId,
      workflowDefinition([
        node({ id: 'step', kind: 'agent-single', title: 'Step' }),
        node({ id: 'review', kind: 'review', title: 'Review' }),
      ]),
    )
    b.addTask(
      {
        kind: 'workflow',
        row: taskUnit({
          taskId,
          name: `Wide run ${pad(index)}`,
          subjectKind: 'workflow',
          subjectId: workflowId,
          subjectRevision: 1,
          status,
          ownerUserId: unit.owner,
          startedAt: start,
          finishedAt,
          autoMs: finishedAt === null ? null : Math.floor((finishedAt - start) / 2),
        }),
      },
      {
        taskId,
        kind: 'workflow',
        capability: workflowId,
        status,
        startedAt: start,
        ownerUserId: unit.owner,
        collaborators: [],
      },
    )
    // Every unit has an alert: open on every other one, resolved on the rest.
    const detectedAt = start + Math.floor((Math.min(now, finishedAt ?? now) - start) / 4)
    b.alerts.push({
      id: `alert-${pad(index, 4)}`,
      taskId,
      rule: rng.pick(['stuck', 'slow']),
      severity: 'warning',
      detectedAt,
      resolvedAt: index % 2 === 0 ? null : detectedAt + MIN,
    })
  }
  const world = worldOf(b)
  return { ...world, facts: { ...world.facts, workflowNames: names } }
}

// --- the database side ------------------------------------------------------------------------------

const modelTokens = (row: WorldModel) => row.input + row.output + row.cacheRead + row.cacheWrite

/** The rows the recorder leaves for one call (its totals are the sum of its model rows). */
export function callRowsOf(call: WorldCall) {
  const ended = call.endedAt !== null
  const sum = (pick: (row: WorldModel) => number) =>
    call.models.reduce((total, row) => total + pick(row), 0)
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
      purpose: call.purpose,
      taskId: call.taskId,
      nodeRunId: call.nodeRunId,
      systemKind: call.systemKind,
      systemLabel: null,
      ownerUserId: call.ownerUserId,
      agentId: call.agentId,
      agentName: call.agentName,
      runtimeId: call.runtimeId,
      runtimeName: call.runtimeName,
      protocol: call.protocol,
      status: call.status,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      usageState:
        call.models.length === 0
          ? ended
            ? ('none' as const)
            : ('pending' as const)
          : ended
            ? ('complete' as const)
            : ('partial' as const),
      inputTokens: sum((row) => row.input),
      cacheReadTokens: sum((row) => row.cacheRead),
      cacheWriteTokens: sum((row) => row.cacheWrite),
      outputTokens: sum((row) => row.output),
      reasoningTokens: 0,
      costNano: sum((row) => row.costNano ?? 0),
      costState,
      updatedAt: call.endedAt ?? call.startedAt,
    },
    models: call.models.map((row) => ({
      callId: call.id,
      model: row.model,
      inputTokens: row.input,
      cacheReadTokens: row.cacheRead,
      cacheWriteTokens: row.cacheWrite,
      outputTokens: row.output,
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

/** Write the calls to the call ledger, in batches. */
export async function writeCalls(db: PersistenceDb, calls: readonly WorldCall[]): Promise<void> {
  const rows = calls.map(callRowsOf)
  await databaseSessionFor(db).transaction(async (tx) => {
    const { observationCalls, observationCallModels } = tablesOf(tx)
    const callRows = rows.map((row) => row.call)
    const modelRows = rows.flatMap((row) => row.models)
    await insertInBatches(tx, observationCalls, callRows, (batch) =>
      tx.insert(observationCalls).values([...batch] as never),
    )
    await insertInBatches(tx, observationCallModels, modelRows, (batch) =>
      tx.insert(observationCallModels).values([...batch] as never),
    )
  })
}

/**
 * The world in the database: the calls in the call ledger, every other fact served by the
 * in-memory ports — both engines read the call ledger through the real call store.
 */
export async function installOracleWorld(
  db: PersistenceDb,
  world: OracleWorld,
  options?: { readonly immutable?: boolean },
): Promise<{ readonly sources: ProcessSources; readonly data: FakeProcessData }> {
  await writeCalls(db, world.calls)
  const fake = fakeProcessSources(world.facts, { immutable: options?.immutable ?? false })
  return { sources: { ...fake.sources, calls: createCallPersistence(db) }, data: fake.data }
}

/**
 * The assembler of each subject kind (`application/projection/*Assembly.ts`). The composition
 * binds workflow and agent tasks to `workflowAssembler`; it binds workgroups and cases to theirs
 * as those kinds are wired (`runObservation.ts`, RFC-633 work in progress) — the projection the
 * tests drive is the one the design describes.
 */
export const PROJECTION_ASSEMBLERS = {
  workflow: workflowAssembler,
  workgroup: workgroupAssembler,
  employee: employeeAssembler,
} as const

/**
 * Project every given task (and case) through the real projector and store, as the drain loop
 * does (claim the marked units, assemble, flatten, write what changed, move the versions), until
 * nothing is left to project; then record the history as complete
 * (`seedCompleteStatisticsCoverage`). Throws when an assembly failed or a unit is left marked.
 */
export async function projectAll(input: {
  readonly db: PersistenceDb
  readonly sources: ProcessSources
  readonly clock: () => number
  readonly taskIds: readonly string[]
  readonly caseIds?: readonly string[]
}): Promise<ProjectionStore> {
  const { db, sources, clock } = input
  const store = createProjectionStore(db)
  const errors: string[] = []
  const report = (ids: readonly string[], error: unknown) =>
    errors.push(`${ids.join(',')}: ${String(error)}`)
  const watched = (assembler: TaskKindAssembler): TaskKindAssembler => ({
    async assemble(facts, rows, snapshotAt) {
      try {
        return await assembler.assemble(facts, rows, snapshotAt)
      } catch (error) {
        report(
          rows.map((row) => row.taskId),
          error,
        )
        throw error
      }
    },
  })
  const watchedCases = (assembler: CaseKindAssembler): CaseKindAssembler => ({
    async assemble(facts, rows, snapshotAt) {
      try {
        return await assembler.assemble(facts, rows, snapshotAt)
      } catch (error) {
        report(
          rows.map((row) => row.caseId),
          error,
        )
        throw error
      }
    },
  })
  const projector = createProjector({
    sources,
    store,
    assemblers: {
      workflow: watched(PROJECTION_ASSEMBLERS.workflow),
      workgroup: watched(PROJECTION_ASSEMBLERS.workgroup),
      employee: watchedCases(PROJECTION_ASSEMBLERS.employee),
    },
    clock,
  })
  const marks: UnitMark[] = [
    ...input.taskIds.map((unitId) => ({
      unitId,
      unitKind: 'task' as const,
      reason: 'backfill' as const,
    })),
    ...(input.caseIds ?? []).map((unitId) => ({
      unitId,
      unitKind: 'case' as const,
      reason: 'backfill' as const,
    })),
  ]
  await store.mark(marks, clock())
  for (let round = 0; round < 50; round++) {
    const claimed = await store.claim({
      owner: 'statistics-oracle',
      now: clock(),
      leaseMs: 120_000,
      throttleMs: 0,
      live: 1_000,
      background: 1_000,
    })
    if (claimed.length === 0) break
    const result = await projector.project(claimed)
    if (result.marks.length > 0) await store.mark(result.marks as UnitMark[], clock())
    if (result.changedScopes.size > 0) await store.bumpVersions(result.changedScopes, clock())
  }
  const backlog = await store.backlog(clock())
  const waiting = [...backlog.byReason.values()].reduce((sum, units) => sum + units, 0)
  if (errors.length > 0 || backlog.failedUnits > 0 || waiting > 0)
    throw new Error(
      `projection did not settle: ${backlog.failedUnits} failed, ${waiting} still marked; ${errors.slice(0, 5).join(' | ')}`,
    )
  await seedCompleteStatisticsCoverage(db, clock())
  return store
}

export type ProjectedQueries = Pick<
  ObservationQueries,
  'summary' | 'scopes' | 'units' | 'calls' | 'live' | 'actual'
>

export interface OracleEngines {
  /** RFC-630's in-memory engine over the live facts: what the projection must equal (AC-2). */
  readonly oracle: ObservationQueries
  /** RFC-633's engine over the projection, composed as `runObservation.ts` composes it. */
  readonly projected: ProjectedQueries
  readonly store: ProjectionStore
  /** The coverage every projected answer must carry for a scope (complete history, its version). */
  expectedCoverage(position: ObservationPosition): Promise<ObservationCoverage>
  /** Tasks the projected actual spend asked to have projected (none, once everything is). */
  readonly unplaced: string[]
}

/**
 * RFC-704 T3b: Read-through memoization proxy for `env.oracle`'s `sources.calls` under
 * `immutableWorld: true`. `env.projected` continues reading `db` directly with zero caching.
 * Any write method defensively clears the cache before forwarding.
 */
export function memoizeReadOnlyCallStore(inner: CallStore): CallStore {
  const cache = new Map<string, Promise<unknown>>()
  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key)
    if (hit !== undefined) return hit as Promise<T>
    const pending = load().catch((error: unknown) => {
      cache.delete(key)
      throw error
    })
    cache.set(key, pending)
    return pending
  }
  return {
    insert: async (call, at) => {
      cache.clear()
      return inner.insert(call, at)
    },
    writeUsage: async (callId, write) => {
      cache.clear()
      return inner.writeUsage(callId, write)
    },
    end: async (callId, end, at) => {
      cache.clear()
      return inner.end(callId, end, at)
    },
    interruptRunning: async (bootAt, at) => {
      cache.clear()
      return inner.interruptRunning(bootAt, at)
    },
    pricingContext: (callId) =>
      cached(JSON.stringify(['pricingContext', callId]), () => inner.pricingContext(callId)),
    windowTaskIds: (from, to, limit) =>
      cached(JSON.stringify(['windowTaskIds', from, to, limit]), () =>
        inner.windowTaskIds(from, to, limit),
      ),
    aggregate: (filter, group, options) =>
      cached(JSON.stringify(['aggregate', filter, group, options]), () =>
        inner.aggregate(filter, group, options),
      ),
    aggregateModels: (filter, group, options) =>
      cached(JSON.stringify(['aggregateModels', filter, group, options]), () =>
        inner.aggregateModels(filter, group, options),
      ),
    runtimeModels: () => cached('["runtimeModels"]', () => inner.runtimeModels()),
    callSlices: (taskIds, options) =>
      cached(JSON.stringify(['callSlices', taskIds, options]), () =>
        inner.callSlices(taskIds, options),
      ),
    modelSlices: (taskIds, options) =>
      cached(JSON.stringify(['modelSlices', taskIds, options]), () =>
        inner.modelSlices(taskIds, options),
      ),
    callIndex: (taskIds) =>
      cached(JSON.stringify(['callIndex', taskIds]), () => inner.callIndex(taskIds)),
    callsOf: (filter, page) =>
      cached(JSON.stringify(['callsOf', filter, page]), () => inner.callsOf(filter, page)),
    systemCalls: (taskIds, systemKind, options) =>
      cached(JSON.stringify(['systemCalls', taskIds, systemKind, options]), () =>
        inner.systemCalls(taskIds, systemKind, options),
      ),
    usageSince: () => cached('["usageSince"]', () => inner.usageSince()),
  }
}

export function oracleEngines(input: {
  readonly db: PersistenceDb
  readonly sources: ProcessSources
  readonly store: ProjectionStore
  readonly clock: () => number
  /**
   * RFC-696 T4c (H7): strictly opt-in (default `false`) caching of `store.versions()` for
   * read-only oracle worlds where projection versions never mutate after `projectAll()`.
   * Mutable-world suites leave this `false` so every coverage check reads live versions.
   */
  readonly immutableWorld?: boolean
}): OracleEngines {
  const { db, sources, store, clock, immutableWorld = false } = input
  let cachedVersionsPromise: Promise<ReadonlyMap<string, number>> | undefined
  const cachedCoverageByNow = new Map<number, ReturnType<typeof coverageOf>>()
  const readVersions = (): Promise<ReadonlyMap<string, number>> => {
    if (!immutableWorld) return store.versions()
    cachedVersionsPromise ??= store.versions()
    return cachedVersionsPromise
  }
  const readCoverageState = (now: number): ReturnType<typeof coverageOf> => {
    if (!immutableWorld) return coverageOf(store, now)
    let pending = cachedCoverageByNow.get(now)
    if (pending === undefined) {
      pending = coverageOf(store, now)
      cachedCoverageByNow.set(now, pending)
    }
    return pending
  }
  const coverage = async (now: number, scopeKey: string): Promise<ObservationCoverage> => {
    const [state, versions] = await Promise.all([readCoverageState(now), readVersions()])
    return {
      coveredFrom: state.coveredFrom,
      complete: state.complete,
      backfill: state.backfill,
      lagMs: state.lagMs,
      failedUnits: state.failedUnits,
      unfinishedProjected: state.unfinishedProjected,
      version: versions.get(scopeKey) ?? 0,
    }
  }
  const loader = createScopeLoader(sources)
  const summary = createProjectedSummary({
    sources,
    loader,
    queries: createProjectionQueries(db, store),
    // The kinds `runObservation.ts` binds: workflow and agent units are read by `workflowStatistics`.
    kinds: {
      workflow: workflowStatistics,
      agent: workflowStatistics,
      workgroup: workflowStatistics,
      'digital-employee': workflowStatistics,
    },
    clock,
    coverage,
  })
  const unplaced: string[] = []
  const lists = createProjectedLists({
    sources,
    loader,
    queries: createProjectedListQueries(db),
    coverage,
    markForProjection: async (taskIds) => {
      unplaced.push(...taskIds)
    },
    clock,
  })
  const oracleSources: ProcessSources = immutableWorld
    ? { ...sources, calls: memoizeReadOnlyCallStore(sources.calls) }
    : sources
  return {
    oracle: createObservationQueries({
      sources: oracleSources,
      actual: createActualSpend({ sources: oracleSources, clock }),
      clock,
    }),
    projected: { summary, ...lists },
    store,
    unplaced,
    async expectedCoverage(position) {
      const versions = await readVersions()
      const now = clock()
      return {
        coveredFrom: now - RETENTION_MS,
        complete: true,
        backfill: { done: RETENTION_MS, total: RETENTION_MS },
        lagMs: null,
        failedUnits: 0,
        unfinishedProjected: true,
        version: versions.get(scopeKeyOf(position)) ?? 0,
      }
    },
  }
}

export interface OracleOfOptions {
  /** Strictly opt-in (default `false`): cache `store.versions()` across read-only queries. */
  readonly immutableWorld?: boolean
}

/** Install a world, project it and compose both engines over it. */
export async function oracleOf(
  db: PersistenceDb,
  world: OracleWorld,
  options?: OracleOfOptions,
): Promise<
  OracleEngines & {
    readonly data: FakeProcessData
    readonly world: OracleWorld
    readonly sources: ProcessSources
  }
> {
  const immutableWorld = options?.immutableWorld ?? false
  const clock = () => world.now
  const { sources, data } = await installOracleWorld(db, world, { immutable: immutableWorld })
  const store = await projectAll({ db, sources, clock, taskIds: world.projectTaskIds })
  return {
    ...oracleEngines({
      db,
      sources,
      store,
      clock,
      immutableWorld,
    }),
    data,
    world,
    sources,
  }
}

// --- comparing answers ------------------------------------------------------------------------------

const shown = (value: unknown): string => {
  const text = JSON.stringify(value)
  return text === undefined ? String(value) : text.length > 160 ? `${text.slice(0, 157)}...` : text
}

/**
 * Every place two answers differ, as `path: expected …, got …`. Keys whose value is `undefined` on
 * both sides (or absent) are equal. Whole numbers compare exactly; other numbers to a relative
 * 1e-12 (a mean of ratios summed in SQL may differ in the last bits of a double).
 */
export function differences(
  expected: unknown,
  actual: unknown,
  path = '$',
  out: string[] = [],
  limit = 25,
): string[] {
  if (out.length >= limit) return out
  if (typeof expected === 'number' && typeof actual === 'number') {
    if (Number.isNaN(expected) && Number.isNaN(actual)) return out
    if (Number.isInteger(expected) && Number.isInteger(actual)) {
      if (expected !== actual) out.push(`${path}: expected ${expected}, got ${actual}`)
    } else if (
      !(Math.abs(expected - actual) <= 1e-12 * Math.max(1, Math.abs(expected), Math.abs(actual)))
    )
      out.push(`${path}: expected ${expected}, got ${actual}`)
    return out
  }
  if (
    expected === null ||
    actual === null ||
    typeof expected !== 'object' ||
    typeof actual !== 'object'
  ) {
    if (!Object.is(expected, actual))
      out.push(`${path}: expected ${shown(expected)}, got ${shown(actual)}`)
    return out
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      out.push(`${path}: expected ${shown(expected)}, got ${shown(actual)}`)
      return out
    }
    if (expected.length !== actual.length)
      out.push(`${path}.length: expected ${expected.length}, got ${actual.length}`)
    const shared = Math.min(expected.length, actual.length)
    for (let index = 0; index < shared && out.length < limit; index++)
      differences(expected[index], actual[index], `${path}[${index}]`, out, limit)
    return out
  }
  const left = expected as Record<string, unknown>
  const right = actual as Record<string, unknown>
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
  for (const key of keys) {
    if (out.length >= limit) break
    if (left[key] === undefined && right[key] === undefined) continue
    differences(left[key], right[key], `${path}.${key}`, out, limit)
  }
  return out
}

/** How a promise settled, for comparing two engines that may both refuse a request. */
export type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false
      readonly error: {
        readonly name: string
        readonly code: unknown
        readonly details: unknown
        readonly message: string
      }
    }

export async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    const domain = error as { name?: string; code?: unknown; details?: unknown; message?: string }
    return {
      ok: false,
      error: {
        name: String(domain.name),
        code: domain.code,
        details: domain.details,
        message: String(domain.message),
      },
    }
  }
}

/**
 * The differences of two settled answers: both refused alike, or both answered — then `compare`
 * says how the answers differ.
 */
export function settledDifferences<T>(
  expected: Settled<T>,
  actual: Settled<T>,
  compare: (expected: NonNullable<T>, actual: NonNullable<T>) => string[],
): string[] {
  if (!expected.ok || !actual.ok) {
    if (!expected.ok && !actual.ok)
      return differences(
        { name: expected.error.name, code: expected.error.code, details: expected.error.details },
        { name: actual.error.name, code: actual.error.code, details: actual.error.details },
        '$error',
      )
    return [
      expected.ok
        ? `the projection refused what the oracle answered: ${actual.ok ? '' : actual.error.message}`
        : `the projection answered what the oracle refused: ${expected.error.message}`,
    ]
  }
  if (
    expected.value === null ||
    actual.value === null ||
    expected.value === undefined ||
    actual.value === undefined
  )
    return expected.value === actual.value
      ? []
      : [`$: expected ${shown(expected.value)}, got ${shown(actual.value)}`]
  return compare(expected.value as NonNullable<T>, actual.value as NonNullable<T>)
}

/** Without the keys an answer of the projection carries apart from the oracle's (compared alone). */
export function without<T extends object>(
  value: T,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  for (const key of keys) delete out[key]
  return out
}
