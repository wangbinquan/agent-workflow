// RFC-258 T4 — the code-intel resolver + SCIP index cache. Locks the design
// gate's P0s at behaviour level:
//  - F-03: `local N` SCIP symbols are DOCUMENT-scoped — two files both using
//    `local 0` must never cross-pollinate definitions/references.
//  - F-01/F-02: the cache key is (task, repo, worktree SNAPSHOT digest,
//    indexer) — a body-only edit (symbol manifest unchanged) MUST miss; the
//    same digest must hit without a second indexer spawn.
//  - F-15: concurrent first clicks share ONE indexer run (singleflight) and a
//    failed/unavailable indexer is negative-cached (no per-click re-probe).
//  - F-05/F-07: base-side queries and un-indexed documents degrade to
//    baseline with an honest degradedReason.

import { taskFixture, workflowFixture } from './helpers/model'
import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { occurrencesOf, parseScip } from '../src/modules/workspace-insight/domain/deep/scip'
import { encodeScipFixture } from './helpers/scipFixture'
import { ScipIndexCache } from '../src/modules/workspace-insight/infrastructure/deep/scipIndexCache'
import { worktreeSnapshotDigest } from '../src/modules/source-control/infrastructure/local/worktreeSnapshotDigest'
import {
  getCodeIntel as getCodeIntelWithPort,
  type CodeIntelDeps,
} from '../src/modules/workspace-insight/application/codeIntel/codeIntel'
import type { CodeIntelQuery } from '../src/modules/workspace-insight/application/ports/taskWorkspaceInsight'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import type { IndexerProbe } from '../src/modules/workspace-insight/domain/deep/indexers'

const getCodeIntel = (
  db: PersistenceDb,
  taskId: string,
  query: CodeIntelQuery,
  deps?: CodeIntelDeps,
) =>
  getCodeIntelWithPort(
    localCodeReviewReads(createTaskInsightSnapshotQuery(db)),
    taskId,
    query,
    deps,
  )

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function makeRepo(files: Record<string, string>): Promise<{ dir: string; commit: string }> {
  const dir = tempDir('aw-ci-repo-')
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.test'])
  await runGit(dir, ['config', 'user.name', 't'])
  for (const [p, content] of Object.entries(files)) writeFileSync(join(dir, p), content)
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  const commit = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  return { dir, commit }
}

async function seedTask(
  db: PersistenceDb,
  opts: { worktreePath: string; baseCommit: string | null },
): Promise<string> {
  const taskId = `01CI${Math.random().toString(36).slice(2, 10).toUpperCase()}`
  const workflowId = `wf-${taskId}`
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify({ nodes: [], edges: [] }),
    version: 1,
  })
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify({ nodes: [], edges: [] }),
    repoPath: opts.worktreePath,
    worktreePath: opts.worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'done',
    inputs: '{}',
    startedAt: Date.now(),
    baseCommit: opts.baseCommit,
  })
  return taskId
}

const availableProbe = async (): Promise<IndexerProbe> =>
  ({ available: true, bin: '/fake/indexer' }) as IndexerProbe

describe('SCIP local-symbol document scoping (F-03)', () => {
  test('two documents both emitting `local 0` never cross-pollinate', () => {
    const graph = parseScip(
      encodeScipFixture([
        {
          relativePath: 'a.ts',
          occurrences: [
            { symbol: 'local 0', range: [0, 0, 3], isDefinition: true },
            { symbol: 'local 0', range: [5, 0, 3], isDefinition: false },
          ],
        },
        {
          relativePath: 'b.ts',
          occurrences: [{ symbol: 'local 0', range: [9, 0, 3], isDefinition: true }],
        },
      ]),
    )
    const inA = occurrencesOf(graph, 'local 0', 'a.ts')
    expect(inA).toHaveLength(2)
    expect(inA.every((o) => o.doc === 'a.ts')).toBe(true)
    const inB = occurrencesOf(graph, 'local 0', 'b.ts')
    expect(inB).toHaveLength(1)
    expect(inB[0]?.doc).toBe('b.ts')
  })

  test('global symbols still resolve across documents', () => {
    const graph = parseScip(
      encodeScipFixture([
        {
          relativePath: 'a.ts',
          occurrences: [{ symbol: 'scip . . X#f().', range: [0, 0, 3], isDefinition: true }],
        },
        {
          relativePath: 'b.ts',
          occurrences: [{ symbol: 'scip . . X#f().', range: [4, 0, 3], isDefinition: false }],
        },
      ]),
    )
    expect(occurrencesOf(graph, 'scip . . X#f().', 'a.ts')).toHaveLength(2)
  })
})

describe('worktreeSnapshotDigest (F-01)', () => {
  test('body-only edit (same symbol manifest) still changes the digest; identical bytes do not', async () => {
    const repo = await makeRepo({ 'a.ts': 'export function f() { return 1 }\n' })
    const d1 = await worktreeSnapshotDigest(repo.dir)
    const d1again = await worktreeSnapshotDigest(repo.dir)
    expect(d1again).toBe(d1)
    // body-only edit: name/kind/range identical shape, content differs
    writeFileSync(join(repo.dir, 'a.ts'), 'export function f() { return 2 }\n')
    const d2 = await worktreeSnapshotDigest(repo.dir)
    expect(d2).not.toBe(d1)
  })

  test('an untracked file is part of the snapshot', async () => {
    const repo = await makeRepo({ 'a.ts': 'export const x = 1\n' })
    const d1 = await worktreeSnapshotDigest(repo.dir)
    writeFileSync(join(repo.dir, 'new.ts'), 'export const y = 2\n')
    const d2 = await worktreeSnapshotDigest(repo.dir)
    expect(d2).not.toBe(d1)
  })

  // RFC-730 (implementation gate S1): a running task's call-graph clicks read the digest while the agent works in the same
  // worktree. A status that writes its refreshed index back holds `index.lock`, and the agent's `git add` fails on it.
  test('reading it never writes git’s index', async () => {
    const repo = await makeRepo({ 'a.ts': 'export const x = 1\n' })
    const index = () => readFileSync(join(repo.dir, '.git', 'index'))
    // stat-dirty, same bytes: git refreshes the entry, and a plain status writes the refreshed index back
    const touched = new Date('2020-01-01T00:00:00Z')
    utimesSync(join(repo.dir, 'a.ts'), touched, touched)
    const before = index()
    await worktreeSnapshotDigest(repo.dir)
    expect(index().equals(before)).toBe(true)
    await runGit(repo.dir, ['status', '--porcelain'])
    expect(index().equals(before)).toBe(false)
  })

  test('a large file hashed as a stream contributes the hash of its bytes, like a small one', async () => {
    const repo = await makeRepo({ 'a.ts': 'export const x = 1\n' })
    const sha = (...parts: (string | Buffer)[]) => {
      const hash = createHash('sha256')
      for (const part of parts) hash.update(part)
      return hash
    }
    const expected = (name: string, bytes: Buffer) =>
      sha(repo.commit, '\u0000', `?? ${name}\u0000`, name, '\u0000', sha(bytes).digest())
        .digest('hex')
        .slice(0, 16)
    for (const size of [10, 1024 * 1024, 1024 * 1024 + 1, 3 * 1024 * 1024 + 7]) {
      const bytes = Buffer.alloc(size, 'x')
      writeFileSync(join(repo.dir, 'data.bin'), bytes)
      expect(await worktreeSnapshotDigest(repo.dir)).toBe(expected('data.bin', bytes))
      bytes[size - 1] = 0
      writeFileSync(join(repo.dir, 'data.bin'), bytes)
      expect(await worktreeSnapshotDigest(repo.dir)).toBe(expected('data.bin', bytes))
    }
  })
})

describe('ScipIndexCache (F-02/F-15)', () => {
  const FIXTURE = encodeScipFixture([
    {
      relativePath: 'a.ts',
      occurrences: [{ symbol: 'scip . . X#f().', range: [0, 0, 3], isDefinition: true }],
    },
  ])

  test('same key hits without a second run; digest change misses', async () => {
    let runs = 0
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => {
        runs += 1
        return { ok: true, scipBytes: FIXTURE }
      },
    })
    const base = {
      taskId: 't1',
      repoKey: '',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/wt',
    }
    const a = await cache.get({ ...base, snapshot: 'd1' })
    const b = await cache.get({ ...base, snapshot: 'd1' })
    expect(a.ok && b.ok).toBe(true)
    expect(runs).toBe(1)
    await cache.get({ ...base, snapshot: 'd2' })
    expect(runs).toBe(2)
  })

  test('concurrent first clicks singleflight into ONE indexer run', async () => {
    let runs = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => {
        runs += 1
        await gate
        return { ok: true, scipBytes: FIXTURE }
      },
    })
    const base = {
      taskId: 't1',
      repoKey: '',
      snapshot: 'd1',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/wt',
    }
    const p1 = cache.get(base)
    const p2 = cache.get(base)
    release()
    const [a, b] = await Promise.all([p1, p2])
    expect(a.ok && b.ok).toBe(true)
    expect(runs).toBe(1)
  })

  test('unavailable indexer is negative-cached until the cooldown lapses', async () => {
    let probes = 0
    let clock = 1_000
    const cache = new ScipIndexCache({
      probeIndexer: async () => {
        probes += 1
        return { available: false } as IndexerProbe
      },
      runIndexer: async () => {
        throw new Error('never')
      },
      now: () => clock,
    })
    const base = {
      taskId: 't1',
      repoKey: '',
      snapshot: 'd1',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/wt',
    }
    expect((await cache.get(base)).ok).toBe(false)
    expect((await cache.get(base)).ok).toBe(false)
    expect(probes).toBe(1) // second click hit the negative cache
    clock += 6 * 60_000
    await cache.get(base)
    expect(probes).toBe(2) // cooldown lapsed → re-probe
  })

  test('per-repo + per-indexer namespacing: keys never collide across repos', async () => {
    const seen: string[] = []
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async ({ worktreePath }) => {
        seen.push(worktreePath)
        return { ok: true, scipBytes: FIXTURE }
      },
    })
    const root = {
      taskId: 't1',
      repoKey: '',
      snapshot: 'd1',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/root',
    }
    await cache.get(root)
    await cache.get({
      taskId: 't1',
      repoKey: 'vendor/lib',
      snapshot: 'd1',
      indexerId: 'scip-typescript',
      indexTarget: '/sub',
    })
    await cache.get(root)
    expect(seen).toEqual(['/root', '/sub']) // second repo built its own graph, the first one kept its own
  })
})

describe('ScipIndexCache — weight eviction and oversize refusal (P1-9⑥)', () => {
  test('weight-bounded LRU evicts the oldest entry, never the one just built', async () => {
    // Small graphs + an injected budget: the eviction LOGIC is what's under
    // test, and a production-sized fixture (1.2M occurrences × 2) blew the CI
    // runner's per-test budget (RFC-254 lesson: real work near bun's 5s cap).
    const heavy = (n: number, file: string) =>
      encodeScipFixture([
        {
          relativePath: file,
          occurrences: Array.from({ length: n }, (_, i) => ({
            symbol: `scip . . X#f${i}().`,
            range: [i, 0, 3],
            isDefinition: i % 2 === 0,
          })),
        },
      ])
    const weights = [600, 600, 300, 300, 600]
    let which = 0
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => ({
        ok: true,
        scipBytes: heavy(weights[which++]!, `f${which}.ts`),
      }),
      maxTotalWeight: 1000,
    })
    const base = {
      taskId: 't1',
      repoKey: '',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/wt',
    }
    const a = await cache.get({ ...base, snapshot: 'd1' })
    expect(a.ok).toBe(true)
    const b = await cache.get({ ...base, snapshot: 'd2' })
    expect(b.ok).toBe(true)
    // total 1200 > 1000 budget → the older d1 entry was evicted, d2 kept
    await cache.get({ ...base, snapshot: 'd2' })
    expect(which).toBe(2)
    // d1's weight is given back: 600 + 300 fits, so d3 costs nobody its place
    await cache.get({ ...base, snapshot: 'd3' })
    await cache.get({ ...base, snapshot: 'd2' })
    expect(which).toBe(3)
    // d4 does not fit any more: d3 goes, d2 was asked for later and stays
    await cache.get({ ...base, snapshot: 'd4' })
    await cache.get({ ...base, snapshot: 'd2' })
    expect(which).toBe(4)
    await cache.get({ ...base, snapshot: 'd1' })
    expect(which).toBe(5)
  })

  test('a single index above the byte cap is refused, not cached', async () => {
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => ({ ok: true, scipBytes: new Uint8Array(65 * 1024 * 1024) }),
    })
    const q = {
      taskId: 't1',
      repoKey: '',
      snapshot: 'd1',
      indexerId: 'scip-typescript' as const,
      indexTarget: '/wt',
    }
    expect(await cache.get(q)).toEqual({ ok: false, reason: 'index-oversized' })
    expect(await cache.get(q)).toEqual({ ok: false, reason: 'indexer-cooldown' })
  })
})

describeEachProvider('getCodeIntel — engines and degradation', (harness) => {
  const db = (): PersistenceDb => harness.db
  test('deep resolves definition + cross-file references from the cached index', async () => {
    const d = db()
    const repo = await makeRepo({ 'a.ts': 'export function f() {}\nf()\n' })
    const taskId = await seedTask(d, { worktreePath: repo.dir, baseCommit: repo.commit })
    const SYM = 'scip . . `a`/f().'
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => ({
        ok: true,
        scipBytes: encodeScipFixture([
          {
            relativePath: 'a.ts',
            occurrences: [
              { symbol: SYM, range: [0, 16, 17], isDefinition: true },
              { symbol: SYM, range: [1, 0, 1], isDefinition: false },
            ],
          },
          {
            relativePath: 'other.ts',
            occurrences: [{ symbol: SYM, range: [4, 2, 3], isDefinition: false }],
          },
        ]),
      }),
    })
    const res = await getCodeIntel(
      d,
      taskId,
      { path: 'a.ts', side: 'worktree', line: 1, col: 17, name: 'f', mode: 'deep' },
      { cache },
    )
    expect(res.engine).toBe('deep')
    expect(res.symbol).toBe(SYM)
    expect(res.definitions).toHaveLength(1)
    expect(res.definitions[0]?.startLine).toBe(1)
    expect(res.references.map((r) => r.filePath).sort()).toEqual(['a.ts', 'other.ts'])
    expect(res.references.every((r) => r.confidence === 'extracted')).toBe(true)
  })

  test('deep miss inside an INDEXED document is a precise empty result, not a degradation (F-07)', async () => {
    const d = db()
    const repo = await makeRepo({ 'a.ts': '// comment\n' })
    const taskId = await seedTask(d, { worktreePath: repo.dir, baseCommit: repo.commit })
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => ({
        ok: true,
        scipBytes: encodeScipFixture([{ relativePath: 'a.ts', occurrences: [] }]),
      }),
    })
    const res = await getCodeIntel(
      d,
      taskId,
      { path: 'a.ts', side: 'worktree', line: 1, col: 4, name: 'comment', mode: 'deep' },
      { cache },
    )
    expect(res.engine).toBe('deep')
    expect(res.degradedReason).toBeUndefined()
    expect(res.definitions).toEqual([])
  })

  test('un-indexed document degrades to baseline with document-not-indexed (F-07)', async () => {
    const d = db()
    const repo = await makeRepo({ 'a.ts': 'export function g() {}\n' })
    const taskId = await seedTask(d, { worktreePath: repo.dir, baseCommit: repo.commit })
    const cache = new ScipIndexCache({
      probeIndexer: availableProbe,
      runIndexer: async () => ({
        ok: true,
        scipBytes: encodeScipFixture([{ relativePath: 'zzz.ts', occurrences: [] }]),
      }),
    })
    const res = await getCodeIntel(
      d,
      taskId,
      { path: 'a.ts', side: 'worktree', line: 1, col: 17, name: 'g', mode: 'deep' },
      { cache },
    )
    expect(res.requestedEngine).toBe('deep')
    expect(res.engine).toBe('baseline')
    expect(res.degradedReason).toBe('document-not-indexed')
    // baseline still answered from the clicked file's own symbols
    expect(res.definitions.map((p) => p.filePath)).toContain('a.ts')
  })

  test('base-side deep request resolves baseline against the BASE revision (F-05)', async () => {
    const d = db()
    const repo = await makeRepo({ 'a.py': 'def old_fn():\n    pass\n' })
    writeFileSync(join(repo.dir, 'a.py'), 'def new_fn():\n    pass\n')
    const taskId = await seedTask(d, { worktreePath: repo.dir, baseCommit: repo.commit })
    const res = await getCodeIntel(d, taskId, {
      path: 'a.py',
      side: 'base',
      line: 1,
      col: 5,
      name: 'old_fn',
      mode: 'deep',
    })
    expect(res.engine).toBe('baseline')
    expect(res.degradedReason).toBe('base-side-not-indexed')
    expect(res.definitions).toHaveLength(1)
    expect(res.definitions[0]?.side).toBe('base')
  })

  test('missing params → code-intel-missing-params', async () => {
    const d = db()
    const repo = await makeRepo({ 'a.ts': 'export const x = 1\n' })
    const taskId = await seedTask(d, { worktreePath: repo.dir, baseCommit: repo.commit })
    await expect(
      getCodeIntel(d, taskId, {
        path: '',
        side: 'worktree',
        line: 1,
        col: 1,
        name: 'x',
        mode: 'baseline',
      }),
    ).rejects.toThrow(/required/)
  })
})
