import { z } from 'zod'

// RFC-370 v3 V5: a hosted backup is one database archive in CrewStation object
// storage. Task workspaces are not part of it (they live on platform volumes).
export const HostedBackupEntrySchema = z
  .object({
    id: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    kind: z.enum(['manual', 'scheduled']),
    state: z.enum(['building', 'ready', 'failed', 'released']),
    createdAt: z.number().int().nonnegative(),
    sizeBytes: z.number().int().nonnegative().nullable(),
    protected: z.boolean(),
  })
  .strict()
export const HostedBackupCatalogSchema = z
  .object({
    backups: z.array(HostedBackupEntrySchema).max(100),
    hasMore: z.boolean(),
  })
  .strict()
/** Catalog facts of a backup whose archive object was downloaded and read back
 * (RFC-718): its bytes match the recorded size and digest, the gzip and tar are
 * intact, and the archive's manifest and hosted sidecar agree with the catalog.
 * A missing object is `backup-archive-unavailable`, anything else wrong is
 * `backup-archive-damaged`. The restore Job verifies the bytes again. */
export const HostedBackupVerificationSchema = z
  .object({
    backupId: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    verifiedAt: z.number().int().nonnegative(),
    reference: z.string().min(1),
    schemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sourceGenerationId: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
    workflows: z.number().int().nonnegative(),
    skills: z.number().int().nonnegative(),
  })
  .strict()
export type HostedBackupCatalog = z.infer<typeof HostedBackupCatalogSchema>
export type HostedBackupVerification = z.infer<typeof HostedBackupVerificationSchema>

export const HostedBackupIdSchema = z
  .object({ backupId: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }) })
  .strict()
export type HostedBackupId = z.infer<typeof HostedBackupIdSchema>

/** RFC-718: `DELETE /api/backup/:backupId` (hosted only) — the completed backup was released. */
export const HostedBackupDeletionSchema = z
  .object({
    backupId: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    state: z.literal('released'),
  })
  .strict()
export type HostedBackupDeletion = z.infer<typeof HostedBackupDeletionSchema>
