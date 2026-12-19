import { contentRefColumns } from '@/platform/content/contentStore'
import { readDatabaseContent } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { taskReadColumns } from '../taskRepositorySql'
// RFC-370 v3 V6 — what a hosted task archive move captures for `runs/<task>`
// and `logs/<task>`: object-backed task artifacts, review documents and node
// event chunks (linked by object id), plus the task's work-volume files
// (enumerated in the task image, uploaded once).
import type {
  CrewStationStreamObjectStorage,
  HostedStoredObject,
} from '@/platform/crewstation/objectStorage'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { isTaskWorkspaceUnbound } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { HostedArchiveFile, HostedArchiveSources } from './taskArchiveContent'
import type { WorkspaceLocations } from '@/modules/source-control/public/participants'
import { hostedVolumeLocation } from './hostedVolumeLocation'

export function createHostedTaskArchiveSources(input: {
  readonly db: PersistenceDb
  readonly objects: Pick<CrewStationStreamObjectStorage, 'open'>
  readonly helper: WorkspaceHelper
  /** RFC-725: Source Control's last-hop interpretation (replacing the `locate` / `reference` closures). */
  readonly locations: WorkspaceLocations
  readonly workspaces: { find(taskId: string): Promise<unknown | null> }
  readonly openFile: (reference: string) => Promise<ReadableStream<Uint8Array>>
  readonly reviewFiles: (
    taskId: string,
  ) => Promise<readonly { reference: string; object: HostedStoredObject }[]>
  readonly eventFiles?: (
    taskId: string,
  ) => Promise<readonly { path: string; object: HostedStoredObject }[]>
}): HostedArchiveSources {
  const sources = async (kind: 'runs' | 'logs', taskId: string) => {
    const files = new Map<string, HostedArchiveFile>()
    const prefix = `${kind}/${taskId}/`
    const addObject = (reference: string, object: HostedStoredObject) => {
      if (!reference.startsWith(prefix)) throw new Error('hosted-archive-object-owner-mismatch')
      const path = reference.slice(prefix.length)
      files.set(path, {
        path,
        sha256: object.sha256,
        size: object.size,
        object,
        open: () => input.objects.open(object),
      })
    }
    if (kind === 'runs') {
      const { hostedTaskArtifacts } = tablesOf(input.db)
      for (const row of await input.db
        .select()
        .from(hostedTaskArtifacts)
        .where(eq(hostedTaskArtifacts.taskId, taskId))) {
        const ref = contentRefColumns.decode(row.contentRefJson, row.contentInlineBytes)
        if (ref === null) throw new Error('hosted-artifact-content-missing')
        if (ref.kind === 'object') {
          if (
            ref.location.codec !== 'hosted-object-id' ||
            typeof ref.location.value !== 'string' ||
            ref.sha256 === null ||
            ref.size === null
          )
            throw new Error('hosted-artifact-object-invalid')
          addObject(row.reference, { id: ref.location.value, sha256: ref.sha256, size: ref.size })
        } else {
          const bytes = await readDatabaseContent(input.db, ref)
          const path = row.reference.slice(prefix.length)
          files.set(path, {
            path,
            sha256: row.digest,
            size: row.size,
            open: () => new Blob([Uint8Array.from(bytes)]).stream(),
          })
        }
      }
      for (const file of await input.reviewFiles(taskId)) addObject(file.reference, file.object)
    }
    if (kind === 'logs')
      for (const file of (await input.eventFiles?.(taskId)) ?? [])
        addObject(`${prefix}${file.path}`, file.object)
    const { tasks } = tablesOf(input.db)
    const task = (
      await input.db
        .select({ workspace: taskReadColumns(input.db).worktreePath })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    )[0]
    // RFC-395 II-a A2: retain the absent-row fallback and use the shared empty-root predicate.
    const hasWorkspace = task !== undefined && !isTaskWorkspaceUnbound(task.workspace)
    const owner = hasWorkspace
      ? hostedVolumeLocation(input.locations, task.workspace).taskId
      : taskId
    const workspace = await input.workspaces.find(owner)
    if (hasWorkspace && !workspace) throw new Error('hosted-archive-source-volume-unavailable')
    let exists = files.size > 0
    if (workspace) {
      const snapshot = await input.helper.call<{
        exists: boolean
        files: { path: string; size: number; sha256: string }[]
      }>(owner, 'archive-task-files', { kind, taskId })
      exists ||= snapshot.exists
      for (const file of snapshot.files) {
        const prior = files.get(file.path)
        if (prior) {
          // The same bytes already exist as an object: link that object.
          if (prior.sha256 !== file.sha256 || prior.size !== file.size)
            throw new Error('hosted-archive-source-collision')
          continue
        }
        const reference = input.locations.reference(owner, `/work/${kind}/${taskId}/${file.path}`)
        files.set(file.path, { ...file, open: () => input.openFile(reference) })
      }
    }
    return { exists, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)) }
  }
  return {
    exists: async (kind, taskId) => (await sources(kind, taskId)).exists,
    snapshot: async (kind, taskId) => (await sources(kind, taskId)).files,
  }
}
