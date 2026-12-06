export interface ClarifyContinuationConvergenceRequest {
  readonly operationId: string
  readonly expectedTaskId: string
  readonly expectedOriginNodeRunId: string
  readonly expectedContinuationRef: string
}

/** Collaboration-owned command that converges an already committed clarify
 * decision. Implementations may enqueue memory work, but callers never receive
 * a database handle or transaction callback. */
export interface ClarifyContinuationConvergence {
  finish(request: ClarifyContinuationConvergenceRequest): Promise<void>
  /** RFC-654: sealed, still-open questions of the gate that no dispatch has taken yet. */
  hasUndispatchedWork(input: {
    readonly taskId: string
    readonly originNodeRunId: string
  }): Promise<boolean>
}
