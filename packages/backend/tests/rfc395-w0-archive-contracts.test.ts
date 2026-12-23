// RFC-395 II-b W0: T/N/C implement sections; Q consumes them. Locks archive coverage.
import { describe, expect, expectTypeOf, test } from 'bun:test'
import {
  TASK_ARCHIVE_SCHEMA_VERSION,
  TASK_ARCHIVE_V3_TABLES,
  type TaskArchiveCollaborationSection,
  type TaskArchiveNodeRunSection,
  type TaskArchiveTaskSection,
} from '@/platform/contracts/taskArchive'
import { encodeTaskArchiveValue } from '@/modules/task-execution/infrastructure/taskArchiveWire'

/** Every table a version-2 archive could hold: writers added tables without raising the version. */
const VERSION_2_TABLES = [
  'tasks',
  'task_repos',
  'task_space_nodes',
  'task_collaborators',
  'review_node_reviewers',
  'task_questions',
  'task_feedback',
  'task_node_clarify_directives',
  'clarify_rounds',
  'collaboration_gate_operations',
  'collaboration_gate_artifacts',
  'doc_versions',
  'review_comments',
  'lifecycle_alerts',
  'recovery_events',
  'workgroup_task_state',
  'workgroup_assignments',
  'workgroup_messages',
  'workgroup_member_cursors',
  'node_runs',
  'node_run_outputs',
  'node_run_events',
  'task_execution_owners',
  'task_execution_intents',
  'task_execution_effects',
  'task_execution_effect_attempts',
  'task_execution_effect_fences',
  'task_execution_lineage_operation_records',
  'hosted_task_artifacts',
  'hosted_execution_bindings',
  'hosted_execution_events',
  'node_execution_event_sources',
]

describe('RFC-395 W0 archive contracts', () => {
  test('new archives are version 3', () => {
    expect(TASK_ARCHIVE_SCHEMA_VERSION).toBe(3)
  })

  test('every existing archive family survives, with task_repos replaced by mounts', () => {
    const tables = Object.values(TASK_ARCHIVE_V3_TABLES).flatMap((section) => Object.keys(section))
    expect(new Set(tables).size).toBe(tables.length)
    for (const table of VERSION_2_TABLES)
      expect(tables).toContain(table === 'task_repos' ? 'task_repository_mounts' : table)
    expect(tables).not.toContain('task_repos')
    for (const table of [
      'task_definitions',
      'task_launch_contexts',
      'task_workspaces',
      'task_execution_generations',
      'node_run_configs',
      'node_run_runtime_states',
      'node_run_results',
      'node_run_inputs',
      'node_run_selections',
      'node_run_repo_checkpoints',
      'node_run_seq_allocations',
      'execution_legacy_evidence',
      'clarify_answers',
      'clarify_answer_drafts',
      'clarify_answer_attributions',
    ])
      expect(tables).toContain(table)
  })

  test('native sections expose precise target rows and independent clarify attribution', () => {
    expectTypeOf<TaskArchiveTaskSection['owner']>().toEqualTypeOf<'T'>()
    expectTypeOf<TaskArchiveNodeRunSection['owner']>().toEqualTypeOf<'N'>()
    expectTypeOf<TaskArchiveCollaborationSection['owner']>().toEqualTypeOf<'C'>()
    expectTypeOf<
      TaskArchiveTaskSection['rows']['task_repository_mounts'][number]['repoKey']
    >().toEqualTypeOf<string>()
    expectTypeOf<
      TaskArchiveNodeRunSection['rows']['node_run_repo_checkpoints'][number]['preSnapshot']
    >().toEqualTypeOf<string | null>()
    expectTypeOf<
      TaskArchiveCollaborationSection['rows']['clarify_answer_attributions'][number]['occurrence']
    >().toEqualTypeOf<number>()
    expectTypeOf<
      TaskArchiveCollaborationSection['rows']['clarify_rounds'][number]['legacyAnswersJson']
    >().toEqualTypeOf<string | null>()
  })

  test('the wire preserves binary columns, large integers and raw JSON-text spelling', () => {
    const output: Pick<
      TaskArchiveNodeRunSection['rows']['node_run_outputs'][number],
      'contentInlineBytes' | 'contentRefJson'
    > = { contentInlineBytes: Buffer.from([0, 255]), contentRefJson: '{ "version":1 }' }
    expect(encodeTaskArchiveValue([output, { ...output, contentInlineBytes: null }])).toEqual([
      {
        contentInlineBytes: { codec: 'bytes@1', base64: 'AP8=' },
        contentRefJson: '{ "version":1 }',
      },
      { contentInlineBytes: null, contentRefJson: '{ "version":1 }' },
    ])
    expect(encodeTaskArchiveValue(9007199254740993n)).toEqual({
      codec: 'bigint@1',
      decimal: '9007199254740993',
    })
  })
})
