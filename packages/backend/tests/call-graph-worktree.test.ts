// RFC-085 T3 — worktree-backed expansion: the class→file index + path-safe reader
// over a real temp directory resolve a cross-file call.
// RFC-730 (design gate S3) — a finished task's index is filed under its generation and reads no content snapshot identity
// (the identity costs a `git status` plus hashing per expansion); a running task's is filed under the identity.
// RFC-730 (implementation gate S1) — the sequence view expands dozens of callees one request after another: the identity
// is read once per root within five seconds, so a burst costs one read and the index is at most that much older.

import { wsRef } from './helpers/workspaceRefs'
import { localRevisionContent } from './helpers/workspaceInsightReads'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createCallGraphIndexCache,
  worktreeExpandCtx,
} from '../src/modules/workspace-insight/application/callGraph/callTargets'
import { expandMethod } from '../src/modules/workspace-insight/engine/callGraph/expandMethod'
import { runGit } from '../src/platform/execution/local/gitProcess'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

describe('worktreeExpandCtx', () => {
  test('indexes the repo + resolves a cross-file field-typed call from disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rfc085-'))
    dirs.push(root)
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'junk'), { recursive: true })
    await writeFile(
      join(root, 'src', 'A.java'),
      'class A {\n  private OrderService svc;\n  void run() {\n    svc.charge();\n  }\n}\n',
    )
    await writeFile(
      join(root, 'src', 'OrderService.java'),
      'class OrderService {\n  void charge() {}\n}\n',
    )
    // a class under an ignored dir must NOT be indexed
    await writeFile(
      join(root, 'node_modules', 'junk', 'OrderService.java'),
      'class OrderService {}\n',
    )

    const ctx = await worktreeExpandCtx(
      createCallGraphIndexCache(),
      root,
      localRevisionContent.bind(wsRef(root)),
    )
    const out = await expandMethod('src/A.java#A.run', ctx)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      label: 'charge()',
      resolution: 'resolved',
      ref: 'src/OrderService.java#OrderService.charge',
    })
  })

  test('path-safe reader refuses traversal outside the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rfc085-'))
    dirs.push(root)
    await writeFile(join(root, 'x.ts'), 'export class X {}\n')
    const ctx = await worktreeExpandCtx(
      createCallGraphIndexCache(),
      root,
      localRevisionContent.bind(wsRef(root)),
    )
    expect(await ctx.readFile('../../../etc/hosts')).toBeNull()
    expect(await ctx.readFile('x.ts')).toContain('class X')
  })

  test("a finished task's index is keyed by its generation and reads no content identity; a running task's reads it", async () => {
    const root = await mkdtemp(join(tmpdir(), 'rfc730-'))
    dirs.push(root)
    // A Git work tree, as every expanded task has: outside one the identity could not change.
    expect((await runGit(root, ['init', '-q'])).exitCode).toBe(0)
    await writeFile(join(root, 'x.ts'), 'export class X {}\n')
    const real = localRevisionContent.bind(wsRef(root))
    let identityReads = 0
    let indexBuilds = 0
    // The content view is frozen: wrap it, counting the two reads this test is about.
    const content: typeof real = {
      ...real,
      snapshot: () => {
        identityReads += 1
        return real.snapshot()
      },
      classIndex: () => {
        indexBuilds += 1
        return real.classIndex()
      },
    }
    let clock = 1_000
    const cache = createCallGraphIndexCache({ now: () => clock })
    await worktreeExpandCtx(cache, root, content, '2026-12-20T00:00:00.000Z')
    await worktreeExpandCtx(cache, root, content, '2026-12-20T00:00:00.000Z')
    expect([identityReads, indexBuilds]).toEqual([0, 1])
    // the task finished again (resumed, then done): a new generation builds afresh
    await worktreeExpandCtx(cache, root, content, '2026-12-21T00:00:00.000Z')
    expect([identityReads, indexBuilds]).toEqual([0, 2])
    // a running task (no generation) is keyed by the content's identity: concurrent and following expansions share a read
    await Promise.all([
      worktreeExpandCtx(cache, root, content, null),
      worktreeExpandCtx(cache, root, content, null),
    ])
    clock += 4_999
    await worktreeExpandCtx(cache, root, content, null)
    expect([identityReads, indexBuilds]).toEqual([1, 3])
    // the window passed: the identity is read again, and the unchanged content keeps its index
    clock += 1
    await worktreeExpandCtx(cache, root, content, null)
    expect([identityReads, indexBuilds]).toEqual([2, 3])
    // the content changed: the window still answers the index it has, the next read indexes the new tree
    await writeFile(join(root, 'y.ts'), 'export class Y {}\n')
    expect((await worktreeExpandCtx(cache, root, content, null)).classIndex.has('Y')).toBe(false)
    clock += 5_000
    expect((await worktreeExpandCtx(cache, root, content, null)).classIndex.has('Y')).toBe(true)
    expect([identityReads, indexBuilds]).toEqual([3, 4])
    // an invalidated root forgets both; a failed read is not kept
    cache.invalidate(root)
    await worktreeExpandCtx(cache, root, content, null)
    expect([identityReads, indexBuilds]).toEqual([4, 5])
    clock += 5_000
    await expect(
      worktreeExpandCtx(
        cache,
        root,
        { ...content, snapshot: () => Promise.reject(new Error('status failed')) },
        null,
      ),
    ).rejects.toThrow('status failed')
    await worktreeExpandCtx(cache, root, content, null)
    expect([identityReads, indexBuilds]).toEqual([5, 5])
  })
})
