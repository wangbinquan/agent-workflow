import { MaintenanceJobKeySchema } from '@agent-workflow/shared'
import { z } from 'zod'
import { utf16Length } from '@agent-workflow/shared'

export const MAINTENANCE_PROTOCOL_VERSION = 1 as const

const SqliteMaintenanceWorkerInitSchema = z
  .object({
    type: z.literal('init'),
    version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
    catalogDigest: z.string().check(utf16Length(64)),
    dbPath: z.string().min(1),
    // Epoch 2 admits the installed history before starting the Worker. The
    // Worker never runs legacy migrations, so its retained wire field is empty.
    migrationsFolder: z.string(),
    appHome: z.string().min(1),
    sqlite: z
      .object({
        synchronous: z.enum(['NORMAL', 'FULL']),
        pageCacheMib: z.number().int().min(2),
        mmapMib: z.number().int().min(0),
        busyTimeoutMs: z.number().int().min(0).max(1_000),
      })
      .strict(),
  })
  .strict()

const PostgresqlMaintenanceWorkerInitSchema = z
  .object({
    type: z.literal('init'),
    version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
    catalogDigest: z.string().check(utf16Length(64)),
    provider: z.literal('postgresql'),
    generationId: z.string().min(1),
    appHome: z.string().min(1),
    database: z
      .object({
        provider: z.literal('postgresql'),
        urlEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        // RFC-398 derives the database name from the generation pointer's profileRef and the
        // daemon hands the Worker its whole database config. Without this key the strict frame
        // rejected every such init: the Worker never started and no maintenance ran on
        // PostgreSQL (postgresql-evidence red weekly from 2026-11-01). Same rule as the config.
        databaseName: z.string().min(1).optional(),
        poolMax: z.number().int().min(1).max(256),
        connectTimeoutMs: z.number().int().min(100).max(300_000),
        statementTimeoutMs: z.number().int().min(100).max(3_600_000),
        idleTimeoutMs: z.number().int().min(1_000).max(3_600_000),
      })
      .strict(),
  })
  .strict()

/** The legacy SQLite frame remains byte-compatible for compiled-worker
 * upgrades. PostgreSQL carries only an environment-variable reference, never
 * the connection URL/credential. */
export const MaintenanceWorkerInitSchema = z.union([
  SqliteMaintenanceWorkerInitSchema,
  PostgresqlMaintenanceWorkerInitSchema,
])

export const MaintenanceWorkerRequestSchema = z.union([
  MaintenanceWorkerInitSchema,
  z
    .object({
      type: z.literal('wake'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
    })
    .strict(),
  z
    .object({
      type: z.literal('drain'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
    })
    .strict(),
])
export type MaintenanceWorkerRequest = z.infer<typeof MaintenanceWorkerRequestSchema>

const LifecycleDeltaSchema = z
  .object({
    kind: z.literal('lifecycle-alerts'),
    alerts: z.array(
      z
        .object({
          taskId: z.string(),
          rule: z.string(),
          severity: z.enum(['warning', 'error']),
          transition: z.enum(['new', 'promoted']),
        })
        .strict(),
    ),
    resolvedTaskIds: z.array(z.string()),
  })
  .strict()

const IntentQueuedDeltaSchema = z
  .object({
    kind: z.literal('intent-queued'),
    sessionIds: z.array(z.string()),
  })
  .strict()

export const MaintenanceWorkerDeltaSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  LifecycleDeltaSchema,
  IntentQueuedDeltaSchema,
])
export type MaintenanceWorkerDelta = z.infer<typeof MaintenanceWorkerDeltaSchema>

const CountersSchema = z.record(z.string(), z.number().finite())

export const MaintenanceWorkerEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('ready'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      catalogDigest: z.string().check(utf16Length(64)),
      at: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('heartbeat'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      at: z.number().int().nonnegative(),
      activeRunId: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('active'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      runId: z.string(),
      job: MaintenanceJobKeySchema,
      startedAt: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('completed'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      runId: z.string(),
      job: MaintenanceJobKeySchema,
      outcome: z.enum(['succeeded', 'failed', 'deferred']),
      counters: CountersSchema,
      delta: MaintenanceWorkerDeltaSchema,
      finishedAt: z.number().int().nonnegative(),
      errorCode: z.string().optional(),
      errorMessage: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('degraded'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      at: z.number().int().nonnegative(),
      error: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal('drained'),
      version: z.literal(MAINTENANCE_PROTOCOL_VERSION),
      at: z.number().int().nonnegative(),
    })
    .strict(),
])
export type MaintenanceWorkerEvent = z.infer<typeof MaintenanceWorkerEventSchema>
