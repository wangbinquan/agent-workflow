// RFC-033-T2: TTL-based GC for completed batches.

// RFC-285 B6②：startBatchImport 增 owner 第三参（ownership 落 BatchRecord），
// 本文件既有用例统一以 u_batch_owner 发起；门矩阵见 ws-repo-imports 套件。
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { beforeEach, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createRepositoryBatchImports,
  gcBatches,
  getBatchSnapshot,
  startBatchImport,
  type RepoBatchImportDeps,
} from '../src/modules/source-control/infrastructure/local/repositoryBatchImport'
import type { resolveCachedRepo } from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'

type Resolver = typeof resolveCachedRepo

/** RFC-548: each case gets its own batch imports (the daemon application composes one). */
let imports = createRepositoryBatchImports()

function happyResolver(): Resolver {
  return (async (_d, input) => {
    await new Promise((r) => setTimeout(r, 1))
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
}

async function waitForCompleted(batchId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = getBatchSnapshot(imports, batchId)
    if (s && s.state === 'completed') return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('timeout')
}

describeEachProvider('gcBatches (RFC-033-T2)', (harness) => {
  beforeEach(() => {
    imports = createRepositoryBatchImports()
  })

  test('evicts completed batch past TTL', async () => {
    const db = harness.db
    const myDeps: RepoBatchImportDeps = {
      work: openApplicationWork(),
      store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      resolveCachedRepo: happyResolver(),
      emit: () => {},
    }
    const r = startBatchImport(
      imports,
      myDeps,
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    await waitForCompleted(r.batchId)
    expect(getBatchSnapshot(imports, r.batchId)).not.toBeNull()
    // Move now() forward 2 hours.
    const future = Date.now() + 2 * 60 * 60 * 1000
    const result = gcBatches(imports, { now: () => future })
    expect(result.evicted).toBe(1)
    expect(getBatchSnapshot(imports, r.batchId)).toBeNull()
  })

  test('running batch is never evicted', async () => {
    const db = harness.db
    // Resolver never resolves: keeps the batch running.
    const heldResolver: Resolver = (async () =>
      new Promise(() => {
        /* never resolve */
      })) as Resolver
    const myDeps: RepoBatchImportDeps = {
      work: openApplicationWork(),
      store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
      resolveCachedRepo: heldResolver,
      emit: () => {},
    }
    const r = startBatchImport(
      imports,
      myDeps,
      { urls: ['https://h/a.git'] },
      { userId: 'u_batch_owner' },
    )
    const future = Date.now() + 10 * 60 * 60 * 1000
    const result = gcBatches(imports, { now: () => future })
    expect(result.evicted).toBe(0)
    expect(getBatchSnapshot(imports, r.batchId)).not.toBeNull()
  })
})
