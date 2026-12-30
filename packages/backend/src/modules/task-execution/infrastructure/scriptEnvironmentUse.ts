import { isTerminalNodeRunStatus, NODE_RUN_STATUS } from '@agent-workflow/shared'
import { sql } from 'drizzle-orm'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ScriptEnvironmentUse } from '../application/ports/scriptEnvironments'
import { recordedDepsHash } from '../domain/scriptRunParameters'

const UNFINISHED = NODE_RUN_STATUS.filter((status) => !isTerminalNodeRunStatus(status))

export function createScriptEnvironmentUse(db: PersistenceDb): ScriptEnvironmentUse {
  return {
    async hashesInUse() {
      const { nodeRuns, nodeRunConfigs } = tablesOf(db)
      const statuses = sql.join(
        UNFINISHED.map((status) => sql`${status}`),
        sql`, `,
      )
      // The index is named for the same reason as in `maintenanceExecutionFence.ts`: with millions of finished runs
      // SQLite would otherwise read them all.
      const rows = await rawRows<{ readonly parameters: string | null }>(
        db,
        sql`
        SELECT (
          SELECT ${nodeRunConfigs.runtimeParamsJson}
          FROM ${nodeRunConfigs}
          WHERE ${nodeRunConfigs.nodeRunId} = ${nodeRuns.id}
        ) AS parameters
        FROM ${nodeRuns} ${engineOf(db).indexHint('idx_node_runs_status_active')}
        WHERE ${nodeRuns.status} IN (${statuses})
      `,
        { parameters: { codec: 'jsonText', nullable: true } },
      )
      return new Set(
        rows.flatMap(({ parameters }) => {
          const hash = parameters === null ? null : recordedDepsHash(parameters)
          return hash === null ? [] : [hash]
        }),
      )
    },
  }
}
