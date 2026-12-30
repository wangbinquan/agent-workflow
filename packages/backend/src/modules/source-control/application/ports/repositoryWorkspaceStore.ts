import type {
  RepoAutoRefreshFilter,
  RepoListView,
  RepoSubmoduleFilter,
} from '@agent-workflow/shared'

export interface CachedRepositoryRecord {
  readonly id: string
  readonly urlHash: string
  readonly urlEnc: string | null
  readonly urlRedacted: string | null
  readonly localPath: string
  readonly defaultBranch: string | null
  readonly lastFetchedAt: number
  readonly createdAt: number
  readonly hasSubmodules: boolean | null
  readonly lastSubmoduleSyncOk: boolean | null
  readonly lastSubmoduleSyncError: string | null
  readonly lastAutoRefreshAt: number | null
}

export type CachedRepositoryPatch = Partial<
  Pick<
    CachedRepositoryRecord,
    | 'urlHash'
    | 'urlEnc'
    | 'urlRedacted'
    | 'localPath'
    | 'defaultBranch'
    | 'lastFetchedAt'
    | 'hasSubmodules'
    | 'lastSubmoduleSyncOk'
    | 'lastSubmoduleSyncError'
    | 'lastAutoRefreshAt'
  >
>

export interface CachedRepositoryPageQuery {
  readonly q?: string
  readonly view?: RepoListView
  readonly submodules?: RepoSubmoduleFilter
  readonly autoRefresh?: RepoAutoRefreshFilter
  readonly cursor?: { readonly lastFetchedAt: number; readonly id: string }
  readonly limit: number
}

export interface CachedRepositoryPageRecords {
  readonly rows: readonly CachedRepositoryRecord[]
  readonly hasMore: boolean
  readonly referenceCounts: ReadonlyMap<string, number>
  readonly facets: {
    readonly all: number
    readonly referenced: number
    readonly attention: number
    readonly unused: number
  }
}

export interface RepositoryCredentialTaskRepoRecord {
  readonly taskId: string
  readonly ordinal: number
  readonly repoUrl: string | null
  readonly cachedRepoId: string | null
  readonly submoduleInitError: string | null
}

export interface RepositoryCredentialTaskRecord {
  readonly id: string
  readonly repoUrl: string | null
  readonly cachedRepoId: string | null
}

export interface RepositoryScheduleRecord {
  readonly id: string
  readonly name: string
  readonly launchPayload: string
  readonly enabled: boolean
}

export interface RepositoryCredentialSealingSnapshot {
  readonly cachedRepos: readonly CachedRepositoryRecord[]
  readonly taskRepos: readonly RepositoryCredentialTaskRepoRecord[]
  readonly tasks: readonly RepositoryCredentialTaskRecord[]
  readonly schedules: readonly RepositoryScheduleRecord[]
}

export interface RepositoryCredentialSealingMutation {
  readonly cachedRepoUpdates: readonly {
    readonly id: string
    readonly patch: CachedRepositoryPatch
  }[]
  readonly taskRepoUpdates: readonly {
    readonly taskId: string
    readonly ordinal: number
    readonly patch: Partial<
      Pick<RepositoryCredentialTaskRepoRecord, 'cachedRepoId' | 'repoUrl' | 'submoduleInitError'>
    >
  }[]
  readonly taskUpdates: readonly {
    readonly id: string
    readonly patch: Partial<Pick<RepositoryCredentialTaskRecord, 'cachedRepoId' | 'repoUrl'>>
  }[]
  readonly scheduleUpdates: readonly {
    readonly id: string
    readonly launchPayload: string
  }[]
}

export interface RepositoryGroupRecord {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly version: number
  readonly createdByUserId: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly schemaVersion: number
}

export interface RepositoryGroupNodeRecord {
  readonly groupId: string
  readonly path: string
  readonly attachmentKind: 'repo' | 'group' | null
  readonly cachedRepoId: string | null
  readonly ref: string
  readonly subdir: string
  readonly childGroupId: string | null
  readonly readonly: boolean
}

export interface RepositoryGroupSnapshot {
  readonly groups: readonly RepositoryGroupRecord[]
  readonly nodes: readonly RepositoryGroupNodeRecord[]
  readonly repoUrls: ReadonlyMap<string, string | null>
}

/** A layout reads descendants; replacing a group also validates every ancestor's other branches. */
export type RepositoryGroupGraphScope =
  | { readonly kind: 'all' }
  | {
      readonly kind: 'reachable'
      readonly rootIds: readonly string[]
      readonly ancestorsOf?: string
    }

export interface RepositoryGroupGraphQuery {
  readonly scope: RepositoryGroupGraphScope
  /** Direct repository attachments in an unsaved draft. */
  readonly additionalCachedRepoIds?: readonly string[]
}

export type RepositoryGroupIndexEntry = Pick<RepositoryGroupRecord, 'id' | 'name' | 'version'>

export interface RepositoryGroupReferences {
  readonly groups: readonly Pick<RepositoryGroupRecord, 'id' | 'name'>[]
  /** Enabled candidates only; the application retains the exact launch-payload interpretation. */
  readonly schedules: readonly RepositoryScheduleRecord[]
}

export type RepositoryGroupWriteResult =
  | { readonly status: 'ok'; readonly version: number }
  | { readonly status: 'missing' }
  | { readonly status: 'name-conflict' }
  | { readonly status: 'stale'; readonly actualVersion: number }
  | { readonly status: 'graph-stale' }

export type RepositoryGroupDeleteResult =
  | {
      readonly status: 'ok'
      readonly archivedMemories: number
      readonly detachedReferences: number
      readonly disabledSchedules: number
    }
  | { readonly status: 'graph-stale' }

/**
 * Provider-neutral persistence boundary for cached repositories, repository
 * groups, credential sealing and worktree projections.  Implementations own
 * all Drizzle/provider mechanics; services receive only Promise records.
 */
export interface RepositoryWorkspaceStore {
  /** Stable runtime identity for in-process coalescing and volatile credentials. */
  readonly runtimeIdentity: object

  findCachedRepoByHash(hash: string): Promise<CachedRepositoryRecord | null>
  findCachedRepoById(id: string): Promise<CachedRepositoryRecord | null>
  insertCachedRepo(record: CachedRepositoryRecord): Promise<boolean>
  updateCachedRepo(
    id: string,
    patch: CachedRepositoryPatch,
    expectedUrlHash?: string,
  ): Promise<boolean>
  countCachedRepos(): Promise<number>
  listCachedRepos(): Promise<readonly CachedRepositoryRecord[]>
  cachedRepoReferenceCount(id: string): Promise<number>
  cachedRepoReferenceCounts(ids: readonly string[]): Promise<ReadonlyMap<string, number>>
  listCachedRepoPage(query: CachedRepositoryPageQuery): Promise<CachedRepositoryPageRecords>
  /** Retire this database's cached facets and in-flight page reads — for every store on it (RFC-548). */
  invalidateCachedRepoFacets(): void
  /** The mirrors somebody fetched since `freshAfter`: the ones the automatic refresh keeps fresh. */
  listCachedReposInUse(input: {
    readonly freshAfter: number
  }): Promise<
    readonly Pick<
      CachedRepositoryRecord,
      'id' | 'urlRedacted' | 'lastFetchedAt' | 'lastAutoRefreshAt'
    >[]
  >
  stampAutoRefreshed(ids: readonly string[], at: number): Promise<void>
  listKnownRepositoryPaths(): Promise<readonly string[]>
  groupsReferencingRepo(id: string): Promise<readonly { id: string; name: string }[]>
  deleteCachedRepoAndDetachGroups(id: string): Promise<void>

  readCredentialSealingSnapshot(): Promise<RepositoryCredentialSealingSnapshot>
  applyCredentialSealingMutation(mutation: RepositoryCredentialSealingMutation): Promise<void>
  compactAfterCredentialScrub(): Promise<void>

  readRepositoryGroupGraph(query: RepositoryGroupGraphQuery): Promise<RepositoryGroupSnapshot>
  findRepositoryGroup(id: string): Promise<Pick<RepositoryGroupRecord, 'id' | 'version'> | null>
  readRepositoryGroupIndex(): Promise<readonly RepositoryGroupIndexEntry[]>
  readRepositoryGroupMemoryCounts(
    groupIds: readonly string[] | 'all',
  ): Promise<ReadonlyMap<string, number>>
  readRepositoryGroupReferences(id: string): Promise<RepositoryGroupReferences>
  createRepositoryGroup(
    group: RepositoryGroupRecord,
    nodes: readonly RepositoryGroupNodeRecord[],
  ): Promise<'created' | 'name-conflict'>
  updateRepositoryGroup(input: {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly expectedVersion?: number
    /** Optimistic graph snapshot used to preserve cycle/ancestor validation
     * across the application-to-transaction boundary. */
    readonly expectedGraphVersions: readonly {
      readonly id: string
      readonly version: number
    }[]
    readonly updatedAt: number
    readonly nodes: readonly RepositoryGroupNodeRecord[]
  }): Promise<RepositoryGroupWriteResult>
  deleteRepositoryGroup(input: {
    readonly id: string
    readonly scheduleIds: readonly string[]
    readonly expectedGraphVersions: readonly {
      readonly id: string
      readonly version: number
    }[]
  }): Promise<RepositoryGroupDeleteResult>
}
