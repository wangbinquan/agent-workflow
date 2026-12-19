// RFC-370 §9.2 V2 — the journaled command client every non-node task-image helper command on a hosted volume runs
// through. RFC-725: declared here (moved verbatim from `infrastructure/crewstation/workspaceCommands.ts`, which
// implements it) so the public surface resolves to no infrastructure.
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'

export interface HostedWorkspaceCommands extends WorkspaceHelper {
  /** Observe only an already-persisted operation; never start a new one. */
  recover<T>(taskId: string, operationId: string): Promise<{ value: T } | null>
  /** Volumes that still run a command started by any process. */
  hasUnsettledCommands(businessTaskId: string): Promise<boolean>
  /** Settle running commands left by a previous process and abandon the
   * never-acknowledged ones. Commands of this process are left alone. */
  reconcile(signal: AbortSignal): Promise<void>
}
