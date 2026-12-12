import type {
  CollaborationClarifyDraftEventPublisher,
  SaveClarifyDraftInput,
} from './collaborationRouteOperations'
import type { ClarifySealRound } from './clarifySeal'
import type {
  ClarifyDraftValue,
  ClarifyFollowup,
  ClarifyFollowupStart,
  ClarifyFollowupStatus,
  ClarifyFollowupTarget,
  ClarifyQuestion,
} from '@agent-workflow/shared'
import type { TaskGateDefinitionContext } from '@/modules/task-execution/public/queries'
import type { appendClarifyQuestions } from '../../domain/clarifyQuestions'

export interface ClarifyFollowupSnapshot {
  canAppend: boolean
  roundId: string
  taskId: string
  askingNodeRunId: string
  questions: ClarifyQuestion[]
  drafts: Record<string, ClarifyDraftValue>
  instruction: string
  categoryPaths?: string[][]
}
/** Background from the original task, bounded by its provider: launcher input
 * values and the asking agent's authored instruction (template unexpanded). */
export interface ClarifyFollowupTaskContext {
  readonly inputs: readonly {
    readonly key: string
    readonly label: string
    readonly value: string
  }[]
  readonly instruction: string | null
  readonly truncated: boolean
}
export interface ClarifyFollowupGenerator {
  /** Optional: a generator without task facts still generates from the branch. */
  context?(input: {
    askingNodeRunId: string
    taskId: string
  }): Promise<ClarifyFollowupTaskContext | null>
  generate(input: {
    askingNodeRunId: string
    taskId: string
    requestId: string
    prompt: string
    signal: AbortSignal
  }): Promise<string>
}
/**
 * RFC-693 (RFC-294 S15 batch 11): the follow-up read's statements (HEAD fccd590's `read` helper of
 * `infrastructure/clarifyFollowupStore.ts`), one member per statement or participant call, on the handle the reader was
 * built on — the root handle for the store's `read` and the append's first read, the append's transaction for its
 * re-read (the session extends it). Reads hand back the pending query itself; the members decide nothing.
 */
export interface ClarifyFollowupReader {
  /** The round of the clarify node run (`LIMIT 1`, the whole row). */
  round(nodeRunId: string): PromiseLike<readonly ClarifySealRound[]>
  /** The task's status and frozen workflow (task-execution's definition context; empty when the task is gone). */
  taskDefinitions(
    taskId: string,
  ): Promise<readonly Pick<TaskGateDefinitionContext, 'status' | 'workflowSnapshot'>[]>
  /** The question ids of the node run's entries that carry a `sealed_at` stamp. */
  sealedQuestionIds(nodeRunId: string): PromiseLike<readonly Readonly<{ questionId: string }>[]>
  /** The round's recorded answers and drafts, projected (the whole projection). */
  answerProjection(
    round: ClarifySealRound,
  ): Promise<{ requireEffectiveAnswers(): Record<string, ClarifyDraftValue> }>
}

/** The append's statements on its one transaction: the reader's, the round lock and the question append. */
export interface ClarifyFollowupSession extends ClarifyFollowupReader {
  /** The exclusive clarify round lock. */
  lockRound(roundId: string): Promise<void>
  /** The answer write port's question append on this transaction. */
  appendQuestions(
    roundId: string,
    revision: ReturnType<typeof appendClarifyQuestions>,
  ): Promise<void>
}

/** Everything the follow-up store's read and append take. */
export interface ClarifyFollowupStoreDependencies {
  /** The reader on the root handle. */
  readonly reads: ClarifyFollowupReader
  /** Opens the append's transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: ClarifyFollowupSession) => Promise<T>): Promise<T>
  /** The draft frame publisher (the follow-up's frame, after the append's commit). */
  readonly events: CollaborationClarifyDraftEventPublisher
}

export interface ClarifyFollowupStore {
  read(nodeRunId: string, target: ClarifyFollowupTarget): Promise<ClarifyFollowupSnapshot>
  append(
    nodeRunId: string,
    request: ClarifyFollowup,
    questions: ClarifyQuestion[],
    signal: AbortSignal,
    editor: SaveClarifyDraftInput['editor'],
  ): Promise<void>
}
/** One generation of this process. It stays registered until it settles; an
 * aborted generation no longer holds the round seal but still occupies the round. */
export interface ClarifyFollowupInFlight {
  readonly instruction?: string
  readonly requestId: string
  readonly requestKey: string
  readonly target: ClarifyFollowupTarget
  readonly startedAt: number
  readonly abort: AbortController
  /** Set once the request passed its checks and the model is generating. */
  generating: boolean
  /** Settles when the request is accepted, replayed, or rejected by its checks. */
  readonly accepted: Promise<ClarifyFollowupStart>
  readonly result: Promise<{ questionIds: string[] }>
}
/** The application's registry (RFC-697: one per application), shared with the round seal: one generation per round. */
export interface ClarifyFollowupActivity {
  current(nodeRunId: string): ClarifyFollowupInFlight | undefined
  /** Registers a generation; another one for the round is a busy conflict. */
  begin(nodeRunId: string, inFlight: ClarifyFollowupInFlight): () => void
}
/** Tells the round's viewers that its follow-up state changed. */
export interface ClarifyFollowupEvents {
  changed(input: { taskId: string; nodeRunId: string; roundId: string }): void
}
export interface ClarifyFollowupOperations {
  /** Returns once the request is accepted; generation continues in the background. */
  start(
    nodeRunId: string,
    request: ClarifyFollowup,
    editor: SaveClarifyDraftInput['editor'],
  ): Promise<ClarifyFollowupStart>
  /** Starts and waits for the generated questions. */
  append(
    nodeRunId: string,
    request: ClarifyFollowup,
    editor: SaveClarifyDraftInput['editor'],
  ): Promise<{ questionIds: string[] }>
  /** The running generation, or the last failed one until it expires or another starts. */
  status(nodeRunId: string): ClarifyFollowupStatus | undefined
  cancel(nodeRunId: string, requestId: string): Promise<void>
}
