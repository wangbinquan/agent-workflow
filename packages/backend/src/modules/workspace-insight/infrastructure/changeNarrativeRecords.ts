// RFC-731 — provider-neutral persistence of the change narrative's record. Which generation holds a task's row is decided
// by one conditional statement each: starting requires that none is running, ending requires the generation's own id on a
// running row. No transaction and no read before a write, so two applications on one database cannot both win.

import { and, eq, ne } from 'drizzle-orm'
import { changeNarrativeSchema, type ChangeNarrative } from '@agent-workflow/shared'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import type { ChangeNarrativeRecords } from '../application/ports/changeNarrativeRecords'
import {
  GENERAL_FAILURE_CODE,
  type ChangeNarrativeAttempt,
  type ChangeNarrativeOutcome,
} from '../domain/changeNarrativeAttempt'
import { CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS } from '../domain/changeNarrativeFailureText'

type Row = PersistenceTables['changeNarratives']['$inferSelect']

/** A stored text that no longer parses counts as none, like an unreadable file of an earlier version. */
function narrativeOf(text: string | null): ChangeNarrative | null {
  if (text === null) return null
  try {
    const parsed = changeNarrativeSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function attemptOf(row: Row): ChangeNarrativeAttempt {
  const startedAt = Number(row.attemptStartedAt)
  const finishedAt = row.attemptFinishedAt === null ? startedAt : Number(row.attemptFinishedAt)
  const state = row.attemptState
  switch (state) {
    case 'running':
      return { state, startedAt }
    case 'done':
    case 'interrupted':
    case 'canceled':
      return { state, startedAt, finishedAt }
    case 'failed':
      return {
        state,
        startedAt,
        finishedAt,
        failure: {
          code: row.attemptErrorCode ?? GENERAL_FAILURE_CODE,
          message: row.attemptError ?? '',
        },
      }
    default: {
      const unhandled: never = state
      return unhandled
    }
  }
}

/** The columns an outcome writes. Only a success touches the narrative: every other end keeps the stored one. */
function outcomeColumns(outcome: ChangeNarrativeOutcome) {
  switch (outcome.state) {
    case 'done':
      return { attemptState: outcome.state, narrativeJson: JSON.stringify(outcome.narrative) }
    case 'failed':
      return {
        attemptState: outcome.state,
        attemptErrorCode: outcome.failure.code,
        // The generation shapes the text (`domain/changeNarrativeFailureText.ts`). This is what the column holds whoever
        // writes it: no NUL character, which PostgreSQL text refuses, and no more than the limit.
        attemptError: outcome.failure.message
          .replaceAll('\u0000', '')
          .slice(0, CHANGE_NARRATIVE_FAILURE_TEXT_MAX_CHARS),
      }
    case 'interrupted':
      return { attemptState: outcome.state }
    default: {
      const unhandled: never = outcome
      return unhandled
    }
  }
}

export function createChangeNarrativeRecords(db: PersistenceDb): ChangeNarrativeRecords {
  const read: ChangeNarrativeRecords['read'] = async (taskId) => {
    const { changeNarratives } = tablesOf(db)
    const row = await first(
      db.select().from(changeNarratives).where(eq(changeNarratives.taskId, taskId)),
    )
    return row === undefined
      ? null
      : { narrative: narrativeOf(row.narrativeJson), attempt: attemptOf(row) }
  }

  return {
    read,

    async claim(taskId, attemptId, at) {
      const { changeNarratives } = tablesOf(db)
      const attempt = {
        attemptId,
        attemptState: 'running' as const,
        attemptStartedAt: at,
        attemptFinishedAt: null,
        attemptErrorCode: null,
        attemptError: null,
      }
      try {
        const claimed = await db
          .insert(changeNarratives)
          .values({ taskId, narrativeJson: null, ...attempt })
          .onConflictDoUpdate({
            target: changeNarratives.taskId,
            // `narrative_json` is not here: the earlier narrative stays readable meanwhile.
            set: attempt,
            where: ne(changeNarratives.attemptState, 'running'),
          })
          .returning({ taskId: changeNarratives.taskId })
        if (claimed.length === 1) return { kind: 'claimed' }
      } catch (error) {
        // The table's only foreign key is the task.
        if (engineOf(db).classifyError(error) === 'foreign-key-violation')
          return { kind: 'task-missing' }
        throw error
      }
      // The holder may have ended since: its start is still the answer, claiming again would run a second model call.
      const held = await read(taskId)
      return held === null
        ? { kind: 'task-missing' }
        : { kind: 'taken', startedAt: held.attempt.startedAt }
    },

    async finish(taskId, attemptId, outcome, at) {
      const { changeNarratives } = tablesOf(db)
      const changed = await db
        .update(changeNarratives)
        .set({ ...outcomeColumns(outcome), attemptFinishedAt: at })
        .where(
          and(
            eq(changeNarratives.taskId, taskId),
            eq(changeNarratives.attemptId, attemptId),
            eq(changeNarratives.attemptState, 'running'),
          ),
        )
        .returning({ taskId: changeNarratives.taskId })
      return changed.length === 1
    },

    async cancel(taskId, at) {
      const { changeNarratives } = tablesOf(db)
      const canceled = await db
        .update(changeNarratives)
        .set({ attemptState: 'canceled', attemptFinishedAt: at })
        .where(
          and(eq(changeNarratives.taskId, taskId), eq(changeNarratives.attemptState, 'running')),
        )
        .returning({ attemptId: changeNarratives.attemptId })
      return canceled[0] ?? null
    },

    async interruptRunning(at) {
      const { changeNarratives } = tablesOf(db)
      const interrupted = await db
        .update(changeNarratives)
        .set({ attemptState: 'interrupted', attemptFinishedAt: at })
        .where(eq(changeNarratives.attemptState, 'running'))
        .returning({ taskId: changeNarratives.taskId })
      return interrupted.length
    },
  }
}
