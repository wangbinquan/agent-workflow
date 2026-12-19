// RFC-550 (RFC-294 S9): the runtime contracts of the backup / restore DTOs. They sat on `public/types` without any other
// module reading them; the DTO types inferred from them stay public, except the two only this module consumes
// (`CancelStagedRestoreResult`, `RecoveryStatusView`), which RFC-576 infers here.
import { z } from 'zod'
import { DATABASE_PROVIDERS } from '@/platform/persistence/databaseProviders'
import { OperationRequestContextSchema } from '../domain/operationRequest'

const restoredComponentsSchema = z
  .object({ db: z.boolean(), config: z.boolean(), skills: z.boolean() })
  .strict()

const pendingRestoreViewSchema = z
  .object({
    requestedAt: z.number(),
    stagedBytes: z.number().nonnegative().nullable(),
    noMigrate: z.boolean(),
    skipIntegrityCheck: z.boolean(),
  })
  .strict()

/** RFC-715: the open (or most recent) restore operation — id, phase, generations, failure and what to do next. */
export const restoreOperationViewSchema = z
  .object({
    operationId: z.string(),
    mode: z.enum(['cold', 'staged']),
    provider: z.enum(['sqlite', 'postgresql']),
    phase: z.enum(['accepted', 'staged', 'replaced', 'verified']),
    status: z.enum(['open', 'verified', 'canceled', 'rolled-back']),
    previousGenerationId: z.string().nullable(),
    generationId: z.string(),
    acceptedAt: z.number(),
    stagedAt: z.number().nullable(),
    replacedAt: z.number().nullable(),
    verifiedAt: z.number().nullable(),
    endedAt: z.number().nullable(),
    endReason: z.enum(['requested', 'stale-binding', 'rollback']).nullable(),
    owner: z.object({ pid: z.number(), host: z.string(), at: z.number() }).strict().nullable(),
    failure: z
      .object({
        phase: z.string(),
        step: z.string(),
        code: z.string(),
        message: z.string(),
        at: z.number(),
      })
      .strict()
      .nullable(),
    cancelable: z.boolean(),
    rollbackEligible: z.boolean(),
    guidance: z.string().nullable(),
    /** RFC-723: the request that accepted the operation (absent when its journal recorded none). */
    request: OperationRequestContextSchema.optional(),
  })
  .strict()
export type RestoreOperationView = z.infer<typeof restoreOperationViewSchema>

const failedRestoreViewSchema = z
  .object({
    dir: z.string(),
    failedAt: z.number().nullable(),
    error: z.string().nullable(),
  })
  .strict()

export const requestBackupInputSchema = z.object({ includeWorktrees: z.boolean() }).strict()

export const backupResultViewSchema = z
  .object({
    path: z.string(),
    sizeBytes: z.number().nonnegative(),
    contents: z
      .object({
        workflows: z.number().int().nonnegative(),
        skills: z.number().int().nonnegative(),
        db: z.boolean(),
        config: z.boolean(),
      })
      .strict(),
    /** RFC-716 (additive): the backup's id and the archive's digest (a restore's `artifactDigest`). */
    backupId: z.string().min(1),
    archiveDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()

/** RFC-716: one archive of the local catalog (`backup list --json`, standalone `GET /api/backup/local`). */
export const localBackupEntryViewSchema = z
  .object({
    name: z.string(),
    kind: z
      .enum(['manual', 'scheduled', 'auto', 'pre-migration', 'pre-restore', 'pre-restore-fs'])
      .nullable(),
    state: z.enum(['verified', 'unreceipted', 'damaged']),
    checked: z.boolean(),
    restorable: z.boolean(),
    reason: z.string().nullable(),
    createdAt: z.number(),
    sizeBytes: z.number().int().nonnegative(),
    backupId: z.string().nullable(),
    archiveDigest: z.string().nullable(),
    verifiedAt: z.number().nullable(),
    provider: z.enum(DATABASE_PROVIDERS).nullable(),
  })
  .strict()

const localBackupAttemptViewSchema = z
  .object({
    backupId: z.string(),
    kind: z.string(),
    outcome: z.enum(['failed', 'interrupted']),
    phase: z.enum(['requested', 'staged', 'archived', 'verified', 'published']),
    startedAt: z.number(),
    endedAt: z.number(),
    error: z.object({ code: z.string(), message: z.string() }).strict(),
  })
  .strict()

/** RFC-716: the standalone backup catalog (its own contract — the hosted catalog is hosted-shaped). */
export const localBackupCatalogViewSchema = z
  .object({
    backups: z.array(localBackupEntryViewSchema),
    attempts: z.array(localBackupAttemptViewSchema),
    temporaries: z
      .object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() })
      .strict(),
  })
  .strict()
export type LocalBackupCatalogView = z.infer<typeof localBackupCatalogViewSchema>

export const restorePlanOptionsSchema = z.object({ skipIntegrityCheck: z.boolean() }).strict()

export const restorePlanViewSchema = z
  .object({
    backupKind: z.string().nullable(),
    backupMigrationCreatedAt: z.number().nullable(),
    binaryMigrationCreatedAt: z.number(),
    direction: z.enum(['same', 'forward', 'downgrade']),
    /** RFC-716: the backup the archive's digest names (its receipt), or null (no receipt matches). */
    receipt: z
      .object({ backupId: z.string(), kind: z.string(), verifiedAt: z.number() })
      .strict()
      .nullable(),
  })
  .strict()

export const stageRestoreOptionsSchema = z
  .object({
    noSafetyBackup: z.boolean(),
    noMigrate: z.boolean(),
    skipIntegrityCheck: z.boolean(),
  })
  .strict()

export const stageRestoreResultSchema = z
  .object({
    direction: z.enum(['same', 'forward', 'downgrade']),
    /** RFC-715: the staged operation; `duplicate` = this backup was already restored onto this generation. */
    operationId: z.string(),
    outcome: z.enum(['accepted', 'duplicate']),
  })
  .strict()

export const cancelStagedRestoreResultSchema = z.object({ cleared: z.boolean() }).strict()
/** RFC-576: inferred here, not on `public/types` — only this module's operations and HTTP bindings use it. */
export type CancelStagedRestoreResult = z.infer<typeof cancelStagedRestoreResultSchema>

export const activateLocalRestoreOptionsSchema = z
  .object({
    noSafetyBackup: z.boolean(),
    noMigrate: z.boolean(),
    skipIntegrityCheck: z.boolean(),
  })
  .strict()

export const localRestoreActivationSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('completed'),
      direction: z.enum(['same', 'forward', 'downgrade']),
      safetyBackupPath: z.string().nullable(),
      migrated: z.boolean(),
      restored: restoredComponentsSchema,
      /** RFC-715: the verified operation; `duplicate` = already restored onto this generation, nothing done again. */
      operationId: z.string(),
      outcome: z.enum(['completed', 'duplicate']),
      generationId: z.string(),
      previousGenerationId: z.string().nullable(),
    })
    .strict(),
  z.object({ status: z.literal('daemon-running'), pid: z.number().int().positive() }).strict(),
  z.object({ status: z.literal('lock-unavailable') }).strict(),
])

export const recoveryStatusViewSchema = z
  .object({
    pending: pendingRestoreViewSchema.nullable(),
    failed: z.array(failedRestoreViewSchema),
    operation: restoreOperationViewSchema.nullable(),
  })
  .strict()
/** RFC-576: inferred here, not on `public/types` — only this module's operations and HTTP bindings use it. */
export type RecoveryStatusView = z.infer<typeof recoveryStatusViewSchema>
