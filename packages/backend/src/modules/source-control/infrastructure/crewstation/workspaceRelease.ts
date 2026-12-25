// RFC-739 — what the hosted workspace parents follow of the running release. The deployment profile hands the platform's
// capability reads over as they are; which parts matter here, and what an unanswered platform means, is said here.

/** The part of the CrewStation capabilities a workspace owner reads. */
export interface WorkspaceReleaseFacts {
  readonly releaseId: string
  readonly runtimeImageUpgrade?: 1
  readonly taskRuntimeImageVersionId?: string | null
}

export interface WorkspaceReleaseCapabilities {
  /** What the daemon started with; its release is `unavailable` when the platform did not answer. */
  readonly initial: WorkspaceReleaseFacts
  /** Asks the platform again. */
  read(): Promise<WorkspaceReleaseFacts>
}

/** Scratch owners' parents follow the running release; its id never changes within a process and is re-read until the
 * platform answers. Null while it has not. */
export function runningReleaseOf(
  capabilities: WorkspaceReleaseCapabilities,
): () => Promise<string | null> {
  const { releaseId: first } = capabilities.initial
  let releaseId = first === 'unavailable' ? null : first
  return async () =>
    (releaseId ??= await capabilities.read().then(
      (current) => current.releaseId,
      () => null,
    ))
}

/** §10 V21 (CS RFC-043): durable parents follow the task image this release declares, once the platform can upgrade a
 * parent's image. Null when there is none to follow. */
export function releaseTaskImageOf(
  capabilities: WorkspaceReleaseCapabilities,
): () => Promise<string | null> {
  return async () => {
    const current = await capabilities.read()
    return current.runtimeImageUpgrade === 1 ? (current.taskRuntimeImageVersionId ?? null) : null
  }
}
