// The persisted source is deployment-neutral; Task owns its creation and conversion (RFC-734: from
// `platform/taskRepository.ts`).
import { canonicalJson, cleanTextValues, redactGitUrl } from '@agent-workflow/shared'
import { z } from 'zod'
import type { RequestedSource, TaskRepositoryPrimarySurface } from './taskRepository'

export const REQUESTED_SOURCE_CODEC = 'requestedSource@v2' as const

const RequestedSourceSchema = z.strictObject({
  codec: z.literal(REQUESTED_SOURCE_CODEC),
  kind: z.enum(['local', 'url', 'cached-repo', 'repo-group', 'scratch', 'internal', 'inherited']),
  kindProvenance: z.enum(['epoch1-stored-fields', 'task-creation']),
  spaceKind: z.enum(['local', 'remote', 'scratch', 'internal', 'inherited']),
  repoPath: z.string(),
  repoUrl: z.string().nullable(),
  cachedRepoId: z.string().nullable(),
  repoGroupId: z.string().nullable(),
  repoGroupName: z.string().nullable(),
  requestedRef: z.strictObject({
    value: z.string(),
    provenance: z.literal('resolved-base-branch'),
  }),
  // Retained for the zero-mount historical DTO; this is not an original request ref.
  legacyBaseCommit: z.string().nullable(),
})

export type PersistedRequestedSource = z.infer<typeof RequestedSourceSchema>

export function encodeRequestedSource(source: PersistedRequestedSource): string {
  return canonicalJson(cleanTextValues(RequestedSourceSchema.parse(source)))
}

export function decodeRequestedSourceJson(json: string): PersistedRequestedSource {
  return RequestedSourceSchema.parse(JSON.parse(json) as unknown)
}

/** The II-a view is deliberately lossy; the persisted document remains intact. */
export function requestedSourceView(source: PersistedRequestedSource): RequestedSource {
  return {
    codec: 'requestedSource@v1',
    kind: source.kind === 'local' ? 'internal' : source.kind,
    cachedRepoId: source.cachedRepoId,
    repoUrl: source.repoUrl === null ? null : redactGitUrl(source.repoUrl),
    requestedRef: source.requestedRef.value,
    repoGroupId: source.repoGroupId,
    repoGroupName: source.repoGroupName,
  }
}

/** Supply the existing projection's primary input for an unmaterialized request. */
export function requestedSourcePrimary(
  source: PersistedRequestedSource,
  taskBranch: string,
): TaskRepositoryPrimarySurface {
  const view = requestedSourceView(source)
  return {
    repoPath: source.repoPath,
    repoUrl: view.repoUrl,
    cachedRepoId: source.cachedRepoId,
    baseBranch: source.requestedRef.value,
    branch: taskBranch,
    baseCommit: source.legacyBaseCommit,
  }
}

export interface TaskRequestedSourceInput {
  readonly spaceKind: PersistedRequestedSource['spaceKind']
  readonly repoPath: string
  readonly repoUrl?: string | null
  readonly cachedRepoId?: string | null
  readonly repoGroupId?: string | null
  readonly repoGroupName?: string | null
  readonly baseBranch: string
  readonly baseCommit: string | null
}

export function requestedSourceAtCreation(
  input: TaskRequestedSourceInput,
): PersistedRequestedSource {
  const kind =
    input.spaceKind !== 'remote'
      ? input.spaceKind
      : input.repoGroupId
        ? 'repo-group'
        : input.cachedRepoId
          ? 'cached-repo'
          : input.repoUrl
            ? 'url'
            : 'scratch'
  return {
    codec: REQUESTED_SOURCE_CODEC,
    kind,
    kindProvenance: 'task-creation',
    spaceKind: input.spaceKind,
    repoPath: input.repoPath,
    repoUrl: input.repoUrl ?? null,
    cachedRepoId: input.cachedRepoId ?? null,
    repoGroupId: input.repoGroupId ?? null,
    repoGroupName: input.repoGroupName ?? null,
    requestedRef: { value: input.baseBranch, provenance: 'resolved-base-branch' },
    legacyBaseCommit: input.baseCommit,
  }
}
