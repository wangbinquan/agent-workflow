export interface TaskClarifyContinuationPort {
  finish(request: {
    readonly operationId: string
    readonly expectedTaskId: string
    readonly expectedOriginNodeRunId: string
    readonly expectedContinuationRef: string
  }): Promise<void>
  /** RFC-654: after convergence, whether the clarify gate still has sealed, open, undispatched questions. */
  hasUndispatchedWork(input: {
    readonly taskId: string
    readonly originNodeRunId: string
  }): Promise<boolean>
}
