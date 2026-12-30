// RFC-748: an implementation that is done and waits to be verified, delivered or pushed. Its changes lie in the workspace of
// the Case and nowhere else, so it has to arrive in the merge request whatever comes in between; if a colleague's push has
// replaced the workspace, somebody has to hear that they are gone. These cases catch finished work that is forgotten because
// its verification stopped halfway, because no candidate could be formed, or because a person asked for one more
// verification or a clarification; and a task that says it about work that is in the merge request by then.
// The rules themselves are in rfc748-interrupted-work.test.ts.
import { describe, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { turns } from './helpers/graphEmployeeJourney'
import {
  answering,
  BOTH_NAMES,
  COMMENT,
  firstWork,
  JOURNEY_MS,
  mergeRequestJourneys,
} from './helpers/graphMergeRequestJourney'
import {
  between,
  bothSides,
  branchMoved,
  checksDown,
  CHECKS_DOWN,
  conflictWithMain,
  DISK_FULL,
  interrupted,
  LOST,
  mainMoved,
  published,
  remembered,
  saysItIsLost,
  secondWork,
  since,
  verificationStopped,
  whileItWorks,
  type OnCodeHost,
  type Point,
} from './helpers/graphNewsDuringWork'

const journeyOnCodeHost = mergeRequestJourneys()

const POINTS: readonly Point[] = [
  whileItWorks,
  between('before the verification', 'verify-change'),
  between('before the delivery', 'deliver-result'),
  between('before the push', 'publish-mr'),
  checksDown,
  verificationStopped('after no candidate could be formed', DISK_FULL, (j) =>
    j.drive(j.next('verify-change')),
  ),
  verificationStopped(
    'after it had passed, and the verification somebody asked for could not run',
    CHECKS_DOWN,
    async (j) => {
      await j.drive(j.next('deliver-result'))
      await j.verifyAgain()
    },
  ),
  verificationStopped(
    'after it had been handed over, and the verification somebody asked for formed no candidate',
    DISK_FULL,
    async (j) => {
      await j.drive(j.next('publish-mr'))
      await j.verifyAgain()
    },
  ),
  verificationStopped(
    'after it had passed, a clarification took its place, and the verification asked for then could not run',
    CHECKS_DOWN,
    async (j) => {
      await j.drive(j.next('deliver-result'))
      await j.clarify()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await j.verifyAgain()
    },
  ),
]

describeEachProvider('RFC-748 finished work that waits', (harness) => {
  const onCodeHost: OnCodeHost = (implement, care = {}, options) =>
    journeyOnCodeHost(harness.db, implement, care, options)

  describe('something else was merged into main', () => {
    for (const point of POINTS)
      test(
        `${point.when}: the work goes on where it was and arrives in the merge request`,
        async () => {
          const w = await interrupted(onCodeHost, point, mainMoved)
          expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          await published(w)
          expect(w.j.callsOf('implement-change')).toHaveLength(2)
          // One look at the news, and then the step it had pushed aside.
          const kept = (await remembered(w)).filter(([, step]) => step !== undefined)
          expect(kept).toEqual([['observe-mr', expect.any(String)]])
          const all = await since(w)
          expect(all[all.lastIndexOf('observe-mr', all.lastIndexOf('publish-mr')) + 1]).toBe(
            kept[0]![1]!,
          )
        },
        JOURNEY_MS,
      )
  })

  describe('a colleague pushed to the merge request', () => {
    for (const point of POINTS)
      test(
        `${point.when}: the task says that the work is gone, and goes on without it`,
        async () => await saysItIsLost(await interrupted(onCodeHost, point, branchMoved)),
        JOURNEY_MS,
      )
  })

  /** Nothing is due any more: a clarification took the place of the verification. */
  async function setAside(care = {}) {
    const w = await onCodeHost(turns(firstWork, secondWork), care)
    const { j } = w
    await w.publish()
    await j.request()
    await j.drive(j.next('verify-change'))
    await j.clarify()
    expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
    return w
  }
  test(
    'a clarification took its place, and nothing is due when a colleague pushes: the task says that the work is gone',
    async () => {
      const w = await setAside()
      await branchMoved(w)
      await saysItIsLost(w)
    },
    JOURNEY_MS,
  )

  test(
    'a clarification took its place, and the repair of a conflict with main rebuilds the workspace: the task says once that the work is gone',
    async () => {
      const w = await setAside({ 'repair-conflict': bothSides })
      const { j } = w
      await conflictWithMain(w)
      expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
      const commits = [expect.stringMatching(/^merge /), 'aw: feat: 第一轮']
      expect(await w.commits()).toEqual(commits)
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await branchMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['a colleague helps', ...commits])
    },
    JOURNEY_MS,
  )

  test(
    'the repair of a comment takes it along: a later push replaces nothing that is missing',
    async () => {
      const w = await setAside({ 'repair-feedback': answering('src/labels.js', BOTH_NAMES) })
      const { j } = w
      await w.comment('title', COMMENT)
      await w.tell('review')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      const commits = ['aw: fix: 按检视意见改标题', 'aw: feat: 第一轮']
      expect(await w.commits()).toEqual(commits)
      expect(await w.file('src/second.js')).toBe('export const second = true')
      await branchMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['a colleague helps', ...commits])
    },
    JOURNEY_MS,
  )
})
