import type { Agent, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import type { Place } from '../../domain/runsByPlace'
import type { WrapperProgress } from '../../domain/wrapperProgress'

export interface WrapperOutputValue {
  readonly content: string
  readonly kind: string | null
  readonly archiveJson: string | null
  readonly active: boolean
}

export interface WrapperResolvedInputs {
  readonly inputs: Record<string, string>
  readonly consumed: Record<string, string>
}

export type WrapperFanoutAgentResolution =
  | { readonly kind: 'ok'; readonly agent: Agent }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed'; readonly summary: string; readonly message: string }

export interface WrapperDataPort {
  readonly definition: WorkflowDefinition
  readonly fanoutMaxShardTotal: number

  fanoutAgentKey(node: WorkflowNode): string | null
  resolveFanoutAgent(node: WorkflowNode): Promise<WrapperFanoutAgentResolution>
  /**
   * RFC-354 — the declared kind of a producer port (`null` when the producer
   * declares none). A wrapper's PARAMETERS are its inbound edges, so the kind
   * of a parameter is the kind of the source port that feeds it: the fan-out
   * shard source must be `list<T>`, and boundary hand-offs carry it to the
   * runner's `{{port}}` checks.
   */
  sourcePortKind(nodeId: string, portName: string): Promise<string | null>
  consumedProvenanceMatches(priorJson: string, current: Readonly<Record<string, string>>): boolean
  reportDiagnostic(input: {
    readonly level: 'info' | 'warn'
    readonly message: string
    readonly fields?: Readonly<Record<string, unknown>>
  }): void

  persistProgress(runId: string, progress: WrapperProgress): Promise<void>
  /** The newest run of the task (`seq`): what a hand-over brings back was made up to here. */
  newestRunSeq(): Promise<number>
  /**
   * RFC-354 — reads are addressed by FRAME `(containerRunId, iteration)`: the
   * wrapper generation row the consumer hangs off plus the round inside it.
   * `readPort` reads a port of a node in exactly that frame (a body node of
   * this generation at this round); `resolveInputs` resolves every inbound
   * edge of `nodeId` as seen from that frame — locals in the same frame,
   * closures / parameters in the enclosing frames (environment chain).
   */
  readPort(
    nodeId: string,
    portName: string,
    frame: { readonly containerRunId: string | null; readonly iteration: number },
  ): Promise<WrapperOutputValue>
  resolveInputs(
    nodeId: string,
    frame: { readonly containerRunId: string | null; readonly iteration: number },
  ): Promise<WrapperResolvedInputs>
  /**
   * 记录 fan-out 已消费的上游产出。**返回 Promise**：实现要写 `node_execution` 行，
   * 契约写成 `void` 会让调用方合法地丢掉这次写（2026-09-07 由 no-floating-promises 抓出）。
   */
  recordConsumed(runId: string, consumed: Readonly<Record<string, string>>): Promise<void>
  /**
   * The runs of a fan-out in its place. One in another body, or in another round of the wrapper around it, has done its
   * parts for other files.
   */
  fanoutRuns(place: Place): Promise<readonly string[]>
  /** What the newest of these runs that has recorded what it read has recorded; null when none has. */
  priorFanoutConsumed(runIds: readonly string[]): Promise<string | null>
  outputOf(runId: string, portName: string): Promise<WrapperOutputValue | null>
  upsertOutput(input: {
    readonly runId: string
    readonly portName: string
    readonly content: string
    readonly kind?: string | null
    readonly archiveJson?: string | null
    readonly active?: boolean
  }): Promise<void>
}
