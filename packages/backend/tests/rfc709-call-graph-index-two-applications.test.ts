// RFC-709 — the call-graph class index cache belongs to the deployment profile, not to the process (RFC-294 S20,
// workspace-insight).
//
// Why this file exists: before RFC-709 the class index per worktree root was module state, so every application of one
// process shared it — whichever application built an index, every other one read it, and whichever one removed a
// worktree invalidated it for all. The index's data source is the worktree, and the invalidation is the profile's
// workspace maintenance filesystem, so each deployment profile now builds one cache (its host state) and its
// applications share it: a daemon's source and candidate sessions spread the same `profile.selections`. Profiles composed
// separately (tests) each bring their own. Here whole applications are composed the way the daemon composes one
// (`composeDaemonApplication` through the test entry) over real git worktrees, on one database, on both engines, and
// driven over HTTP (`GET /api/tasks/:id/call-targets`); the class index builds are counted per worktree root:
// · one profile handed to two applications (the provider-switch shape): A's request builds the index, B's request for
//   the same worktree reuses it; B finalizes the task's workspace (the daemon-realm cleanup the task finalize, the prune
//   nudge and the webhook terminal finalize run) and A's next request after the worktree reappears rebuilds; the boot
//   recovery of the other application does the same for a webhook-terminal claim;
// · two profiles composed separately: each application builds its own index, and one application's cleanup leaves the
//   other's cached index alone;
// · runtime anchor: the route reads the instance the profile states — invalidating it by hand makes the next request
//   rebuild, invalidating another instance does not;
// · the cache itself (no database): two instances share nothing, and each keeps HEAD's semantics — one build per root,
//   concurrent first requests share it, a failed build is evicted (a late failure never evicts a newer entry), an
//   invalidation drops one root.
// RFC-730: a running task's index is keyed by the content's snapshot identity — a root whose content changed is indexed
// afresh (one entry per root, the newer identity replaces the older; research F5). A finished task's index is keyed by its
// generation and reads no identity (design §0 item 4), so for the finished task below the separately composed profile
// keeps its own index after the other profile's cleanup, as before RFC-730 — the per-instance isolation this file locks.
// The wiring guard is `rfc709-call-graph-index-host-instance-boundary.test.ts` (sources only, in the read-only pool).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import type { Hono } from 'hono'
import { standaloneSelections } from '@/bootstrap/standalone'
import type { DeploymentSelections } from '@/bootstrap/deploymentProfile'
import { composeLocalRepositoryRevisionContent } from '@/modules/source-control/composition/repositoryRevisionContent'
import type {
  RepositoryClassIndex,
  RepositoryRevisionContent,
  RepositoryRevisionContentFactory,
} from '@/modules/source-control/public/participants'
import type { WorkspaceContentSnapshotRef } from '@/modules/source-control/public/types'
import { createCallGraphIndexCache } from '@/modules/workspace-insight/composition'
import { runGit } from '@/platform/execution/local/gitProcess'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'

const TOKEN = 'c'.repeat(64)
const CALLER = 'src/A.java#A.run'
const open = registerProviderHttpApplicationLifetime()
// The applications restore their configuration files when the lifetime disposes them after each case, so the homes go
// only after the last case.
const HOMES: string[] = []
afterAll(() => {
  for (const home of HOMES) rmSync(home, { recursive: true, force: true })
})

/** The local revision content, with every class index build recorded by its worktree root. */
function countingContent(): {
  factory: RepositoryRevisionContentFactory
  builds: (string | null)[]
} {
  const local = composeLocalRepositoryRevisionContent()
  const builds: (string | null)[] = []
  return {
    builds,
    factory: {
      bind(root) {
        const content = local.bind(root)
        return Object.freeze({
          ...content,
          classIndex() {
            builds.push(root)
            return content.classIndex()
          },
        })
      },
    },
  }
}

/** A git worktree whose `A.run` calls `OrderService.charge`, declared in `file`. */
async function writeWorktree(root: string, file: string): Promise<void> {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'src', 'billing'), { recursive: true })
  writeFileSync(
    join(root, 'src/A.java'),
    'class A {\n  private OrderService svc;\n  void run() {\n    svc.charge();\n  }\n}\n',
  )
  writeFileSync(join(root, file), 'class OrderService {\n  void charge() {}\n}\n')
  expect((await runGit(root, ['init', '-q', '-b', 'main'])).exitCode).toBe(0)
}

describeEachProvider('RFC-709 call-graph index cache across applications on one database', (h) => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-rfc709-'))
    HOMES.push(home)
  })

  async function seedTask(
    db: PersistenceDb,
    worktree: string,
    cause: 'finalize' | 'webhook',
  ): Promise<string> {
    const id = ulid()
    const snapshot = '{"$schema_version":4,"inputs":[],"nodes":[],"edges":[],"outputs":[]}'
    await workflowFixture(db, { id, name: id, definition: snapshot })
    await taskFixture(db, {
      id,
      name: id,
      workflowId: id,
      workflowSnapshot: snapshot,
      repoPath: worktree,
      worktreePath: worktree,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      startedAt: 1,
      finishedAt: 2,
      spaceKind: 'scratch',
      // A terminal task whose workspace cleanup is claimed: the finalize removes it; the boot recovery takes over a
      // webhook-terminal claim.
      workspacePruningAt: 100,
      ...(cause === 'webhook'
        ? { workspacePruneCause: 'webhook-terminal', webhookTriggerId: 'rfc709-trigger' }
        : {}),
    })
    return id
  }
  async function targets(app: Hono, taskId: string) {
    const res = await app.request(
      `/api/tasks/${taskId}/call-targets?methodRef=${encodeURIComponent(CALLER)}`,
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    )
    const body = (await res.json()) as {
      targets?: { label: string; ref?: string }[]
      code?: string
    }
    return { status: res.status, refs: body.targets?.map((t) => t.ref) ?? body.code }
  }
  const compose = (selections: DeploymentSelections, appHome: string) =>
    open(h.applicationBinding, {
      token: TOKEN,
      dbVersion: 1,
      appHome,
      deploymentSelections: selections,
    })
  const profile = (appHome: string, content: RepositoryRevisionContentFactory) => ({
    ...standaloneSelections({ appHome }),
    repositoryRevisionContent: content,
  })
  const at = (file: string) => [`${file}#OrderService.charge`]
  const finalize = (application: ProviderHttpApplication, taskId: string) =>
    application.taskExecution.workspace.finalizeClaimedWorkspace(taskId)

  test('one profile handed to two applications: one build, and either application’s cleanup invalidates it', async () => {
    const counting = countingContent()
    const shared = profile(home, counting.factory)
    const a = await compose(shared, home)
    const b = await compose(shared, home)
    const worktree = join(home, 'worktrees', 'shared')
    await writeWorktree(worktree, 'src/OrderService.java')
    const taskId = await seedTask(h.db, worktree, 'finalize')

    expect(await targets(a.app, taskId)).toEqual({ status: 200, refs: at('src/OrderService.java') })
    expect(await targets(b.app, taskId)).toEqual({ status: 200, refs: at('src/OrderService.java') })
    expect(counting.builds).toEqual([worktree])

    // B removes the worktree (the cleanup the task finalize and the prune nudge run): the routes answer 410…
    await finalize(b, taskId)
    expect(await targets(a.app, taskId)).toEqual({ status: 410, refs: 'task-worktree-missing' })
    // …and the index is gone for A too: a worktree reappearing at that root is indexed afresh.
    await writeWorktree(worktree, 'src/billing/OrderService.java')
    expect(await targets(a.app, taskId)).toEqual({
      status: 200,
      refs: at('src/billing/OrderService.java'),
    })
    expect(await targets(b.app, taskId)).toEqual({
      status: 200,
      refs: at('src/billing/OrderService.java'),
    })
    expect(counting.builds).toEqual([worktree, worktree])
  })

  test('one profile: the other application’s boot recovery of a webhook-terminal claim invalidates it too', async () => {
    const counting = countingContent()
    const shared = profile(home, counting.factory)
    const a = await compose(shared, home)
    const b = await compose(shared, home)
    const worktree = join(home, 'worktrees', 'webhook')
    await writeWorktree(worktree, 'src/OrderService.java')
    const taskId = await seedTask(h.db, worktree, 'webhook')
    expect(await targets(a.app, taskId)).toEqual({ status: 200, refs: at('src/OrderService.java') })
    const recovery = b.lifecycleSteps['workspace-maintenance-recovery']
    if (typeof recovery !== 'function')
      throw new Error('workspace-maintenance-recovery not composed')
    await recovery()
    await writeWorktree(worktree, 'src/billing/OrderService.java')
    expect(await targets(a.app, taskId)).toEqual({
      status: 200,
      refs: at('src/billing/OrderService.java'),
    })
    expect(counting.builds).toEqual([worktree, worktree])
  })

  test('two profiles composed separately: each builds its own index, one’s cleanup leaves the other’s alone', async () => {
    const counting = countingContent()
    const homeA = join(home, 'a')
    const homeB = join(home, 'b')
    for (const appHome of [homeA, homeB]) mkdirSync(appHome)
    const a = await compose(profile(homeA, counting.factory), homeA)
    const b = await compose(profile(homeB, counting.factory), homeB)
    const worktree = join(home, 'worktrees', 'separate')
    await writeWorktree(worktree, 'src/OrderService.java')
    const taskId = await seedTask(h.db, worktree, 'finalize')

    expect(await targets(a.app, taskId)).toEqual({ status: 200, refs: at('src/OrderService.java') })
    expect(await targets(b.app, taskId)).toEqual({ status: 200, refs: at('src/OrderService.java') })
    expect(counting.builds).toEqual([worktree, worktree])

    await finalize(a, taskId)
    await writeWorktree(worktree, 'src/billing/OrderService.java')
    // A's own cleanup invalidated A's index: rebuilt over the new tree.
    expect(await targets(a.app, taskId)).toEqual({
      status: 200,
      refs: at('src/billing/OrderService.java'),
    })
    // B's index never heard of it: the task is finished, so its index is keyed by the task's generation (RFC-730) and it
    // still maps the class to the old file, which is gone — the call is unresolved.
    expect(await targets(b.app, taskId)).toEqual({ status: 200, refs: [undefined] })
    expect(counting.builds).toEqual([worktree, worktree, worktree])
  })

  test('runtime anchor: the route reads the cache its profile states, not another one', async () => {
    const counting = countingContent()
    const selections = profile(home, counting.factory)
    const application = await compose(selections, home)
    const worktree = join(home, 'worktrees', 'anchor')
    await writeWorktree(worktree, 'src/OrderService.java')
    const taskId = await seedTask(h.db, worktree, 'finalize')
    expect((await targets(application.app, taskId)).status).toBe(200)
    expect((await targets(application.app, taskId)).status).toBe(200)
    expect(counting.builds).toEqual([worktree])
    // Another cache's invalidation does not reach the route…
    createCallGraphIndexCache().invalidate(worktree)
    expect((await targets(application.app, taskId)).status).toBe(200)
    expect(counting.builds).toEqual([worktree])
    // …the profile's does.
    selections.hostState.callGraphIndex.invalidate(worktree)
    expect((await targets(application.app, taskId)).status).toBe(200)
    expect(counting.builds).toEqual([worktree, worktree])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The cache itself: two instances share nothing, each keeps HEAD’s semantics
// ---------------------------------------------------------------------------------------------------------------------

/** A revision content whose class index builds are counted and released by hand. */
function controlledContent() {
  const builds: Array<ReturnType<typeof Promise.withResolvers<RepositoryClassIndex>>> = []
  const content = {
    classIndex() {
      const build = Promise.withResolvers<RepositoryClassIndex>()
      builds.push(build)
      return build.promise
    },
  } as unknown as RepositoryRevisionContent
  return { content, builds }
}
const indexOf = (entries: Record<string, string[]>): RepositoryClassIndex =>
  new Map(Object.entries(entries))
/** RFC-730: two content snapshot identities of one root. */
const S1 = 'snapshot-1' as WorkspaceContentSnapshotRef
const S2 = 'snapshot-2' as WorkspaceContentSnapshotRef

describe('RFC-709 the cache is per instance and keeps HEAD’s semantics', () => {
  test('a plain object with three methods; two caches share nothing', async () => {
    const a = createCallGraphIndexCache()
    const b = createCallGraphIndexCache()
    expect(a).not.toBe(b)
    // A plain object (the census reads the literal's members); no state on the surface.
    expect(Object.isFrozen(a)).toBe(false)
    expect(Object.keys(a).sort()).toEqual(['classIndexFor', 'identityFor', 'invalidate'])
    const { content, builds } = controlledContent()
    const first = a.classIndexFor('/w', S1, content)
    const other = b.classIndexFor('/w', S1, content)
    expect(builds).toHaveLength(2)
    builds[0]!.resolve(indexOf({ A: ['a.ts'] }))
    builds[1]!.resolve(indexOf({ B: ['b.ts'] }))
    expect([...(await first).keys()]).toEqual(['A'])
    expect([...(await other).keys()]).toEqual(['B'])
    // B's invalidation does not reach A.
    b.invalidate('/w')
    expect(await a.classIndexFor('/w', S1, content)).toBe(await first)
    expect(builds).toHaveLength(2)
  })

  test('one build per root; concurrent first requests share it; another root builds its own', async () => {
    const cache = createCallGraphIndexCache()
    const { content, builds } = controlledContent()
    const first = cache.classIndexFor('/w', S1, content)
    const second = cache.classIndexFor('/w', S1, content)
    expect(second).toBe(first)
    expect(builds).toHaveLength(1)
    const elsewhere = cache.classIndexFor('/v', S1, content)
    expect(builds).toHaveLength(2)
    builds[0]!.resolve(indexOf({ A: ['a.ts'] }))
    builds[1]!.resolve(indexOf({}))
    await Promise.all([first, elsewhere])
    expect(cache.classIndexFor('/w', S1, content)).toBe(first)
    expect(builds).toHaveLength(2)
  })

  test('a failed build is evicted; a late failure never evicts a newer entry', async () => {
    const cache = createCallGraphIndexCache()
    const { content, builds } = controlledContent()
    const failed = cache.classIndexFor('/w', S1, content)
    builds[0]!.reject(new Error('scan failed'))
    await expect(failed).rejects.toThrow('scan failed')
    const retried = cache.classIndexFor('/w', S1, content)
    expect(retried).not.toBe(failed)
    expect(builds).toHaveLength(2)
    // An invalidation while a build is in flight, then that build fails: the newer entry stays.
    cache.invalidate('/w')
    const newer = cache.classIndexFor('/w', S1, content)
    expect(builds).toHaveLength(3)
    builds[1]!.reject(new Error('late failure'))
    await expect(retried).rejects.toThrow('late failure')
    builds[2]!.resolve(indexOf({ C: ['c.ts'] }))
    await newer
    expect(cache.classIndexFor('/w', S1, content)).toBe(newer)
    expect(builds).toHaveLength(3)
  })

  test('RFC-730: another snapshot identity rebuilds and replaces the root’s entry; the older one’s late failure keeps it', async () => {
    const cache = createCallGraphIndexCache()
    const { content, builds } = controlledContent()
    const first = cache.classIndexFor('/w', S1, content)
    builds[0]!.resolve(indexOf({ A: ['a.ts'] }))
    await first
    expect(cache.classIndexFor('/w', S1, content)).toBe(first)
    // The content changed: a fresh build, filed under the new identity — one entry per root.
    const changed = cache.classIndexFor('/w', S2, content)
    expect(changed).not.toBe(first)
    expect(builds).toHaveLength(2)
    expect(cache.classIndexFor('/w', S2, content)).toBe(changed)
    // Asking with the old identity again builds again (it replaced the entry; nothing older is kept).
    const back = cache.classIndexFor('/w', S1, content)
    expect(builds).toHaveLength(3)
    // A build that fails after a newer identity replaced it does not evict the newer entry.
    const newest = cache.classIndexFor('/w', S2, content)
    expect(builds).toHaveLength(4)
    builds[2]!.reject(new Error('late failure'))
    await expect(back).rejects.toThrow('late failure')
    builds[1]!.resolve(indexOf({ B: ['b.ts'] }))
    builds[3]!.resolve(indexOf({ C: ['c.ts'] }))
    await Promise.all([changed, newest])
    expect(cache.classIndexFor('/w', S2, content)).toBe(newest)
    expect(builds).toHaveLength(4)
  })

  test('invalidation drops one root and the next request rebuilds it', async () => {
    const cache = createCallGraphIndexCache()
    const { content, builds } = controlledContent()
    const w = cache.classIndexFor('/w', S1, content)
    const v = cache.classIndexFor('/v', S1, content)
    for (const build of builds) build.resolve(indexOf({}))
    await Promise.all([w, v])
    cache.invalidate('/w')
    cache.invalidate('/never-built')
    expect(cache.classIndexFor('/v', S1, content)).toBe(v)
    expect(cache.classIndexFor('/w', S1, content)).not.toBe(w)
    expect(builds).toHaveLength(3)
  })
})
