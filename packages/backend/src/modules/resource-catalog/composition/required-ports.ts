import type { PersistenceTx } from '@/platform/persistence/persistenceDb'

export interface SubjectTaskReferenceParticipant {
  nonTerminalTaskIds(subject: {
    readonly kind: 'agent' | 'workflow' | 'workgroup'
    readonly sourceId: string
  }): Promise<readonly string[]>
}

export type SubjectTaskReferencePort = (tx: PersistenceTx) => SubjectTaskReferenceParticipant

/** RFC-660: a scheduled task's launch target, as the delete checks read it. */
export interface SubjectScheduleReferenceRow {
  readonly id: string
  readonly name: string
  readonly launchKind: string
  readonly launchPayload: string
  readonly ownerUserId: string
}

/**
 * RFC-660 (RFC-294 S17 batch 7): integration's scheduled tasks, read inside the catalog's delete transaction. Every
 * schedule's launch target, unfiltered — which schedules reference the subject (`scheduledRowsReferencing`) and what the
 * refusal discloses stay here. Bootstrap binds the factory; the delete check passes its transaction.
 */
export interface SubjectScheduleReferenceParticipant {
  launchTargets(): Promise<readonly SubjectScheduleReferenceRow[]>
}

export type SubjectScheduleReferencePort = (
  tx: PersistenceTx,
) => SubjectScheduleReferenceParticipant

export type {
  McpDiagnosticExecution,
  McpDiagnosticExecutionFactory,
} from '../application/ports/mcpDiagnosticExecution'
export type { LocalMcpDiagnosticExecution } from '../application/ports/localMcpDiagnosticExecution'
/** RFC-609: implemented by the capability templates' PostgreSQL owner-native arm, taken through its designated adapter. */
export type { CapabilityTemplatePackageMutationOwner } from '../application/ports/capabilityTemplatePackageOwner'
/**
 * RFC-667 (RFC-294 S17 batch 11): the ACL types whose identity table another context owns. Code Capability and Development
 * Automation implement them structurally; bootstrap assembles the record for `composeResourceCatalogFor`.
 */
export type {
  ContributedAclResourceType,
  ResourceAclContribution,
  ResourceAclContributions,
} from '../application/ports/resourceAclContributions'
