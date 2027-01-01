// RFC-210 实现门 A8-fix — 嵌套子仓的 clean 预提交不再被跳过，红→绿锁。
//
// Codex 实现门（design/RFC-210-recursive-submodule-isolation/codex-impl-gate-2026-07-22.md
// critical #4）实测出的链条：`commitPushSubmodules` 用超级项目的
// `rev-parse HEAD:vendor/inner` 读 recorded gitlink，但该语法**穿不透 vendor
// 这一层 gitlink**（实测 exit 128 "exists on disk, but not in 'HEAD'"）。agent
// 已在 inner 里 commit 过（inner clean、只是领先），于是 `isDirty=false 且
// movedAhead=false`，inner 的 push 被整个跳过；随后 vendor 因 inner 的 gitlink
// 变脏而照常 commit+push，超级项目也推成功 —— 远端的 vendor 引用一个从未推到
// inner 远端的 SHA，任何人 clone 下来 `submodule update` 必失败。
//
// 修法：recorded 从**直接父仓**读（`git -C vendor rev-parse HEAD:inner`）；查
// 不到 recorded（新增子仓，父层 HEAD 里没有）按"必须推"处理，不是按"没动"。
// A8 原修复的语义保持不变：真正没动过的子仓一个 ref 都不写。

import { repoRef, wsRef } from './helpers/workspaceRefs'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { runCommitPush } from '@/modules/task-execution/infrastructure/commitPushAttempt'
import { runGit } from '@/platform/execution/local/gitProcess'
import { composeSqliteCommitPushDeps } from './helpers/commitPush'
import { describeEachProvider } from './helpers/eachProvider'
import { GitWorkspaceStore, MappedGitWorkspaceFactory } from './helpers/repositoryGitWorkspace'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const created: string[] = []
const gitCfgDir = mkdtempSync(join(tmpdir(), 'aw-rfc210-cpn-cfg-'))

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

const ADD = ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q'] as const

/**
 * Two-level fixture: superproject → vendor → inner, all with pushable origins
 * (the source repos themselves; pushing a NON-checked-out branch into a
 * non-bare repo is allowed, same trick as the sibling commit-push suite).
 */
async function fixture(): Promise<{ parent: string; vendorSrc: string; innerSrc: string }> {
  const innerSrc = tmp('aw-rfc210-cpn-inner-')
  await initRepo(innerSrc, 'i.txt', 'i1\n')
  const vendorSrc = tmp('aw-rfc210-cpn-vendor-')
  await initRepo(vendorSrc, 'v.txt', 'v1\n')
  await runGit(vendorSrc, [...ADD, innerSrc, 'inner'])
  await runGit(vendorSrc, ['commit', '-q', '-m', 'add inner'])

  const parentRemote = join(tmp('aw-rfc210-cpn-prem-'), 'parent.git')
  await runGit(tmp('aw-rfc210-cpn-x-'), ['init', '-q', '--bare', parentRemote])
  const parent = tmp('aw-rfc210-cpn-parent-')
  await initRepo(parent, 'README.md', 'root\n')
  await runGit(parent, [...ADD, vendorSrc, 'vendor'])
  await runGit(parent, ['commit', '-q', '-m', 'add vendor'])
  await runGit(parent, ['remote', 'add', 'origin', parentRemote])
  await runGit(parent, ['push', '-q', 'origin', 'main'])
  await runGit(parent, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'update',
    '--init',
    '--recursive',
    '-q',
  ])
  await runGit(parent, ['checkout', '-q', '-b', 'agent-workflow/t1'])
  return { parent, vendorSrc, innerSrc }
}

/**
 * RFC-359 AC-6: the same explicit columns the sibling commit-push suites seed, but
 * through the neutral query builder instead of `INSERT INTO …` text — the raw
 * statements only parsed against the bun:sqlite dialect.
 */
async function seedTask(db: PersistenceDb, repo: string): Promise<void> {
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
    // The SQLite-only `rfc328_tasks_lineage_after_insert` trigger has no PostgreSQL
    // counterpart by design, so a direct fixture INSERT writes both causal columns
    // itself (root task ⇒ lineage id = own id, single `task-root` frame).
    executionLineageId: 't1',
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: 't1', workflowRevision: null },
    ]),
  })
  await nodeRunFixture(db, {
    id: 'parent-run',
    taskId: 't1',
    nodeId: 'writer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: 1,
  })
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
  generateMessage: async () => ({ message: 'chore: nested submodule bump' }),
  generateRepair: async () => ({ message: null }),
}

// RFC-359 AC-6：同一段判据在两个引擎上各跑一遍。每个用例的 git 夹具都是现建的
// `mkdtemp` 目录，两个引擎因此各拿一份全新的仓库，不会相互继承提交。
describeEachProvider('RFC-210 嵌套子仓预提交推送（双引擎）', (harness) => {
  describe('RFC-210 — nested pre-committed submodule push', () => {
    test('a clean-but-ahead vendor/inner is pushed before its parents publish gitlinks', async () => {
      const { parent, vendorSrc, innerSrc } = await fixture()
      // The agent commits INSIDE inner itself — inner ends up CLEAN but ahead of
      // the gitlink vendor records. This is the exact shape the superproject-level
      // `rev-parse HEAD:vendor/inner` probe could not see.
      const inner = join(parent, 'vendor', 'inner')
      writeFileSync(join(inner, 'i.txt'), 'agent-work\n')
      await runGit(inner, ['add', '-A'])
      await runGit(inner, [
        '-c',
        'user.email=t@e.com',
        '-c',
        'user.name=T',
        'commit',
        '-q',
        '-m',
        'agent commit in inner',
      ])
      const innerSha = (await runGit(inner, ['rev-parse', 'HEAD'])).stdout.trim()

      await seedTask(harness.db, parent)
      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
        composeSqliteCommitPushDeps(harness.db),
      )

      expect(res.meta.pushOutcome).toBe('pushed')
      const paths = (res.meta.subrepos ?? []).map((s) => s.path)
      expect(paths).toContain('vendor/inner')
      expect(paths).toContain('vendor')
      // Bottom-up: inner settles before vendor stages its gitlink.
      expect(paths.indexOf('vendor/inner')).toBeLessThan(paths.indexOf('vendor'))

      // inner's remote actually has the agent commit — the dangling-gitlink hole.
      const onInnerRemote = await runGit(innerSrc, ['rev-parse', 'refs/heads/agent-workflow/t1'])
      expect(onInnerRemote.exitCode).toBe(0)
      expect(onInnerRemote.stdout.trim()).toBe(innerSha)

      // vendor's pushed branch records exactly that inner sha…
      const vendorRecorded = await runGit(vendorSrc, [
        'rev-parse',
        'refs/heads/agent-workflow/t1:inner',
      ])
      expect(vendorRecorded.exitCode).toBe(0)
      expect(vendorRecorded.stdout.trim()).toBe(innerSha)

      // …and the superproject's pushed branch records vendor's pushed commit —
      // every layer of the chain is resolvable by a fresh clone.
      const vendorPushed = await runGit(vendorSrc, ['rev-parse', 'refs/heads/agent-workflow/t1'])
      const superRecorded = await runGit(parent, [
        'rev-parse',
        `refs/remotes/origin/agent-workflow/t1:vendor`,
      ])
      expect(superRecorded.stdout.trim()).toBe(vendorPushed.stdout.trim())
    }, 120_000)

    // Until 2026-12-31 an error that nobody had foreseen took everything along that was known of the submodules before, and
    // the attempt had no outcome at all.
    test('a push that breaks off keeps the parent back, says which one it was, and is made up for next time', async () => {
      const { parent, vendorSrc, innerSrc } = await fixture()
      writeFileSync(join(parent, 'vendor', 'inner', 'i.txt'), 'agent-work\n')
      await seedTask(harness.db, parent)
      const params = {
        ...baseParams,
        worktreePath: wsRef(parent),
        repositoryIdentity: repoRef(parent),
      }
      const broken = await runCommitPush(
        params,
        composeSqliteCommitPushDeps(harness.db, {
          runGit: async (directory, args, options) => {
            if (args.includes('push') && directory.endsWith('/vendor'))
              throw new Error('the way to the remote is gone')
            return runGit(directory, args, options)
          },
        }),
      )
      expect(broken.meta).toMatchObject({
        pushOutcome: 'commit-local-subrepo-failed',
        pushError: "submodule 'vendor': the way to the remote is gone",
        commitSha: null,
        subrepos: [
          { path: 'vendor/inner', committed: true, pushed: true, error: null },
          {
            path: 'vendor',
            committed: true,
            pushed: false,
            error: 'the way to the remote is gone',
          },
        ],
      })
      const published = 'refs/remotes/origin/agent-workflow/t1'
      expect((await runGit(parent, ['rev-parse', '--verify', published])).exitCode).not.toBe(0)

      const again = await runCommitPush(params, composeSqliteCommitPushDeps(harness.db))
      expect(again.meta).toMatchObject({
        pushOutcome: 'pushed',
        subrepos: [{ path: 'vendor', pushed: true, error: null }],
      })
      const onRemote = async (repository: string, ref: string) =>
        (await runGit(repository, ['rev-parse', ref])).stdout.trim()
      expect(await onRemote(parent, `${published}:vendor`)).toBe(
        await onRemote(vendorSrc, 'refs/heads/agent-workflow/t1'),
      )
      expect(await onRemote(vendorSrc, 'refs/heads/agent-workflow/t1:inner')).toBe(
        await onRemote(innerSrc, 'refs/heads/agent-workflow/t1'),
      )
    }, 120_000)

    // What the level above would publish next points at a commit that nobody else can fetch.
    const gone = 'the way to the remote is gone'
    const unreadable = 'fatal: index file corrupt'
    test.each([
      ['its push breaks off', 'push', gone, true],
      // Until 2026-12-31 it was passed over as one without changes: the work of the node was left behind without a word.
      ['its state cannot be read', 'status', unreadable, false],
    ] as const)(
      'an inner one that fails ends it there, and the level above is left as it is: %s',
      async (_, at, error, committed) => {
        const { parent } = await fixture()
        writeFileSync(join(parent, 'vendor', 'inner', 'i.txt'), 'agent-work\n')
        await seedTask(harness.db, parent)
        const { meta } = await runCommitPush(
          { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
          composeSqliteCommitPushDeps(harness.db, {
            runGit: async (directory, args, options) => {
              if (!directory.endsWith('/inner') || !args.includes(at))
                return runGit(directory, args, options)
              if (at === 'push') throw new Error(error)
              return { exitCode: 128, stdout: '', stderr: `${error}\n` }
            },
          }),
        )
        expect(meta).toMatchObject({
          pushOutcome: 'commit-local-subrepo-failed',
          pushError: `submodule 'vendor/inner': ${error}`,
          commitSha: null,
        })
        expect(meta.subrepos).toMatchObject([
          { path: 'vendor/inner', committed, pushed: false, error },
        ])
        const above = await runGit(join(parent, 'vendor'), [
          'branch',
          '--list',
          'agent-workflow/t1',
        ])
        expect(above.stdout).toBe('')
      },
      120_000,
    )

    test('untouched nested submodules still get no branch refs at all (A8 preserved)', async () => {
      const { parent, vendorSrc, innerSrc } = await fixture()
      // Only a PARENT-level change; vendor and inner are untouched.
      writeFileSync(join(parent, 'README.md'), 'root v2\n')

      await seedTask(harness.db, parent)
      const res = await runCommitPush(
        { ...baseParams, worktreePath: wsRef(parent), repositoryIdentity: repoRef(parent) },
        composeSqliteCommitPushDeps(harness.db),
      )
      expect(res.meta.pushOutcome).toBe('pushed')
      expect(res.meta.subrepos).toBeUndefined()
      // The fixed recorded-sha resolution must not misread "untouched" as
      // "moved": no working branch may appear in either submodule origin.
      for (const src of [vendorSrc, innerSrc]) {
        const ref = await runGit(src, ['rev-parse', '--verify', 'refs/heads/agent-workflow/t1'])
        expect(ref.exitCode).not.toBe(0)
      }
    }, 120_000)
  })
})

describeEachProvider('RFC-370 selected opaque recursive Git workspace', (harness) => {
  test('actual nested publication resolves direct parents through the selected factory and preserves every gitlink', async () => {
    const { parent, vendorSrc, innerSrc } = await fixture()
    const inner = join(parent, 'vendor', 'inner')
    writeFileSync(join(inner, 'i.txt'), 'selected nested content\n')
    await runGit(inner, ['add', '-A'])
    await runGit(inner, [
      '-c',
      'user.email=t@e.com',
      '-c',
      'user.name=T',
      'commit',
      '-q',
      '-m',
      'selected inner commit',
    ])
    const innerSha = (await runGit(inner, ['rev-parse', 'HEAD'])).stdout.trim()
    await seedTask(harness.db, parent)
    const store = new GitWorkspaceStore(),
      ref = 'opaque:nested-root'
    store.locations.set(ref, parent)
    const factory = Object.freeze(new MappedGitWorkspaceFactory(store))
    const native = composeSqliteCommitPushDeps(harness.db)
    const result = await runCommitPush(
      {
        ...baseParams,
        worktreePath: wsRef(ref),
        repositoryIdentity: repoRef('opaque:nested-repository'),
      },
      {
        ...native,
        repositoryGitWorkspaces: factory,
        publicationTransport: store.transport(native.publicationTransport),
        // RFC-527: the commit attempt has no legacy git runner any more; the selected factory is the only path.
      },
    )
    expect(result.meta.pushOutcome).toBe('pushed')
    expect((result.meta.subrepos ?? []).map((entry) => entry.path)).toEqual([
      'vendor/inner',
      'vendor',
    ])
    expect(result.meta.subrepos?.every((entry) => entry.pushed && entry.error === null)).toBe(true)
    expect(
      (await runGit(innerSrc, ['rev-parse', 'refs/heads/agent-workflow/t1'])).stdout.trim(),
    ).toBe(innerSha)
    expect(
      (await runGit(vendorSrc, ['rev-parse', 'refs/heads/agent-workflow/t1:inner'])).stdout.trim(),
    ).toBe(innerSha)
    const vendorSha = (
      await runGit(vendorSrc, ['rev-parse', 'refs/heads/agent-workflow/t1'])
    ).stdout.trim()
    expect(
      (
        await runGit(parent, ['rev-parse', 'refs/remotes/origin/agent-workflow/t1:vendor'])
      ).stdout.trim(),
    ).toBe(vendorSha)
    const parentProbe = store.calls.find(
      (call) =>
        call.method === 'run' && call.args?.[0] === 'rev-parse' && call.args[1] === 'HEAD:inner',
    )!
    expect<unknown>(store.physical(parentProbe.workspaceRef)).toBe(join(parent, 'vendor'))
    expect(parentProbe.workspaceRef).not.toBe(join(ref, 'vendor'))
    expect(
      store.calls.some((call) => call.method === 'run' && call.args?.[1] === 'HEAD:vendor/inner'),
    ).toBe(false)
    expect(store.calls.filter((call) => call.method === 'hasSubmodules')).toHaveLength(1)
    expect(store.calls.filter((call) => call.method === 'effectiveSubmodules')).toHaveLength(1)
    expect(
      store.calls.filter((call) => call.method === 'subrepository').map((call) => call.args![0]),
    ).toEqual(['vendor/inner', 'vendor', 'vendor'])
    expect(store.opened).toBe(3)
    expect(store.closed).toBe(3)
    expect(
      store.networkCalls.every(
        (call) => call.args.includes('push') || call.args.includes('ls-remote'),
      ),
    ).toBe(true)
    expect<unknown>(
      new Set(store.networkCalls.map((call) => store.physical(call.workspaceRef))),
    ).toEqual(new Set([parent, join(parent, 'vendor'), inner]))
    expect(store.bindings).toEqual([
      {
        taskId: 't1',
        workspaceRef: wsRef(ref),
        repositoryRef: repoRef('opaque:nested-repository'),
      },
    ])
  }, 120_000)
})
