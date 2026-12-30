// RFC-748: a Case has one pointer to its next step, and news of the merge request took it over. An implementation that was
// done was then neither verified nor published, and a round that had stopped did not start again; the task waited for the
// merge request as if nothing had been asked. These cases catch a step that is forgotten at any point of the work, a step
// that goes on although the rebuilt workspace no longer holds its changes, changes that disappear without a word, a
// comment whose repair was overtaken and that nobody takes up again, and a step that comes back after a person asked for
// something else.
// The rules themselves are in rfc748-interrupted-work.test.ts.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import {
  BOOKING_FILES,
  crash,
  LABELS,
  RIGHT_RULE,
  turns,
  wholeReport,
  type Tool,
  type ToolCall,
} from './helpers/graphEmployeeJourney'
import {
  answering,
  BOTH_NAMES,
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
  branchPutBack,
  checksDown,
  conflictWithMain,
  interrupted,
  mainMoved,
  published,
  remembered,
  saysItIsLost,
  secondWork,
  since,
  whileItWorks,
  wrongWork,
  type News,
  type OnCodeHost,
  type Point,
} from './helpers/graphNewsDuringWork'

const journeyOnCodeHost = mergeRequestJourneys()
const NAMES_CHECK = BOOKING_FILES['checks/names.js']!
const failureOf = (call: ToolCall) => JSON.parse(call.failure.get('failure.json')!.toString())

describeEachProvider('RFC-748 news of the merge request during a piece of work', (harness) => {
  const onCodeHost: OnCodeHost = (implement, care = {}, options) =>
    journeyOnCodeHost(harness.db, implement, care, options)
  const at = (
    point: Point,
    news: News,
    care?: Readonly<Record<string, Tool>>,
    ...more: Tool[]
  ): Promise<MergeRequestJourney> => interrupted(onCodeHost, point, news, care, ...more)

  describe('something else was merged into main', () => {
    test(
      'after the tool of a repair crashed: the repair starts again with its material',
      async () => {
        const w = await onCodeHost(turns(firstWork, wrongWork, () => crash(), secondWork))
        const { j } = w
        await w.publish()
        await j.request()
        await j.drive()
        await j.startRepair()
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'implement-change',
        })
        await mainMoved(w)
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await published(w)
        const [, , started, again] = j.callsOf('implement-change')
        expect([...again!.failure.keys()]).toEqual([...started!.failure.keys()])
        // The merge request is the same; what the crashed round left is a change.
        expect(failureOf(again!)).toMatchObject({ superseded: false, workspaceChanged: true })
      },
      JOURNEY_MS,
    )

    test(
      'after the verification failed: it runs once more, and the repair is offered again',
      async () => {
        const w = await onCodeHost(turns(firstWork, wrongWork, secondWork))
        const { j } = w
        await w.publish()
        await j.request()
        await j.drive()
        const offered = await j.repair()
        expect(offered).toMatchObject({ state: 'available' })
        await mainMoved(w)
        await j.resume()
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'verify-change',
          blockReason: '候选校验未通过：checks@1 步骤 unit 退出码 7。',
        })
        const again = await j.repair()
        expect(again).toMatchObject({ state: 'available', failures: offered!.failures })
        expect(again!.verificationId).not.toBe(offered!.verificationId)
        await j.startRepair()
        expect(await j.drive()).toMatchObject({ state: 'waiting' })
        await published(w)
      },
      JOURNEY_MS,
    )
  })

  describe('a colleague pushed to the merge request', () => {
    test(
      'the work that is gone can be asked for again, and starts on the code of the colleague',
      async () => {
        let atStart: string[] = []
        const w = await at(whileItWorks, branchMoved, {}, (call) => {
          atStart = call.files()
          return secondWork(call)
        })
        const { j } = w
        expect((await j.drive()).state).toBe('blocked')
        await j.request()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(atStart).toContain('src/colleague.js')
        expect(atStart).not.toContain('src/second.js')
        await published(w, 'a colleague helps')
        expect(await w.file('src/colleague.js')).toBe('export const colleague = true')
      },
      JOURNEY_MS,
    )

    test(
      'after the tool of a repair crashed: the repair starts on the new code and hears about it',
      async () => {
        let atStart: { rule: string; files: string[] } | null = null
        const w = await onCodeHost(
          turns(
            firstWork,
            wrongWork,
            () => crash(),
            (call) => {
              atStart = { rule: call.read('src/booking.js'), files: call.files() }
              return secondWork(call)
            },
          ),
        )
        const { j } = w
        await w.publish()
        await j.request()
        await j.drive()
        await j.startRepair()
        await j.drive()
        await branchMoved(w)
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(atStart as unknown).toMatchObject({
          rule: RIGHT_RULE,
          files: expect.arrayContaining(['src/colleague.js']),
        })
        expect(failureOf(j.callsOf('implement-change')[3]!)).toMatchObject({
          superseded: true,
          workspaceChanged: true,
        })
        await published(w, 'a colleague helps')
      },
      JOURNEY_MS,
    )

    // A person had asked for this work, and it can take days until somebody looks at the task again.
    test(
      'after the verification failed: the failure is out of date, and the task says once that the work is gone',
      async () => {
        const w = await onCodeHost(turns(firstWork, wrongWork))
        const { j } = w
        await w.publish()
        await j.request()
        await j.drive()
        await branchMoved(w)
        expect(await j.drive()).toMatchObject({ state: 'blocked' })
        expect(await j.repair()).toMatchObject({ state: 'superseded' })
        await j.resume()
        await saysItIsLost(w)
      },
      JOURNEY_MS,
    )
  })

  test(
    'three pieces of news in a row: the work is published first, then the comment is taken up',
    async () => {
      const w: MergeRequestJourney = await onCodeHost(
        turns(firstWork, async (call) => {
          await mainMoved(w)
          await mainMoved(w)
          await w.comment('title', COMMENT)
          await w.tell('review')
          return await secondWork(call)
        }),
        { 'repair-feedback': answering('src/labels.js', BOTH_NAMES) },
      )
      const { j } = w
      await w.publish()
      await j.request()
      // One more while the first of them is looked at.
      await j.drive((row) => row.activeRoundId !== null && row.currentWorkItemRef === 'observe-mr')
      await mainMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      const all = await since(w)
      const looks = all.indexOf('verify-change') - 1
      expect(looks).toBeGreaterThan(1)
      expect(all.slice(1, 1 + looks)).toEqual(Array(looks).fill('observe-mr'))
      expect(all.slice(1 + looks, looks + 5)).toEqual([
        'verify-change',
        'deliver-result',
        'publish-mr',
        'observe-mr',
      ])
      expect(await w.commits()).toEqual([
        'aw: fix: 按检视意见改标题',
        'aw: feat: 第二轮',
        'aw: feat: 第一轮',
      ])
      expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
      expect(await w.answers('title')).toHaveLength(1)
    },
    JOURNEY_MS,
  )

  test(
    'a conflict with main: the work is published before the workspace is rebuilt for the conflict',
    async () => {
      const w = await at(whileItWorks, conflictWithMain, { 'repair-conflict': bothSides })
      expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await published(w)
      // The conflict is there in the new commit too, and the code host says so again.
      await w.tell('conflict')
      expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      const [merge, ...before] = await w.commits()
      expect(merge).toStartWith('merge ')
      expect(before).toEqual(['aw: feat: 第二轮', 'aw: feat: 第一轮'])
      expect(await w.file('src/second.js')).toBe('export const second = true')
    },
    JOURNEY_MS,
  )

  const waiting = { state: 'waiting', blockReason: null }
  const nothingToVerify: Record<string, (w: MergeRequestJourney) => Promise<string[]>> = {
    'published work was verified once more': async (w) => {
      await w.j.verifyAgain()
      return ['aw: feat: 第一轮']
    },
    'a second implementation changed nothing on the code of a colleague': async (w) => {
      await branchMoved(w)
      expect(await w.j.drive()).toMatchObject(waiting)
      await w.j.request()
      return ['a colleague helps', 'aw: feat: 第一轮']
    },
  }
  for (const [what, ask] of Object.entries(nothingToVerify))
    test(
      `${what}, so there was nothing to verify: the next comment is taken up all the same, and no push takes anything away`,
      async () => {
        const w = await onCodeHost(
          turns(firstWork, () => ({ report: wholeReport('第二轮') })),
          { 'repair-feedback': answering('src/labels.js', BOTH_NAMES) },
        )
        const { j } = w
        await w.publish()
        const before = await ask(w)
        const nothing = {
          state: 'blocked',
          blockReason: '候选校验未通过：没有形成候选：与基线相比没有任何改动。',
        }
        expect(await j.drive()).toMatchObject(nothing)
        await w.comment('title', COMMENT)
        await w.tell('review')
        await j.resume()
        expect(await j.drive()).toMatchObject(waiting)
        expect(await w.commits()).toEqual(['aw: fix: 按检视意见改标题', ...before])
        expect(await w.answers('title')).toHaveLength(1)
        expect(await j.repair()).toBeNull()

        await j.verifyAgain()
        expect(await j.drive()).toMatchObject(nothing)
        await w.colleague(await w.branch(), commit('NOTES.md', 'notes\n', 'a colleague goes on'))
        await w.tell('lifecycle')
        await j.resume()
        expect(await j.drive()).toMatchObject(waiting)
        expect((await w.commits())[0]).toBe('a colleague goes on')
      },
      JOURNEY_MS,
    )

  test(
    'the code host does not answer when the news is looked at: the work goes on once it does',
    async () => {
      const w = await at(between('before the verification', 'verify-change'), mainMoved)
      const { j } = w
      w.outage.now = true
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'observe-mr',
        blockReason: expect.stringContaining('MR 状态获取失败'),
      })
      w.outage.now = false
      // More news in the meantime takes the place of a look, not of the work.
      await mainMoved(w)
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await published(w)
    },
    JOURNEY_MS,
  )

  /** The push arrives, and the task does not hear of it. */
  const UNHEARD: Record<string, (w: MergeRequestJourney, now: boolean) => void> = {
    'the code host did not answer': (w, now) => void (w.outage.now = now),
    'Git reported an error': (w, now) =>
      void (w.j.faults.push = now ? 'the connection was closed' : null),
  }
  async function pushedUnheard(w: MergeRequestJourney, how: string) {
    UNHEARD[how]!(w, true)
    expect(await w.j.drive()).toMatchObject({
      state: 'blocked',
      currentWorkItemRef: 'publish-mr',
    })
    UNHEARD[how]!(w, false)
  }
  for (const how of Object.keys(UNHEARD)) {
    test(
      `the push arrived and ${how}: the news about its own commit does not count as the push of somebody else`,
      async () => {
        const w = await at(between('before the push', 'publish-mr'), async () => undefined)
        const { j } = w
        await pushedUnheard(w, how)
        await w.tell('lifecycle')
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await published(w)
        expect(await j.graph.care.continuationHead(j.designId)).toEqual({
          baselineSha: await w.head(),
          published: true,
        })
      },
      JOURNEY_MS,
    )

    // Its own push, seen as somebody else's, ended the round before the comment got its answer.
    for (const news of ['no news', 'news of its own commit'] as const)
      test(
        `the repair of a comment was pushed and ${how}: the comment gets its answer, with ${news}`,
        async () => {
          const w = await onCodeHost(turns(firstWork), {
            'repair-feedback': answering('src/labels.js', BOTH_NAMES),
          })
          const { j } = w
          await w.publish()
          await w.comment('title', COMMENT)
          await w.tell('review')
          await j.drive(j.next('publish-mr'))
          await pushedUnheard(w, how)
          const commits = ['aw: fix: 按检视意见改标题', 'aw: feat: 第一轮']
          expect(await w.commits()).toEqual(commits)
          if (news !== 'no news') await w.tell('lifecycle')
          await j.resume()
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.answers('title')).toHaveLength(1)
          expect(await w.commits()).toEqual(commits)
          // The next push really is somebody else's, and nothing is missing then.
          await branchMoved(w)
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.answers('title')).toHaveLength(1)
        },
        JOURNEY_MS,
      )
  }

  // What the first round did went with the old workspace. Without a second one the reviewer hears “we have it” and no more.
  const REPAIRED = 'aw: fix: 按检视意见改标题'
  const repair = answering('src/labels.js', BOTH_NAMES)
  /** The same tool on code that has the repair already: there is nothing to commit. */
  const repairInPlace: Tool = async (call) => {
    const { report } = (await repair(call)) as { report: Record<string, unknown> }
    const { commitMessage: _commitMessage, ...answer } = report
    return { report: answer }
  }
  /** The comment is there, and `first` is what the tool does with it before anybody pushes. */
  async function commented(first: Tool = repair, later: Tool = repair) {
    const starts: string[][] = []
    const starting =
      (work: Tool): Tool =>
      (call) => {
        starts.push(call.files())
        return work(call)
      }
    const w = await onCodeHost(turns(firstWork, secondWork), {
      'repair-feedback': turns(starting(first), starting(later), starting(later)),
    })
    await w.publish()
    const own = await w.head()
    await w.comment('title', COMMENT)
    await w.tell('review')
    return { w, j: w.j, own, starts }
  }
  async function answeredOnce(w: MergeRequestJourney, ...commits: string[]) {
    expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
    expect(await w.commits()).toEqual([REPAIRED, ...commits, 'aw: feat: 第一轮'])
    expect(await w.answers('title', 'received')).toHaveLength(1)
    expect(await w.answers('title')).toHaveLength(1)
    expect(await w.j.repair()).toBeNull()
  }

  describe('the repair of a comment was pushed, and only the news about it says so', () => {
    // The look finds its own commit, and nobody goes back to the publication. The reviewer read “we have it” for good.
    for (const { ask, asked } of [
      { ask: 'request', asked: 'an implementation' },
      { ask: 'clarify', asked: 'a clarification' },
      { ask: 'reviewAgain', asked: 'a review' },
    ] as const)
      test(
        `${asked} takes the place of its publication: the comment gets one answer, and is not repaired again`,
        async () => {
          const { w, j, starts } = await commented()
          await j.drive(j.next('publish-mr'))
          await pushedUnheard(w, 'the code host did not answer')
          const repaired = await w.head()
          await w.tell('lifecycle')
          await j[ask]()
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          // With the next publication, or else with the next news.
          await mainMoved(w)
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.commits()).toEqual([
            ...(ask === 'request' ? ['aw: feat: 第二轮'] : []),
            REPAIRED,
            'aw: feat: 第一轮',
          ])
          expect(await w.answers('title', 'received')).toHaveLength(1)
          expect(await w.answers('title')).toEqual([expect.stringContaining(repaired.slice(0, 12))])
          expect(starts).toHaveLength(1)
        },
        JOURNEY_MS,
      )
    test(
      'a clarification was asked for before the news came: the tool finds its repair in place, and the comment gets one answer',
      async () => {
        const { w, j, starts } = await commented(repair, repairInPlace)
        await j.drive(j.next('publish-mr'))
        await pushedUnheard(w, 'the code host did not answer')
        await j.clarify()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await w.tell('lifecycle')
        await answeredOnce(w)
        expect(starts).toHaveLength(2)
      },
      JOURNEY_MS,
    )
    test(
      'the version before had left it without an answer: it is taken up again, and the publication of something else does not count as its answer',
      async () => {
        const { w, j, starts } = await commented(repair, repairInPlace)
        await j.drive(j.next('publish-mr'))
        await pushedUnheard(w, 'the code host did not answer')
        await w.tell('lifecycle')
        await j.clarify()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        const { employeeContextRecords } = tablesOf(harness.db)
        const ledger = (await j.contextState<Record<string, unknown>>(
          'development.review-resolution',
        ))!
        expect(ledger).toMatchObject({ status: 'prepared', publishedHeadSha: await w.head() })
        await harness.db
          .update(employeeContextRecords)
          .set({ stateJson: JSON.stringify({ ...ledger, publishedHeadSha: null }) })
          .where(
            and(
              eq(employeeContextRecords.caseId, j.caseId),
              eq(employeeContextRecords.typeId, 'development.review-resolution'),
            ),
          )
        await j.request()
        await j.drive(j.next('publish-mr'))
        await pushedUnheard(w, 'the code host did not answer')
        await w.tell('lifecycle')
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(starts).toHaveLength(2)
        expect(await w.answers('title', 'received')).toHaveLength(1)
        expect(await w.answers('title')).toHaveLength(1)
      },
      JOURNEY_MS,
    )
  })

  describe('a colleague pushed while a comment was being repaired', () => {
    for (const { step, rounds } of [
      { step: 'repair-feedback', rounds: 1 },
      { step: 'prepare-change', rounds: 2 },
      { step: 'publish-mr', rounds: 2 },
    ])
      test(
        `with ${step} due: it is repaired on the new code and answered once`,
        async () => {
          const { w, j, starts } = await commented()
          await j.drive(j.next(step))
          await branchMoved(w)
          await answeredOnce(w, 'a colleague helps')
          expect(starts).toHaveLength(rounds)
          expect(starts.at(-1)).toContain('src/colleague.js')
        },
        JOURNEY_MS,
      )
    test(
      'and its tool had crashed: it is repaired on the new code and answered once',
      async () => {
        const { w, j, starts } = await commented((call) => {
          call.write('src/half.js', 'half of a file\n')
          return crash()
        })
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'repair-feedback',
        })
        await branchMoved(w)
        await j.resume()
        await answeredOnce(w, 'a colleague helps')
        expect(starts.at(-1)).toContain('src/colleague.js')
        expect(await w.names()).not.toContain('src/half.js')
      },
      JOURNEY_MS,
    )
    test(
      'and took the push back again: it is repaired once more, not published from a workspace that no longer holds it',
      async () => {
        const { w, j, own } = await commented()
        await j.drive(j.next('publish-mr'))
        await branchMoved(w)
        await j.drive(j.next('repair-feedback'))
        await branchPutBack(own)(w)
        await answeredOnce(w)
      },
      JOURNEY_MS,
    )
    test(
      'and the reviewer had added a word: it is repaired as it reads now and answered once',
      async () => {
        const { w, j, starts } = await commented()
        await j.drive(j.next('repair-feedback'))
        await w.comment('title', '英文名称也要。')
        await branchMoved(w)
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await w.commits()).toEqual([REPAIRED, 'a colleague helps', 'aw: feat: 第一轮'])
        expect(await w.answers('title')).toHaveLength(1)
        expect(starts).toHaveLength(1)
      },
      JOURNEY_MS,
    )
    test(
      'and only the answer was missing: it gets that, and no second repair',
      async () => {
        const { w, j, starts } = await commented()
        await j.drive(j.next('reply-feedback'))
        await branchMoved(w)
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await w.commits()).toEqual(['a colleague helps', REPAIRED, 'aw: feat: 第一轮'])
        expect(await w.answers('title')).toHaveLength(1)
        expect(starts).toHaveLength(1)
      },
      JOURNEY_MS,
    )
    test(
      'and an earlier one had its answer: only the later one is repaired on the new code',
      async () => {
        const { w, j } = await commented(
          repair,
          answering('src/size.js', 'export const size = 16\n'),
        )
        await answeredOnce(w)
        await w.comment('size', '字号太小。')
        await w.tell('review')
        await j.drive(j.next('repair-feedback'))
        await branchMoved(w)
        await answeredOnce(w, 'a colleague helps', REPAIRED)
        expect(await w.answers('size')).toHaveLength(1)
      },
      JOURNEY_MS,
    )
  })

  describe('something else was merged into main while a comment was being repaired', () => {
    test(
      'with prepare-change due: the repair lies in the workspace and arrives, without a second one',
      async () => {
        const { w, j, starts } = await commented()
        await j.drive(j.next('prepare-change'))
        await mainMoved(w)
        await answeredOnce(w)
        expect(starts).toHaveLength(1)
      },
      JOURNEY_MS,
    )
    for (const step of ['acknowledge-feedback', 'repair-feedback'])
      test(
        `with ${step} due: it is repaired and answered once`,
        async () => {
          const { w, j } = await commented()
          await j.drive(j.next(step))
          await mainMoved(w)
          await answeredOnce(w)
        },
        JOURNEY_MS,
      )
    test(
      'and a clarification took the place of the push: the answer comes with the repair, not before it',
      async () => {
        const { w, j, starts } = await commented()
        await j.drive(j.next('publish-mr'))
        await mainMoved(w)
        await j.clarify()
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect(await w.answers('title')).toEqual([])
        await mainMoved(w)
        await answeredOnce(w)
        expect(starts).toHaveLength(1)
      },
      JOURNEY_MS,
    )
    test(
      'and its tool had crashed: it is repaired and answered once',
      async () => {
        const { w, j } = await commented(() => crash())
        expect((await j.drive()).state).toBe('blocked')
        await mainMoved(w)
        await j.resume()
        await answeredOnce(w)
      },
      JOURNEY_MS,
    )
  })

  test(
    'another comment while one was being repaired: both are repaired and answered once',
    async () => {
      const { w, j } = await commented()
      await j.drive(j.next('repair-feedback'))
      await w.comment('size', '字号太小。')
      await w.tell('review')
      await answeredOnce(w)
      expect(await w.answers('size')).toHaveLength(1)
    },
    JOURNEY_MS,
  )

  test(
    'the pipeline failed while a comment was being repaired: the comment is repaired, then the pipeline',
    async () => {
      const pipeline = { says: 'fail' as 'pass' | 'fail' }
      const w = await onCodeHost(
        turns(firstWork),
        {
          ...pipelineTools((call) => {
            pipeline.says = 'pass'
            call.write('src/header.js', '// header\n')
            return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
          }),
          'repair-feedback': repair,
        },
        { pipeline: () => pipeline.says },
      )
      await w.publish()
      await w.comment('title', COMMENT)
      await w.tell('review')
      await w.j.drive(w.j.next('repair-feedback'))
      await w.tell('pipeline')
      expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['aw: fix: 按流水线加文件头', REPAIRED, 'aw: feat: 第一轮'])
      expect(await w.answers('title')).toHaveLength(1)
    },
    JOURNEY_MS,
  )

  test(
    'the repair of a pipeline waited when a colleague pushed, and the push was taken back: the pipeline is asked again',
    async () => {
      let says: 'pass' | 'fail' = 'fail'
      const HEADER = '// labels of the page\n'
      const repair: Tool = (call) => {
        call.write('src/labels.js', `${HEADER}${LABELS}`)
        return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
      }
      const w = await onCodeHost(
        turns(firstWork),
        pipelineTools(repair, (call) => {
          says = 'pass'
          return repair(call)
        }),
        { pipeline: () => says },
      )
      const { j } = w
      await w.publish()
      const own = await w.head()
      await w.tell('pipeline')
      await j.drive(j.next('prepare-change'))
      // The last one says nothing new, and the pipeline has not been asked again yet.
      for (const news of [branchMoved, branchPutBack(own), () => w.tell('lifecycle')]) {
        await news(w)
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      }
      await w.tell('pipeline')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['aw: fix: 按流水线加文件头', 'aw: feat: 第一轮'])
    },
    JOURNEY_MS,
  )

  test(
    'the push arrived and its answer did not, and a clarification took its place: the push of a colleague takes nothing away later',
    async () => {
      const w = await onCodeHost(turns(firstWork, secondWork), {
        'repair-feedback': answering('src/labels.js', BOTH_NAMES),
      })
      const { j } = w
      await w.publish()
      await j.request()
      await j.drive(j.next('publish-mr'))
      w.outage.now = true
      expect(await j.drive()).toMatchObject({ state: 'blocked', currentWorkItemRef: 'publish-mr' })
      w.outage.now = false
      await j.clarify()
      await w.tell('lifecycle')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      const candidate = await j.contextState<{ status: string }>('development.change-candidate')
      expect(candidate!.status).not.toBe('obsolete')
      // The repair of a comment waits to be published, and it has a candidate of its own.
      await w.comment('title', COMMENT)
      await w.tell('review')
      await j.drive(j.next('publish-mr'))
      await branchMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual([
        'aw: fix: 按检视意见改标题',
        'a colleague helps',
        'aw: feat: 第二轮',
        'aw: feat: 第一轮',
      ])
    },
    JOURNEY_MS,
  )

  test(
    'the push arrived and its answer did not, and then the checks fail: the repair starts on the pushed commit',
    async () => {
      const files: string[][] = []
      const w: MergeRequestJourney = await onCodeHost(
        turns(
          firstWork,
          (call) => {
            // Something outside of the code decides about this check.
            const broken = JSON.stringify(join(w.root, 'broken'))
            call.write(
              'checks/names.js',
              `if (await Bun.file(${broken}).exists()) process.exit(3)\n${NAMES_CHECK}`,
            )
            return secondWork(call)
          },
          (call) => {
            files.push(call.files())
            call.write('checks/names.js', NAMES_CHECK)
            return { report: wholeReport('修复') }
          },
        ),
      )
      const { j } = w
      await w.publish()
      await j.request()
      await j.drive(j.next('publish-mr'))
      w.outage.now = true
      expect(await j.drive()).toMatchObject({ state: 'blocked', currentWorkItemRef: 'publish-mr' })
      w.outage.now = false
      writeFileSync(join(w.root, 'broken'), '')
      await w.tell('lifecycle')
      await j.resume()
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'publish-mr',
        blockReason: '候选校验未通过：checks@1 步骤 names 退出码 3。',
      })
      expect(await j.repair()).toMatchObject({ state: 'available', published: true })
      await j.startRepair()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(files).toEqual([expect.arrayContaining(['src/second.js'])])
      expect(await w.commits()).toEqual(['aw: feat: 修复', 'aw: feat: 第二轮', 'aw: feat: 第一轮'])
    },
    JOURNEY_MS,
  )

  for (const decision of ['pending', 'approved'] as const)
    test(
      `news of an approval outside of the code host, ${decision}: the work goes on`,
      async () => {
        let answer: 'pending' | 'approved' = 'pending'
        const w = await onCodeHost(
          turns(firstWork, secondWork),
          {
            ...pipelineTools(),
            'prepare-approval': () => ({ report: { outcome: 'completed', draft: '请审批。' } }),
          },
          { pipeline: () => 'pass', approval: () => answer },
        )
        const { j } = w
        await w.publish()
        await w.tell('pipeline')
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await j.request()
        await j.drive(j.next('verify-change'))
        answer = decision
        await w.tell('approval')
        expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        expect((await since(w)).slice(0, decision === 'approved' ? 4 : 3)).toEqual([
          'implement-change',
          'observe-approval',
          // An approval that was given is followed by a look at the merge request, which passes the step on.
          ...(decision === 'approved' ? ['observe-mr'] : []),
          'verify-change',
        ])
        await published(w)
      },
      JOURNEY_MS,
    )

  for (const { point, state } of [
    { point: whileItWorks, state: 'merged' },
    { point: checksDown, state: 'closed' },
  ] as const)
    test(
      `the merge request was ${state} ${point.when}: the task is over, and nothing is pushed any more`,
      async () => {
        const w = await at(point, async (it) => {
          await it.end(state)
          await it.tell('lifecycle')
        })
        expect(await w.j.drive()).toMatchObject({ state: 'terminal' })
        expect(await w.commits()).toEqual(['aw: feat: 第一轮'])
        expect((await since(w)).at(-1)).toBe('observe-mr')
      },
      JOURNEY_MS,
    )

  test(
    'what a person asked for replaces the step that had stopped: later news does not bring it back',
    async () => {
      const w = await onCodeHost(turns(firstWork, () => crash()))
      const { j } = w
      await w.publish()
      await j.request()
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'implement-change',
      })
      await j.clarify()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await mainMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await since(w)).toEqual([
        'implement-change',
        'design-and-clarify',
        'observe-mr',
        'evaluate-ready',
      ])
      expect((await remembered(w)).filter(([, step]) => step !== undefined)).toEqual([])
    },
    JOURNEY_MS,
  )

  test(
    'a look that the version before had planned says nothing about a step: the task waits as it did, and stays usable',
    async () => {
      const w = await at(
        between('before the verification', 'verify-change'),
        mainMoved,
        {},
        () => ({ report: wholeReport('第二轮') }),
      )
      const { j } = w
      const row = await j.drive(
        (now) => now.activeRoundId !== null && now.currentWorkItemRef === 'observe-mr',
      )
      const { employeeReactionRounds } = tablesOf(harness.db)
      const { interruptedWorkItemRef, ...plan } = JSON.parse(
        (await j.roundRows()).at(-1)!.planJson,
      ) as Record<string, unknown>
      expect(interruptedWorkItemRef).toBe('verify-change')
      await harness.db
        .update(employeeReactionRounds)
        .set({ planJson: JSON.stringify(plan) })
        .where(eq(employeeReactionRounds.id, row.activeRoundId!))
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await since(w)).toEqual(['implement-change', 'observe-mr', 'evaluate-ready'])
      // The work is still there: the next request goes on from it.
      await j.request()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      await published(w)
    },
    JOURNEY_MS,
  )

  test(
    'the finished repair of a pipeline is published although something else was merged into main',
    async () => {
      let says: 'pass' | 'fail' = 'fail'
      const HEADER = '// labels of the page\n'
      const w = await onCodeHost(
        turns(firstWork),
        pipelineTools((call) => {
          call.write('src/labels.js', `${HEADER}${LABELS}`)
          says = 'pass'
          return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
        }),
        { pipeline: () => says },
      )
      const { j } = w
      await w.publish()
      await w.tell('pipeline')
      await j.drive(j.next('prepare-change'))
      await mainMoved(w)
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.commits()).toEqual(['aw: fix: 按流水线加文件头', 'aw: feat: 第一轮'])
      expect(await w.file('src/labels.js')).toBe(`${HEADER}${LABELS}`.trim())
    },
    JOURNEY_MS,
  )
})
