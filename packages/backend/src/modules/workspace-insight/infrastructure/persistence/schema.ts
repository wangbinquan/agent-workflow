// RFC-731: the task's change narrative — the last successful one and the state of the last generation, in one row.
import {
  column as c,
  defineContribution,
  foreignKey,
  retention,
} from '@/platform/persistence/schema/dsl'
import { CHANGE_NARRATIVE_ATTEMPT_STATES } from '../../domain/changeNarrativeAttempt'

const owner = defineContribution('workspace-insight')

const changeNarrativesDefinition = owner.table({
  id: 'change_narratives',
  schemaSymbol: 'changeNarratives',
  columns: {
    taskId: c.id('task_id', { primary: true }),
    /** `changeNarrativeSchema`; NULL until a generation succeeds (the old location is then read instead). */
    narrativeJson: c.jsonText('narrative_json', { nullable: true }),
    attemptId: c.id('attempt_id'),
    attemptState: c.enum('attempt_state', CHANGE_NARRATIVE_ATTEMPT_STATES),
    attemptStartedAt: c.epochMs('attempt_started_at'),
    attemptFinishedAt: c.epochMs('attempt_finished_at', { nullable: true }),
    attemptErrorCode: c.text('attempt_error_code', { nullable: true }),
    attemptError: c.text('attempt_error', { nullable: true }),
  },
  foreignKeys: [
    foreignKey('change_narratives_task_id_tasks_id_fk', ['task_id'], 'tasks', ['id'], {
      onDelete: 'cascade',
      lifecycle: 'The narrative belongs to its task and is deleted with it.',
    }),
  ],
  retention: retention.business,
})

export const schemaContribution = {
  owner: 'workspace-insight',
  version: 1,
  tables: [changeNarrativesDefinition],
} as const
