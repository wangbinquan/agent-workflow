// What a node's merge back does with renamed files, with file names that are not ASCII, and with the kinds of conflict
// the platform has no rule for. Found by the design gate of RFC-751 on 2026-12-27 (docs/audit-backlog.md, "合并回任务目录
// 时按文件名对账的几处错"): the node's result was compared with the task folder by names that git had quoted, or under
// which git had already followed a rename. So
//   - a file a node renamed was still there under its old name as well, and a deleted one with a Chinese name too;
//   - a conflict in a file with a Chinese name could be settled neither by the merge agent nor by a person;
//   - a conflict of a kind the platform does not know was never taken from a person either;
//   - while a conflict was open, the task folder had lost the other side's file (for a change that is given up, a
//     fan-out's child or a group's turn, for good).
// A review of the repair on 2026-12-28 found more of the last kind, and conflicts that were taken for settled although
// nobody had looked at them, or never taken although they were settled:
//   - the list of a conflict was made anew when a person was done, and could be another one by then;
//   - with several repositories in one task, a repository that was settled was merged again for as long as another one
//     was not, and could never be settled a second time.
// Every case runs the product's own functions on throwaway repositories.

import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  completeHumanResolvedConflict,
  createNodeIso,
  mergeBackNodeIso,
  resolveConflictWithAgent,
  snapshotNodeIsoFinal,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import type {
  NativeCanonRepo,
  NativeIsoHandle,
} from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'
import { runGit } from '@/platform/execution/local/gitProcess'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'

ensureMinDefaultTimeout(60_000)

/** Path to text; `null` deletes the file or folder. */
type Files = Record<string, string | null>

const TEXT = Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join('')
const edited = (who: string, line = 5): string =>
  TEXT.replace(`line ${line}\n`, `line ${line} ${who}\n`)
/** Nothing like `TEXT`. */
const OTHER = Array.from({ length: 30 }, (_, i) => `another ${i + 1}\n`).join('')
/** Sixty lines; those of a span say who changed them. */
const long = (...spans: [who: string, from: number, to: number][]): string =>
  Array.from({ length: 60 }, (_, i) => {
    const span = spans.find(([, from, to]) => i + 1 >= from && i + 1 <= to)
    return `${span?.[0] ?? 'line'} ${i + 1}\n`
  }).join('')
/** Both sides' line 5, as a person leaves it who takes only the markers out. */
const bothKept = (first: string, second: string): string =>
  TEXT.replace('line 5\n', `line 5 ${first}\nline 5 ${second}\n`)

const created: string[] = []
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

function put(dir: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, path), { recursive: true, force: true })
  }
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue
    const file = join(dir, path)
    // The folder of a file deleted above.
    if (existsSync(file) && statSync(file).isDirectory()) rmSync(file, { recursive: true })
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
}

function filesOf(dir: string, below = ''): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of readdirSync(join(dir, below))) {
    if (name === '.git') continue
    const path = below === '' ? name : `${below}/${name}`
    if (statSync(join(dir, path)).isDirectory()) Object.assign(files, filesOf(dir, path))
    // Git names a file it had to move aside after the commit it came from.
    else files[path.replace(/~[0-9a-f]{40}/, '~aside')] = readFileSync(join(dir, path), 'utf8')
  }
  return files
}

async function repository(folder: string, start: Files, mountPath = ''): Promise<NativeCanonRepo> {
  await runGit(folder, ['init', '-q', '-b', 'main'])
  await runGit(folder, ['config', 'user.email', 't@e.com'])
  await runGit(folder, ['config', 'user.name', 'T'])
  put(folder, start)
  await runGit(folder, ['add', '-A'])
  await runGit(folder, ['commit', '-q', '-m', 'start'])
  return { repoPath: folder, worktreePath: folder, mountPath, baseBranch: 'main' }
}

let scenes = 0
function nodeOf(canonRepos: NativeCanonRepo[]): Promise<NativeIsoHandle> {
  scenes += 1
  return createNodeIso({
    appHome: tmp('aw-merge-names-home-'),
    taskId: `t${scenes}`,
    nodeRunId: `r${scenes}`,
    canonRepos,
  })
}

/** A task folder with `start` committed, and a node's own folder made from it. */
async function scene(
  start: Files,
): Promise<{ folder: string; node: string; handle: NativeIsoHandle }> {
  const folder = tmp('aw-merge-names-')
  const handle = await nodeOf([await repository(folder, { 'other.txt': 'untouched\n', ...start })])
  return { folder, node: handle.repos[0]!.isoWorktreePath, handle }
}

const withoutMarkers = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^(<{7,}|={7,}|>{7,})( |$)/.test(line))
    .join('\n')

/** What a person does who takes both sides: the markers out, and a name of its own for a file git has moved aside. */
function takeBoth(settling: string, paths: readonly string[]): void {
  for (const path of paths) {
    const file = join(settling, path)
    if (!existsSync(file)) continue
    const text = readFileSync(file, 'utf8')
    if (withoutMarkers(text) !== text) writeFileSync(file, withoutMarkers(text))
    else if (/~[0-9a-f]{40}$/.test(path)) renameSync(file, file.replace(/~[0-9a-f]{40}$/, '-file'))
  }
}

/** The folder the conflict is settled in, after a merge agent that did not get anywhere. */
async function handToPerson(
  handle: NativeIsoHandle,
  back: Awaited<ReturnType<typeof mergeBackNodeIso>>,
): Promise<string> {
  const outcome = await resolveConflictWithAgent(back.conflicts[0]!, {
    containerPath: handle.containerPath,
    runAgent: () => Promise.reject(new Error('no agent')),
  })
  expect(outcome.resolved).toBe(false)
  return outcome.resolveIsoPath!
}

const NAMES = [
  { kind: 'plain', old: 'src/old name.ts', renamed: 'src/new name.ts' },
  { kind: 'Chinese', old: 'docs/说明.md', renamed: 'docs/新说明.md' },
]

describe.each(NAMES)('$kind file names', ({ old, renamed }) => {
  test('a file the node renamed is there under its new name only', async () => {
    const { folder, node, handle } = await scene({ [old]: TEXT })
    renameSync(join(node, old), join(node, renamed))
    const back = await mergeBackNodeIso(handle, await snapshotNodeIsoFinal(handle))
    expect(back.clean).toBe(true)
    expect(filesOf(folder)).toEqual({ 'other.txt': 'untouched\n', [renamed]: TEXT })
  })

  test('a file the node deleted is gone', async () => {
    const { folder, node, handle } = await scene({ [old]: TEXT })
    rmSync(join(node, old))
    const back = await mergeBackNodeIso(handle, await snapshotNodeIsoFinal(handle))
    expect(back.clean).toBe(true)
    expect(filesOf(folder)).toEqual({ 'other.txt': 'untouched\n' })
  })

  test('a conflict is settled by the merge agent', async () => {
    const { folder, node, handle } = await scene({ [old]: TEXT })
    put(node, { [old]: edited('NODE') })
    put(folder, { [old]: edited('OUTSIDE') })
    const back = await mergeBackNodeIso(handle, await snapshotNodeIsoFinal(handle))
    expect(back.conflicts.map((conflict) => conflict.paths)).toEqual([[old]])
    let asked = ''
    const outcome = await resolveConflictWithAgent(back.conflicts[0]!, {
      containerPath: handle.containerPath,
      runAgent: async (prompt, cwd) => {
        asked = prompt
        writeFileSync(join(cwd, old), edited('AGENT'))
      },
    })
    expect(asked).toContain(`- ${old} — content conflict`)
    expect(outcome).toEqual({ resolved: true, unresolved: [], resolveIsoPath: null })
    expect(filesOf(folder)).toEqual({ 'other.txt': 'untouched\n', [old]: edited('AGENT') })
  })

  test('a conflict is settled by a person, once no marker is left', async () => {
    const { folder, node, handle } = await scene({ [old]: TEXT })
    put(node, { [old]: edited('NODE') })
    put(folder, { [old]: edited('OUTSIDE') })
    const trees = await snapshotNodeIsoFinal(handle)
    const settling = await handToPerson(handle, await mergeBackNodeIso(handle, trees))
    expect(await completeHumanResolvedConflict(handle, trees)).toEqual({
      allResolved: false,
      unresolvedRepos: [''],
    })
    expect(filesOf(folder)).toEqual({ 'other.txt': 'untouched\n', [old]: edited('OUTSIDE') })
    writeFileSync(join(settling, old), edited('PERSON'))
    expect(await completeHumanResolvedConflict(handle, trees)).toEqual({
      allResolved: true,
      unresolvedRepos: [],
    })
    expect(filesOf(folder)).toEqual({ 'other.txt': 'untouched\n', [old]: edited('PERSON') })
  })
})

interface Shape {
  readonly shape: string
  readonly start: Files
  readonly outside: Files
  readonly node: Files
  /** What the task folder has while the conflict is open: never less than the outside had. */
  readonly open: Files
  /** What it has once a person has settled it (`takeBoth`). */
  readonly settled: Files
  /** Git has left no marker, and no file under a name nobody would give it: the next start of the task takes it so. */
  readonly takenAsLeft?: true
}

const SHAPES: Shape[] = [
  {
    shape: 'the outside renamed the file and edited the line the node edited',
    start: { p: TEXT },
    outside: { p: null, q: edited('OUTSIDE') },
    node: { p: edited('NODE') },
    open: { q: edited('OUTSIDE') },
    settled: { q: bothKept('OUTSIDE', 'NODE') },
  },
  {
    shape: 'the node renamed the file and edited the line the outside edited',
    start: { p: TEXT },
    outside: { p: edited('OUTSIDE') },
    node: { p: null, q: edited('NODE') },
    open: { p: edited('OUTSIDE') },
    settled: { q: bothKept('OUTSIDE', 'NODE') },
  },
  {
    shape: 'the node renamed a file, the outside edited it, and another file conflicts',
    start: { p: TEXT, f: TEXT },
    outside: { p: edited('OUTSIDE', 25), f: edited('OUTSIDE') },
    node: { p: null, q: edited('NODE', 3), f: edited('NODE') },
    open: {
      q: edited('NODE', 3).replace('line 25\n', 'line 25 OUTSIDE\n'),
      f: edited('OUTSIDE'),
    },
    settled: {
      q: edited('NODE', 3).replace('line 25\n', 'line 25 OUTSIDE\n'),
      f: bothKept('OUTSIDE', 'NODE'),
    },
  },
  {
    shape: 'the outside renamed a file, the node edited it, and another file conflicts',
    start: { p: TEXT, f: TEXT },
    outside: { p: null, q: edited('OUTSIDE', 25), f: edited('OUTSIDE') },
    node: { p: edited('NODE', 3), f: edited('NODE') },
    open: {
      q: edited('NODE', 3).replace('line 25\n', 'line 25 OUTSIDE\n'),
      f: edited('OUTSIDE'),
    },
    settled: {
      q: edited('NODE', 3).replace('line 25\n', 'line 25 OUTSIDE\n'),
      f: bothKept('OUTSIDE', 'NODE'),
    },
  },
  {
    shape: 'the node renamed a file to a name the outside added',
    start: { p: TEXT },
    outside: { q: 'OUTSIDE\n' },
    node: { p: null, q: TEXT },
    open: { p: TEXT, q: 'OUTSIDE\n' },
    settled: { q: `OUTSIDE\n${TEXT}` },
  },
  // Git's diff takes `a` for the old name of `c`, its merge takes `b`: the two disagree about files that are alike.
  {
    shape: 'the node renamed two files that are alike, and the outside edited one of them',
    start: { a: long(), b: long(['b', 41, 50]) },
    outside: { b: long(['b', 41, 50], ['OUTSIDE', 58, 58]) },
    node: { a: null, b: null, c: long(['NODE', 58, 58]), d: long(['NODE', 1, 18], ['b', 41, 50]) },
    open: { a: long(), b: long(['b', 41, 50], ['OUTSIDE', 58, 58]) },
    settled: {
      c: long(['OUTSIDE', 58, 58]).replace('OUTSIDE 58\n', 'OUTSIDE 58\nNODE 58\n'),
      d: long(['NODE', 1, 18], ['b', 41, 50]),
    },
  },
  {
    shape: 'the node made one file of two that are alike, and the outside edited one of them',
    start: { a: long(), b: long(['b', 41, 50]) },
    outside: { b: long(['b', 41, 50], ['OUTSIDE', 58, 58]) },
    node: { a: null, b: null, c: long(['NODE', 58, 58]) },
    open: { a: long(), b: long(['b', 41, 50], ['OUTSIDE', 58, 58]) },
    settled: { c: long(['OUTSIDE', 58, 58]).replace('OUTSIDE 58\n', 'OUTSIDE 58\nNODE 58\n') },
  },
  {
    shape: 'the outside renamed the file, the node deleted it',
    start: { p: TEXT },
    outside: { p: null, q: TEXT },
    node: { p: null },
    open: { q: TEXT },
    settled: { q: TEXT },
    takenAsLeft: true,
  },
  {
    shape: 'the node renamed the file, the outside deleted it',
    start: { p: TEXT },
    outside: { p: null },
    node: { p: null, q: TEXT },
    open: {},
    settled: { q: TEXT },
    takenAsLeft: true,
  },
  {
    shape: 'both renamed the file, to two names, and edited the same line',
    start: { p: TEXT },
    outside: { p: null, q: edited('OUTSIDE') },
    node: { p: null, r: edited('NODE') },
    open: { q: edited('OUTSIDE') },
    settled: { q: bothKept('OUTSIDE', 'NODE'), r: bothKept('OUTSIDE', 'NODE') },
  },
  {
    shape: 'the outside moved a folder, the node added a file to it',
    start: { 'a/x': TEXT, 'a/y': `${TEXT}y\n` },
    outside: { a: null, 'b/x': TEXT, 'b/y': `${TEXT}y\n` },
    node: { 'a/new': 'NODE\n' },
    open: { 'b/x': TEXT, 'b/y': `${TEXT}y\n` },
    settled: { 'b/x': TEXT, 'b/y': `${TEXT}y\n`, 'b/new': 'NODE\n' },
    takenAsLeft: true,
  },
  {
    shape: 'the node moved a folder, the outside added a file to it',
    start: { 'a/x': TEXT, 'a/y': `${TEXT}y\n` },
    outside: { 'a/new': 'OUTSIDE\n' },
    node: { a: null, 'b/x': TEXT, 'b/y': `${TEXT}y\n` },
    open: { 'a/new': 'OUTSIDE\n', 'b/x': TEXT, 'b/y': `${TEXT}y\n` },
    settled: { 'b/x': TEXT, 'b/y': `${TEXT}y\n`, 'b/new': 'OUTSIDE\n' },
    takenAsLeft: true,
  },
  {
    shape: 'the outside made a folder of the file the node edited',
    start: { x: TEXT },
    outside: { x: null, 'x/inner': 'OUTSIDE\n' },
    node: { x: edited('NODE') },
    open: { 'x/inner': 'OUTSIDE\n' },
    settled: { 'x/inner': 'OUTSIDE\n', 'x-file': edited('NODE') },
  },
  {
    shape: 'the node made a folder of the file the outside edited',
    start: { x: TEXT },
    outside: { x: edited('OUTSIDE') },
    node: { x: null, 'x/inner': 'NODE\n' },
    open: { x: edited('OUTSIDE') },
    settled: { 'x/inner': 'NODE\n', 'x-file': edited('OUTSIDE') },
  },
  {
    shape: 'both added a name, the node as a folder',
    start: {},
    outside: { x: 'OUTSIDE\n' },
    node: { 'x/inner': 'NODE\n' },
    open: { x: 'OUTSIDE\n' },
    settled: { 'x/inner': 'NODE\n', 'x-file': 'OUTSIDE\n' },
  },
  {
    shape: 'both added a name, the outside as a folder',
    start: {},
    outside: { 'x/inner': 'OUTSIDE\n' },
    node: { x: 'NODE\n' },
    open: { 'x/inner': 'OUTSIDE\n' },
    settled: { 'x/inner': 'OUTSIDE\n', 'x-file': 'NODE\n' },
  },
  // Git calls the file deleted in these four, and says nothing about where its text went.
  {
    shape: 'the node moved a file onto another one, which the outside edited',
    start: { a: TEXT, b: OTHER },
    outside: { b: `${OTHER}OUTSIDE\n` },
    node: { a: null, b: TEXT },
    open: { a: TEXT, b: `${OTHER}OUTSIDE\n` },
    settled: { b: `${OTHER}OUTSIDE\n${TEXT}` },
  },
  {
    shape: 'the node moved a file onto another one, which the outside deleted',
    start: { a: TEXT, b: OTHER },
    outside: { b: null },
    node: { a: null, b: TEXT },
    open: { a: TEXT },
    settled: { b: TEXT },
    takenAsLeft: true,
  },
  {
    shape:
      'the node moved the text of a small file into a larger one, which the outside edited too',
    start: { small: OTHER, large: long() },
    outside: { large: long(['OUTSIDE', 58, 58]) },
    node: { small: null, large: `${OTHER}${long(['NODE', 58, 58])}` },
    open: { small: OTHER, large: long(['OUTSIDE', 58, 58]) },
    settled: {
      large: `${OTHER}${long(['OUTSIDE', 58, 58]).replace('OUTSIDE 58\n', 'OUTSIDE 58\nNODE 58\n')}`,
    },
  },
  {
    shape: 'the node deleted a file, and another one conflicts',
    start: { p: OTHER, f: TEXT },
    outside: { f: edited('OUTSIDE') },
    node: { p: null, f: edited('NODE') },
    open: { p: OTHER, f: edited('OUTSIDE') },
    settled: { f: bothKept('OUTSIDE', 'NODE') },
  },
  {
    shape: 'the node moved a file out of a folder and put another one in the place of the folder',
    start: { 'x/inner': TEXT },
    outside: { 'x/inner': edited('OUTSIDE') },
    node: { 'x/inner': null, y: edited('NODE'), x: 'NODE\n' },
    open: { 'x/inner': edited('OUTSIDE') },
    settled: { y: bothKept('OUTSIDE', 'NODE'), x: 'NODE\n' },
  },
  // `z` can only wait once `x` does, and git's diff names the pair of `z` first.
  {
    shape: 'the node renamed the file, and moved another one into a folder of its old name',
    start: { x: TEXT, z: OTHER },
    outside: { x: edited('OUTSIDE') },
    node: { x: null, y: edited('NODE'), z: null, 'x/inner': OTHER },
    open: { x: edited('OUTSIDE'), z: OTHER },
    settled: { 'x/inner': OTHER, y: bothKept('OUTSIDE', 'NODE') },
  },
  {
    shape: 'the node renamed the file to a name the outside gave to a folder',
    start: { p: TEXT },
    outside: { p: edited('OUTSIDE'), 'x/inner': 'OUTSIDE\n' },
    node: { p: null, x: edited('NODE') },
    open: { p: edited('OUTSIDE'), 'x/inner': 'OUTSIDE\n' },
    settled: { 'x/inner': 'OUTSIDE\n', 'x~aside': bothKept('OUTSIDE', 'NODE') },
  },
  // `copy` is there when the merge is made again, and git then takes it, not `q`, for the renamed file.
  {
    shape: 'the outside renamed the file, the node copied it, and both edited the same line',
    start: { p: TEXT },
    outside: { p: null, q: edited('OUTSIDE') },
    node: { copy: TEXT, p: edited('NODE') },
    open: { copy: TEXT, q: edited('OUTSIDE') },
    settled: { copy: TEXT, q: bothKept('OUTSIDE', 'NODE') },
  },
]

describe.each(SHAPES)('$shape', ({ start, outside, node, open, settled, takenAsLeft }) => {
  test('the outside keeps what it had while the conflict is open, and a person settles it', async () => {
    const at = await scene(start)
    put(at.node, { ...node, 'clean.txt': 'the node added this\n' })
    put(at.folder, outside)
    const trees = await snapshotNodeIsoFinal(at.handle)
    const back = await mergeBackNodeIso(at.handle, trees)
    expect(back.clean).toBe(false)
    const rest = { 'other.txt': 'untouched\n', 'clean.txt': 'the node added this\n' }
    expect(filesOf(at.folder)).toEqual({ ...rest, ...open } as Record<string, string>)

    const settling = await handToPerson(at.handle, back)
    // The task is started again before anybody has done anything there.
    const early = await completeHumanResolvedConflict(at.handle, trees)
    expect(early.allResolved).toBe(takenAsLeft === true)
    if (!early.allResolved) {
      expect(filesOf(at.folder)).toEqual({ ...rest, ...open } as Record<string, string>)
      takeBoth(settling, back.conflicts[0]!.paths)
      expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
    }
    expect(filesOf(at.folder)).toEqual({ ...rest, ...settled } as Record<string, string>)
  })
})

describe('a conflict of a kind the platform has no rule for', () => {
  const start: Files = { p: TEXT }
  const outside: Files = { p: null, q: edited('OUTSIDE') }
  const node: Files = { p: null, r: edited('NODE') }

  test('is never taken from the merge agent, only from a person', async () => {
    const at = await scene(start)
    put(at.node, node)
    put(at.folder, outside)
    const trees = await snapshotNodeIsoFinal(at.handle)
    const back = await mergeBackNodeIso(at.handle, trees)
    const outcome = await resolveConflictWithAgent(back.conflicts[0]!, {
      containerPath: at.handle.containerPath,
      runAgent: async (_prompt, cwd) => put(cwd, { q: edited('AGENT'), r: null }),
    })
    expect(outcome.resolved).toBe(false)
    expect(outcome.unresolved.map((entry) => [entry.path, entry.type])).toEqual([
      ['p', 'unrecognized'],
      ['q', 'unrecognized'],
      ['r', 'unrecognized'],
    ])
    put(outcome.resolveIsoPath!, { q: edited('PERSON') })
    expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
    expect(filesOf(at.folder)).toEqual({ 'other.txt': 'untouched\n', q: edited('PERSON') })
  })

  test('is not taken while a file still has a marker', async () => {
    const at = await scene(start)
    put(at.node, node)
    put(at.folder, outside)
    const trees = await snapshotNodeIsoFinal(at.handle)
    const settling = await handToPerson(at.handle, await mergeBackNodeIso(at.handle, trees))
    put(settling, { q: edited('PERSON') })
    expect(readFileSync(join(settling, 'r'), 'utf8')).toContain('<<<<<<<')
    expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(false)
    expect(filesOf(at.folder)).toEqual({ 'other.txt': 'untouched\n', q: edited('OUTSIDE') })
  })
})

// A README whose heading is underlined with exactly seven equals signs: the underline was taken for a marker, so neither
// the merge agent nor a person could ever settle a conflict in it.
test('a heading underlined with ======= is not a marker', async () => {
  const page = (line: string): string => `Summary\n=======\n\n${line}\n`
  const at = await scene({ 'README.md': page('one') })
  put(at.node, { 'README.md': page('NODE') })
  put(at.folder, { 'README.md': page('OUTSIDE') })
  const back = await mergeBackNodeIso(at.handle, await snapshotNodeIsoFinal(at.handle))
  const outcome = await resolveConflictWithAgent(back.conflicts[0]!, {
    containerPath: at.handle.containerPath,
    runAgent: async (_prompt, cwd) => put(cwd, { 'README.md': page('OUTSIDE and NODE') }),
  })
  expect(outcome.resolved).toBe(true)
  expect(filesOf(at.folder)).toEqual({
    'other.txt': 'untouched\n',
    'README.md': page('OUTSIDE and NODE'),
  })
})

test('a person may commit what they settled', async () => {
  const at = await scene({ p: TEXT, f: TEXT })
  put(at.node, { p: edited('NODE'), f: edited('NODE'), 'clean.txt': 'the node added this\n' })
  put(at.folder, { p: edited('OUTSIDE'), f: edited('OUTSIDE') })
  const trees = await snapshotNodeIsoFinal(at.handle)
  const settling = await handToPerson(at.handle, await mergeBackNodeIso(at.handle, trees))
  for (const path of ['p', 'f']) {
    writeFileSync(join(settling, path), edited(`PERSON ${path}`))
    await runGit(settling, ['add', '-A'])
    const committed = await runGit(settling, ['commit', '-q', '-m', `settled ${path}`])
    expect(committed.exitCode).toBe(0)
  }
  expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
  expect(filesOf(at.folder)).toEqual({
    'other.txt': 'untouched\n',
    'clean.txt': 'the node added this\n',
    p: edited('PERSON p'),
    f: edited('PERSON f'),
  })
})

// A log with a banner of twelve arrows could never be settled either.
test('a longer row of arrows with other words behind it is not a marker', async () => {
  const log = (line: string): string => `>>>>>>>>>>>> start\n${line}\n<<<<<<<<<<<< end\n`
  const at = await scene({ 'run.log': log('one') })
  put(at.node, { 'run.log': log('NODE') })
  put(at.folder, { 'run.log': log('OUTSIDE') })
  const trees = await snapshotNodeIsoFinal(at.handle)
  const settling = await handToPerson(at.handle, await mergeBackNodeIso(at.handle, trees))
  put(settling, { 'run.log': log('OUTSIDE and NODE') })
  expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
  expect(filesOf(at.folder)).toEqual({
    'other.txt': 'untouched\n',
    'run.log': log('OUTSIDE and NODE'),
  })
})

test("a ======= that is left over is told from the file's own, also when a person has committed it", async () => {
  const page = (line: string): string => `Summary\n=======\n\n${line}\n`
  const at = await scene({ 'README.md': page('one') })
  put(at.node, { 'README.md': page('NODE') })
  put(at.folder, { 'README.md': page('OUTSIDE') })
  const trees = await snapshotNodeIsoFinal(at.handle)
  const settling = await handToPerson(at.handle, await mergeBackNodeIso(at.handle, trees))
  put(settling, { 'README.md': page('OUTSIDE\n=======\nNODE') })
  await runGit(settling, ['commit', '-q', '-a', '-m', 'nearly settled'])
  expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(false)
  put(settling, { 'README.md': page('OUTSIDE\nNODE') })
  expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
  expect(filesOf(at.folder)).toEqual({
    'other.txt': 'untouched\n',
    'README.md': page('OUTSIDE\nNODE'),
  })
})

test('what comes in beside a conflict is still a program, or a link', async () => {
  const at = await scene({ f: TEXT, 'run.sh': 'echo\n', 'now a link': 'text\n' })
  put(at.node, { f: edited('NODE'), 'now a link': null })
  chmodSync(join(at.node, 'run.sh'), 0o755)
  symlinkSync('other.txt', join(at.node, 'now a link'))
  symlinkSync('run.sh', join(at.node, 'new link'))
  put(at.folder, { f: edited('OUTSIDE') })
  const back = await mergeBackNodeIso(at.handle, await snapshotNodeIsoFinal(at.handle))
  expect(back.conflicts.map((conflict) => conflict.paths)).toEqual([['f']])
  expect(statSync(join(at.folder, 'run.sh')).mode & 0o111).toBe(0o111)
  expect(readlinkSync(join(at.folder, 'now a link'))).toBe('other.txt')
  expect(readlinkSync(join(at.folder, 'new link'))).toBe('run.sh')
})

describe('several repositories in one task', () => {
  /** Two repositories, and what a node and the outside have done in them. */
  async function twoRepositories(changes: {
    a: { node: Files; outside: Files }
    b: { node: Files; outside: Files }
  }) {
    const root = tmp('aw-merge-names-two-')
    const folders = { a: join(root, 'a'), b: join(root, 'libs', 'b') }
    const handle = await nodeOf([
      await repository(newFolder(folders.a), { f: TEXT }, 'a'),
      await repository(newFolder(folders.b), { f: TEXT }, 'libs/b'),
    ])
    for (const [at, name] of (['a', 'b'] as const).entries()) {
      put(handle.repos[at]!.isoWorktreePath, changes[name].node)
      put(folders[name], changes[name].outside)
    }
    const trees = await snapshotNodeIsoFinal(handle)
    return { folders, handle, trees, back: await mergeBackNodeIso(handle, trees) }
  }
  function newFolder(path: string): string {
    mkdirSync(path, { recursive: true })
    return path
  }
  const sameLine = { node: { f: edited('NODE') }, outside: { f: edited('OUTSIDE') } }

  test('one the merge agent has settled does not keep the node open', async () => {
    const at = await twoRepositories({ a: sameLine, b: sameLine })
    const settling: string[] = []
    for (const conflict of at.back.conflicts) {
      const outcome = await resolveConflictWithAgent(conflict, {
        containerPath: at.handle.containerPath,
        runAgent: async (_prompt, cwd) => {
          if (conflict.mountPath === 'a') put(cwd, { f: edited('AGENT') })
        },
      })
      if (outcome.resolveIsoPath !== null) settling.push(outcome.resolveIsoPath)
    }
    expect(settling).toHaveLength(1)
    put(settling[0]!, { f: edited('PERSON') })
    expect(await completeHumanResolvedConflict(at.handle, at.trees)).toEqual({
      allResolved: true,
      unresolvedRepos: [],
    })
    expect(filesOf(at.folders.a)).toEqual({ f: edited('AGENT') })
    expect(filesOf(at.folders.b)).toEqual({ f: edited('PERSON') })
  })

  test('a person may settle one, start the task, and settle the other', async () => {
    const at = await twoRepositories({ a: sameLine, b: sameLine })
    const settling: string[] = []
    for (const conflict of at.back.conflicts) {
      settling.push(await handToPerson(at.handle, { clean: false, conflicts: [conflict] }))
    }
    put(settling[1]!, { f: edited('PERSON') })
    expect((await completeHumanResolvedConflict(at.handle, at.trees)).unresolvedRepos).toEqual([
      'a',
    ])
    put(settling[0]!, { f: edited('PERSON') })
    expect((await completeHumanResolvedConflict(at.handle, at.trees)).allResolved).toBe(true)
    expect(filesOf(at.folders.a)).toEqual({ f: edited('PERSON') })
    expect(filesOf(at.folders.b)).toEqual({ f: edited('PERSON') })
  })

  test('what has come in is not merged again when the other one is settled', async () => {
    const at = await twoRepositories({
      a: sameLine,
      b: { node: { f: edited('NODE'), 'new.txt': 'the node added this\n' }, outside: {} },
    })
    expect(filesOf(at.folders.b)).toEqual({ f: edited('NODE'), 'new.txt': 'the node added this\n' })
    const settling = await handToPerson(at.handle, at.back)
    put(at.folders.b, { f: edited('LATER'), 'new.txt': null })
    put(settling, { f: edited('PERSON') })
    expect((await completeHumanResolvedConflict(at.handle, at.trees)).allResolved).toBe(true)
    expect(filesOf(at.folders.a)).toEqual({ f: edited('PERSON') })
    expect(filesOf(at.folders.b)).toEqual({ f: edited('LATER') })
  })
})

// The daemon may stop between the two: what a person settled is in the task folder, and the node still counts as open.
test('a conflict that is settled is settled at the next start, too', async () => {
  const at = await scene({ f: TEXT })
  put(at.node, { f: edited('NODE') })
  put(at.folder, { f: edited('OUTSIDE') })
  const trees = await snapshotNodeIsoFinal(at.handle)
  const settling = await handToPerson(at.handle, await mergeBackNodeIso(at.handle, trees))
  put(settling, { f: edited('PERSON') })
  for (let start = 0; start < 2; start += 1) {
    expect((await completeHumanResolvedConflict(at.handle, trees)).allResolved).toBe(true)
    expect(filesOf(at.folder)).toEqual({ 'other.txt': 'untouched\n', f: edited('PERSON') })
  }
})
