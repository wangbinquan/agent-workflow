// A run that is over deletes its refs, and git removes the folders this leaves empty. Another run of the same task that
// was making its first ref in one of them in that moment got "unable to create directory for …", which was final: its
// turn failed before it had begun (seen three times on 2026-12-30, on a busy machine). Such a ref is now made again.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { setGitRef } from '@/modules/source-control/infrastructure/local/gitRefs'
import { runGit } from '@/platform/execution/local/gitProcess'

const REF = 'refs/agent-workflow/iso/the-task/the-run/base'
const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A repository with one commit, and the folder of the task, in which nothing can be made. */
async function repository() {
  const home = mkdtempSync(join(tmpdir(), 'aw-git-ref-'))
  homes.push(home)
  const git = async (...args: string[]): Promise<string> => {
    const result = await runGit(home, args)
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
  await git('init', '-q')
  await git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t.test',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'one',
  )
  const folder = join(home, '.git', 'refs', 'agent-workflow', 'iso', 'the-task')
  mkdirSync(folder, { recursive: true })
  chmodSync(folder, 0o500)
  /** What git said, try by try. `onceRefused` runs after the first refusal. */
  const said: string[] = []
  const watched =
    (onceRefused: () => void): typeof runGit =>
    async (...call) => {
      const result = await runGit(...call)
      said.push(result.stderr.trim())
      if (said.length === 1) onceRefused()
      return result
    }
  return { home, git, folder, said, watched, sha: await git('rev-parse', 'HEAD') }
}

// Neither Windows nor an administrator is kept from making something in such a folder.
const canForbid = process.platform !== 'win32' && process.getuid?.() !== 0

describe('a ref that is made while another run clears its own away', () => {
  test.skipIf(!canForbid)(
    'git could not make the folder: the ref is made on the next try',
    async () => {
      const { home, git, folder, said, watched, sha } = await repository()
      const result = await setGitRef(
        home,
        [REF, sha],
        undefined,
        watched(() => chmodSync(folder, 0o700)),
      )
      expect(result.exitCode).toBe(0)
      expect(said).toEqual([expect.stringContaining('unable to create directory'), ''])
      expect(await git('rev-parse', REF)).toBe(sha)
    },
  )

  test.skipIf(!canForbid)(
    "the folder cannot be made at all: git's own message comes back after a few tries",
    async () => {
      const { home, folder, said, watched, sha } = await repository()
      const result = await setGitRef(
        home,
        [REF, sha],
        undefined,
        watched(() => {}),
      )
      chmodSync(folder, 0o700)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain(`unable to create directory`)
      expect(said).toHaveLength(5)
    },
  )

  test('the folder was gone before the lock file could be made in it: the ref is made on the next try', async () => {
    const { home, git, folder, sha } = await repository()
    chmodSync(folder, 0o700)
    const refused = `fatal: update_ref failed for ref '${REF}': cannot lock ref '${REF}': Unable to create '${folder}/the-run/base.lock': No such file or directory`
    let tries = 0
    const result = await setGitRef(home, [REF, sha], undefined, async (...call) => {
      tries += 1
      return tries === 1 ? { exitCode: 128, stdout: '', stderr: refused } : await runGit(...call)
    })
    expect(result.exitCode).toBe(0)
    expect(await git('rev-parse', REF)).toBe(sha)
  })

  test('the ref has moved meanwhile: that is no matter of a second try', async () => {
    const { home, folder, git, said, watched, sha } = await repository()
    chmodSync(folder, 0o700)
    await git('update-ref', REF, sha)
    const result = await setGitRef(
      home,
      [REF, sha, ''],
      undefined,
      watched(() => {}),
    )
    expect(result.exitCode).not.toBe(0)
    expect(said).toHaveLength(1)
  })

  test('the pins of a run and of its submodules are made this way', () => {
    const source = (file: string): string =>
      readFileSync(
        resolve(import.meta.dir, '../src/modules/source-control/infrastructure/local', file),
        'utf8',
      )
    expect(source('gitRepository.ts')).toContain(
      'await setGitRef(worktreePath, [opts.pinRef, sha])',
    )
    const otherwise = /runGit\([^)]*\[\s*'update-ref',(?!\s*'-d')/g
    for (const file of ['nodeIsolation.ts', 'gitSubmodule.ts'])
      expect([file, ...(source(file).match(otherwise) ?? [])]).toEqual([file])
  })
})
