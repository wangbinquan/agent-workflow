// RFC-060 PR-E E.T3 — wrapper-git output kind upgrade.
//
// `wrapper-git.git_diff` outlet was a full unified-diff string; now it is a
// newline-separated list of changed file paths (`list<path<*>>` per the kind
// grammar). Locks:
//
//   1. gitChangedFiles returns tracked + untracked paths, deduped, no
//      empty entries.
//   2. gitChangedFiles works against HEAD (no rev-parse).
//   3. Empty worktree (clean tree) → empty array. A renamed file counts with both names (RFC-751).
//   4. scheduler.ts finalize block uses gitChangedFiles, not gitDiffSnapshot.
//   5. The git_diff port content is the newline join (downstream consumers
//      that split on '\n' get the right list).
//   6. Source-text lock: gitDiffSnapshot is no longer imported by scheduler.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gitChangedFiles } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'

async function makeRepo(): Promise<{ dir: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'aw-rfc060-pre-'))
  mkdirSync(dir, { recursive: true })
  await runGit(dir, ['init', '-q', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.test'])
  await runGit(dir, ['config', 'user.name', 't'])
  writeFileSync(join(dir, 'README.md'), '# r\n')
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-q', '-m', 'init'])
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('RFC-060 PR-E — gitChangedFiles helper', () => {
  test('clean worktree against HEAD → empty array', async () => {
    const { dir, cleanup } = await makeRepo()
    try {
      const files = await gitChangedFiles(dir, 'HEAD')
      expect(files).toEqual([])
    } finally {
      cleanup()
    }
  })

  test('modified tracked file shows up', async () => {
    const { dir, cleanup } = await makeRepo()
    try {
      writeFileSync(join(dir, 'README.md'), '# r\nmore\n')
      const files = await gitChangedFiles(dir, 'HEAD')
      expect(files).toEqual(['README.md'])
    } finally {
      cleanup()
    }
  })

  test('untracked file is included', async () => {
    const { dir, cleanup } = await makeRepo()
    try {
      writeFileSync(join(dir, 'new.txt'), 'hello\n')
      const files = await gitChangedFiles(dir, 'HEAD')
      expect(files.sort()).toEqual(['new.txt'])
    } finally {
      cleanup()
    }
  })

  test('mixed: tracked modification + untracked → both, deduped', async () => {
    const { dir, cleanup } = await makeRepo()
    try {
      writeFileSync(join(dir, 'README.md'), '# r\nmore\n')
      writeFileSync(join(dir, 'new.txt'), 'hello\n')
      const files = await gitChangedFiles(dir, 'HEAD')
      expect(files.sort()).toEqual(['README.md', 'new.txt'])
    } finally {
      cleanup()
    }
  })

  test('non-ASCII paths survive without quoting (RFC-060 PR-E path stability)', async () => {
    const { dir, cleanup } = await makeRepo()
    try {
      writeFileSync(join(dir, '中文.md'), 'utf8\n')
      const files = await gitChangedFiles(dir, 'HEAD')
      expect(files).toContain('中文.md')
    } finally {
      cleanup()
    }
  })

  // RFC-751: the lists of several stretches of a wrapper's work are compared path by path, and git takes a deleted and a
  // new file for a renamed one or not, depending on their content and on the user's settings.
  test.each(['true', 'copies', 'false'])(
    'a renamed file counts with both names (diff.renames=%s)',
    async (renames) => {
      const { dir, cleanup } = await makeRepo()
      try {
        await runGit(dir, ['config', 'diff.renames', renames])
        await runGit(dir, ['mv', 'README.md', 'GUIDE.md'])
        const files = await gitChangedFiles(dir, 'HEAD')
        expect(files.sort()).toEqual(['GUIDE.md', 'README.md'])
      } finally {
        cleanup()
      }
    },
  )
})

describe('RFC-060 PR-E — wrapper finalize uses gitChangedFiles, not gitDiffSnapshot', () => {
  // RFC-413: the wrapper workspace (changed-file subtraction per repository) moved from
  // composition/wrapperMechanics.ts into engine/wrapper/wrapperWorkspace.ts.
  const WRAPPER_MECHANICS_PATH = resolve(
    import.meta.dirname,
    '..',
    'src',
    'modules',
    'task-execution',
    'engine',
    'wrapper',
    'wrapperWorkspace.ts',
  )
  const src = readFileSync(WRAPPER_MECHANICS_PATH, 'utf-8')
  const strategy = readFileSync(
    resolve(
      import.meta.dirname,
      '..',
      'src',
      'modules',
      'task-execution',
      'engine',
      'wrapper',
      'gitStrategy.ts',
    ),
    'utf-8',
  )

  test('finalize block calls gitChangedFiles（RFC-248：逐仓）', () => {
    // RFC-060 PR-E 锁的核心不变：finalize 用 `gitChangedFiles`（路径列表）而**不是**
    // `gitDiffSnapshot`（完整 patch）——`git_diff` 端口的类型是 `list<path<*>>`。
    //
    // RFC-248 D9 改的是**对谁**做：原来对单一 `wrapperCanonPath`（= repos[0] 的 iso
    // 根）做，这正是 RFC-066 当年必须禁掉多仓 wrapper-git 的根因（只看得见第一个
    // 仓）。现在遍历 `diffableRepos`（已滤掉只读成员）逐仓做，路径按挂载路径前缀化
    // 后合并。`wrapperCanonPath` 这个变量随之删除。
    const native = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'source-control',
        'infrastructure',
        'local',
        'localIsolationWorkspace.ts',
      ),
      'utf8',
    )
    expect(src).toContain('scope.changedFiles(repo.path')
    expect(src).toContain('ports.scopeOf(sceneRecord(scene).handle)')
    expect(native).toContain('changedFiles: gitChangedFiles,')
    expect(src).toContain('for (const repo of diffableRepos(scene))')
    // 反向锁：不得退回完整 patch。
    expect(src).not.toContain('gitDiffSnapshot(wrapperCanonPath')
    // 反向锁：不得退回只看第一个仓。
    expect(src).not.toContain('gitChangedFiles(wrapperCanonPath')
  })

  test('finalize block writes `paths.join("\\n")` as git_diff port content', () => {
    // RFC-144 D13: the write moved from a raw insert to upsertWrapperOutput —
    // wrapper rows are multi-generation (same-row revival), so the re-entry
    // generation REPLACES the prior generation's git_diff row instead of
    // violating the (node_run_id, port_name) PK. Same contract: the joined
    // changed-path list lands on the wrapper's git_diff port.
    expect(strategy).toContain("portName: 'git_diff'")
    expect(strategy).toContain("content: paths.join('\\n')")
  })

  test('wrapper mechanics no longer imports gitDiffSnapshot (gitChangedFiles replaces it)', () => {
    expect(src).not.toContain('import { gitDiffSnapshot')
    expect(src).not.toContain('gitDiffSnapshot,')
  })
})
