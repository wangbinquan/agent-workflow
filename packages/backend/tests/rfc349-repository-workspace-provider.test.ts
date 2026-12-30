// RFC-747: the refresh loop reads every repository in use, not only those whose turn has come.
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { createEpoch2PostgresqlMetadata } from './helpers/epoch2PostgresqlMetadata'
import { withNativeTransactions } from './helpers/nativeTransactions'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describeEachProvider } from './helpers/eachProvider'
import { composeRepositoryWorkspaceOperations } from '@/modules/source-control/composition'
import { DrizzleRepositoryWorkspaceStore } from '@/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
  PostgresqlReservedConnection,
  SqlRows,
} from '@/platform/persistence/postgresqlRuntime'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

function rows(direct: readonly Record<string, unknown>[] = []): SqlRows {
  return Object.assign(Promise.resolve(Object.assign([...direct], { count: direct.length })), {
    async values() {
      return []
    },
  })
}

function postgresqlFixture(): {
  readonly store: DrizzleRepositoryWorkspaceStore
  readonly executions: string[]
} {
  const executions: string[] = []
  const epoch2Metadata = createEpoch2PostgresqlMetadata()
  const execute = (query: string): SqlRows => {
    executions.push(query)
    const metadata = epoch2Metadata(query)
    if (metadata) return metadata
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(query)) return rows()
    if (query.includes('generations')) {
      return rows([{ generation_id: 'dbg_repository_workspace' }])
    }
    if (/^\s*select count\(\*\)/i.test(query)) return rows([{ count: 1 }])
    return rows(/^\s*(DELETE|INSERT|UPDATE)/i.test(query) ? [{}] : [])
  }
  const connection: PostgresqlReservedConnection = withNativeTransactions({
    unsafe: execute,
    release() {},
  })
  const pool: PostgresqlPool = {
    async reserve() {
      return connection
    },
    unsafe: execute,
    async close() {},
  }
  const runtime: PostgresqlDatabaseRuntime = {
    provider: 'postgresql',
    generationId: 'dbg_repository_workspace',
    providerPool: () => pool,
    async health() {
      throw new Error('not used')
    },
    async readiness() {
      throw new Error('not used')
    },
    async acquireMigrationAdvisoryLock() {
      throw new Error('not used')
    },
    async close() {},
  }
  return {
    store: new DrizzleRepositoryWorkspaceStore(
      createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      composeRepositoryWorkspacePorts(
        createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      ),
    ),
    executions,
  }
}

describe('RFC-349 repository workspace provider boundary', () => {
  test('production consumers contain no database mechanism and PostgreSQL has a native adapter', () => {
    const production = [
      // RFC-638: `services/repoCredentials.ts` split by layer into source-control.
      'modules/source-control/application/repositoryCredentialSealing.ts',
      'modules/source-control/infrastructure/repositoryUrlSealing.ts',
      'modules/source-control/infrastructure/local/repositoryBatchImport.ts',
      'modules/source-control/infrastructure/local/repositoryMirrorCache.ts',
      'modules/source-control/application/repositoryGroups.ts',
      'modules/source-control/infrastructure/local/repositoryMirrorAutoRefresh.ts',
      // RFC-453: moved from services/worktreeFileContent.ts.
      'modules/workspace-insight/application/fileContent.ts',
      // RFC-578: the three repository routes moved into source-control's inbound layer.
      'modules/source-control/inbound/http/cachedRepoRoutes.ts',
      'modules/source-control/inbound/http/repoGroupRoutes.ts',
      'modules/source-control/inbound/http/repoRoutes.ts',
      // RFC-582: the worktree-file binding moved into task-execution's inbound layer.
      'modules/task-execution/inbound/http/worktreeFilesRoutes.ts',
    ]
    for (const path of production) {
      const source = readFileSync(resolve(import.meta.dir, '..', 'src', path), 'utf8')
      expect(source).not.toMatch(/from ['"]@\/platform\/persistence\/sqlite(?:\/|['"])/)
      expect(source).not.toMatch(/from ['"]drizzle-orm(?:\/|['"])/)
      expect(source).not.toContain('bun:sqlite')
    }

    const postgresql = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src/modules/source-control/infrastructure/repositoryWorkspaceStore.ts',
      ),
      'utf8',
    )
    expect(postgresql).toContain('PersistenceDb')
    expect(postgresql).not.toMatch(/as\s+(?:unknown\s+as\s+)?DbClient/)
    expect(postgresql).not.toContain('createInMemoryDb')
    expect(postgresql).not.toContain('deasync')
  })

  test('PostgreSQL adapter emits native unqualified mutation columns behind the same port', async () => {
    const fixture = postgresqlFixture()
    await expect(
      fixture.store.insertCachedRepo({
        id: 'repo-pg',
        urlHash: 'hash-pg',
        urlEnc: null,
        urlRedacted: 'https://example.test/acme/pg.git',
        localPath: '/cache/repo-pg',
        defaultBranch: 'main',
        lastFetchedAt: 200,
        createdAt: 100,
        hasSubmodules: false,
        lastSubmoduleSyncOk: null,
        lastSubmoduleSyncError: null,
        lastAutoRefreshAt: null,
      }),
    ).resolves.toBeTrue()
    await expect(fixture.store.countCachedRepos()).resolves.toBe(1)
    const insert = fixture.executions.find((query) => /^\s*insert into/i.test(query))
    expect(insert).toMatch(/insert into "agent_workflow"\."cached_repos" \(\s*"id", "url_hash"/i)
    expect(insert).not.toContain('("cached_repos"."id"')
    expect(fixture.executions.some((query) => query.includes('generations'))).toBeTrue()
  })

  // RFC-349 —— 这条守卫来自托管取证跑（真外置 PostgreSQL）：`/api/cached-repos`
  // 与 `/api/overview` 的分面统计在 `postgresql-normal` / `postgresql-maintenance`
  // 两个相位共打出 563 次
  // `argument of OR must be type boolean, not type integer` —— 全是 500。
  // 成因是 referenced 谓词在「没有定时任务引用」时用 `sql\`0\`` 当 OR 的一个分支：
  // SQLite 把 0 当 false，PostgreSQL 不接受整数做布尔。两个 dialect 都认的字面量
  // 是 `false`（drizzle 自己的空 `inArray` 也是这么发的）。
  test('the cached-repo facet predicate uses a boolean literal both dialects accept', async () => {
    const fixture = postgresqlFixture()
    // RFC-395 O1: facets use the owner-provided reference set; its empty predicate
    // now reaches SQL through the referenced page filter, before ORDER BY/LIMIT.
    await fixture.store.listCachedRepoPage({ limit: 20, view: 'referenced' })

    const facets = fixture.executions.find(
      (query) => query.includes('ORDER BY') && query.includes('LIMIT'),
    )
    expect(facets).toBeDefined()
    // The empty-set literal for "no scheduled task references this repo". RFC-349:
    // PostgreSQL types `0` as integer and rejects the whole statement the moment it
    // lands in a boolean position — that arm read `or 0` before, and reads
    // `WHERE 0 and …` after the W8-T26 reshape, so the guard follows the literal
    // rather than the surrounding operator. `false` is what both dialects accept,
    // and what drizzle's own empty `inArray` emits.
    expect(facets).toContain('WHERE false')
    expect(facets).not.toMatch(/\b(?:where|or|and)\s+0\b/i)
  })
})

describeEachProvider('RFC-349 repository workspace provider boundary', (harness) => {
  test('SQLite adapter preserves cache paging, due selection and group transactions', async () => {
    const db = harness.db
    const store = new DrizzleRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db))
    const inserted = await store.insertCachedRepo({
      id: 'repo-1',
      urlHash: 'hash-1',
      urlEnc: null,
      urlRedacted: 'https://example.test/acme/repo.git',
      localPath: '/cache/repo-1',
      defaultBranch: 'main',
      lastFetchedAt: 200,
      createdAt: 100,
      hasSubmodules: true,
      lastSubmoduleSyncOk: false,
      lastSubmoduleSyncError: 'submodule failed',
      lastAutoRefreshAt: null,
    })
    expect(inserted).toBeTrue()
    expect(
      await store.insertCachedRepo({ ...(await store.findCachedRepoById('repo-1'))! }),
    ).toBeFalse()

    expect(await store.findCachedRepoByHash('hash-1')).toMatchObject({
      id: 'repo-1',
      hasSubmodules: true,
      lastSubmoduleSyncOk: false,
    })
    const operations = composeRepositoryWorkspaceOperations(store, undefined)
    expect(await operations.overviewQueries.countCachedRepositories()).toBe(1)
    expect(await operations.backupPreparation.prepare({ blockOnCredentialedPath: true })).toEqual({
      sealed: 0,
      linked: 0,
      scrubbed: 0,
    })
    expect(await store.listKnownRepositoryPaths()).toEqual(['/cache/repo-1'])
    expect(await store.listCachedReposInUse({ freshAfter: 200 })).toEqual([
      {
        id: 'repo-1',
        urlRedacted: 'https://example.test/acme/repo.git',
        lastFetchedAt: 200,
        lastAutoRefreshAt: null,
      },
    ])
    expect(await store.listCachedReposInUse({ freshAfter: 201 })).toEqual([])

    const page = await store.listCachedRepoPage({ view: 'attention', limit: 20 })
    expect(page.rows.map((row) => row.id)).toEqual(['repo-1'])
    expect(page.facets).toEqual({ all: 1, referenced: 0, attention: 1, unused: 1 })
    expect(page.hasMore).toBeFalse()
    expect((await store.listCachedRepoPage({ q: 'ACME', limit: 20 })).rows).toHaveLength(1)

    expect(
      await store.createRepositoryGroup(
        {
          id: 'group-1',
          name: 'Platform',
          description: 'platform sources',
          version: 1,
          createdByUserId: null,
          createdAt: 300,
          updatedAt: 300,
          schemaVersion: 2,
        },
        [
          {
            groupId: 'group-1',
            path: '',
            attachmentKind: 'repo',
            cachedRepoId: 'repo-1',
            ref: 'main',
            subdir: '',
            childGroupId: null,
            readonly: false,
          },
        ],
      ),
    ).toBe('created')
    expect(await store.groupsReferencingRepo('repo-1')).toEqual([
      { id: 'group-1', name: 'Platform' },
    ])
    expect(
      await store.updateRepositoryGroup({
        id: 'group-1',
        name: 'Platform Sources',
        description: 'renamed',
        expectedVersion: 1,
        expectedGraphVersions: [{ id: 'group-1', version: 1 }],
        updatedAt: 400,
        nodes: [
          {
            groupId: 'group-1',
            path: '',
            attachmentKind: 'repo',
            cachedRepoId: 'repo-1',
            ref: 'main',
            subdir: '',
            childGroupId: null,
            readonly: false,
          },
        ],
      }),
    ).toEqual({ status: 'ok', version: 2 })
    expect(
      (await store.readRepositoryGroupGraph({ scope: { kind: 'all' } })).groups[0],
    ).toMatchObject({
      name: 'Platform Sources',
      version: 2,
    })

    await store.deleteCachedRepoAndDetachGroups('repo-1')
    expect(await store.findCachedRepoById('repo-1')).toBeNull()
    expect(
      (await store.readRepositoryGroupGraph({ scope: { kind: 'all' } })).nodes[0],
    ).toMatchObject({
      attachmentKind: null,
      cachedRepoId: null,
    })
    const { cachedRepos } = tablesOf(db)
    expect(await db.select().from(cachedRepos)).toHaveLength(0)
  })

  test('facets retain the short cache and expose explicit cross-store invalidation', async () => {
    const db = harness.db
    const store = new DrizzleRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db))
    const record = {
      id: 'repo-cache-1',
      urlHash: 'hash-cache-1',
      urlEnc: null,
      urlRedacted: 'https://example.test/acme/cache-1.git',
      localPath: '/cache/repo-cache-1',
      defaultBranch: 'main',
      lastFetchedAt: 200,
      createdAt: 100,
      hasSubmodules: false,
      lastSubmoduleSyncOk: null,
      lastSubmoduleSyncError: null,
      lastAutoRefreshAt: null,
    } as const
    await store.insertCachedRepo(record)
    expect((await store.listCachedRepoPage({ limit: 20 })).facets.all).toBe(1)
    const { cachedRepos } = tablesOf(db)
    await insertOne(db, cachedRepos, {
      ...record,
      id: 'repo-cache-2',
      urlHash: 'hash-cache-2',
      localPath: '/cache/repo-cache-2',
    })
    expect((await store.listCachedRepoPage({ limit: 20 })).facets.all).toBe(1)
    // RFC-548: another store on the same database retires this store's cached facets.
    new DrizzleRepositoryWorkspaceStore(
      db,
      composeRepositoryWorkspacePorts(db),
    ).invalidateCachedRepoFacets()
    expect((await store.listCachedRepoPage({ limit: 20 })).facets.all).toBe(2)
  })
})
