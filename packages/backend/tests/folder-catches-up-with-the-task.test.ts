// RFC-130 D19 — an agent goes on in the folder it had before its question (`agent-goes-on-in-its-folder.test.ts`). What the
// others have merged into the task since then is brought into that folder first, and the base of the folder moves with it: at
// the end the platform must count as the agent's own what the agent has done, and nothing else. If the base stayed, nothing
// would be lost, but a file that somebody changes twice would be a conflict. If it moved without the files, the agent would
// seem to have undone the work of the others.
//
// So it is all or nothing for each repository, and a folder that cannot take in what is new stays exactly as it is.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { runGit } from '@/platform/execution/local/gitProcess'
import {
  createNodeIso,
  mergeBackNodeIso,
  snapshotNodeIsoFinal,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { catchUpNodeIso } from '@/modules/source-control/infrastructure/local/nodeIsolationCatchUp'
import type {
  NativeIsoHandle,
  NativeIsoRepo,
} from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'

import { useScopedEnv } from './helpers/scopedEnv'

const LIMIT = 60_000
const scopedEnv = useScopedEnv()
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-catch-up-')))
const gitConfig = join(root, 'gitconfig')
beforeAll(() =>
  writeFileSync(
    gitConfig,
    '[protocol "file"]\n\tallow = always\n[user]\n\tname = t\n\temail = t@t.test\n',
  ),
)
beforeEach(() => scopedEnv.set('GIT_CONFIG_GLOBAL', gitConfig))
afterAll(() => rmSync(root, { recursive: true, force: true }))

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await runGit(cwd, args)
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${stderr}`)
  return stdout.trim()
}

type Files = Readonly<Record<string, string | null>>
/** Writes these files below a directory; `null` takes one away. */
function write(directory: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    const file = join(directory, path)
    if (text === null) rmSync(file)
    else {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
    }
  }
}
/** Every file below a directory with what is in it, ignored ones too. */
function read(directory: string, below = ''): Record<string, string> {
  return Object.fromEntries(
    readdirSync(join(directory, below), { withFileTypes: true })
      .filter(({ name }) => name !== '.git')
      .flatMap((entry) => {
        const path = join(below, entry.name)
        return entry.isDirectory()
          ? Object.entries(read(directory, path))
          : [[path, readFileSync(join(directory, path), 'utf8')] as const]
      }),
  )
}

const START = { 'kept.txt': 'kept\n', 'same.txt': 'one\ntwo\nthree\n', 'old.txt': 'old\n' }
let scenes = 0

/** A task whose repositories lie at `mounts` in its folder, and the folder of a node that begins now. */
async function scene(
  options: {
    readonly mounts?: readonly string[]
    readonly start?: Files
    /** Adds to a repository before the task begins. */
    readonly repository?: (directory: string) => Promise<void>
    readonly forced?: string[]
  } = {},
) {
  const { mounts = [''], start = START, repository, forced } = options
  const taskId = `task${++scenes}`
  const place = join(root, taskId)
  const task = join(place, 'task')
  for (const mount of mounts) {
    const repo = join(place, 'repo', mount)
    mkdirSync(repo, { recursive: true })
    await git(repo, 'init', '-q', '-b', 'main')
    write(repo, start)
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'start')
    await repository?.(repo)
    await git(repo, 'worktree', 'add', '-q', '-b', `task-${taskId}`, join(task, mount))
    await git(join(task, mount), 'submodule', 'update', '--init', '--recursive', '-q')
  }
  const folderFor = (nodeRunId: string) =>
    createNodeIso({
      appHome: join(place, 'home'),
      taskId,
      nodeRunId,
      canonRepos: mounts.map((mountPath) => ({
        repoPath: join(place, 'repo', mountPath),
        worktreePath: join(task, mountPath),
        mountPath,
        baseBranch: 'main',
      })),
      ...(forced === undefined ? {} : { forcedContainerPaths: forced }),
    })
  const mergeIn = async (work: NativeIsoHandle): Promise<string[]> => {
    const { conflicts } = await mergeBackNodeIso(work, await snapshotNodeIsoFinal(work))
    return conflicts.flatMap(({ paths }) => paths)
  }
  const made = await folderFor('first')
  // The next run works in the folder under a row of its own.
  let handle: NativeIsoHandle = { ...made, dbNodeRunId: 'second' }
  const folder = made.repos[0]!.isoWorktreePath
  let nodes = 0
  return {
    place,
    /** The task's folder of the first repository, and that of the agent. */
    task: join(task, mounts[0]!),
    folder,
    /** The first repository of the handle as it is now. */
    repo: (): NativeIsoRepo => handle.repos[0]!,
    repos: () => handle.repos,
    /** What the others have merged into the task. */
    others: (files: Files, mount = mounts[0]!) => write(join(task, mount), files),
    /** Another node works in a folder of its own, and its work is merged: what it commits in a submodule comes this way. */
    async another<T>(work: (folder: string) => Promise<T>): Promise<T> {
      const its = await folderFor(`other${(nodes += 1)}`)
      const result = await work(its.repos[0]!.isoWorktreePath)
      expect(await mergeIn(its)).toEqual([])
      return result
    },
    /** What the agent has done in its folder. */
    agent: (files: Files, index = 0) => write(made.repos[index]!.isoWorktreePath, files),
    /** The folder catches up; what comes back are the repositories that do not, each with the reason. */
    async catchUp(): Promise<Record<string, string>> {
      const result = await catchUpNodeIso(handle)
      expect(result.handle).toMatchObject({ nodeRunId: 'first', dbNodeRunId: 'second' })
      handle = result.handle
      return Object.fromEntries(result.left.map(({ mountPath, reason }) => [mountPath, reason]))
    },
    /** The merge at the end; the files that nobody could merge. */
    merge: () => mergeIn(handle),
    pinned: () =>
      git(join(task, mounts[0]!), 'rev-parse', `refs/agent-workflow/iso/${taskId}/first/base`),
  }
}
type Task = Awaited<ReturnType<typeof scene>>

/** Nothing of what is new gets into the folder, and its base is the old one; `as` and `base`: as they were before. */
async function staysAsItIs(f: Task, reason: string | RegExp): Promise<void> {
  const [as, base] = [read(f.folder), f.repo().baseSnapshot]
  const stands = async () => [
    await git(f.folder, 'rev-parse', 'HEAD'),
    await git(f.folder, 'status', '--porcelain=v1'),
  ]
  const before = await stands()
  expect((await f.catchUp())['']).toMatch(reason)
  expect(read(f.folder)).toEqual(as)
  expect(await stands()).toEqual(before)
  expect(f.repo().baseSnapshot).toBe(base)
  expect(await f.pinned()).toBe(base)
}

describe('the folder of an agent catches up with the task', () => {
  test(
    'what others have added, changed and taken away is there, beside what the agent has done',
    async () => {
      const f = await scene({ start: { ...START, 'mine.txt': 'mine\n', 'unwanted.txt': 'x\n' } })
      f.agent({ 'early.txt': '1\n', 'mine.txt': 'changed by the agent\n', 'unwanted.txt': null })
      await git(f.folder, 'add', 'early.txt')
      f.others({ 'new.txt': '1\n', 'deep/er/new.txt': '1\n', 'same.txt': 'new\n', 'old.txt': null })
      const before = f.repo().baseSnapshot
      expect(await f.catchUp()).toEqual({})
      const both = {
        'deep/er/new.txt': '1\n',
        'early.txt': '1\n',
        'kept.txt': 'kept\n',
        'mine.txt': 'changed by the agent\n',
        'new.txt': '1\n',
        'same.txt': 'new\n',
      }
      expect(read(f.folder)).toEqual(both)
      expect(f.repo().baseSnapshot).not.toBe(before)
      expect(await f.pinned()).toBe(f.repo().baseSnapshot)

      expect(await f.merge()).toEqual([])
      expect(read(f.task)).toEqual(both)
    },
    LIMIT,
  )

  test(
    'the merge at the end counts only what the agent has done: others may change their files once more',
    async () => {
      const f = await scene()
      f.agent({ 'early.txt': '1\n' })
      f.others({ 'same.txt': 'one\ntwo\nfour\n', 'new.txt': '1\n' })
      expect(await f.catchUp()).toEqual({})
      f.others({ 'same.txt': 'one\ntwo\nfive\n', 'new.txt': null })
      f.agent({ 'late.txt': '1\n' })
      expect(await f.merge()).toEqual([])
      expect(read(f.task)).toEqual({
        ...START,
        'early.txt': '1\n',
        'late.txt': '1\n',
        'same.txt': 'one\ntwo\nfive\n',
      })
    },
    LIMIT,
  )

  test(
    'it does so every time, and does nothing when there is nothing new',
    async () => {
      const f = await scene()
      f.agent({ 'early.txt': '1\n' })
      const unchanged = f.repo()
      expect(await f.catchUp()).toEqual({})
      expect(f.repo()).toBe(unchanged)
      for (const name of ['x.txt', 'y.txt']) {
        const before = f.repo().baseSnapshot
        f.others({ [name]: '1\n' })
        expect(await f.catchUp()).toEqual({})
        expect(f.repo().baseSnapshot).not.toBe(before)
      }
      expect(read(f.folder)).toEqual({
        ...START,
        'early.txt': '1\n',
        'x.txt': '1\n',
        'y.txt': '1\n',
      })
      expect(await f.merge()).toEqual([])
      expect(read(f.task)).toEqual(read(f.folder))
    },
    LIMIT,
  )

  describe('both have changed the same file', () => {
    test(
      'in the same way: that is no conflict',
      async () => {
        const f = await scene()
        f.agent({ 'same.txt': 'new\n', 'early.txt': '1\n' })
        f.others({ 'same.txt': 'new\n', 'new.txt': '1\n' })
        expect(await f.catchUp()).toEqual({})
        expect(read(f.folder)).toMatchObject({ 'same.txt': 'new\n', 'new.txt': '1\n' })
        expect(await f.merge()).toEqual([])
      },
      LIMIT,
    )

    test(
      'at different places: git brings both together',
      async () => {
        const f = await scene({ start: { 'same.txt': 'a\nb\nc\nd\ne\nf\ng\n' } })
        f.agent({ 'same.txt': 'a, too\nb\nc\nd\ne\nf\ng\n' })
        f.others({ 'same.txt': 'a\nb\nc\nd\ne\nf\ng, too\n' })
        expect(await f.catchUp()).toEqual({})
        expect(read(f.folder)).toEqual({ 'same.txt': 'a, too\nb\nc\nd\ne\nf\ng, too\n' })
        expect(await f.merge()).toEqual([])
      },
      LIMIT,
    )

    test(
      'at the same place: the folder stays as it is, and the merge at the end says so',
      async () => {
        const f = await scene()
        f.agent({ 'same.txt': 'of the agent\n' })
        f.others({ 'same.txt': 'of the others\n', 'new.txt': '1\n' })
        await staysAsItIs(f, 'the agent has changed what others have changed too: same.txt')
        expect(await f.merge()).toEqual(['same.txt'])
      },
      LIMIT,
    )

    test(
      'in one of two repositories: the other one catches up all the same',
      async () => {
        const f = await scene({ mounts: ['app', 'lib'] })
        f.agent({ 'same.txt': 'of the agent\n' })
        f.agent({ 'early.txt': '1\n' }, 1)
        f.others({ 'same.txt': 'of the others\n' }, 'app')
        f.others({ 'new.txt': '1\n' }, 'lib')
        const [app, lib] = f.repos().map(({ baseSnapshot }) => baseSnapshot)
        expect(Object.keys(await f.catchUp())).toEqual(['app'])
        expect(f.repos()[0]!.baseSnapshot).toBe(app!)
        expect(f.repos()[1]!.baseSnapshot).not.toBe(lib)
        expect(read(f.repos()[1]!.isoWorktreePath)).toEqual({
          ...START,
          'early.txt': '1\n',
          'new.txt': '1\n',
        })
      },
      LIMIT,
    )
  })

  describe('files that git ignores', () => {
    const IGNORING = { ...START, '.gitignore': 'build/\nlocal.txt\n' }

    test(
      'those of the agent are still there',
      async () => {
        const f = await scene({ start: IGNORING })
        f.agent({ 'build/out.js': 'built\n', 'local.txt': 'local\n' })
        f.others({ 'new.txt': '1\n' })
        expect(await f.catchUp()).toEqual({})
        expect(read(f.folder)).toEqual({
          ...IGNORING,
          'build/out.js': 'built\n',
          'local.txt': 'local\n',
          'new.txt': '1\n',
        })
      },
      LIMIT,
    )

    test.each([
      ['a file', { '.gitignore': 'build/\n', 'local.txt': 'of the others\n' }, 'local.txt'],
      ['a directory', { '.gitignore': 'local.txt\n', build: 'a file now\n' }, 'build'],
    ])(
      '%s of the agent lies where a new file belongs: it is not written over',
      async (_, files, at) => {
        const f = await scene({ start: IGNORING })
        f.agent({ 'build/out.js': 'built\n', 'local.txt': 'local\n' })
        f.others(files)
        await staysAsItIs(f, `something of the agent's lies where a new file belongs: ${at}`)
      },
      LIMIT,
    )

    test(
      'others have made git ignore what the agent has written: it would seem to be gone, so the folder stays as it is',
      async () => {
        const f = await scene()
        f.agent({ 'early.txt': '1\n' })
        f.others({ '.gitignore': 'early.txt\n', 'new.txt': '1\n' })
        await staysAsItIs(f, 'the folder does not show everything that was brought into it')
        expect(await f.merge()).toEqual([])
        expect(read(f.task)).toEqual({
          ...START,
          '.gitignore': 'early.txt\n',
          'early.txt': '1\n',
          'new.txt': '1\n',
        })
      },
      LIMIT,
    )

    // Everything has been written into the folder by then, and it stands at the new commit already.
    test(
      'others have made git list what the agent keeps to itself, and that is committed: the folder stands where it stood',
      async () => {
        const f = await scene({ start: IGNORING })
        f.agent({ 'local.txt': 'local\n' })
        f.others({ '.gitignore': 'build/\n', 'new.txt': '1\n' })
        await git(f.task, 'add', '.')
        await git(f.task, 'commit', '-q', '-m', 'of the others')
        await staysAsItIs(f, 'the folder does not show everything that was brought into it')
      },
      LIMIT,
    )

    test(
      'one that a node has handed over is brought along when it is new',
      async () => {
        const f = await scene({ start: IGNORING, forced: ['build/report.txt'] })
        f.agent({ 'early.txt': '1\n' })
        f.others({ 'build/report.txt': 'handed over\n' })
        expect(await f.catchUp()).toEqual({})
        expect(read(f.folder)['build/report.txt']).toBe('handed over\n')
        expect(await f.merge()).toEqual([])
        expect(read(f.task)['build/report.txt']).toBe('handed over\n')
      },
      LIMIT,
    )
  })

  describe('with commits', () => {
    test(
      'the platform has committed the work of the others: the folder stands at that commit',
      async () => {
        const f = await scene()
        f.agent({ 'early.txt': '1\n' })
        f.others({ 'new.txt': '1\n' })
        await git(f.task, 'add', '.')
        await git(f.task, 'commit', '-q', '-m', 'of the others')
        const head = await git(f.task, 'rev-parse', 'HEAD')
        expect(await f.catchUp()).toEqual({})
        expect(await git(f.folder, 'rev-parse', 'HEAD')).toBe(head)
        expect(await git(f.folder, 'status', '--porcelain=v1')).toBe('?? early.txt')
        expect(f.repo().taskBaseHead).toBe(head)
        expect(await f.merge()).toEqual([])
      },
      LIMIT,
    )

    test(
      'it has committed what was there when the folder was made: nothing but the commit is new',
      async () => {
        const f = await scene()
        f.agent({ 'early.txt': '1\n' })
        await git(f.task, 'commit', '-q', '--allow-empty', '-m', 'empty')
        const head = await git(f.task, 'rev-parse', 'HEAD')
        expect(await f.catchUp()).toEqual({})
        expect(await git(f.folder, 'rev-parse', 'HEAD')).toBe(head)
        expect(read(f.folder)).toEqual({ ...START, 'early.txt': '1\n' })
      },
      LIMIT,
    )

    test(
      'the agent keeps what it has committed itself',
      async () => {
        const f = await scene()
        f.agent({ 'early.txt': '1\n' })
        await git(f.folder, 'add', '.')
        await git(f.folder, 'commit', '-q', '-m', 'of the agent')
        const own = await git(f.folder, 'rev-parse', 'HEAD')
        f.others({ 'new.txt': '1\n' })
        await git(f.task, 'add', '.')
        await git(f.task, 'commit', '-q', '-m', 'of the others')
        expect(await f.catchUp()).toEqual({})
        expect(await git(f.folder, 'rev-parse', 'HEAD')).toBe(own)
        expect(read(f.folder)).toEqual({ ...START, 'early.txt': '1\n', 'new.txt': '1\n' })
        expect(await f.merge()).toEqual([])
        expect(read(f.task)).toEqual(read(f.folder))
      },
      LIMIT,
    )

    test(
      'a branch that the agent has begun is not moved',
      async () => {
        const f = await scene()
        await git(f.folder, 'checkout', '-q', '-b', 'own')
        const stands = await git(f.folder, 'rev-parse', 'own')
        f.agent({ 'early.txt': '1\n' })
        f.others({ 'new.txt': '1\n' })
        await git(f.task, 'add', '.')
        await git(f.task, 'commit', '-q', '-m', 'of the others')
        expect(await f.catchUp()).toEqual({})
        expect(await git(f.folder, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('own')
        expect(await git(f.folder, 'rev-parse', 'own')).toBe(stands)
        expect(read(f.folder)).toEqual({ ...START, 'early.txt': '1\n', 'new.txt': '1\n' })
        expect(await f.merge()).toEqual([])
        expect(read(f.task)).toEqual(read(f.folder))
      },
      LIMIT,
    )

    test(
      'the agent is in the middle of a merge of its own: nothing is written there',
      async () => {
        const f = await scene()
        await git(f.folder, 'checkout', '-q', '-b', 'own')
        f.agent({ 'same.txt': 'left\n' })
        await git(f.folder, 'commit', '-q', '-a', '-m', 'left')
        await git(f.folder, 'checkout', '-q', '-b', 'other', 'HEAD~1')
        f.agent({ 'same.txt': 'right\n' })
        await git(f.folder, 'commit', '-q', '-a', '-m', 'right')
        await expect(git(f.folder, 'merge', 'own')).rejects.toThrow()
        f.others({ 'new.txt': '1\n' })
        await staysAsItIs(f, /has not finished an operation of git there \(MERGE_HEAD\)/)
        // Git has forgotten the merge, and its conflict is still in the index.
        rmSync(join(await git(f.folder, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))
        await staysAsItIs(f, 'the agent has not settled a conflict there')
      },
      LIMIT,
    )
  })

  test(
    'the new base cannot be kept: what was brought in is taken out again',
    async () => {
      const f = await scene()
      f.agent({ 'early.txt': '1\n' })
      f.others({ 'new.txt': '1\n', 'same.txt': 'new\n', 'old.txt': null })
      const [as, base] = [read(f.folder), f.repo().baseSnapshot]
      // A name below it takes the place of the reference that is to hold the base.
      const reference = `refs/agent-workflow/iso/${f.repo().canonWorktreePath.split('/').at(-2)}/first/base`
      await git(f.task, 'update-ref', '-d', reference)
      await git(f.task, 'update-ref', `${reference}/below`, base)
      expect((await f.catchUp())['']).toContain('git update-ref')
      expect(read(f.folder)).toEqual(as)
      expect(f.repo().baseSnapshot).toBe(base)
    },
    LIMIT,
  )

  describe('submodules', () => {
    async function library(name: string): Promise<string> {
      const directory = join(root, `library-${++scenes}-${name}`)
      mkdirSync(directory)
      await git(directory, 'init', '-q', '-b', 'main')
      write(directory, { 'lib.txt': '1\n' })
      await git(directory, 'add', '.')
      await git(directory, 'commit', '-q', '-m', 'library')
      return directory
    }
    const adds = async (directory: string, libraries: Readonly<Record<string, string>>) => {
      for (const [path, url] of Object.entries(libraries))
        await git(directory, 'submodule', 'add', '-q', url, path)
      await git(directory, 'commit', '-q', '-m', 'submodules')
    }
    const withLibrary = async (...names: readonly string[]) => {
      const libraries: Record<string, string> = {}
      for (const name of names.length === 0 ? ['lib'] : names) libraries[name] = await library(name)
      return await scene({ repository: (directory) => adds(directory, libraries) })
    }
    /** Somebody works in a submodule and commits there; the commit. */
    const commits = async (submodule: string, files: Files) => {
      write(submodule, files)
      await git(submodule, 'add', '.')
      await git(submodule, 'commit', '-q', '-m', 'more')
      return await git(submodule, 'rev-parse', 'HEAD')
    }
    const headOf = (directory: string, submodule = 'lib') =>
      git(join(directory, submodule), 'rev-parse', 'HEAD')

    test(
      'one that others have moved is taken along, and its base with it',
      async () => {
        const f = await withLibrary()
        f.agent({ 'early.txt': '1\n' })
        const moved = await f.another((folder) =>
          commits(join(folder, 'lib'), { 'lib.txt': '2\n' }),
        )
        f.others({ 'new.txt': '1\n' })
        expect(await f.catchUp()).toEqual({})
        expect(await headOf(f.folder)).toBe(moved)
        expect(f.repo().subBases).toEqual({ lib: moved })
        expect(read(f.folder)).toMatchObject({
          'early.txt': '1\n',
          'lib/lib.txt': '2\n',
          'new.txt': '1\n',
        })
        // What the agent does there from now on is all that counts at the end.
        const more = await commits(join(f.folder, 'lib'), { 'more.txt': '1\n' })
        expect(await f.merge()).toEqual([])
        expect(await headOf(f.task)).toBe(more)
        expect(read(f.task)).toMatchObject({ 'lib/lib.txt': '2\n', 'lib/more.txt': '1\n' })
      },
      LIMIT,
    )

    const WORKED = 'the agent has worked in a submodule that others have moved: lib'
    test.each<[string, string, (lib: string) => Promise<unknown>]>([
      [
        'committed there',
        'the agent has changed what others have changed too: lib',
        (lib) => commits(lib, { 'own.txt': '1\n' }),
      ],
      ['changed a file there', WORKED, async (lib) => write(lib, { 'lib.txt': 'own\n' })],
      ['added a file there', WORKED, async (lib) => write(lib, { 'own.txt': '1\n' })],
    ])(
      'one that others have moved, and the agent has %s: the folder stays as it is, and the merge at the end has both',
      async (_, reason, works) => {
        const f = await withLibrary()
        await works(join(f.folder, 'lib'))
        const stands = await headOf(f.folder)
        await f.another((folder) => commits(join(folder, 'lib'), { 'more.txt': '1\n' }))
        f.others({ 'new.txt': '1\n' })
        await staysAsItIs(f, reason)
        expect(await headOf(f.folder)).toBe(stands)
        const own = { ...read(join(f.folder, 'lib')) }
        expect(await f.merge()).toEqual([])
        expect(read(join(f.task, 'lib'))).toEqual({ ...own, 'more.txt': '1\n' })
      },
      LIMIT,
    )

    test(
      'one whose new commit lies in the folder of the task only: the folder stays as it is',
      async () => {
        const f = await withLibrary()
        const moved = await commits(join(f.task, 'lib'), { 'lib.txt': '2\n' })
        await staysAsItIs(f, `the commit of a submodule cannot be reached: lib at ${moved}`)
      },
      LIMIT,
    )

    test(
      'one that only the agent has moved stays where it has put it, also when others have moved another one',
      async () => {
        const f = await withLibrary('mine', 'theirs')
        const base = f.repo().subBases
        const own = await commits(join(f.folder, 'mine'), { 'own.txt': '1\n' })
        const moved = await f.another((folder) =>
          commits(join(folder, 'theirs'), { 'lib.txt': '2\n' }),
        )
        expect(await f.catchUp()).toEqual({})
        expect([await headOf(f.folder, 'mine'), await headOf(f.folder, 'theirs')]).toEqual([
          own,
          moved,
        ])
        expect(f.repo().subBases).toEqual({ mine: base.mine!, theirs: moved })
        expect(await f.merge()).toEqual([])
        expect([await headOf(f.task, 'mine'), await headOf(f.task, 'theirs')]).toEqual([own, moved])
      },
      LIMIT,
    )

    test(
      'one inside of another that nobody else has touched stays where the agent has put it as well',
      async () => {
        const [outer, theirs] = [await library('outer'), await library('theirs')]
        await adds(outer, { inner: await library('inner') })
        const f = await scene({ repository: (directory) => adds(directory, { outer, theirs }) })
        const own = await commits(join(f.folder, 'outer/inner'), { 'own.txt': '1\n' })
        const moved = await f.another((folder) =>
          commits(join(folder, 'theirs'), { 'lib.txt': '2\n' }),
        )
        expect(await f.catchUp()).toEqual({})
        expect([await headOf(f.folder, 'outer/inner'), await headOf(f.folder, 'theirs')]).toEqual([
          own,
          moved,
        ])
        expect(await f.merge()).toEqual([])
        expect(read(f.task)).toMatchObject({
          'outer/inner/own.txt': '1\n',
          'theirs/lib.txt': '2\n',
        })
      },
      LIMIT,
    )

    test(
      'one that others have added comes along, and one that they have taken away goes',
      async () => {
        const f = await withLibrary('gone')
        f.agent({ 'early.txt': '1\n' })
        const head = await f.another(async (folder) => {
          await git(folder, 'submodule', 'add', '-q', await library('new'), 'new')
          await git(folder, 'rm', '-q', 'gone')
          return await headOf(folder, 'new')
        })
        expect(await f.catchUp()).toEqual({})
        expect(await headOf(f.folder, 'new')).toBe(head)
        expect(existsSync(join(f.folder, 'gone', 'lib.txt'))).toBe(false)
        expect(f.repo().subBases).toEqual({ new: head })
        const own = await commits(join(f.folder, 'new'), { 'own.txt': '1\n' })
        expect(await f.merge()).toEqual([])
        expect(await headOf(f.task, 'new')).toBe(own)
        expect(read(f.task)).toMatchObject({
          'early.txt': '1\n',
          'new/lib.txt': '1\n',
          'new/own.txt': '1\n',
        })
        expect(Object.keys(read(f.task)).filter((path) => path.startsWith('gone'))).toEqual([])
      },
      LIMIT,
    )

    test(
      'one that others have taken away stays when files of the agent are in it that git ignores',
      async () => {
        const f = await withLibrary('gone')
        const lib = join(f.folder, 'gone')
        write(await git(lib, 'rev-parse', '--absolute-git-dir'), { 'info/exclude': '*.log\n' })
        write(lib, { 'own.log': '1\n' })
        expect(await git(lib, 'status', '--porcelain=v1')).toBe('')
        await f.another((folder) => git(folder, 'rm', '-q', 'gone'))
        await staysAsItIs(f, 'the agent has worked in a submodule that others have moved: gone')
      },
      LIMIT,
    )
  })
})
