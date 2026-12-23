// RFC-585: these handles come straight from createNodeIso (no Source Control scope); the helper binds the native discard.
import { nativeIsolationCleanup } from './helpers/nativeIsolationCleanup'
import { engineIsoHandle } from './helpers/workspaceRefs'
// RFC-210 T14/T15 — iso 创建时记录 submodule 拓扑 + 终态快照前无条件回写对象。
//
// 为什么这些测试存在：
//
//  1. **最核心的一条：iso 被丢弃之后，节点在 submodule 里的提交必须还在。**
//     `git worktree remove --force` 会把 `<repo>/.git/worktrees/<iso>/modules/<sub>`
//     一起删掉（实测），而节点的子仓提交此前只存在于那里。不在丢弃前把对象推进
//     共享池，canonical 的 gitlink 就会指向一个不可达对象——父仓 `git status` 随即
//     整体失败，`snapshotFullState` 的 `add -A` 跟着崩。
//
//  2. **回写必须无条件，不能只在"子仓脏"时做。** agent 完全可能自己在子仓里
//     commit（今天 D22 的报错文案正是这么教它的），此时子仓是干净的，
//     "脏才回写"的逻辑一个字节都不会推出去，而对象照样随 iso 一起消失。
//
//  3. **无 submodule 的仓必须零额外 git 进程**（AC-12）。所有 submodule 逻辑的
//     第一道门是 `detectSubmodules`（纯 existsSync）；拓扑记录为空时后续全部短路。

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNodeIso,
  mergeBackNodeIso,
  snapshotNodeIsoFinal,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import type { NativeCanonRepo as CanonRepo } from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'
import { runGit } from '@/platform/execution/local/gitProcess'
import { useScopedEnv } from './helpers/scopedEnv'

const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc210-iso-home-'))
const created: string[] = []

// git >= 2.38 refuses the `file` transport for submodules however the URL is
// spelled. Production argv deliberately omits the allowance, so tests that drive
// the REAL code path (createNodeIso → syncSubmodules → submodule update) must
// inject it through a throwaway global config.
//
// Setting it per-command is not enough and relying on a sibling test file having
// set it is a trap: `bun test` shares one process locally (so the variable leaks
// between files and everything looks green) while CI runs with --isolate, where
// each file starts clean and these tests fail with exit 128.
const scopedEnv = useScopedEnv()
const gitCfgDir = mkdtempSync(join(tmpdir(), 'aw-rfc210-gitcfg-'))
const gitCfgPath = join(gitCfgDir, 'gitconfig')

beforeAll(() => {
  writeFileSync(
    gitCfgPath,
    '[protocol "file"]\n\tallow = always\n[user]\n\tname = t\n\temail = t@e.com\n',
  )
})

beforeEach(() => {
  scopedEnv.set('GIT_CONFIG_GLOBAL', gitCfgPath)
})

afterAll(() => {
  rmSync(gitCfgDir, { recursive: true, force: true })
  rmSync(appHome, { recursive: true, force: true })
  for (const d of created.splice(0)) {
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
 * Canonical worktree that owns a submodule, wired the way production does:
 * a linked worktree of a host repo (so `--git-common-dir` finds the pool).
 */
async function canonWithSubmodule(): Promise<{ canon: string; host: string; pool: string }> {
  const sub = tmp('aw-rfc210-sub-')
  await initRepo(sub, 'a.txt', 'v1\n')

  const host = tmp('aw-rfc210-host-')
  await initRepo(host, 'README.md', 'root\n')
  await runGit(host, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor'])
  await runGit(host, ['commit', '-q', '-m', 'add submodule'])

  const canon = join(tmp('aw-rfc210-wt-'), 'canon')
  await runGit(host, ['worktree', 'add', '-q', '--detach', canon, 'HEAD'])
  await runGit(canon, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q'])
  return { canon, host, pool: join(host, '.git', 'modules', 'vendor') }
}

function canonRepo(dir: string): CanonRepo {
  return { repoPath: dir, worktreePath: dir, mountPath: '', baseBranch: 'main' }
}

describe('RFC-210 iso submodule topology', () => {
  test('a repo without .gitmodules records an empty topology and no pool', async () => {
    const canon = tmp('aw-rfc210-plain-')
    await initRepo(canon, 'base.txt', 'base\n')
    const handle = await createNodeIso({
      appHome,
      taskId: 'tplain',
      nodeRunId: 'rplain',
      canonRepos: [canonRepo(canon)],
    })
    expect(handle.repos[0]?.subBases).toEqual({})
    expect(handle.repos[0]?.poolDirs).toEqual({})
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))
  }, 60_000)

  // AC-12, observed: git writes every process it starts to the trace file, so the zero is counted, not inferred.
  test('a repo without .gitmodules starts no `git submodule` process, from iso creation to the final snapshot', async () => {
    const canon = tmp('aw-rfc210-plain-argv-')
    await initRepo(canon, 'base.txt', 'base\n')
    const trace = join(tmp('aw-rfc210-trace-'), 'events.json')
    scopedEnv.set('GIT_TRACE2_EVENT', trace)
    const handle = await createNodeIso({
      appHome,
      taskId: 'targv',
      nodeRunId: 'rargv',
      canonRepos: [canonRepo(canon)],
    })
    writeFileSync(join(handle.repos[0]!.isoWorktreePath, 'base.txt'), 'edited\n')
    await snapshotNodeIsoFinal(handle)
    scopedEnv.unset('GIT_TRACE2_EVENT')
    const started = readFileSync(trace, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
      .filter((event) => event.event === 'start')
      .map((event) => event.argv ?? [])
    expect(started.some((argv) => argv.includes('worktree'))).toBe(true)
    expect(started.filter((argv) => argv.includes('submodule'))).toEqual([])
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))
  }, 60_000)

  test('records each submodule base head and attaches the shared pool', async () => {
    const { canon, pool } = await canonWithSubmodule()
    const subHead = (await runGit(join(canon, 'vendor'), ['rev-parse', 'HEAD'])).stdout.trim()

    const handle = await createNodeIso({
      appHome,
      taskId: 'ttopo',
      nodeRunId: 'rtopo',
      canonRepos: [canonRepo(canon)],
    })
    const repo = handle.repos[0]
    expect(repo?.subBases).toEqual({ vendor: subHead })
    // realpath both sides: git reports the resolved path, and on macOS the temp
    // dir arrives as /var/... while git hands back /private/var/....
    expect(realpathSync(repo?.poolDirs['vendor'] as string)).toBe(realpathSync(pool))
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))
  }, 90_000)

  test('a node commit inside the submodule SURVIVES the iso being discarded', async () => {
    const { canon, pool } = await canonWithSubmodule()
    const handle = await createNodeIso({
      appHome,
      taskId: 'tsurv',
      nodeRunId: 'rsurv',
      canonRepos: [canonRepo(canon)],
    })
    const isoSub = join(handle.repos[0]!.isoWorktreePath, 'vendor')

    // The agent commits INSIDE the submodule — the submodule ends up CLEAN, which
    // is exactly the case a "publish only when dirty" implementation would miss.
    writeFileSync(join(isoSub, 'a.txt'), 'by-node\n')
    await runGit(isoSub, ['add', '-A'])
    await runGit(isoSub, [
      '-c',
      'user.email=t@e.com',
      '-c',
      'user.name=T',
      'commit',
      '-q',
      '-m',
      'node edit',
    ])
    const nodeSha = (await runGit(isoSub, ['rev-parse', 'HEAD'])).stdout.trim()
    expect((await runGit(isoSub, ['status', '--porcelain'])).stdout.trim()).toBe('')

    await snapshotNodeIsoFinal(handle)
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))

    // The iso module dir is gone with the worktree; the pool must still have it.
    const inPool = await runGit(pool, ['cat-file', '-t', nodeSha])
    expect(inPool.exitCode).toBe(0)
    expect(inPool.stdout.trim()).toBe('commit')
  }, 90_000)

  test('the published object is anchored, so a pruning gc cannot reclaim it', async () => {
    const { canon, pool } = await canonWithSubmodule()
    const handle = await createNodeIso({
      appHome,
      taskId: 'tanchor',
      nodeRunId: 'ranchor',
      canonRepos: [canonRepo(canon)],
    })
    const isoSub = join(handle.repos[0]!.isoWorktreePath, 'vendor')
    writeFileSync(join(isoSub, 'a.txt'), 'anchored\n')
    await runGit(isoSub, ['add', '-A'])
    await runGit(isoSub, [
      '-c',
      'user.email=t@e.com',
      '-c',
      'user.name=T',
      'commit',
      '-q',
      '-m',
      'anchor me',
    ])
    const nodeSha = (await runGit(isoSub, ['rev-parse', 'HEAD'])).stdout.trim()

    await snapshotNodeIsoFinal(handle)

    // While the node is alive its NODE-scoped anchor is what protects the object.
    await runGit(pool, ['reflog', 'expire', '--expire=now', '--all'])
    await runGit(pool, ['gc', '--prune=now', '--quiet'])
    expect((await runGit(pool, ['cat-file', '-t', nodeSha])).stdout.trim()).toBe('commit')

    // After merge-back the WORKTREE-scoped anchor takes over: discardNodeIso
    // drops the node anchor (the pool is shared across tasks and would otherwise
    // grow without bound), so anything canonical's gitlink points at has to be
    // held by the longer-lived ref instead.
    await mergeBackNodeIso(handle, await snapshotNodeIsoFinal(handle))
    const landed = (await runGit(join(canon, 'vendor'), ['rev-parse', 'HEAD'])).stdout.trim()
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle))

    await runGit(pool, ['reflog', 'expire', '--expire=now', '--all'])
    await runGit(pool, ['gc', '--prune=now', '--quiet'])
    expect((await runGit(pool, ['cat-file', '-t', landed])).stdout.trim()).toBe('commit')
    // And canonical is still readable — the whole point of keeping the anchor.
    expect((await runGit(join(canon, 'vendor'), ['status', '--porcelain'])).exitCode).toBe(0)
  }, 120_000)
})
