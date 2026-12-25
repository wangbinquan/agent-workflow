// RFC-370 §10 — what a hosted daemon tells its maintenance thread, and what every database write of that thread is checked
// against. RFC-739: kept here; the assembly root opens the thread's connection and hands its parts out.
import { PostgresqlDatabaseConfigSchema, type DatabaseConfig } from '@agent-workflow/shared'
import { z } from 'zod'
import type { BusinessExecutionFence } from '@/platform/crewstation/businessExecution'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { HostedDatabaseWriteBarrier } from './databaseWriteBarrier'

const MaintenanceThreadConfiguration = z
  .object({
    version: z.literal(1),
    database: PostgresqlDatabaseConfigSchema,
    generationId: z.string().min(1),
    fence: z
      .object({
        epoch: z.number().int().positive(),
        leaseId: z.string().min(1),
        instanceId: z.string().min(1),
      })
      .strict(),
  })
  .strict()

export type HostedMaintenanceConfiguration = z.infer<typeof MaintenanceThreadConfiguration>

/** The thread shares the database's connection budget with its daemon. */
const THREAD_POOL_MAX = 2

/** Checked before it is sent: a thread is never started with less than it needs. Nothing secret crosses threads. */
export function writeHostedMaintenanceConfiguration(input: {
  readonly database: DatabaseConfig
  readonly generationId: string
  readonly fence: BusinessExecutionFence
}): string {
  return JSON.stringify(
    MaintenanceThreadConfiguration.parse({
      version: 1,
      database: input.database,
      generationId: input.generationId,
      fence: input.fence,
    }),
  )
}

/** The configuration as the thread uses it, with the thread's own limit on connections. */
export function readHostedMaintenanceConfiguration(text: string): HostedMaintenanceConfiguration {
  const configuration = MaintenanceThreadConfiguration.parse(JSON.parse(text))
  const { database } = configuration
  return {
    ...configuration,
    database: { ...database, poolMax: Math.min(THREAD_POOL_MAX, database.poolMax) },
  }
}

export interface HostedMaintenanceWrites {
  assertHeld(tx: PersistenceDb): Promise<void>
}

/** Both checks of one write, in this order: the installation takes writes at all (no migration or restore freeze), and the
 * daemon still holds the execution authority it started this thread under. */
export function createHostedMaintenanceWrites(input: {
  readonly barrier: Pick<HostedDatabaseWriteBarrier, 'beforeWrite'>
  readonly fence: Pick<CrewStationMutationFence, 'assertHeld'>
  readonly held: BusinessExecutionFence
}): HostedMaintenanceWrites {
  return {
    async assertHeld(tx) {
      await input.barrier.beforeWrite(tx)
      await input.fence.assertHeld(tx, input.held)
    },
  }
}
