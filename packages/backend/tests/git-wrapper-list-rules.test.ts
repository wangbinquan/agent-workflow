// RFC-751 — which files a git wrapper lists as its own, when it has done its work in several stretches. The rules without a
// database; what-a-git-wrapper-lists.test.ts plays them with real folders. A file that is missing in the list is a change
// that nobody audits, and one too many sends the audit to the work of others.
import { describe, expect, test } from 'bun:test'

import {
  endedList,
  gitWrapperListProgress,
  joinedLists,
  listAtTheEnd,
  listedBefore,
  readGitWrapperList,
  type GitWrapperList,
} from '@/modules/task-execution/domain/gitWrapperList'
import { runsByPlace } from '@/modules/task-execution/domain/runsByPlace'
import { progressOf, type WrapperProgress } from '@/modules/task-execution/domain/wrapperProgress'

import { addProgress, runs } from './helpers/wrapperRuns'

test.each<[string, { first: string; listed: string; now: string }, string]>([
  [
    'what it had changed is still there when it changes nothing now',
    { first: 'a b', listed: 'a b', now: '' },
    'a b',
  ],
  ['what others have changed meanwhile is not', { first: 'a x', listed: 'a', now: '' }, 'a'],
  ['unless it goes on with that', { first: 'a x', listed: 'a', now: 'x' }, 'a x'],
  ['what it puts back leaves the list', { first: 'b', listed: 'a b', now: 'a' }, 'b'],
  [
    'a change of others that it puts back does not get into it',
    { first: 'a', listed: 'a', now: 'x' },
    'a',
  ],
])('the list at the end of a stretch: %s', (_, { first, listed, now }, expected) => {
  const paths = (text: string) => text.split(' ').filter((path) => path !== '')
  expect(listAtTheEnd(paths(first), paths(listed), paths(now))).toEqual(paths(expected))
})

describe('what a run has written down', () => {
  const state = (commit: string) => ({
    baselines: { api: `${commit}a`, web: `${commit}w` },
    preDirtyByRepo: { api: {}, web: { 'web/old.txt': 'deleted' } },
  })
  const read = (progress: object) => readGitWrapperList(progress as WrapperProgress)

  // The task had stopped, or the wrapper had finished, before the upgrade: nothing says what was there but these fields.
  test.each<[string, object]>([
    [
      'at its start',
      {
        baselines: { '': 'c0' },
        preDirtyByRepo: { '': { 'o.txt': 'f1' } },
        phase: 'inner-running',
      },
    ],
    ['when it stopped for a person', { phase: 'awaiting' }],
  ])('version 0.20.1 %s', (_, more) => {
    const first = { baselines: { '': 'c0' }, preDirtyByRepo: { '': { 'o.txt': 'f1' } } }
    expect(read({ kind: 'git', baseline: 'c0', preDirty: { 'o.txt': 'f1' }, ...more })).toEqual({
      first,
      mainRepo: '',
      listed: null,
      start: first,
    })
  })

  test.each<[string, GitWrapperList]>([
    [
      'in the first stretch',
      { first: state('1'), mainRepo: 'web', listed: null, start: state('1') },
    ],
    ['between two', { first: state('1'), mainRepo: 'web', listed: ['web/a'], start: null }],
    ['in a later one', { first: state('1'), mainRepo: 'web', listed: [], start: state('2') }],
  ])('comes back as it was, for every repository, %s', (_, list) => {
    const written = gitWrapperListProgress(list)
    expect(read({ kind: 'git', phase: 'inner-running', ...written })).toEqual(list)
    // For the readers that know one repository only.
    expect(written).toMatchObject({ baseline: '1w', preDirty: { 'web/old.txt': 'deleted' } })
  })

  test('nothing, when it is no git wrapper or does not say from where it started', () => {
    expect(read({ kind: 'loop', iteration: 1, phase: 'iter-done' })).toBeNull()
    expect(read({ kind: 'git', phase: 'inner-running' })).toBeNull()
    expect(readGitWrapperList(null)).toBeNull()
  })

  test('the list of one that has ended is in its output, if it was written before the progress had it', () => {
    const old: GitWrapperList = {
      first: state('1'),
      mainRepo: 'web',
      listed: null,
      start: state('1'),
    }
    expect(endedList(old, 'web/a\nweb/b\n')).toEqual({
      ...old,
      listed: ['web/a', 'web/b'],
      start: null,
    })
    expect(endedList(old, null).listed).toEqual([])
    expect(endedList({ ...old, listed: ['web/a'] }, 'web/a\nweb/b\n').listed).toEqual(['web/a'])
  })

  test('several lists make one, which counts from the start of the first', () => {
    const one: GitWrapperList = {
      first: state('1'),
      mainRepo: 'web',
      listed: ['b', 'a'],
      start: null,
    }
    const two: GitWrapperList = {
      first: state('2'),
      mainRepo: 'web',
      listed: ['c', 'a'],
      start: null,
    }
    expect(joinedLists([one, two])).toEqual({ ...one, listed: ['b', 'a', 'c'] })
    expect(joinedLists([])).toBeNull()
  })
})

// What it lists at the end of a stretch is written down before the merge. If that breaks off, nothing of the stretch has
// come out: a list that counted already would name files that only others have changed, and leave out some of its own.
describe('the last list of a run counts once the merge after it has come out', () => {
  const listed = (text: string, until?: number) => {
    const progress = progressOf(runs(text)[0]!, until === undefined ? {} : { until })
    return `${progress?.listed?.join(' ')}; handed over ${progress?.handedOver}`
  }

  test.each(['', 'merged'])('merge state “%s”: it has', (state) => {
    expect(listed(`git:running ${state} list=a ends=4:b`.replace('  ', ' '))).toBe(
      'b; handed over undefined',
    )
    // A stretch that ends because the wrapper stands aside.
    expect(listed(`git:pending ${state} list=a stands-aside=4:b`.replace('  ', ' '))).toBe(
      'b; handed over 4',
    )
  })

  test.each(['isolating', 'pending-merge', 'conflict-human', 'merge-failed', 'abandoned'])(
    'merge state “%s”: it has not, and the list before stays, with the moment when that came out',
    (state) => {
      expect(listed(`git:running ${state} list=a handed-over=2 ends=4:b`)).toBe('a; handed over 2')
      expect(listed(`git:running ${state} list=a handed-over=2 stands-aside=4:b`)).toBe(
        'a; handed over 2',
      )
    },
  )

  test('when it is asked for an earlier moment, the one that counted then', () => {
    const text = 'git:done merged list=a handed-over=2 ends=4:b'
    expect([3, 4].map((until) => listed(text, until))).toEqual([
      'a; handed over 2',
      'b; handed over 2',
    ])
  })

  test('a loop has no list, only the moment', () => {
    const [run] = runs('loop:pending merged handed-over=2 stands-aside=4')
    expect(progressOf(run!)).toEqual({
      kind: 'loop',
      iteration: 0,
      handedOver: 4,
      phase: 'inner-running',
    })
  })

  // The next write puts away what the last one had left, so the folder of the new stretch is not taken for the old one.
  test('the start of that stretch goes with it', () => {
    const [run] = runs('git:done merged ends=4:b')
    addProgress(run!, { listed: ['a'], start: { baselines: {}, preDirtyByRepo: {} } })
    expect(progressOf(run!)).toMatchObject({ listed: ['b'], start: null })
    expect(progressOf(run!)?.merging).toBeUndefined()
  })
})

// `*` marks the runs whose lists the new run takes over. That one is `git` in the first round of the last wrapper run.
test.each<[string, string[]]>([
  ['of none, the first time', ['loop:running']],
  [
    'of the last one in its place that had finished',
    ['git:done list=a', '*git:done list=a,b', 'git:failed isolating list=a'],
  ],
  [
    'or had stood aside before it failed',
    ['git:done list=a', '*git:failed list=a,b handed-over=0'],
  ],
  ['or is sent back by a review', ['*git:canceled list=a sent-back']],
  [
    'not of one that such a review has stopped before anything had come out',
    ['*git:done merged list=a', 'git:canceled isolating list=a sent-back'],
  ],
  [
    'nor of one that broke off at its first merge',
    ['*git:done merged ends=0:a', 'git:failed merge-failed list=a ends=1:a,b'],
  ],
  [
    'of every round of the loop that starts anew',
    ['loop:done merged', '*git:done@loop#0 list=a', '*git:done@loop#1 list=b', 'loop:running'],
  ],
  [
    'also when that one had gone on',
    [
      'loop:done merged',
      '*git:done@loop#1 list=a',
      'loop:done merged goes-on',
      '*git:done@loop#2 list=b',
      'loop:running',
    ],
  ],
  [
    'but only of the last body: it has taken over those before it',
    [
      'loop:done merged',
      'git:done@loop list=a',
      'loop:done merged',
      '*git:done@loop list=a,b',
      'loop:running',
    ],
  ],
  [
    'not of a loop that has failed: what it did is lost with its folder',
    ['loop:failed isolating', 'git:done@loop list=a', 'loop:running'],
  ],
  [
    'except for what it had brought back before',
    [
      'loop:failed isolating handed-over=1',
      '*git:done@loop#0 list=a',
      'git:done@loop#1 list=b',
      'loop:running',
    ],
  ],
  [
    'nor what the wrapper listed at its end after that, for the first time',
    [
      'loop:failed isolating handed-over=2',
      'git:done@loop#0 merged ends=3:b',
      'judge:done@loop#0',
      'other:done@loop#0',
      'loop:running',
    ],
  ],
  [
    'of one that failed when it went on, what had come out before that',
    [
      'loop:done merged',
      '*git:done@loop#0 list=a',
      'loop:failed isolating goes-on',
      'git:done@loop#1 list=b',
      'loop:running',
    ],
  ],
  [
    'through a loop in a loop',
    [
      'loopOut:done merged',
      'loop:done@loopOut merged',
      '*git:done@loop list=a',
      'loopOut:running',
      'loop:running@loopOut',
    ],
  ],
  [
    'none in the second round, when the first one has listed something',
    [
      'loop:done merged',
      'git:done@loop list=a',
      'loop:running',
      'git:done@loop#0 list=a',
      'other:done@loop#1',
    ],
  ],
  [
    'but still there when the first round has not',
    [
      'loop:done merged',
      '*git:done@loop list=a',
      'loop:running',
      'git:skipped@loop#0',
      'other:done@loop#1',
    ],
  ],
])('a git wrapper takes over the lists %s', (_, texts) => {
  expect(takenOver(texts).map(({ runId }) => runId)).toEqual(
    texts.flatMap((text, index) => (text.startsWith('*') ? [`r${index}`] : [])),
  )
})

test.each<[string, string[], string[]]>([
  [
    'the last one, when that has come out',
    ['git:failed handed-over=0 list=a', 'git:done merged list=a ends=1:a,b'],
    ['a b'],
  ],
  [
    'the one before, when the last merge broke off',
    ['git:failed merge-failed list=a,m handed-over=0 ends=0:a,b'],
    ['a m'],
  ],
  [
    'or was given up while a person was at it',
    ['git:canceled conflict-human list=a,m handed-over=0 ends=0:a,b'],
    ['a m'],
  ],
  [
    'what a wrapper had listed when the loop around it stood aside: it has listed more since, but that was lost',
    [
      'loop:failed isolating handed-over=2',
      'git:done@loop#0 merged list=a,m handed-over=1 ends=3:b',
      'judge:done@loop#0',
      'other:done@loop#0',
      'loop:running',
    ],
    ['a m'],
  ],
  [
    'the later one, when the loop had ended with it',
    [
      'loop:done merged handed-over=2',
      'git:done@loop#0 merged list=a,m handed-over=1 ends=3:b',
      'judge:done@loop#0',
      'other:done@loop#0',
      'loop:running',
    ],
    ['b'],
  ],
])('of a run with two lists it takes over %s', (_, texts, lists) => {
  expect(takenOver(texts).map(({ list }) => list.listed?.join(' '))).toEqual(lists)
})

/** What the git wrapper takes over that starts now: in the last run of the loop, in the round that this has come to. */
function takenOver(texts: readonly string[]) {
  const rows = runs(...texts.map((text) => text.replace('*', '')))
  const around = rows.filter(({ nodeId }) => nodeId === 'loop').at(-1)
  const rounds = rows.filter(({ containerRunId }) => containerRunId === around?.id)
  const place = {
    nodeId: 'git',
    containerRunId: around?.id ?? null,
    iteration: Math.max(0, ...rounds.map(({ iteration }) => iteration)),
  }
  return listedBefore(place, runsByPlace(rows))
}
