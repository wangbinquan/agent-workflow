// RFC-033-T2: retry semantics for batch import rows.
// RFC-285 B6②：startBatchImport 增 owner 第三参（ownership 落 BatchRecord），
// 本文件既有用例统一以 u_batch_owner 发起；门矩阵见 ws-repo-imports 套件。

import { openApplicationWork } from './helpers/applicationWorkFixture'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { beforeEach, expect, test } from 'bun:test'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createRepositoryBatchImports,
  startBatchImport,
  retryBatchRow,
  getBatchSnapshot,
  type RepoBatchImportDeps,
} from '../src/modules/source-control/infrastructure/local/repositoryBatchImport'
import { DomainError, NotFoundError } from '../src/platform/errors/domainErrors'
import type { resolveCachedRepo } from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'

type Resolver = typeof resolveCachedRepo

/** RFC-548: each case gets its own batch imports (the daemon application composes one). */
let imports = createRepositoryBatchImports()

function happyResolver(): Resolver {
  let counter = 0
  return (async (_deps, input) => {
    counter += 1
    await new Promise((r) => setTimeout(r, 2))
    const id = `cr-${counter}`
    return {
      cached: {
        id,
        urlRedacted: input.url,
        localPath: `/tmp/${id}`,
        defaultBranch: 'main',
        lastFetchedAt: '2026-05-17T00:00:00.000Z',
        createdAt: '2026-05-17T00:00:00.000Z',
        referencingTaskCount: 0,
      },
      cold: true,
      fetchOk: true,
      fetchError: null,
    }
  }) as Resolver
}

function flakyOnceResolver(failingUrl: string): Resolver {
  const seen = new Set<string>()
  let counter = 0
  return (async (_deps, input) => {
    counter += 1
    await new Promise((r) => setTimeout(r, 2))
    if (input.url === failingUrl && !seen.has(input.url)) {
      seen.add(input.url)
      throw new DomainError(
        'repo-clone-failed',
        `git clone failed: ${input.url}`,
        'invalid-request',
      )
    }
    const id = `cr-${counter}`
    return {
      cached: {
        id,
        urlRedacted: input.url,
        localPath: `/tmp/${id}`,
        defaultBranch: 'main',
        lastFetchedAt: '2026-05-17T00:00:00.000Z',
        createdAt: '2026-05-17T00:00:00.000Z',
        referencingTaskCount: 0,
      },
      cold: true,
      fetchOk: true,
      fetchError: null,
    }
  }) as Resolver
}

async function waitForBatchCompleted(batchId: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = getBatchSnapshot(imports, batchId)
    if (snap && snap.state === 'completed') return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('timed out waiting for batch.completed')
}

function deps(db: PersistenceDb, resolver: Resolver): RepoBatchImportDeps {
  return {
    work: openApplicationWork(),
    store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
    resolveCachedRepo: resolver,
    emit: () => {},
  }
}

describeEachProvider('retryBatchRow (RFC-033-T2)', (harness) => {
  beforeEach(() => {
    imports = createRepositoryBatchImports()
  })

  test('failed row succeeds on retry', async () => {
    const db = harness.db
    const resolver = flakyOnceResolver('https://h/a.git')
    const sharedDeps = deps(db, resolver)
    const r = startBatchImport(
      imports,
      sharedDeps,
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForBatchCompleted(r.batchId)
    let snap = getBatchSnapshot(imports, r.batchId)!
    expect(snap.rows[0]?.status).toBe('failed')
    const rowId = snap.rows[0]!.rowId
    retryBatchRow(imports, sharedDeps, r.batchId, rowId)
    await waitForBatchCompleted(r.batchId)
    snap = getBatchSnapshot(imports, r.batchId)!
    expect(snap.rows[0]?.status).toBe('done')
    expect(snap.rows[0]?.rowId).toBe(rowId)
  })

  test('done row can be retried (resets and re-runs)', async () => {
    const db = harness.db
    const r = startBatchImport(
      imports,
      deps(db, happyResolver()),
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForBatchCompleted(r.batchId)
    const rowId = getBatchSnapshot(imports, r.batchId)!.rows[0]!.rowId
    retryBatchRow(imports, deps(db, happyResolver()), r.batchId, rowId)
    await waitForBatchCompleted(r.batchId)
    const snap = getBatchSnapshot(imports, r.batchId)!
    expect(snap.rows[0]?.status).toBe('done')
  })

  test('running row cannot be retried (409 row-not-retryable)', async () => {
    const db = harness.db
    // Resolver that never resolves — keeps the row cloning forever.
    let release: (() => void) | null = null
    const heldResolver: Resolver = (async (_d, input) => {
      await new Promise<void>((r) => {
        release = r
      })
      return {
        cached: {
          id: 'cr-1',
          urlRedacted: input.url,
          localPath: '/tmp/cr-1',
          defaultBranch: 'main',
          lastFetchedAt: '2026-05-17T00:00:00.000Z',
          createdAt: '2026-05-17T00:00:00.000Z',
          referencingTaskCount: 0,
        },
        cold: true,
        fetchOk: true,
        fetchError: null,
      }
    }) as Resolver
    const r = startBatchImport(
      imports,
      deps(db, heldResolver),
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    // Wait until the row is in cloning state.
    for (let i = 0; i < 50; i++) {
      const snap = getBatchSnapshot(imports, r.batchId)!
      if (snap.rows[0]?.status === 'cloning') break
      await new Promise((res) => setTimeout(res, 5))
    }
    const rowId = getBatchSnapshot(imports, r.batchId)!.rows[0]!.rowId
    try {
      retryBatchRow(imports, deps(db, heldResolver), r.batchId, rowId)
      throw new Error('expected throw')
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError)
      expect((err as DomainError).code).toBe('row-not-retryable')
    }
    // Let it finish before the case ends.
    if (release) (release as () => void)()
    await waitForBatchCompleted(r.batchId)
  })

  test('retry with override URL replaces the URL', async () => {
    const db = harness.db
    const calls: string[] = []
    const tracking: Resolver = (async (_d, input) => {
      calls.push(input.url)
      await new Promise((r) => setTimeout(r, 2))
      if (input.url === 'https://h/bad.git') {
        throw new DomainError('repo-clone-failed', 'fail', 'invalid-request')
      }
      return {
        cached: {
          id: 'cr-1',
          urlRedacted: input.url,
          localPath: '/tmp/cr-1',
          defaultBranch: 'main',
          lastFetchedAt: '2026-05-17T00:00:00.000Z',
          createdAt: '2026-05-17T00:00:00.000Z',
          referencingTaskCount: 0,
        },
        cold: true,
        fetchOk: true,
        fetchError: null,
      }
    }) as Resolver
    const r = startBatchImport(
      imports,
      deps(db, tracking),
      { urls: ['https://h/bad.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForBatchCompleted(r.batchId)
    const rowId = getBatchSnapshot(imports, r.batchId)!.rows[0]!.rowId
    retryBatchRow(imports, deps(db, tracking), r.batchId, rowId, { url: 'https://h/good.git' })
    await waitForBatchCompleted(r.batchId)
    expect(calls).toEqual(['https://h/bad.git', 'https://h/good.git'])
    const snap = getBatchSnapshot(imports, r.batchId)!
    expect(snap.rows[0]?.status).toBe('done')
  })

  test('retry on completed batch rewinds state and re-emits batch.completed', async () => {
    const db = harness.db
    const events: string[] = []
    const myDeps: RepoBatchImportDeps = {
      work: openApplicationWork(),
      store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      resolveCachedRepo: happyResolver(),
      emit: (_b, msg) => {
        if (msg.type === 'batch.completed') events.push('completed')
      },
    }
    const r = startBatchImport(
      imports,
      myDeps,
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForBatchCompleted(r.batchId)
    expect(getBatchSnapshot(imports, r.batchId)!.state).toBe('completed')
    expect(events).toEqual(['completed'])
    const rowId = getBatchSnapshot(imports, r.batchId)!.rows[0]!.rowId
    retryBatchRow(imports, myDeps, r.batchId, rowId)
    // After retry pump should re-run and re-emit.
    await waitForBatchCompleted(r.batchId)
    expect(events).toEqual(['completed', 'completed'])
  })

  test('row-not-found / batch-not-found surface as NotFoundError', () => {
    const db = harness.db
    expect(() => retryBatchRow(imports, deps(db, happyResolver()), 'nope', 'nope')).toThrow(
      NotFoundError,
    )
    const r = startBatchImport(
      imports,
      deps(db, happyResolver()),
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    expect(() => retryBatchRow(imports, deps(db, happyResolver()), r.batchId, 'nope')).toThrow(
      NotFoundError,
    )
  })

  test('retry with invalid URL parks row as failed/repo-url-invalid without queuing', async () => {
    const db = harness.db
    const r = startBatchImport(
      imports,
      deps(db, happyResolver()),
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForBatchCompleted(r.batchId)
    const rowId = getBatchSnapshot(imports, r.batchId)!.rows[0]!.rowId
    retryBatchRow(imports, deps(db, happyResolver()), r.batchId, rowId, { url: 'garbage' })
    const snap = getBatchSnapshot(imports, r.batchId)!
    expect(snap.rows[0]?.status).toBe('failed')
    expect(snap.rows[0]?.errorCode).toBe('repo-url-invalid')
  })
})
