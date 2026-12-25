// RFC-308 — platform excludes are per-worktree Git configuration, never a
// mutation/commit of the business repository's .gitignore.

import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
// RFC-725: the RFC-308 binders left `composition.ts` (no reader outside the module; the platform directory wrapper is
// gone); fixtures take the module's own implementations.
import { bindWorkspaceExcludeParticipant } from '@/modules/source-control/infrastructure/workspaceExcludeBinding'
import { ensurePlatformWorkspaceDirectory } from '@/modules/source-control/infrastructure/platformWorkspaceDirectory'
import {
  gitignoreDirectoryRule,
  planWorkspaceExcludeProfile,
} from '../src/modules/source-control/domain/workspaceExcludeProfile'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { withScopedEnv } from './helpers/scopedEnv'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(): Promise<{ home: string; worktree: string }> {
  const home = mkdtempSync(join(tmpdir(), 'rfc308-excludes-'))
  roots.push(home)
  const repo = join(home, 'repos', 'source')
  const worktree = join(home, 'worktrees', 'task')
  mkdirSync(repo, { recursive: true })
  await runGit(repo, ['init', '-q', '-b', 'main'])
  await runGit(repo, ['config', 'user.name', 'Test'])
  await runGit(repo, ['config', 'user.email', 'test@example.invalid'])
  writeFileSync(join(repo, 'tracked.txt'), 'base\n')
  writeFileSync(join(repo, '.gitignore'), 'dist/\n')
  await runGit(repo, ['add', '-A'])
  await runGit(repo, ['commit', '-q', '-m', 'base'])
  mkdirSync(join(home, 'worktrees'), { recursive: true })
  await runGit(repo, ['worktree', 'add', '-q', '-b', 'task', worktree, 'HEAD'])
  return { home, worktree }
}

describe('RFC-308 workspace exclude profile', () => {
  test('renders canonical root and escaped mount rules deterministically', () => {
    expect(gitignoreDirectoryRule('a[b]')).toBe('/a\\[b\\]/')
    const a = planWorkspaceExcludeProfile({ directChildMounts: ['vendor/sdk', 'a[b]'] })
    const b = planWorkspaceExcludeProfile({ directChildMounts: ['a[b]', 'vendor/sdk'] })
    expect(a).toEqual(b)
    expect(a.content).toContain('/.agent-workflow/')
    expect(a.content).toContain('/vendor/sdk/')
  })

  test('hides platform root and nested mounts without touching .gitignore or HEAD', async () => {
    const { home, worktree } = await fixture()
    const beforeIgnore = readFileSync(join(worktree, '.gitignore'), 'utf8')
    const beforeHead = (await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim()

    const receipt = await bindWorkspaceExcludeParticipant({
      worktreePath: worktree,
      appHome: home,
    }).ensure({ directChildMounts: ['vendor/sdk'] })
    expect(receipt.version).toBe(1)

    mkdirSync(join(worktree, '.agent-workflow', 'runs'), { recursive: true })
    writeFileSync(join(worktree, '.agent-workflow', 'runs', 'trace.json'), '{}')
    mkdirSync(join(worktree, 'vendor', 'sdk'), { recursive: true })
    writeFileSync(join(worktree, 'vendor', 'sdk', 'nested.txt'), 'nested')

    expect((await runGit(worktree, ['status', '--porcelain'])).stdout.trim()).toBe('')
    expect(readFileSync(join(worktree, '.gitignore'), 'utf8')).toBe(beforeIgnore)
    expect((await runGit(worktree, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(beforeHead)

    const gitDir = (await runGit(worktree, ['rev-parse', '--git-dir'])).stdout.trim()
    expect(existsSync(join(resolve(worktree, gitDir), 'agent-workflow', 'excludes', 'v1'))).toBe(
      true,
    )
  })

  test('rebinds a platform profile copied by git worktree add', async () => {
    const { home, worktree } = await fixture()
    await bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure()
    const parentProfile = (
      await runGit(worktree, ['config', '--worktree', '--path', '--get', 'core.excludesFile'])
    ).stdout.trim()

    const child = join(home, 'worktrees', 'child')
    const created = await runGit(worktree, [
      'worktree',
      'add',
      '-q',
      '-b',
      'task-child',
      child,
      'HEAD',
    ])
    expect(created.exitCode).toBe(0)
    const copiedProfile = (
      await runGit(child, ['config', '--worktree', '--path', '--get', 'core.excludesFile'])
    ).stdout.trim()
    expect(resolve(copiedProfile)).toBe(resolve(parentProfile))

    await bindWorkspaceExcludeParticipant({ worktreePath: child, appHome: home }).ensure()
    const reboundProfile = (
      await runGit(child, ['config', '--worktree', '--path', '--get', 'core.excludesFile'])
    ).stdout.trim()
    const childGitDir = (await runGit(child, ['rev-parse', '--git-dir'])).stdout.trim()
    expect(resolve(reboundProfile)).toBe(
      resolve(child, childGitDir, 'agent-workflow', 'excludes', 'v1'),
    )
    expect(resolve(reboundProfile)).not.toBe(resolve(parentProfile))

    mkdirSync(join(child, '.agent-workflow', 'runs'), { recursive: true })
    writeFileSync(join(child, '.agent-workflow', 'runs', 'trace.json'), '{}')
    expect((await runGit(child, ['status', '--porcelain'])).stdout.trim()).toBe('')
  })

  test('still rejects a worktree profile outside Git platform storage', async () => {
    const { home, worktree } = await fixture()
    const foreign = join(home, 'foreign-excludes')
    writeFileSync(
      foreign,
      '# agent-workflow platform excludes v1\n# managed outside the business repository; do not edit\n/.agent-workflow/\n',
    )
    await runGit(worktree, ['config', 'extensions.worktreeConfig', 'true'])
    await runGit(worktree, ['config', '--worktree', 'core.excludesFile', foreign])

    await expect(
      bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure(),
    ).rejects.toThrow('non-platform core.excludesFile')
  })

  test('fails closed when business ignore precedence negates the hard root', async () => {
    const { home, worktree } = await fixture()
    writeFileSync(join(worktree, '.gitignore'), 'dist/\n!/.agent-workflow/\n')
    await runGit(worktree, ['add', '.gitignore'])
    await runGit(worktree, ['commit', '-q', '-m', 'business negation'])

    await expect(
      bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure(),
    ).rejects.toThrow('business ignore precedence')
  })

  // All worktrees of a repository read one config, and git replaces the whole file on every write. On
  // Windows a node of another task that opened it in that moment ended with "unable to access
  // '…/.git/config': Permission denied" (e2e-cross-os-nightly, 2026-12-22).
  test('preparing a second worktree leaves the config that all worktrees share alone', async () => {
    const { home, worktree } = await fixture()
    const shared = join(home, 'repos', 'source', '.git', 'config')
    const version = () => {
      const file = statSync(shared, { bigint: true })
      return `${file.ino}:${file.mtimeNs}`
    }
    const untouched = version()
    await bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure()
    expect(version()).not.toBe(untouched)
    const enabled = version()

    const second = join(home, 'worktrees', 'second')
    await runGit(worktree, ['worktree', 'add', '-q', '-b', 'second', second, 'HEAD'])
    await bindWorkspaceExcludeParticipant({ worktreePath: second, appHome: home }).ensure()
    await bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure()

    expect(version()).toBe(enabled)
    for (const path of [worktree, second]) {
      mkdirSync(join(path, '.agent-workflow'), { recursive: true })
      writeFileSync(join(path, '.agent-workflow', 'note.txt'), 'platform\n')
      expect((await runGit(path, ['status', '--porcelain'])).stdout.trim()).toBe('')
    }
  })

  // For `git config --worktree` git reads the registration of every worktree and dies on one that is removed in that
  // moment: a task ended with "bind worktree excludes: fatal: Invalid path '…/.git/worktrees/<another task's>'". The
  // state of that moment stays here: what the neighbour's registration names is gone.
  test('a worktree of another task that is being removed does not keep this one from its profile', async () => {
    const { home, worktree } = await fixture()
    const neighbour = join(home, 'worktrees', 'neighbour')
    await runGit(worktree, ['worktree', 'add', '-q', '-b', 'neighbour', neighbour, 'HEAD'])
    const bind = (directChildMounts: string[]) =>
      bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure({
        directChildMounts,
      })
    await bind([])

    const repo = join(home, 'repos', 'source')
    writeFileSync(join(repo, '.git', 'worktrees', 'neighbour', 'commondir'), '../gone/../..\n')
    expect((await runGit(worktree, ['config', '--worktree', '--list'])).exitCode).not.toBe(0)

    // The first task of a repository and every later one.
    await bind(['vendor/sdk'])
    await runGit(repo, ['config', '--unset', 'extensions.worktreeConfig'])
    await bind(['vendor/sdk'])
    mkdirSync(join(worktree, 'vendor', 'sdk'), { recursive: true })
    writeFileSync(join(worktree, 'vendor', 'sdk', 'nested.txt'), 'nested')
    expect((await runGit(worktree, ['status', '--porcelain'])).stdout.trim()).toBe('')
  })

  // Until the switch is on git does not read the worktree's own config, whatever is in it.
  test('a config of the worktree that git does not read yet counts for nothing', async () => {
    const { home, worktree } = await fixture()
    const gitDir = (await runGit(worktree, ['rev-parse', '--absolute-git-dir'])).stdout.trim()
    writeFileSync(join(gitDir, 'config.worktree'), '[core]\n\texcludesFile = /somebody/else\n')
    await bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure()
    mkdirSync(join(worktree, '.agent-workflow'), { recursive: true })
    writeFileSync(join(worktree, '.agent-workflow', 'note.txt'), 'platform\n')
    expect((await runGit(worktree, ['status', '--porcelain'])).stdout.trim()).toBe('')
  })

  // The rules a user keeps in the config of a repository go on working, whether it has other worktrees or - like the
  // repository of a task without one - none.
  test('rules from the config of the repository stay in force beside those of the platform', async () => {
    const { home, worktree } = await fixture()
    const alone = join(home, 'worktrees', 'alone')
    await runGit(home, ['init', '-q', '-b', 'main', alone])
    const rules = join(home, 'own-rules')
    writeFileSync(rules, '*.scratch\n')
    for (const path of [worktree, alone]) {
      await runGit(path, ['config', '--local', 'core.excludesFile', rules])
      const bind = (directChildMounts: string[]) =>
        bindWorkspaceExcludeParticipant({ worktreePath: path, appHome: home }).ensure({
          directChildMounts,
        })
      await bind(['mounted'])
      mkdirSync(join(path, '.agent-workflow'), { recursive: true })
      mkdirSync(join(path, 'mounted'), { recursive: true })
      for (const file of ['.agent-workflow/note.txt', 'mounted/file.txt', 'mine.scratch'])
        writeFileSync(join(path, file), 'x\n')
      const status = async () => (await runGit(path, ['status', '--porcelain'])).stdout.trim()
      expect(await status()).toBe('')
      // Prepared again without the mount: its rule goes, the user's stays.
      await bind([])
      expect(await status()).toBe('?? mounted/')
    }
  })

  // Taken for "not set", a reading that failed made the platform's rules of the last time the user's own: the rule of a
  // mount that is gone was never taken back. `git config` refuses the question while GIT_CONFIG names a file.
  test('a switch that cannot be read is an error, not a switch that is off', async () => {
    const { home, worktree } = await fixture()
    const ensure = () =>
      bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure()
    await withScopedEnv({ GIT_CONFIG: join(home, 'other-config') }, async () => {
      await expect(ensure()).rejects.toThrow('read worktree config switch')
    })
    await ensure()
  })

  test('does not overwrite an explicit worktreeConfig=false policy', async () => {
    const { home, worktree } = await fixture()
    await runGit(worktree, ['config', '--local', 'extensions.worktreeConfig', 'false'])
    await expect(
      bindWorkspaceExcludeParticipant({ worktreePath: worktree, appHome: home }).ensure(),
    ).rejects.toThrow('explicitly disables')
  })

  test('canonical directory creation refuses a symlink planted by repository code', async () => {
    const { home, worktree } = await fixture()
    const outside = join(home, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(worktree, '.agent-workflow'))

    expect(() =>
      ensurePlatformWorkspaceDirectory({
        worktreePath: worktree,
        kind: 'runs',
        segments: ['code-capability', 'round', 'stage'],
      }),
    ).toThrow('symlink or non-directory')
    expect(existsSync(join(outside, 'runs'))).toBe(false)
  })
})
