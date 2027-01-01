// RFC-210 T30/T31/T34 — auto-commit-push 递归进 submodule。
//
// 这是本 RFC 三处静默数据丢失的第三处，两个形态：
//
//  1. **子仓脏 ⟹ skipped-empty**。父仓的 `status --porcelain` 会因为子仓脏而
//     显示 ` M sub`（脏检查门放行），但 `diff --cached --numstat` 对它是**空**的
//     —— gitlink 没动，父仓没有任何可暂存的变化。于是 filesChanged===0，整个
//     commit-push 判为「无变更」，agent 在子仓里的工作一个字节都没提交，连
//     message 生成会话都不会起。
//
//  2. **推出悬空 gitlink**。agent 自己在子仓里 commit 了（子仓恒为 detached
//     HEAD），父仓于是提交并推送一个指向「只存在于本地子仓、不在任何分支上」的
//     commit。别人 clone 下来 `submodule update` 必失败。
//
// 修法是先递归处理子仓（建同名工作分支 → commit → push），全部成功了父仓才
// bump gitlink 并推。任一子仓推不上去就**扣住父仓**——宁可少推一次，也不让远端
// 出现无法解析的 gitlink。

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import type { RepositoryPublicationTransport } from '../src/modules/source-control/public/types'
import { runCommitPush } from '@/modules/task-execution/infrastructure/commitPushAttempt'
import { runGit } from '@/platform/execution/local/gitProcess'
import { composeSqliteCommitPushDeps } from './helpers/commitPush'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  CandidatePublicationStore,
  MappedCandidatePublicationTransport,
  completionBarrier,
  enteredBeforeOutcome,
} from './helpers/repositoryCandidatePublication'
import { useScopedEnv } from './helpers/scopedEnv'
import { wsRef, repoRef } from './helpers/workspaceRefs'
const scopedEnv = useScopedEnv()

const created: string[] = []
let db: PersistenceDb
const gitCfgDir = mkdtempSync(join(tmpdir(), 'aw-rfc210-cp-cfg-'))

// This machine's global gitconfig enables protocol.file.allow; CI's does not, and
// the production path runs without the flag. Inject it explicitly or these pass
// locally and fail under CI's --isolate.
beforeAll(() => {
  const cfg = join(gitCfgDir, 'gitconfig')
  writeFileSync(cfg, '[protocol "file"]\n\tallow = always\n[user]\n\tname = t\n\temail = t@e.com\n')
})
beforeEach(() => {
  scopedEnv.set('GIT_CONFIG_GLOBAL', join(gitCfgDir, 'gitconfig'))
})

afterAll(() => {
  rmSync(gitCfgDir, { recursive: true, force: true })
  for (const d of created) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  created.push(d)
  return d
}

async function initRepo(dir: string, file: string, content: string): Promise<void> {
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@e.com'])
  await runGit(dir, ['config', 'user.name', 'T'])
  writeFileSync(join(dir, file), content)
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
}

/**
 * Parent worktree with one submodule, both wired to bare remotes so a real push
 * can be attempted. `subPushable=false` makes the submodule's remote read-only
 * by pointing it at a path that does not exist.
 */
async function fixture(subPushable: boolean): Promise<{ parent: string; subOrigin: string }> {
  const subRemote = join(tmp('aw-rfc210-cp-subrem-'), 'sub.git')
  await runGit(tmp('aw-rfc210-cp-x-'), ['init', '-q', '--bare', subRemote])
  const sub = tmp('aw-rfc210-cp-sub-')
  await initRepo(sub, 'a.txt', 'v1\n')
  await runGit(sub, ['remote', 'add', 'origin', subRemote])
  await runGit(sub, ['push', '-q', 'origin', 'main'])

  const parentRemote = join(tmp('aw-rfc210-cp-prem-'), 'parent.git')
  await runGit(tmp('aw-rfc210-cp-y-'), ['init', '-q', '--bare', parentRemote])
  const parent = tmp('aw-rfc210-cp-parent-')
  await initRepo(parent, 'README.md', 'root\n')
  await runGit(parent, ['submodule', 'add', '-q', sub, 'vendor'])
  await runGit(parent, ['commit', '-q', '-m', 'add submodule'])
  await runGit(parent, ['remote', 'add', 'origin', parentRemote])
  await runGit(parent, ['push', '-q', 'origin', 'main'])
  await runGit(parent, ['submodule', 'update', '--init', '-q'])
  // The runner pushes `repoBranch`; production puts the worktree on it before
  // commit-push runs, so the fixture must too.
  await runGit(parent, ['checkout', '-q', '-b', 'agent-workflow/t1'])

  if (!subPushable) {
    await runGit(join(parent, 'vendor'), [
      'remote',
      'set-url',
      'origin',
      join(tmp('aw-rfc210-cp-gone-'), 'nope.git'),
    ])
  }
  // `git submodule add <path>` makes THAT path the submodule's origin, so a push
  // from inside the submodule lands there — not in the bare remote `sub` itself
  // pushes to.
  return { parent, subOrigin: sub }
}

/**
 * The same explicit-column seeding as commit-push-runner.test.ts, expressed on the
 * provider-neutral client so both engines run it. `execution_lineage_id` /
 * `lineage_slot_path_json` are written out: the SQLite-only trigger
 * `rfc328_tasks_lineage_after_insert` has no PostgreSQL counterpart by design.
 */
async function seedTask(repo: string): Promise<PersistenceDb> {
  await workflowFixture(db, { id: 'wf', name: 'f', definition: '{}' })
  await taskFixture(db, {
    id: 't1',
    name: 'cp',
    workflowId: 'wf',
    workflowSnapshot: '{}',
    repoPath: repo,
    worktreePath: repo,
    baseBranch: 'main',
    branch: 'agent-workflow/t1',
    status: 'running',
    inputs: '{}',
    startedAt: 1,
    schemaVersion: 1,
    executionLineageId: 't1',
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: 't1', workflowRevision: null },
    ]),
  })
  // The mint factory enforces "born-running ⟹ child row", so provide the
  // triggering agent run exactly as production does.
  await nodeRunFixture(db, {
    id: 'parent-run',
    taskId: 't1',
    nodeId: 'writer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: 1,
  })
  return db
}

const baseParams = {
  taskId: 't1',
  agentNodeId: 'writer',
  agentName: 'writer',
  parentNodeRunId: 'parent-run',
  repoBranch: 'agent-workflow/t1',
  baseRef: 'main',
  gitUserName: 'AW Bot',
  gitUserEmail: 'bot@aw.local',
  diffMaxBytes: 4096,
  maxRepairRetries: 0,
  generateMessage: async () => ({ message: 'chore: submodule bump' }),
  generateRepair: async () => ({ message: null }),
}

// RFC-370: the real recursive consumer must finish the child session before parent work.
describeEachProvider('RFC-370 recursive publication close completion', (harness) => {
  for (const rejectClose of [false, true]) {
    test(
      rejectClose
        ? 'a close that is refused after the push of the submodule: it counts as not pushed, and the parent is not published'
        : 'held child close ACK prevents opening the parent publication',
      async () => {
        db = harness.db
        const { parent, subOrigin } = await fixture(true)
        await seedTask(parent)
        writeFileSync(join(parent, 'vendor', 'a.txt'), 'publication close boundary\n')
        const barrier = completionBarrier()
        const store = new CandidatePublicationStore()
        const failure = new Error('recursive child publication close rejected')
        store.locations.set(parent, parent)
        store.locations.set(join(parent, 'vendor'), join(parent, 'vendor'))
        store.hooks.set('publication:close', async () => {
          if (store.publicationCloses !== 1) return
          await barrier.before()
          if (rejectClose) throw failure
        })
        const pending = runCommitPush(
          { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
          composeSqliteCommitPushDeps(db, {
            publicationTransport: Object.freeze(new MappedCandidatePublicationTransport(store)),
          }),
        )
        try {
          await enteredBeforeOutcome(barrier.entered, pending)
          expect(store.publicationOpens).toBe(1)
          expect(store.publicationCloses).toBe(1)
          const childHead = await runGit(subOrigin, ['rev-parse', 'refs/heads/agent-workflow/t1'])
          expect(childHead.exitCode).toBe(0)
          const parentUrl = (await runGit(parent, ['remote', 'get-url', 'origin'])).stdout.trim()
          expect(
            (await runGit(parentUrl, ['rev-parse', '--verify', 'refs/heads/agent-workflow/t1']))
              .exitCode,
          ).not.toBe(0)
          barrier.release()
          if (rejectClose) {
            expect((await pending).meta).toMatchObject({
              pushOutcome: 'commit-local-subrepo-failed',
              pushError: `submodule 'vendor': ${failure.message}`,
              commitSha: null,
              subrepos: [
                { path: 'vendor', committed: true, pushed: false, error: failure.message },
              ],
            })
            expect(store.publicationOpens).toBe(1)
            expect(
              (await runGit(parentUrl, ['rev-parse', '--verify', 'refs/heads/agent-workflow/t1']))
                .exitCode,
            ).not.toBe(0)
          } else {
            expect((await pending).meta.pushOutcome).toBe('pushed')
            expect(store.publicationOpens).toBe(2)
            expect(store.publicationCloses).toBe(2)
            expect(
              (await runGit(parentUrl, ['rev-parse', '--verify', 'refs/heads/agent-workflow/t1']))
                .exitCode,
            ).toBe(0)
          }
        } finally {
          barrier.release()
          await pending.catch(() => undefined)
        }
      },
      120_000,
    )
  }
})

describeEachProvider('RFC-210 子仓递归 commit-push（双引擎）', (harness: ProviderHarness) => {
  beforeEach(() => {
    db = harness.db
  })

  describe('RFC-210 recursive commit & push', () => {
    test('RFC-321 opens a separate owner-bound publication session for each remote', async () => {
      const { parent } = await fixture(true)
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'separate-remote-credential\n')
      const opens: Array<{
        subject: { readonly kind: 'user'; readonly userId: string } | { readonly kind: 'system' }
        remoteUrl: string
      }> = []
      let closes = 0
      const publicationTransport: RepositoryPublicationTransport = {
        async open(input) {
          opens.push(input)
          return {
            ok: true,
            session: {
              endpointUrl: input.remoteUrl,
              receipt: {
                credentialSource: 'legacy',
                credentialRevision: null,
                endpointSource: 'local-fixture',
                endpointBindingDigest: null,
              },
              runNetwork(repoPath, args, options) {
                return runGit(repoPath, [...args], options)
              },
              close() {
                closes += 1
              },
            },
          }
        },
      }

      const result = await runCommitPush(
        {
          ...baseParams,
          worktreePath: wsRef(parent),
          repositoryIdentity: repoRef(parent),
          ownerUserId: 'submodule-owner',
        },
        composeSqliteCommitPushDeps(await seedTask(parent), { publicationTransport }),
      )

      expect(result.meta.pushOutcome).toBe('pushed')
      expect(opens).toHaveLength(2)
      expect(opens[0]?.remoteUrl).not.toBe(opens[1]?.remoteUrl)
      expect(opens.map((opened) => opened.subject)).toEqual([
        { kind: 'user', userId: 'submodule-owner' },
        { kind: 'user', userId: 'submodule-owner' },
      ])
      expect(closes).toBe(2)
    }, 120_000)

    test('RFC-321 submodule authentication failure is stable and never reaches the parent remote', async () => {
      const { parent } = await fixture(true)
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'rejected-submodule-credential\n')
      let openings = 0
      let closes = 0
      const publicationTransport: RepositoryPublicationTransport = {
        async open(input) {
          openings += 1
          return {
            ok: true,
            session: {
              endpointUrl: input.remoteUrl,
              receipt: {
                credentialSource: 'personal',
                credentialRevision: 3,
                endpointSource: 'admin-mapping',
                endpointBindingDigest: 'a'.repeat(64),
              },
              runNetwork(repoPath, args, options) {
                return args.includes('push')
                  ? Promise.resolve({
                      stdout: '',
                      stderr: 'remote: Write access to repository not granted',
                      exitCode: 1,
                    })
                  : runGit(repoPath, [...args], options)
              },
              close() {
                closes += 1
              },
            },
          }
        },
      }

      const result = await runCommitPush(
        {
          ...baseParams,
          worktreePath: wsRef(parent),
          repositoryIdentity: repoRef(parent),
          ownerUserId: 'submodule-owner',
        },
        composeSqliteCommitPushDeps(await seedTask(parent), { publicationTransport }),
      )

      expect(result.meta.pushOutcome).toBe('commit-local-subrepo-failed')
      expect(result.meta.subrepos?.[0]?.error).toBe('repository-push-authorization-failed')
      expect(result.meta.pushError).toContain('repository-push-authorization-failed')
      expect(openings).toBe(1)
      expect(closes).toBe(1)
    }, 120_000)

    test('dirty submodule content is committed through — no longer skipped-empty', async () => {
      const { parent } = await fixture(true)
      // Agent edits INSIDE the submodule and leaves it uncommitted. The parent's
      // `diff --cached` sees nothing, which used to end the run as skipped-empty.
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'edited-by-agent\n')

      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )
      expect(res.meta.pushOutcome).not.toBe('skipped-empty')
      expect(res.meta.subrepos).toHaveLength(1)
      expect(res.meta.subrepos?.[0]?.committed).toBe(true)
      expect(res.meta.subrepos?.[0]?.pushed).toBe(true)
      // The submodule is on a real branch now, not a detached HEAD.
      const branch = await runGit(join(parent, 'vendor'), ['rev-parse', '--abbrev-ref', 'HEAD'])
      expect(branch.stdout.trim()).toBe('agent-workflow/t1')
    }, 120_000)

    test('the submodule content actually reaches its remote', async () => {
      const { parent, subOrigin } = await fixture(true)
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'published\n')
      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )
      const sha = res.meta.subrepos?.[0]?.toSha ?? ''
      expect(sha).toMatch(/^[a-f0-9]{40}$/)
      // A gitlink is only meaningful if the remote can resolve it — assert the
      // branch the runner pushed points at exactly the commit it reported.
      const onRemote = await runGit(subOrigin, ['rev-parse', 'refs/heads/agent-workflow/t1'])
      expect(onRemote.exitCode).toBe(0)
      expect(onRemote.stdout.trim()).toBe(sha)
    }, 120_000)

    test('RFC-308 parent mount exclusion skips the whole dirty submodule tree', async () => {
      const { parent, subOrigin } = await fixture(true)
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'must stay local\n')
      const before = (await runGit(subOrigin, ['rev-parse', 'refs/heads/main'])).stdout.trim()

      const res = await runCommitPush(
        {
          ...baseParams,
          worktreePath: wsRef(parent),
          repositoryIdentity: repoRef(parent),
          excludePatterns: ['/vendor/'],
        },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )
      expect(res.meta.pushOutcome).toBe('skipped-excluded')
      expect(res.meta.exclusions?.paths).toEqual(['vendor'])
      expect((await runGit(subOrigin, ['rev-parse', 'refs/heads/main'])).stdout.trim()).toBe(before)
      expect(
        (await runGit(subOrigin, ['show-ref', '--verify', 'refs/heads/agent-workflow/t1']))
          .exitCode,
      ).not.toBe(0)
    }, 120_000)

    test('RFC-308 child-root rules exclude submodule files before commit', async () => {
      const { parent, subOrigin } = await fixture(true)
      writeFileSync(join(parent, 'vendor', 'secret.tmp'), 'must stay local\n')

      const res = await runCommitPush(
        {
          ...baseParams,
          worktreePath: wsRef(parent),
          repositoryIdentity: repoRef(parent),
          excludePatterns: ['*.tmp'],
        },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )
      expect(res.meta.pushOutcome).toBe('skipped-excluded')
      expect(res.meta.exclusions?.paths).toEqual(['vendor/secret.tmp'])
      expect(
        (await runGit(subOrigin, ['show-ref', '--verify', 'refs/heads/agent-workflow/t1']))
          .exitCode,
      ).not.toBe(0)
    }, 120_000)

    test('RFC-308 excluded pre-committed submodule history is visible and withheld', async () => {
      const { parent, subOrigin } = await fixture(true)
      const sub = join(parent, 'vendor')
      writeFileSync(join(sub, 'leak.trace'), 'already committed by agent\n')
      await runGit(sub, ['add', '-A'])
      await runGit(sub, ['commit', '-q', '-m', 'agent leak'])

      const res = await runCommitPush(
        {
          ...baseParams,
          worktreePath: wsRef(parent),
          repositoryIdentity: repoRef(parent),
          excludePatterns: ['*.trace'],
        },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )
      expect(res.meta.pushOutcome).toBe('commit-local-subrepo-failed')
      expect(res.meta.exclusions).toMatchObject({
        paths: ['vendor/leak.trace'],
        historyBlocked: true,
      })
      expect(
        (await runGit(subOrigin, ['show-ref', '--verify', 'refs/heads/agent-workflow/t1']))
          .exitCode,
      ).not.toBe(0)
    }, 120_000)

    test('a submodule that cannot be pushed WITHHOLDS the parent (no dangling gitlink)', async () => {
      const { parent } = await fixture(false)
      writeFileSync(join(parent, 'vendor', 'a.txt'), 'cannot-publish\n')
      const parentHeadBefore = (await runGit(parent, ['rev-parse', 'HEAD'])).stdout.trim()

      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
        composeSqliteCommitPushDeps(await seedTask(parent)),
      )

      expect(res.meta.pushOutcome).toBe('commit-local-subrepo-failed')
      expect(res.meta.subrepos?.[0]?.pushed).toBe(false)
      expect(res.meta.subrepos?.[0]?.error).not.toBeNull()
      // The parent must NOT have committed: pushing its gitlink bump would point
      // the remote at a submodule commit nobody can fetch.
      expect((await runGit(parent, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(parentHeadBefore)
      expect(res.meta.commitSha).toBeNull()
      // The submodule work is still committed LOCALLY — the user can retry.
      expect(res.meta.subrepos?.[0]?.committed).toBe(true)
      expect(readFileSync(join(parent, 'vendor', 'a.txt'), 'utf8')).toBe('cannot-publish\n')
    }, 120_000)

    test('a repo with no submodules behaves exactly as before', async () => {
      const plain = tmp('aw-rfc210-cp-plain-')
      await initRepo(plain, 'f.txt', 'v1\n')
      const remote = join(tmp('aw-rfc210-cp-plainrem-'), 'r.git')
      await runGit(tmp('aw-rfc210-cp-z-'), ['init', '-q', '--bare', remote])
      await runGit(plain, ['remote', 'add', 'origin', remote])
      await runGit(plain, ['push', '-q', 'origin', 'main'])
      await runGit(plain, ['checkout', '-q', '-b', 'agent-workflow/t1'])
      writeFileSync(join(plain, 'f.txt'), 'v2\n')

      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(plain), repositoryIdentity: repoRef(plain) },
        composeSqliteCommitPushDeps(await seedTask(plain)),
      )
      expect(res.meta.pushOutcome).toBe('pushed')
      // No submodules ⟹ the field is omitted entirely, keeping these rows
      // byte-identical to pre-RFC-210.
      expect(res.meta.subrepos).toBeUndefined()
    }, 120_000)
  })
})
