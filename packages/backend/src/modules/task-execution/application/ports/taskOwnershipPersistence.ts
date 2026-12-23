import type { TaskExecutionIntentKind } from '../../domain/executionIntent'
import type {
  OwnerSnapshot,
  OwnershipToken,
  VerifiedStopProof,
  WorkerIdentity,
} from '../../domain/ownership'

/** Provider-neutral, Promise-shaped ownership/CAS/lease boundary. Atomic
 * mutations are named; no database or generic transaction scope escapes. */
export interface TaskOwnershipPersistence {
  claimPendingIntent(input: {
    readonly intentId: string
    readonly identity: WorkerIdentity
    readonly now: number
    readonly leaseMs: number
  }): Promise<Readonly<{ token: OwnershipToken; intentKind: TaskExecutionIntentKind }>>
  heartbeat(input: {
    readonly token: OwnershipToken
    readonly now: number
    readonly leaseMs: number
  }): Promise<OwnershipToken>
  markRecoveryRequired(input: {
    readonly token: OwnershipToken
    readonly expectedRevision: number
    readonly code: string
    readonly evidenceDigest?: string | null
    readonly now: number
  }): Promise<OwnerSnapshot>
  releaseAfterStop(input: {
    readonly token: OwnershipToken
    readonly intentId: string
    readonly proof: VerifiedStopProof
    readonly now: number
  }): Promise<OwnerSnapshot>
  read(taskId: string): Promise<OwnerSnapshot | null>
}
