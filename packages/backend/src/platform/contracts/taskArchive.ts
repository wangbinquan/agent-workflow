import type { DispositionArchive } from '@/platform/persistence/schema/history/dispositionArchive'
// RFC-395: owner sections and versioned task archive I/O.
import type { PersistenceTables } from '@/platform/persistence/schema/tables'

/** Archives have used the epoch-2 owner sections since version 3; nothing in the application opens an archive again. */
export const TASK_ARCHIVE_SCHEMA_VERSION = 3 as const

/** Section/table order is part of the v3 manifest contract. Each array is present,
 * even when empty. Existing archive families remain represented after the split.
 */
export const TASK_ARCHIVE_V3_TABLES = {
  task: {
    tasks: 'tasks',
    task_definitions: 'taskDefinitions',
    task_launch_contexts: 'taskLaunchContexts',
    task_workspaces: 'taskWorkspaces',
    task_repository_mounts: 'taskRepositoryMounts',
    task_space_nodes: 'taskSpaceNodes',
    task_execution_generations: 'taskExecutionGenerations',
    lifecycle_alerts: 'lifecycleAlerts',
    recovery_events: 'recoveryEvents',
    workgroup_task_state: 'workgroupTaskState',
    workgroup_assignments: 'workgroupAssignments',
    workgroup_messages: 'workgroupMessages',
    workgroup_member_cursors: 'workgroupMemberCursors',
    task_execution_owners: 'taskExecutionOwners',
    task_execution_intents: 'taskExecutionIntents',
    task_execution_effects: 'taskExecutionEffects',
    task_execution_effect_attempts: 'taskExecutionEffectAttempts',
    task_execution_effect_fences: 'taskExecutionEffectFences',
    task_execution_lineage_operation_records: 'taskExecutionLineageOperationRecords',
    hosted_task_artifacts: 'hostedTaskArtifacts',
    hosted_execution_bindings: 'hostedExecutionBindings',
    hosted_execution_events: 'hostedExecutionEvents',
  },
  nodeRuns: {
    node_runs: 'nodeRuns',
    node_run_configs: 'nodeRunConfigs',
    node_run_runtime_states: 'nodeRunRuntimeStates',
    node_run_results: 'nodeRunResults',
    node_run_inputs: 'nodeRunInputs',
    node_run_selections: 'nodeRunSelections',
    node_run_repo_checkpoints: 'nodeRunRepoCheckpoints',
    node_run_outputs: 'nodeRunOutputs',
    node_run_events: 'nodeRunEvents',
    node_run_seq_allocations: 'nodeRunSeqAllocations',
    // N exports evidence for the entire task tree, including record_kind='task'.
    execution_legacy_evidence: 'executionLegacyEvidence',
    node_execution_event_sources: 'nodeExecutionEventSources',
  },
  collaboration: {
    task_collaborators: 'taskCollaborators',
    review_node_reviewers: 'reviewNodeReviewers',
    task_questions: 'taskQuestions',
    task_feedback: 'taskFeedback',
    task_node_clarify_directives: 'taskNodeClarifyDirectives',
    clarify_rounds: 'clarifyRounds',
    clarify_answers: 'clarifyAnswers',
    clarify_answer_drafts: 'clarifyAnswerDrafts',
    clarify_answer_attributions: 'clarifyAnswerAttributions',
    collaboration_gate_operations: 'collaborationGateOperations',
    collaboration_gate_artifacts: 'collaborationGateArtifacts',
    doc_versions: 'docVersions',
    review_comments: 'reviewComments',
  },
} as const satisfies Readonly<
  Record<'task' | 'nodeRuns' | 'collaboration', Readonly<Record<string, keyof PersistenceTables>>>
>

export type TaskArchiveSectionName = keyof typeof TASK_ARCHIVE_V3_TABLES
/** Section readers return native rows (binary columns as Uint8Array). The archive writer encodes them once, when it writes
 * JSONL: bytes and large integers keep their value, JSON-text columns stay strings and are not parsed/reserialized.
 */
type SectionRows<T extends Readonly<Record<string, keyof PersistenceTables>>> = {
  readonly [Name in keyof T]: readonly Readonly<PersistenceTables[T[Name]]['$inferSelect']>[]
}
export interface TaskArchiveTaskSection {
  readonly owner: 'T'
  readonly rows: SectionRows<typeof TASK_ARCHIVE_V3_TABLES.task>
}
export interface TaskArchiveNodeRunSection {
  readonly owner: 'N'
  readonly rows: SectionRows<typeof TASK_ARCHIVE_V3_TABLES.nodeRuns>
}
export interface TaskArchiveCollaborationSection {
  readonly owner: 'C'
  readonly dispositionEvidence?: readonly DispositionArchive[]
  readonly rows: SectionRows<typeof TASK_ARCHIVE_V3_TABLES.collaboration>
}

export type TaskArchiveLegacyValue =
  | null
  | boolean
  | number
  | string
  | readonly TaskArchiveLegacyValue[]
  | { readonly [key: string]: TaskArchiveLegacyValue }
export type TaskArchiveLegacyRow = Readonly<Record<string, TaskArchiveLegacyValue>>

export interface TaskArchiveV3Manifest {
  readonly schemaVersion: typeof TASK_ARCHIVE_SCHEMA_VERSION
  readonly rootTaskId: string
  readonly taskIds: readonly string[]
  readonly exportedAt: string
  readonly sections: Readonly<
    Record<
      TaskArchiveSectionName,
      { readonly owner: 'T' | 'N' | 'C'; readonly tables: readonly string[] }
    >
  >
  readonly rows: Readonly<Record<string, number>>
  readonly tableDigests: Readonly<Record<string, string>>
  readonly terminalMaintenance: {
    readonly claim: TaskArchiveLegacyRow
    readonly members: readonly TaskArchiveLegacyRow[]
  }
  readonly digest: string
}
