// RFC-210 T5 — 子仓快照原语 `snapshotSubmodule`（G10）。
//
// 为什么这些测试存在：
//
//  1. 平台把合并后的 gitlink 强制检出到用户的 submodule 之前，先给里面未提交的内容拍一份
//     快照（`gitRepository.ts` 的 checkoutMergedGitlinks；端到端见
//     rfc210-dirty-submodule-snapshot.test.ts）。`git stash create` 丢弃 untracked，
//     所以这是一套独立原语。
//
//  2. **pinRef 必填**。快照是 commit-tree 造的 dangling object，没有 ref 就是
//     一次 gc 的事。RFC-210 v2 的签名漏了 pinRef，二轮设计门把它揪了出来。

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotSubmodule } from '@/modules/source-control/infrastructure/local/gitRepository'

let gitConfigPath = ''

function git(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  const res = spawnSync('git', args, {
    cwd,
    env: gitConfigPath !== '' ? { ...process.env, GIT_CONFIG_GLOBAL: gitConfigPath } : process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.error) return Promise.resolve({ code: 1, out: 'spawn failed' })
  return Promise.resolve({
    code: res.status ?? 1,
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim(),
  })
}

let root = ''

async function initRepo(dir: string, file: string, content: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  writeFileSync(join(dir, file), content)
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'init'])
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aw-rfc210-snap-'))
  const cfg = join(root, 'gitconfig')
  writeFileSync(cfg, '[protocol "file"]\n\tallow = always\n[user]\n\tname = t\n\temail = t@t\n')
  gitConfigPath = cfg
})

afterAll(() => {
  gitConfigPath = ''
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

describe('RFC-210 submodule snapshot', () => {
  test('captures tracked + untracked without touching the real index or HEAD', async () => {
    const repo = join(root, 'snap1')
    await initRepo(repo, 'a.txt', 'v1\n')
    const headBefore = (await git(repo, ['rev-parse', 'HEAD'])).out

    writeFileSync(join(repo, 'a.txt'), 'dirty\n')
    writeFileSync(join(repo, 'untracked.txt'), 'NEW\n')

    const snap = await snapshotSubmodule(repo, 'refs/aw-test/snap1')
    expect(snap.head).toBe(headBefore)

    const listed = (await git(repo, ['ls-tree', '--name-only', snap.snapshot])).out.split('\n')
    expect(listed).toContain('a.txt')
    expect(listed).toContain('untracked.txt') // git stash create would have dropped this

    // Real state untouched: still dirty, HEAD unmoved.
    expect((await git(repo, ['rev-parse', 'HEAD'])).out).toBe(headBefore)
    expect((await git(repo, ['status', '--porcelain'])).out).toContain('?? untracked.txt')
  })

  test('pinRef keeps the snapshot alive across a pruning gc', async () => {
    const repo = join(root, 'snap3')
    await initRepo(repo, 'a.txt', 'v1\n')
    writeFileSync(join(repo, 'a.txt'), 'dirty\n')
    const snap = await snapshotSubmodule(repo, 'refs/aw-test/snap3')

    await git(repo, ['reflog', 'expire', '--expire=now', '--all'])
    await git(repo, ['gc', '--prune=now', '--quiet'])
    expect((await git(repo, ['cat-file', '-t', snap.snapshot])).out).toBe('commit')
  }, 30_000)
})
