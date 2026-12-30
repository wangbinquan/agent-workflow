// RFC-748: an implementation that is done and waits to be verified, delivered or pushed. Its changes lie in the workspace of
// the Case and nowhere else, so it has to arrive in the merge request whatever comes in between; if a colleague's push has
// replaced the workspace, somebody has to hear that they are gone. These cases catch finished work that is forgotten because
// its verification stopped halfway, because no candidate could be formed, or because a person asked for one more
// verification, a review or a clarification, before it or after it; a sentence about it that is gone before anybody could
// read it; and a task that says it about work that is in the merge request by then.
// The rules themselves are in rfc748-interrupted-work.test.ts.
import { describe, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { crash, LABELS, turns, wholeReport, type Tool } from './helpers/graphEmployeeJourney'
import {
  answering,
  BOTH_NAMES,
  colleaguesFile,
  COMMENT,
  commit,
  firstWork,
  JOURNEY_MS,
  mergeRequestJourneys,
  pipelineTools,
  type MergeRequestJourney,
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
  steps,
  verificationStopped,
  whileItWorks,
  wrongWork,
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

  // Whoever asked had not seen that the work is gone, so the request is no answer to it.
  describe('a colleague pushed, and somebody asked for something else before the task had looked', () => {
    const afterIt = between('after the tool', 'verify-change')
    for (const { ask, asked, point, step } of [
      { ask: 'clarify', asked: 'a clarification', point: whileItWorks, step: 'design-and-clarify' },
      { ask: 'clarify', asked: 'a clarification', point: afterIt, step: 'design-and-clarify' },
      { ask: 'reviewAgain', asked: 'a review', point: afterIt, step: 'review-design' },
    ] as const)
      test(
        `${asked}, ${point.when}: the task says that the work is gone until somebody lets it go on, and then does what was asked`,
        async () => {
          const w = await interrupted(onCodeHost, point, async (it) => {
            await branchMoved(it)
            await it.j[ask]()
          })
          const { j } = w
          expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
          expect(await since(w)).toEqual(['implement-change', 'observe-mr'])
          await j.resume()
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect((await since(w))[2]).toBe(step)
          expect(await w.commits()).toEqual(['a colleague helps', 'aw: feat: 第一轮'])
        },
        JOURNEY_MS,
      )
    test(
      'a request that comes after the sentence takes the task on, and the one from before has its turn as well',
      async () => {
        const w = await interrupted(
          onCodeHost,
          afterIt,
          async (it) => {
            await branchMoved(it)
            await it.j.reviewAgain()
          },
          {},
          secondWork,
        )
        const { j } = w
        expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
        const before = (await steps(w)).length
        await j.request()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect((await steps(w)).slice(before, before + 2)).toEqual([
          'review-design',
          'implement-change',
        ])
        await published(w, 'a colleague helps')
      },
      JOURNEY_MS,
    )
  })

  // Both requests wait together, and the implementation has the higher rank. The other one then started in the place of its
  // verification: the work that was asked for last stayed in the workspace, and nobody heard of it.
  describe('an implementation is asked for while an older request still waits', () => {
    const PUBLISHED = [
      'implement-change',
      'verify-change',
      'deliver-result',
      'publish-mr',
      'observe-mr',
      'evaluate-ready',
    ]
    /** A colleague pushed when the second piece of work was done, and `ask` came before the task had looked. */
    async function lost(ask: 'clarify' | 'verifyAgain' | 'request', ...later: Tool[]) {
      const w = await interrupted(
        onCodeHost,
        between('after the tool', 'verify-change'),
        async (it) => {
          await branchMoved(it)
          await it.j[ask]()
        },
        {},
        ...later,
      )
      expect(await w.j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
      return w
    }
    async function clarifiedLast(w: MergeRequestJourney) {
      expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await since(w)).toEqual([...PUBLISHED, 'design-and-clarify'])
      await published(w, 'a colleague helps')
    }

    for (const { when, goOn } of [
      { when: 'at the stop', goOn: false },
      { when: 'as soon as the task was let go on', goOn: true },
    ])
      test(
        `${when}: the new work arrives in the merge request, then the older clarification has its turn`,
        async () => {
          const w = await lost('clarify', secondWork)
          if (goOn) await w.j.resume()
          await w.j.request()
          await clarifiedLast(w)
        },
        JOURNEY_MS,
      )
    test(
      'the implementation was the older one, and the clarification came at the stop: the work arrives all the same',
      async () => {
        const w = await lost('request', secondWork)
        await w.j.clarify()
        await clarifiedLast(w)
      },
      JOURNEY_MS,
    )
    test(
      'its verification fails: the task stays where it is, the repair is offered, and the clarification comes after it',
      async () => {
        const w = await lost('clarify', wrongWork, secondWork)
        const { j } = w
        await j.request()
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'verify-change',
          blockReason: expect.stringContaining('候选校验未通过'),
        })
        expect(await since(w)).toEqual(['implement-change', 'verify-change'])
        await j.startRepair()
        await clarifiedLast(w)
      },
      JOURNEY_MS,
    )
    test(
      'its verification fails, and the clarification is asked for once more: it has its turn at once',
      async () => {
        const w = await lost('clarify', wrongWork)
        const { j } = w
        await j.request()
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'verify-change',
        })
        await j.clarify()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await since(w)).toEqual(['implement-change', 'verify-change', 'design-and-clarify'])
      },
      JOURNEY_MS,
    )
    for (const { ask, asked, after } of [
      { ask: 'clarify', asked: 'clarification', after: ['design-and-clarify'] },
      // It asks for what comes next anyway.
      { ask: 'verifyAgain', asked: 'verification', after: [] },
    ] as const)
      test(
        `its tool crashes: the older ${asked} does not let the task go on over that, and the work starts again`,
        async () => {
          const w = await lost(ask, () => crash(), secondWork)
          const { j } = w
          await j.request()
          expect(await j.drive()).toMatchObject({
            state: 'blocked',
            currentWorkItemRef: 'implement-change',
          })
          expect(await since(w)).toEqual(['implement-change'])
          await j.resume()
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await since(w)).toEqual([...PUBLISHED, ...after])
          await published(w, 'a colleague helps')
        },
        JOURNEY_MS,
      )
    test(
      'an older request for a verification verifies the new work, and the commit has the words of that work',
      async () => {
        const w = await lost('verifyAgain', async (call) => {
          await secondWork(call)
          return { report: wholeReport('第三轮') }
        })
        await w.j.request()
        expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await since(w)).toEqual(PUBLISHED)
        expect(await w.commits()).toEqual([
          'aw: feat: 第三轮',
          'a colleague helps',
          'aw: feat: 第一轮',
        ])
      },
      JOURNEY_MS,
    )
  })
  test(
    'any other stop is still resumed by a request that came while the work was under way',
    async () => {
      const w: MergeRequestJourney = await onCodeHost(
        turns(firstWork, async () => {
          await w.j.clarify()
          return crash()
        }),
      )
      const { j } = w
      await w.publish()
      await j.request()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await since(w)).toEqual(['implement-change', 'design-and-clarify'])
    },
    JOURNEY_MS,
  )

  // Handed over is not published: the changes still lie in the workspace and nowhere else.
  test(
    'handed over and set aside, and the repair of a comment made a new candidate of it: a push before that one is published does not pass in silence',
    async () => {
      const w = await onCodeHost(turns(firstWork, secondWork), {
        'repair-feedback': answering('src/labels.js', BOTH_NAMES),
      })
      const { j } = w
      await w.publish()
      await j.request()
      await j.drive(j.next('publish-mr'))
      await j.clarify()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await w.comment('title', COMMENT)
      await w.tell('review')
      await j.drive(j.next('publish-mr'))
      await branchMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
      expect(await w.commits()).toEqual(['a colleague helps', 'aw: feat: 第一轮'])
      // The comment itself is still open.
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual([
        'aw: fix: 按检视意见改标题',
        'a colleague helps',
        'aw: feat: 第一轮',
      ])
      expect(await w.answers('title')).toHaveLength(1)
      expect(await w.names()).not.toContain('src/second.js')
    },
    JOURNEY_MS,
  )
  test(
    'handed over, reviewed once more and verified again: the work arrives in the merge request',
    async () => {
      const w = await onCodeHost(turns(firstWork, secondWork))
      const { j } = w
      await w.publish()
      await j.request()
      await j.drive(j.next('publish-mr'))
      await j.reviewAgain()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await j.verifyAgain()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await published(w)
    },
    JOURNEY_MS,
  )

  // Its tree is the published one again, but the change that takes the other one back is not in the merge request.
  test(
    'an implementation took the change of a colleague back, and somebody pushed before it was published: the task says that it is gone',
    async () => {
      const w = await onCodeHost(
        turns(firstWork, (call) => {
          call.write('src/labels.js', LABELS)
          return { report: wholeReport('第二轮') }
        }),
      )
      const { j } = w
      await w.publish()
      const others = "export const labels = { booking: 'Booking' }\n"
      await w.colleague(await w.branch(), commit('src/labels.js', others, 'a colleague renames'))
      await w.tell('lifecycle')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await j.request()
      await j.drive(j.next('deliver-result'))
      await branchMoved(w)
      await saysItIsLost(w, 'a colleague renames')
      expect(await w.file('src/labels.js')).toBe(others.trim())
    },
    JOURNEY_MS,
  )

  test(
    'set aside beside a merge request that is ready, and the push comes in with the wait for the merge: the task says that the work is gone',
    async () => {
      const w = await onCodeHost(turns(firstWork, secondWork), pipelineTools(), {
        pipeline: () => 'pass',
      })
      const { j } = w
      await w.publish()
      await w.tell('pipeline')
      await j.drive()
      await j.request()
      await j.drive(j.next('verify-change'))
      await j.clarify()
      await j.drive()
      await w.tell('lifecycle')
      expect(await j.drive(j.next('wait-merge'))).toMatchObject({
        currentWorkItemRef: 'wait-merge',
      })
      await w.colleague(await w.branch(), colleaguesFile)
      expect(await j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['a colleague helps', 'aw: feat: 第一轮'])
    },
    JOURNEY_MS,
  )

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

  describe('the tool removed a file that the person had uploaded, so no candidate can be formed', () => {
    const SPEC = '# 预约规则\n'
    const NO_CANDIDATE = '候选校验未通过：没有形成候选：上传的文件 docs/spec.md 不见了。'
    async function specRemoved() {
      const w = await onCodeHost(
        turns(
          firstWork,
          (call) => {
            call.remove('docs/spec.md')
            return secondWork(call)
          },
          (call) => {
            call.write('docs/spec.md', SPEC)
            return secondWork(call)
          },
        ),
        {},
        { uploads: [{ originalName: 'spec.md', content: SPEC, targetPath: 'docs/spec.md' }] },
      )
      await w.publish()
      await w.j.request()
      expect(await w.j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'verify-change',
        blockReason: NO_CANDIDATE,
      })
      return w
    }
    test(
      'something else was merged into main: the task stops at the same failure, and its repair arrives',
      async () => {
        const w = await specRemoved()
        const { j } = w
        await mainMoved(w)
        await j.resume()
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'verify-change',
          blockReason: NO_CANDIDATE,
        })
        await j.startRepair()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await published(w)
        expect(await w.file('docs/spec.md')).toBe(SPEC.trim())
      },
      JOURNEY_MS,
    )
    test(
      'a colleague pushed: the task says that the work is gone',
      async () => {
        const w = await specRemoved()
        await branchMoved(w)
        expect(await w.j.drive()).toMatchObject({ state: 'blocked', blockReason: NO_CANDIDATE })
        await w.j.resume()
        await saysItIsLost(w)
      },
      JOURNEY_MS,
    )
  })
})
