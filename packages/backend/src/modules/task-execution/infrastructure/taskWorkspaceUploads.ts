import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  UploadPlan,
  UploadResult,
} from '@/modules/task-execution/infrastructure/local/nativeWorkspaceUploads'
import type { WorkspaceUploadContentFactory } from '@/modules/source-control/public/types'
import { boundWorkspaceRef } from '@/modules/source-control/public/types'
import type { WorkspaceUploadResult } from '../application/ports/workspaceUploads'
import { applyWorkspaceUploads } from '../composition/workspaceUploads'
import { canonicalJson } from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { ConflictError } from '@/platform/errors/domainErrors'
import { createWorkspacePreparationJournal } from './workspacePreparationJournal'
import { withTaskExecutionWrite } from './ownedTaskExecution'
import type { TaskInputFiles } from '../application/ports/taskInputFiles'
import type { TaskLaunchUploads } from '../application/ports/taskLaunchUploads'

/**
 * RFC-527: the upload writer is one explicit choice — the deployment's upload content or, for the process interruption
 * oracle, a whole-writer substitution. Neither has a default; giving both is rejected by the type and at runtime.
 */
type TaskWorkspaceUploadWriter =
  | {
      readonly workspaceUploads: WorkspaceUploadContentFactory
      readonly write?: undefined
    }
  | {
      /** Effect substitution is used by the process interruption oracle. */
      readonly write: (plan: UploadPlan) => Promise<UploadResult>
      readonly workspaceUploads?: undefined
    }

/** Preserve the original upload writer and record its complete packed-path receipt
 * before admission. A resumed launch must not turn the same upload into "file (1)". */
export async function applyTaskWorkspaceUploads(
  input: {
    db: PersistenceDb
    taskId: string
    plan: UploadPlan
    /** RFC-527: hosted input file retention; standalone states `null`. */
    inputFiles: TaskInputFiles | null
  } & TaskWorkspaceUploadWriter,
): Promise<WorkspaceUploadResult> {
  const requestDigest = sha256Hex(
    canonicalJson({
      worktreePath: input.plan.worktreePath,
      inputsSubdir: input.plan.inputsSubdir ?? null,
      defs: [...input.plan.defs],
      files: input.plan.files.map((file) => ({
        inputKey: file.inputKey,
        filename: file.filename,
        declaredMime: file.declaredMime,
        bytes: sha256Hex(file.bytes),
      })),
      limits: input.plan.limits,
    }),
  )
  const journal = createWorkspacePreparationJournal(input.db)
  const prepared = await journal.read(input.taskId)
  if (
    prepared === null ||
    prepared.lane !== 'pre-materialized' ||
    prepared.state !== 'prepared' ||
    prepared.admittedTaskId !== null
  )
    throw new ConflictError(
      'workspace-preparation-owner-changed',
      'uploads require an unadmitted artifact',
    )
  const receipt = JSON.parse(prepared.artifactJson!) as {
    uploadPlan?: { requestDigest: string; placements: string[] }
    uploads?: { requestDigest: string; packedByKey: Array<[string, string[]]> }
  }
  if (receipt.uploads !== undefined && receipt.uploads.requestDigest !== requestDigest)
    throw new ConflictError('workspace-upload-request-mismatch', 'workspace upload request changed')
  if (receipt.uploadPlan !== undefined && receipt.uploadPlan.requestDigest !== requestDigest)
    throw new ConflictError('workspace-upload-request-mismatch', 'workspace upload request changed')
  if (input.inputFiles !== null)
    await input.inputFiles.retain({
      taskId: input.taskId,
      requestDigest,
      files: input.plan.files,
      limits: input.plan.limits,
    })
  if (receipt.uploads !== undefined) {
    if (receipt.uploads.requestDigest !== requestDigest)
      throw new ConflictError(
        'workspace-upload-request-mismatch',
        'workspace upload request changed',
      )
    return { packedByKey: new Map(receipt.uploads.packedByKey) }
  }
  if (receipt.uploadPlan !== undefined && receipt.uploadPlan.requestDigest !== requestDigest)
    throw new ConflictError('workspace-upload-request-mismatch', 'workspace upload request changed')
  if (typeof input.write === 'function' && input.workspaceUploads !== undefined)
    throw new TypeError(
      'Workspace uploads cannot select a content factory and a whole writer override',
    )
  let version = prepared.version
  const placements = [...(receipt.uploadPlan?.placements ?? [])]
  const plan: UploadPlan = {
    ...input.plan,
    recovery: {
      placement: (index) => placements[index] ?? null,
      async reserve(index, filename) {
        if (index !== placements.length) throw new Error('workspace-upload-sequence-changed')
        placements.push(filename)
        await withTaskExecutionWrite(input.db, async (tx) => {
          const saved = await createWorkspacePreparationJournal(tx).checkpointUploadPlan({
            id: input.taskId,
            expectedVersion: version,
            ownerFence: prepared.ownerFence,
            requestDigest,
            placements,
            now: Date.now(),
          })
          if (saved === null) throw new Error('workspace-preparation-owner-changed')
          version = saved.version
        })
      },
    },
  }
  const result =
    input.write === undefined || input.write === null
      ? await applyWorkspaceUploads(
          {
            workspace: {
              // RFC-727: bound by the launch's upload rule — uploads run only when the preparation succeeded
              // (`earlyError === null`) and was not deferred (`application/launch/rootTaskLaunch.ts`). RFC-729: a
              // borrowed scene arrives branded through the host-launch ports, but the native upload plan's root is
              // still a string (and a deferred root is `''`), so the mint stays.
              workspaceRef: boundWorkspaceRef(plan.worktreePath),
              generation: String(prepared.ownerFence),
              version: String(prepared.version),
            },
            defs: plan.defs,
            files: plan.files,
            limits: plan.limits,
            ...(plan.inputsSubdir === undefined ? {} : { inputsSubdir: plan.inputsSubdir }),
            recovery: plan.recovery,
          },
          input.workspaceUploads,
        )
      : await input.write(plan)
  await withTaskExecutionWrite(input.db, async (tx) => {
    if (
      (await createWorkspacePreparationJournal(tx).completeUploads({
        id: input.taskId,
        expectedVersion: version,
        ownerFence: prepared.ownerFence,
        requestDigest,
        packedByKey: [...result.packedByKey],
        now: Date.now(),
      })) === null
    )
      throw new Error('workspace-preparation-owner-changed')
  })
  return result
}

/**
 * RFC-486: the launch kernel's upload port. Binds the database, the workspace upload content and the input file store
 * that the launch dependencies used to carry, and forwards each landing to `applyTaskWorkspaceUploads` unchanged.
 */
export function createTaskLaunchUploads(
  dependencies: Readonly<{
    db: PersistenceDb
    workspaceUploads: WorkspaceUploadContentFactory
    inputFiles: TaskInputFiles | null
  }>,
): TaskLaunchUploads {
  return Object.freeze<TaskLaunchUploads>({
    apply: async ({ taskId, plan }) =>
      await applyTaskWorkspaceUploads({
        db: dependencies.db,
        taskId,
        workspaceUploads: dependencies.workspaceUploads,
        inputFiles: dependencies.inputFiles,
        plan,
      }),
  })
}
