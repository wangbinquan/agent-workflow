// RFC-370 v3 V6 — original uploaded task inputs as task artifacts. Every file
// and the manifest naming them are `task-artifact` publications (key = artifact
// reference, scope = task id); each publication commits its hosted_task_artifacts
// row in its ready transaction. A partially retained request (files without a
// manifest) is completed by retrying the same request; the task object sweep
// releases everything once the task is gone.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { HostedObjectPublications } from '@/platform/content/hostedObjectPublications'
import { sha256Hex } from '@/platform/contracts/hash'
import type { TaskInputFiles } from '../../application/ports/taskInputFiles'
import { HOSTED_TASK_ARTIFACT_OWNER, retainHostedTaskArtifactInTx } from './taskArtifacts'

const Receipt = z
  .object({
    id: z.guid({ error: 'Invalid uuid' }).meta({ format: 'uuid' }),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().nonnegative(),
  })
  .strict()
const Manifest = z
  .object({
    version: z.literal(2),
    taskId: z.string().min(1),
    requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
    limits: z
      .object({
        perFile: z.number().int().nonnegative(),
        perRequest: z.number().int().nonnegative(),
        perCount: z.number().int().nonnegative(),
      })
      .strict(),
    files: z.array(
      z
        .object({
          inputKey: z.string().min(1),
          filename: z.string().min(1),
          declaredMime: z.string(),
          object: Receipt,
        })
        .strict(),
    ),
  })
  .strict()
const prefixOf = (taskId: string) => {
  if (!taskId || /[/\\\0\r\n]/.test(taskId) || taskId === '.' || taskId === '..')
    throw new Error('hosted-input-task-invalid')
  return `runs/${taskId}/inputs/`
}

export function createHostedTaskInputFiles(input: {
  readonly db: PersistenceDb
  readonly publications: HostedObjectPublications
}): TaskInputFiles {
  const find = async (reference: string) => {
    const { hostedTaskArtifacts } = tablesOf(input.db)
    return (
      await input.db
        .select()
        .from(hostedTaskArtifacts)
        .where(eq(hostedTaskArtifacts.reference, reference))
        .limit(1)
    )[0]
  }
  return {
    async retain(request) {
      const prefix = prefixOf(request.taskId)
      const manifestReference = `${prefix}manifest.json`
      const fileReference = (index: number) => `${prefix}files/${index}`
      const existing = await find(manifestReference)
      const objects = await input.publications.publish(
        request.files.map((file, index) => ({
          owner: HOSTED_TASK_ARTIFACT_OWNER,
          key: fileReference(index),
          scope: request.taskId,
          bytes: file.bytes,
        })),
        {
          concurrency: 4,
          async commit(tx, receipts) {
            const { hostedTaskArtifacts } = tablesOf(tx)
            const saved = await tx
              .select({ reference: hostedTaskArtifacts.reference })
              .from(hostedTaskArtifacts)
              .where(
                and(
                  eq(hostedTaskArtifacts.taskId, request.taskId),
                  // Exact, case-sensitive prefix on both engines (`LIKE` folds
                  // ASCII case on SQLite only); `substr` counts characters.
                  sql`substr(${hostedTaskArtifacts.reference}, 1, ${[...`${prefix}files/`].length}) = ${`${prefix}files/`}`,
                ),
              )
            const expected = new Set(receipts.map((_, index) => fileReference(index)))
            if (saved.some((row) => !expected.has(row.reference)))
              throw new Error('hosted-input-file-set-changed')
            for (let index = 0; index < receipts.length; index++)
              await retainHostedTaskArtifactInTx(tx, {
                reference: fileReference(index),
                taskId: request.taskId,
                object: receipts[index]!,
              })
          },
        },
      )
      const manifest = Manifest.parse({
        version: 2,
        taskId: request.taskId,
        requestDigest: request.requestDigest,
        limits: request.limits,
        files: request.files.map((file, index) => ({
          inputKey: file.inputKey,
          filename: file.filename,
          declaredMime: file.declaredMime,
          object: Receipt.parse(objects[index]),
        })),
      })
      const bytes = Buffer.from(JSON.stringify(manifest))
      if (existing && existing.digest !== sha256Hex(bytes))
        throw new Error('hosted-input-request-changed')
      await input.publications.publish(
        [
          {
            owner: HOSTED_TASK_ARTIFACT_OWNER,
            key: manifestReference,
            scope: request.taskId,
            bytes,
          },
        ],
        {
          async commit(tx, [object]) {
            await retainHostedTaskArtifactInTx(tx, {
              reference: manifestReference,
              taskId: request.taskId,
              object: object!,
            })
          },
        },
      )
    },
  }
}
