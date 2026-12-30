// RFC-217 / RFC-349 — opening a clarify round (self + cross). RFC-684 (RFC-294 S15 batch 5b): moved from HEAD 752ef5deb's
// `infrastructure/clarify/service.ts` with the same-round gate run lookup; the reads go through the clarify round read
// port (`application/ports/clarifyRounds.ts`, statements in `infrastructure/clarify/roundStore.ts`), the gate open
// preparation is this module's application entry, and the park goes through the human-gate park port.
//
//   - createClarifyRound(dependencies, args) — discriminated-union entry. kind='self' keeps
//     the RFC-023 semantics (same-round run reuse keyed by (node, shard,
//     iteration), caller-provided round index). kind='cross' keeps RFC-056 semantics
//     (iteration derived max+1 per (node, loopIter), always mints a fresh parked run).
import {
  ClarifyEnvelopeBodySchema,
  ClarifyQuestionSchema,
  cleanTextValues,
  validateClarifyMindmap,
  type ClarifyQuestion,
  type ClarifyTruncationWarning,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import { currentTaskExecutionContext } from '@/modules/task-execution/public/participants'
import type { NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'
import { sha256Hex } from '@/platform/contracts/hash'
import { ValidationError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { prepareClarifyGateOpen } from '../commandEntries'
import type {
  ClarifyRoundDto,
  ClarifyRoundOpenDependencies,
  ClarifyRoundReads,
} from '../ports/clarifyRounds'

const log = createLogger('clarify')

interface CreateRoundCommon {
  taskId: string
  /** Preserve the running task's context across runtime callbacks. */
  executionContext?: TaskExecutionContextRef
  /** Asking agent node id (self: source agent; cross: questioner). */
  askingNodeId: string
  /** node_runs.id of the asking agent's run. */
  askingNodeRunId: string
  /** Human-gate node id (self: clarify node; cross: cross-clarify node). */
  intermediaryNodeId: string
  /** Parsed questions from <workflow-clarify> (pre-validated at the runner). */
  questions: ClarifyQuestion[]
  /** Non-fatal parser warnings (option/question truncations). */
  truncationWarnings?: ClarifyTruncationWarning[]
  /**
   * RFC-354 — the asking run's frame; the park row is minted in the same
   * frame. Optional only so legacy fixtures that open rounds outside any
   * wrapper keep compiling; production callers always pass the frame.
   */
  containerRunId?: string | null
  /** Defaults to Date.now(). Override for deterministic tests. */
  now?: () => number
}

export interface CreateSelfRoundArgs extends CreateRoundCommon {
  kind: 'self'
  /** Shard key when the asking run is an agent-multi shard child; null otherwise. */
  askingShardKey: string | null
  /** Caller-provided round index (matches the asking run's generation at ask time). */
  iteration: number
  /**
   * RFC-354 — the asking run's round inside its frame (`node_runs.iteration`
   * of the park row; pairs with `containerRunId`). Optional for legacy
   * fixtures; defaults to 0.
   */
  frameIteration?: number
  /**
   * Parent node_run id passthrough for agent-multi shard cases so the minted
   * clarify run groups under the fan-out parent in the task detail view.
   */
  parentNodeRunId?: string | null
}

export interface CreateCrossRoundArgs extends CreateRoundCommon {
  kind: 'cross'
  /** Designer node id from the to_designer manual edge; null when unwired. */
  targetConsumerNodeId: string | null
  /** Wrapper-loop iteration index (0 outside loops). Round iteration is derived. */
  loopIter: number
}

export type CreateClarifyRoundArgs = CreateSelfRoundArgs | CreateCrossRoundArgs

export interface CreateClarifyRoundResult {
  round: ClarifyRoundDto
  /** node_runs.id of the human-gate node_run owning this round. */
  intermediaryNodeRunId: string
}

/**
 * Create a clarify_rounds row + the parked human-gate node_run that owns it.
 *
 * kind='self' (RFC-023): the gate run is keyed by (intermediaryNodeId,
 * askingShardKey, iteration) — a re-emit within the same round reuses the
 * prior parked run (park-human re-transition if needed); a new round mints
 * fresh.
 *
 * kind='cross' (RFC-056): iteration is derived (latest existing for the same
 * (intermediaryNodeId, loopIter) + 1); a fresh gate run is always minted at
 * awaiting_human.
 */
export async function createClarifyRound(
  dependencies: ClarifyRoundOpenDependencies,
  args: CreateClarifyRoundArgs,
): Promise<CreateClarifyRoundResult> {
  const now = args.now ?? Date.now

  // Defensive validation (self only): callers are expected to have already run
  // the envelope parser, but a stray code path could land here with raw
  // shapes — re-validate so the DB row is always round-trip-safe. Cross rounds
  // must NOT re-run this schema: RFC-056 §4.1 lifts the 5-question cap for
  // cross-clarify and the cross parser at the runner is the validation
  // authority (locked by scheduler-cross-clarify-dispatch '5-question cap').
  // RFC-746 D: the gate operation below keeps a digest over these texts, so they are fit to store before it is made.
  const asked = cleanTextValues(args.questions)
  let questions =
    args.kind === 'self'
      ? ClarifyEnvelopeBodySchema.parse({ questions: asked }).questions
      : asked.map((question) => ClarifyQuestionSchema.parse(question))

  let iteration: number
  const createdAt = now()
  let existingRun: NodeRunFactSnapshot | undefined

  if (args.kind === 'self') {
    iteration = args.iteration
    existingRun = await findSelfGateRunForShard(
      dependencies.reads,
      args.taskId,
      args.intermediaryNodeId,
      args.askingShardKey,
      iteration,
      { containerRunId: args.containerRunId ?? null, frameIteration: args.frameIteration ?? 0 },
    )
    if (
      existingRun !== undefined &&
      existingRun.status !== 'pending' &&
      existingRun.status !== 'running' &&
      existingRun.status !== 'awaiting_human'
    ) {
      throw new ValidationError(
        'clarify-node-run-not-parkable',
        `clarify node run ${existingRun.id} cannot reopen from '${existingRun.status}'`,
      )
    }
  } else {
    // Derived iteration: max(existing.iteration) + 1 in the same
    // (node, loopIter); 0 if no prior round for this loop_iter.
    const prior = await dependencies.reads.latestCrossIterations({
      taskId: args.taskId,
      intermediaryNodeId: args.intermediaryNodeId,
      loopIter: args.loopIter,
      containerRunId: args.containerRunId ?? null,
    })
    iteration = prior.length === 0 ? 0 : (prior[0]?.iteration ?? 0) + 1
  }

  const truncationWarningsJson =
    args.kind === 'self' && args.truncationWarnings && args.truncationWarnings.length > 0
      ? JSON.stringify(args.truncationWarnings)
      : null
  const taskRow = (await dependencies.reads.taskDefinitionContexts(args.taskId))[0]
  if (taskRow === undefined) {
    throw new ValidationError('clarify-task-not-found', `task ${args.taskId} not found`)
  }
  const frozenDefinition = JSON.parse(taskRow.workflowSnapshot) as WorkflowDefinition
  const frozenGate = frozenDefinition.nodes.find((node) => node.id === args.intermediaryNodeId)
  if (frozenGate?.interactionMode === 'mindmap') {
    const graphError = validateClarifyMindmap(questions, true)
    if (graphError) throw new ValidationError('clarify-questions-malformed', graphError)
    questions = questions.map((q) => ({
      ...q,
      mindmap: {
        categoryPath: q.mindmap!.categoryPath,
        ...(q.mindmap!.parentQuestionId ? { parentQuestionId: q.mindmap!.parentQuestionId } : {}),
      },
    }))
  } else {
    questions = questions.map(({ mindmap: _mindmap, ...q }) => q)
  }
  const questionsJson = JSON.stringify(questions)
  const sourceSnapshotDigest = sha256Hex(
    JSON.stringify({
      schemaVersion: 1,
      taskId: args.taskId,
      kind: args.kind,
      askingNodeId: args.askingNodeId,
      askingNodeRunId: args.askingNodeRunId,
      askingShardKey: args.kind === 'self' ? args.askingShardKey : null,
      intermediaryNodeId: args.intermediaryNodeId,
      targetConsumerNodeId: args.kind === 'cross' ? args.targetConsumerNodeId : null,
      parentNodeRunId: args.kind === 'self' ? (args.parentNodeRunId ?? null) : null,
      containerRunId: args.containerRunId ?? null,
      loopIter: args.kind === 'cross' ? args.loopIter : 0,
      frameIteration: args.kind === 'self' ? (args.frameIteration ?? 0) : 0,
      iteration,
      questionsJson,
      truncationWarningsJson,
    }),
  )
  const prepared = await prepareClarifyGateOpen(dependencies.commandContext(), {
    taskId: args.taskId,
    kind: args.kind,
    askingNodeId: args.askingNodeId,
    askingNodeRunId: args.askingNodeRunId,
    askingShardKey: args.kind === 'self' ? args.askingShardKey : null,
    intermediaryNodeId: args.intermediaryNodeId,
    targetConsumerNodeId: args.kind === 'cross' ? args.targetConsumerNodeId : null,
    parentNodeRunId: args.kind === 'self' ? (args.parentNodeRunId ?? null) : null,
    containerRunId: args.containerRunId ?? null,
    loopIter: args.kind === 'cross' ? args.loopIter : 0,
    ...(args.kind === 'self' ? { frameIteration: args.frameIteration ?? 0 } : {}),
    iteration,
    questionsJson,
    questions: questions.map((question) => ({ id: question.id, title: question.title })),
    truncationWarningsJson,
    sourceSnapshotDigest,
    idempotencyKey: `clarify-open:v1:${args.taskId}:${args.askingNodeRunId}:${args.intermediaryNodeId}:${sourceSnapshotDigest}`,
    expectedTaskRevision: taskRow.lifecycleEventRevision,
    ...(existingRun === undefined
      ? {}
      : {
          reuseNodeRun: {
            id: existingRun.id,
            status: existingRun.status as 'pending' | 'running' | 'awaiting_human',
            iteration: existingRun.iteration,
            parentNodeRunId: existingRun.parentNodeRunId,
            containerRunId: existingRun.containerRunId,
            shardKey: existingRun.shardKey,
            startedAt: existingRun.startedAt,
          },
        }),
    now: createdAt,
  })
  const committedHere = prepared.kind === 'prepared'
  if (committedHere) {
    const executionContext = args.executionContext ?? currentTaskExecutionContext(args.taskId)
    await dependencies.park.park({
      prepared: prepared.prepared,
      ...(executionContext === undefined ? {} : { executionContext }),
      now: createdAt,
    })
  }
  const round = await dependencies.reads.roundById(prepared.roundId)
  if (round === undefined) {
    throw new Error('clarify-open-committed-round-projection-missing')
  }
  const intermediaryNodeRunId = prepared.nodeRunId
  if (args.kind === 'cross' && args.truncationWarnings && args.truncationWarnings.length > 0) {
    log.warn('cross-clarify envelope truncated to limits', {
      sessionId: round.id,
      warnings: args.truncationWarnings.map((warning) => warning.code),
    })
  }

  return { round, intermediaryNodeRunId }
}

/**
 * RFC-074 PR-C: the gate run carries no round counter, so this round's
 * existing run is located via the clarify_rounds row that owns it — keyed
 * by (intermediaryNodeId, askingShardKey, iteration). A re-emit within the
 * same round finds the prior round row and reuses its run; a new round has
 * no row yet and falls through to a fresh mint.
 *
 * RFC-354: the key is frame-scoped too — the generation counter restarts in
 * every loop round, so rounds of the same wrapper generation (same
 * container, different `node_runs.iteration`) and rounds of different
 * generations must never reuse each other's gate row.
 */
export async function findSelfGateRunForShard(
  reads: Pick<ClarifyRoundReads, 'selfGateRounds' | 'gateRuns'>,
  taskId: string,
  intermediaryNodeId: string,
  shardKey: string | null,
  iteration: number,
  frame: { readonly containerRunId: string | null; readonly frameIteration: number },
): Promise<NodeRunFactSnapshot | undefined> {
  const roundRows = await reads.selfGateRounds({
    taskId,
    intermediaryNodeId,
    shardKey,
    iteration,
    containerRunId: frame.containerRunId,
  })
  for (const roundRow of roundRows) {
    const runRows = await reads.gateRuns(roundRow.intermediaryNodeRunId)
    const run = runRows[0]
    if (run !== undefined && run.iteration === frame.frameIteration) return run
  }
  return undefined
}
