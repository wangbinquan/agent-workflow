// RFC-748 once there is a merge request: whatever the platform changes in it passes the same verification, so a review
// repair can fail like an implementation. These cases catch a repair that throws the reviewer's change away, that opens a
// second merge request or rewrites the first, that undoes a commit somebody else pushed, a button for the repair of a
// merge conflict, a task that repeats an outdated candidate because its person was quicker than the platform's next look at
// the merge request, and a failure without a candidate from which nothing goes on. They also catch two rounds of the care
// that could never start, however often somebody let the task go on: the repair of a conflict that was the first thing to
// happen to the merge request ("frozen platform artifact is missing or linked"), and any round after one that crashed and
// left a link ("workspace checkpoint contains symlink"). They catch the repair of a comment that is held to the report of an
// implementation whose changes it does not have, and half of a repair that is published because somebody had the candidate
// verified while its tool had stopped.
// The code host is the stateful GitLab of the system mocks with real bare repositories; the rest is the journey's.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GraphVerificationFailure } from '@agent-workflow/shared'
import { describeEachProvider } from './helpers/eachProvider'
import {
  BOOKING_FILES,
  crash,
  designAsItIs,
  git,
  LABELS,
  RIGHT_RULE,
  turns,
  wholeReport,
  WRONG_RULE,
  type Tool,
  type ToolCall,
} from './helpers/graphEmployeeJourney'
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
  RENAMED,
  repairNames,
  REPLY,
  type MergeRequestJourney,
  type MergeRequestOptions,
} from './helpers/graphMergeRequestJourney'
import { bothSides, conflictWithMain, LOST } from './helpers/graphNewsDuringWork'

const journeyOnCodeHost = mergeRequestJourneys()

const NAMES_FAILED: GraphVerificationFailure = {
  key: 'step-failed:checks@1:names',
  kind: 'step-failed',
  summary: 'checks@1 步骤 names 退出码 1',
  profile: 'checks@1',
  step: 'names',
  exitCode: 1,
}
const NOTHING_CHANGED = {
  kind: 'candidate-invalid',
  summary: '没有形成候选：与基线相比没有任何改动',
}
const json = (call: ToolCall, path: string) => JSON.parse(call.failure.get(path)!.toString())
const directions = (call: ToolCall, start: string, careNote: string) => {
  const folder = `${call.input.materials.materialDirectory}/verification`
  return [
    `这是一次修复：上一次整次验证没有通过。先读 \`${folder}/failure.json\`，再看其中列出的文件，找出原因。日志里的绝对路径来自校验用的副本，对应当前工作区里的同名相对路径。${start}不要放宽需求，不要删除或跳过测试。`,
    `平台只采用本轮的报告：追溯和测试引用要写全部改动，不能只写这次修复。以前各轮的报告在 \`${folder}/earlier/\`，仍然正确的部分照抄；每一份缺了什么，\`failure.json\` 里写着。完成后平台会重新执行整次验证。提交说明写这次修复改了什么；合并请求的标题与说明已经发布，不会再改。${careNote}`,
  ].join('\n')
}

describeEachProvider('RFC-748 a repair of a merge request', (harness) => {
  const onCodeHost = (
    implement: Tool,
    care: Readonly<Record<string, Tool>>,
    options: MergeRequestOptions = {},
  ) => journeyOnCodeHost(harness.db, implement, care, options)

  /** The published work got a comment, and the repair for it fails the check of the names. */
  async function failedReviewRepair(implement: Tool, ...later: Tool[]) {
    const w = await onCodeHost(implement, {
      'repair-feedback': turns(answering('src/labels.js', RENAMED), ...later),
    })
    await w.publish()
    await w.comment('title', COMMENT)
    await w.tell('review')
    expect(await w.j.drive()).toMatchObject({
      state: 'blocked',
      currentWorkItemRef: 'prepare-change',
      blockReason: '候选校验未通过：checks@1 步骤 names 退出码 1。',
    })
    return w
  }

  test(
    'a review repair that fails goes to the implementing tool with the comment, and becomes the next commit',
    async () => {
      let atStart: string | null = null
      const w = await failedReviewRepair(
        turns(
          firstWork,
          repairNames((call) => {
            atStart = call.read('src/labels.js')
          }),
        ),
      )
      const { j } = w
      const opened = await w.mergeRequest()
      const [failed] = await j.verifications()
      expect(failed!.id).toStartWith('verification:mr:')
      expect(await j.repair()).toEqual({
        state: 'available',
        verificationId: failed!.id,
        basisId: j.approved.basisId,
        reviewReceiptId: j.approved.reviewReceiptId,
        failures: [NAMES_FAILED],
        forPeople: [],
        notRun: [],
        omitted: [],
        repairs: { rounds: 0, lastChangedNothing: false },
        unfinishedRound: false,
        published: true,
        limits: false,
      })

      await j.startRepair()
      expect(await j.drive()).toMatchObject({ state: 'waiting' })
      const repair = j.callsOf('implement-change')[1]!
      expect(atStart as string | null).toBe(RENAMED)
      expect(repair.instructions).toBe(
        directions(
          repair,
          '在现有改动上继续，不要从头重写；',
          '工作区里还没有提交的改动是为 `care.json` 里的意见做的，保留它们。',
        ),
      )
      expect(json(repair, 'failure.json')).toMatchObject({
        verificationId: failed!.id,
        superseded: false,
        workspaceChanged: false,
        failures: [{ ...NAMES_FAILED, evidenceFiles: expect.any(Array) }],
        // Since the last commit of the merge request.
        changedPaths: { added: [], modified: ['src/labels.js'], deleted: [] },
        report: 'earlier/1.json',
      })
      expect(json(repair, 'earlier/1.json')).toEqual(wholeReport('第一轮').result)
      expect(json(repair, 'care.json')).toEqual({
        reviewComments: [
          {
            threadRef: expect.any(String),
            path: null,
            summary: expect.stringContaining(COMMENT),
            body: COMMENT,
            messages: [{ authorClass: 'human', path: null, body: COMMENT }],
          },
        ],
        replies: [{ threadRef: expect.any(String), disposition: 'addressed', reply: REPLY }],
        pipeline: null,
      })

      expect(await j.repair()).toBeNull()
      const now = await w.mergeRequest()
      expect({ number: now.number, title: now.title, description: now.description }).toEqual({
        number: opened.number,
        title: opened.title,
        description: opened.description,
      })
      expect(opened.title).toBe('第一轮 的标题')
      expect(await w.commits()).toEqual(['aw: fix: 标题与名称都保留', 'aw: feat: 第一轮'])
      expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
      // The reviewer hears which commit took the comment up.
      const answers = await w.answers('title')
      expect(answers).toHaveLength(1)
      expect(answers[0]).toContain(REPLY)
      expect(answers[0]).toContain(now.headSha.slice(0, 12))
    },
    JOURNEY_MS,
  )

  test(
    'work that gave no candidate is repaired and reaches the merge request with the texts of the repair',
    async () => {
      const w = await onCodeHost(
        turns(
          (call) => {
            // The repository ignores this folder, so nothing is left to publish.
            call.write('generated/booking.js', RIGHT_RULE)
            return { report: wholeReport('第一轮') }
          },
          (call) => {
            firstWork(call)
            return { report: wholeReport('第二轮') }
          },
        ),
        {},
      )
      const { j } = w
      await j.request()
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        blockReason: `候选校验未通过：${NOTHING_CHANGED.summary}。`,
      })
      expect(await w.mergeRequests()).toEqual([])
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: [NOTHING_CHANGED],
        notRun: [],
        published: false,
      })
      await j.startRepair()
      expect(await j.drive()).toMatchObject({ state: 'waiting' })
      const repair = j.callsOf('implement-change')[1]!
      expect([...repair.failure.keys()]).toEqual(['earlier/1.json', 'failure.json'])
      expect(json(repair, 'failure.json')).toMatchObject({
        candidateTreeOid: null,
        failures: [NOTHING_CHANGED],
        changedPaths: null,
        files: [],
      })
      const opened = await w.mergeRequest()
      expect(opened.title).toBe('第二轮 的标题')
      expect(opened.description).toStartWith('第二轮 的说明')
      expect(await w.commits()).toEqual(['aw: feat: 第二轮'])
      expect(await w.names()).toEqual([
        '.gitignore',
        'checks/names.js',
        'checks/unit.js',
        'src/booking.js',
        'src/labels.js',
      ])
    },
    JOURNEY_MS,
  )

  test(
    'a review repair that leaves nothing to publish can be repaired too',
    async () => {
      const w = await onCodeHost(turns(firstWork, repairNames()), {
        'repair-feedback': turns(answering('generated/labels.js', RENAMED)),
      })
      const { j } = w
      await w.publish()
      await w.comment('title', COMMENT)
      await w.tell('review')
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        blockReason: `候选校验未通过：${NOTHING_CHANGED.summary}。`,
      })
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: [NOTHING_CHANGED],
        published: true,
      })
      // Trying again asks the workspace again; nothing has changed, and the button stays.
      await j.resume()
      expect((await j.drive()).state).toBe('blocked')
      await j.startRepair()
      expect(await j.drive()).toMatchObject({ state: 'waiting' })
      expect(json(j.callsOf('implement-change')[1]!, 'care.json')).toMatchObject({
        reviewComments: [{ body: COMMENT }],
      })
      expect(await w.commits()).toEqual(['aw: fix: 标题与名称都保留', 'aw: feat: 第一轮'])
    },
    JOURNEY_MS,
  )

  const HEADER = '// labels of the page\n'
  const FIRST_LOG = 'src/labels.js has a header: false\n'
  /** What a round of the pipeline can read of the check that failed. */
  const logOf = (call: ToolCall) => {
    const [file] = call
      .platformFiles()
      .filter((path) => path.startsWith('pipeline/') && path.endsWith('/lint.log'))
    return file ? readFileSync(join(call.workspacePath, '.agent-workflow', file), 'utf8') : null
  }

  test(
    'a pipeline repair that fails goes to the implementing tool with what the pipeline said, and becomes the next commit',
    async () => {
      const atStart: string[] = []
      const w = await onCodeHost(
        turns(firstWork, (call) => {
          atStart.push(call.read('src/labels.js'))
          call.write('src/labels.js', `${HEADER}${BOTH_NAMES}`)
          return { report: wholeReport('修复') }
        }),
        pipelineTools((call) => {
          // The pipeline wants a header, and the name that the design asks for goes with the change.
          call.write('src/labels.js', `${HEADER}${RENAMED}`)
          return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
        }),
        { pipeline: () => 'fail' },
      )
      const { j } = w
      await w.publish()
      const opened = await w.mergeRequest()
      await w.tell('pipeline')
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'prepare-change',
        blockReason: '候选校验未通过：checks@1 步骤 names 退出码 1。',
      })
      expect(await j.repair()).toMatchObject({
        state: 'available',
        failures: [NAMES_FAILED],
        published: true,
      })
      await j.startRepair()
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      const repair = j.callsOf('implement-change')[1]!
      expect(atStart).toEqual([`${HEADER}${RENAMED}`])
      expect(json(repair, 'care.json')).toEqual({
        reviewComments: [],
        replies: [],
        pipeline: {
          failedChecks: [{ name: 'lint', summary: expect.stringContaining('run-1') }],
          problems: [{ type: 'any', summary: expect.any(String) }],
        },
      })
      expect(await j.repair()).toBeNull()
      expect((await w.mergeRequest()).number).toBe(opened.number)
      expect(await w.commits()).toEqual(['aw: feat: 修复', 'aw: feat: 第一轮'])
      expect(await w.file('src/labels.js')).toBe(`${HEADER}${BOTH_NAMES}`.trim())
    },
    JOURNEY_MS,
  )

  test(
    'what a pipeline said after a round of the design had crashed is there for the round that repairs it',
    async () => {
      const logs: (string | null)[] = []
      const w = await onCodeHost(
        turns(firstWork),
        {
          ...pipelineTools((call) => {
            logs.push(logOf(call))
            call.write('src/labels.js', `${HEADER}${LABELS}`)
            return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
          }),
          // The clarification of the design ends well only the first time.
          'design-and-clarify': turns(designAsItIs, () => crash()),
        },
        { pipeline: () => 'fail' },
      )
      const { j } = w
      await w.publish()
      await j.clarify()
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'design-and-clarify',
      })
      await w.tell('lifecycle')
      await j.resume()
      await j.drive()
      await w.tell('pipeline')
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(logs).toEqual([FIRST_LOG])
      expect(await w.commits()).toEqual(['aw: fix: 按流水线加文件头', 'aw: feat: 第一轮'])
    },
    JOURNEY_MS,
  )

  for (const [ending, detail] of [
    ['crashed', 'the tool crashed'],
    ['ran out of time', 'the task ran out of time'],
  ] as const)
    test(
      `a review repair that ${ending} and left a link is done again in the workspace it started in`,
      async () => {
        const starts: { labels: string; files: string[] }[] = []
        const starting =
          (work: Tool): Tool =>
          (call) => {
            starts.push({ labels: call.read('src/labels.js'), files: call.files() })
            return work(call)
          }
        const w = await onCodeHost(turns(firstWork), {
          'repair-feedback': turns(
            starting((call) => {
              call.write('src/labels.js', 'half of a change')
              call.write('src/half.js', 'half of a file')
              call.link('node_modules/.bin/tool', '../tool/run.js')
              return { ended: 'execution-failed', detail }
            }),
            starting(answering('src/labels.js', BOTH_NAMES)),
          ),
        })
        const { j } = w
        await w.publish()
        await w.comment('title', COMMENT)
        await w.tell('review')
        expect(await j.drive()).toMatchObject({
          state: 'blocked',
          currentWorkItemRef: 'repair-feedback',
          blockReason: `execution-failed: ${detail}`,
        })
        await j.resume()
        expect(await j.drive()).toMatchObject({ state: 'waiting' })
        expect(starts).toEqual(
          Array(2).fill({
            labels: LABELS,
            files: [
              '.gitignore',
              'checks/names.js',
              'checks/unit.js',
              'src/booking.js',
              'src/labels.js',
            ],
          }),
        )
        expect(await w.commits()).toEqual(['aw: fix: 按检视意见改标题', 'aw: feat: 第一轮'])
        expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
        expect(await w.answers('title')).toHaveLength(1)
      },
      JOURNEY_MS,
    )

  test(
    'a review repair that crashed without a link goes on with what it had done',
    async () => {
      let atStart: string | null = null
      const w = await onCodeHost(turns(firstWork), {
        'repair-feedback': turns(
          (call) => {
            call.write('src/labels.js', BOTH_NAMES)
            return { ended: 'execution-failed', detail: 'the tool crashed' }
          },
          (call) => {
            atStart = call.read('src/labels.js')
            return answering('src/title.js', "export const title = '预约服务'\n")(call)
          },
        ),
      })
      const { j } = w
      await w.publish()
      await w.comment('title', COMMENT)
      await w.tell('review')
      expect((await j.drive()).state).toBe('blocked')
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting' })
      expect(atStart as string | null).toBe(BOTH_NAMES)
      expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
      expect(await w.file('src/title.js')).toBe("export const title = '预约服务'")
    },
    JOURNEY_MS,
  )

  test(
    'after somebody else pushed, no repair starts from a failure of the code before',
    async () => {
      const w = await failedReviewRepair(turns(firstWork), () => crash())
      const { j } = w
      const { id } = (await j.verifications())[0]!
      const refused = (code: string) =>
        expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({ code })
      await w.colleague(await w.branch(), colleaguesFile)
      await w.tell('lifecycle')
      // An event of the merge request does not wake a stopped task, so the page sends the person there.
      expect((await j.drive()).state).toBe('blocked')
      expect(await j.repair()).toMatchObject({ state: 'superseded', verificationId: id })
      await refused('graph-repair-verification-outdated')

      // The comment is still open, so it is repaired once more on the code that is there now. That round crashes: the last
      // verification is still the one before the push.
      await j.resume()
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'repair-feedback',
        blockReason: 'execution-failed: the tool crashed',
      })
      expect(await j.repair()).toMatchObject({ state: 'superseded', verificationId: id })
      await refused('graph-repair-verification-outdated')
      expect(await w.commits()).toEqual(['a colleague helps', 'aw: feat: 第一轮'])
      expect(j.callsOf('implement-change')).toHaveLength(1)
    },
    JOURNEY_MS,
  )

  test(
    'a commit pushed after the repair was accepted stays, and the tool hears that the failure may be out of date',
    async () => {
      let atStart: { labels: string; files: string[] } | null = null
      const w = await failedReviewRepair(
        turns(
          firstWork,
          repairNames((call) => {
            atStart = { labels: call.read('src/labels.js'), files: call.files() }
          }),
        ),
        (call) => {
          // The code has it by now, so the comment only gets its answer.
          expect(call.read('src/labels.js')).toBe(BOTH_NAMES)
          const { report } = answering('src/labels.js', BOTH_NAMES)(call) as {
            report: Record<string, unknown>
          }
          const { commitMessage: _commitMessage, ...answer } = report
          return { report: answer }
        },
      )
      const { j } = w
      const opened = await w.mergeRequest()
      await j.startRepair()
      await w.colleague(await w.branch(), colleaguesFile)
      await w.tell('lifecycle')
      // Both are waiting when the task takes its next step.
      while (await j.runtime.worker.pumpOneDelivery());
      expect(await j.repair()).toMatchObject({ state: 'requested' })
      expect(await j.drive()).toMatchObject({ state: 'waiting' })

      const repair = j.callsOf('implement-change')[1]!
      // The code as it was pushed: the change made for the reviewer went when the workspace was rebuilt.
      expect(atStart as unknown).toEqual({
        labels: LABELS,
        files: [
          '.gitignore',
          'checks/names.js',
          'checks/unit.js',
          'src/booking.js',
          'src/colleague.js',
          'src/labels.js',
        ],
      })
      expect(json(repair, 'failure.json')).toMatchObject({
        superseded: true,
        workspaceChanged: true,
        failures: [NAMES_FAILED],
      })
      expect(repair.failure.has('care.json')).toBe(false)
      expect(repair.instructions).toBe(
        directions(
          repair,
          '这次失败之后工作区变了：合并请求有了新的提交，或又做完了一轮。先看这些失败在现在的代码上还成不成立，不成立的不用改。',
          '',
        ),
      )
      expect((await w.mergeRequest()).number).toBe(opened.number)
      expect(await w.commits()).toEqual([
        'aw: fix: 标题与名称都保留',
        'a colleague helps',
        'aw: feat: 第一轮',
      ])
      expect(await w.file('src/colleague.js')).toBe('export const colleague = true')
      expect(await w.file('src/labels.js')).toBe(BOTH_NAMES.trim())
      expect(await w.answers('title')).toHaveLength(1)
    },
    JOURNEY_MS,
  )

  describe('a second implementation moved a file, and then a comment is repaired', () => {
    const MOVED = 'src/titles.js'
    const moveNames: Tool = (call) => {
      call.write(MOVED, call.read('src/labels.js'))
      call.remove('src/labels.js')
      call.write(
        'checks/names.js',
        BOOKING_FILES['checks/names.js']!.replace('src/labels.js', MOVED),
      )
      const { traceProposals } = wholeReport('第二轮').result
      return {
        report: wholeReport('第二轮', {
          traceProposals: traceProposals.map((trace) =>
            trace.path === 'src/labels.js' ? { ...trace, path: MOVED } : trace,
          ),
        }),
      }
    }
    /** The second implementation waits to be verified. The comment is repaired in the file `path`. */
    async function movedAndCommented(path: string) {
      const w = await onCodeHost(turns(firstWork, moveNames), {
        'repair-feedback': answering(path, BOTH_NAMES),
      })
      const { j } = w
      await w.publish()
      await j.request()
      await j.drive(j.next('verify-change'))
      return w
    }
    /** The comment is answered, and the report of that implementation was the one that counted. */
    async function repairedBy(w: MergeRequestJourney, implementation: number) {
      const { j } = w
      expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
      expect(await w.answers('title')).toHaveLength(1)
      const [verification] = await j.verifications()
      const rounds = (await j.roundRows()).filter((row) => row.workItemRef === 'implement-change')
      expect([verification!.startedBy, verification!.implementationRoundRef]).toEqual([
        'publish-mr',
        rounds[implementation - 1]!.id,
      ])
    }

    test(
      'the move went away with the push of a colleague: the report that names the moved file does not count',
      async () => {
        const w = await movedAndCommented('src/labels.js')
        await w.colleague(await w.branch(), colleaguesFile)
        await w.tell('lifecycle')
        expect(await w.j.drive()).toMatchObject({ state: 'blocked', blockReason: LOST })
        await w.comment('title', COMMENT)
        await w.tell('review')
        await w.j.resume()
        await repairedBy(w, 1)
        expect(await w.commits()).toEqual([
          'aw: fix: 按检视意见改标题',
          'a colleague helps',
          'aw: feat: 第一轮',
        ])
        expect(await w.names()).not.toContain(MOVED)
      },
      JOURNEY_MS,
    )

    test(
      'the move is published together with the repair: the report of the published implementation does not count',
      async () => {
        const w = await movedAndCommented(MOVED)
        await w.j.clarify()
        expect(await w.j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
        await w.comment('title', COMMENT)
        await w.tell('review')
        await repairedBy(w, 2)
        expect(await w.commits()).toEqual(['aw: fix: 按检视意见改标题', 'aw: feat: 第一轮'])
        expect(await w.names()).not.toContain('src/labels.js')
        expect(await w.file(MOVED)).toBe(BOTH_NAMES.trim())
      },
      JOURNEY_MS,
    )
  })

  describe('the tool stopped halfway, and somebody wants the candidate verified again', () => {
    const HALF = 'src/half.js'
    const halfFirst = (work: Tool): Tool[] => [
      (call) => {
        call.write(HALF, 'half of a file\n')
        return crash()
      },
      (call) => {
        // Only the repair of a conflict begins in a new copy.
        if (call.files().includes(HALF)) call.remove(HALF)
        return work(call)
      },
    ]
    let says: 'pass' | 'fail' = 'fail'
    const header: Tool = (call) => {
      call.write('src/labels.js', `// labels of the page\n${LABELS}`)
      says = 'pass'
      return { report: { outcome: 'completed', commitMessage: 'fix: 按流水线加文件头' } }
    }
    const repairs: Record<
      string,
      {
        readonly care: Readonly<Record<string, Tool>>
        readonly options?: MergeRequestOptions
        ask(w: MergeRequestJourney): Promise<void>
        readonly arrives: string
      }
    > = {
      'repair-feedback': {
        care: {
          'repair-feedback': turns(...halfFirst(answering('src/labels.js', BOTH_NAMES))),
        },
        async ask(w) {
          await w.comment('title', COMMENT)
          await w.tell('review')
        },
        arrives: 'aw: fix: 按检视意见改标题',
      },
      'repair-pipeline': {
        care: pipelineTools(...halfFirst(header)),
        options: { pipeline: () => says },
        ask: (w) => w.tell('pipeline'),
        arrives: 'aw: fix: 按流水线加文件头',
      },
      'repair-conflict': {
        care: { 'repair-conflict': turns(...halfFirst(bothSides)) },
        ask: conflictWithMain,
        arrives: expect.stringMatching(/^merge /),
      },
    }
    for (const [step, { care, options, ask, arrives }] of Object.entries(repairs))
      test(
        `${step}: that is refused, and going on brings the whole repair into the merge request`,
        async () => {
          const w = await onCodeHost(turns(firstWork), care, options)
          const { j } = w
          await w.publish()
          await ask(w)
          expect(await j.drive()).toMatchObject({ state: 'blocked', currentWorkItemRef: step })
          await expect(j.verifyAgain()).rejects.toMatchObject({
            code: 'graph-repair-already-requested',
          })
          await j.resume()
          expect(await j.drive()).toMatchObject({ state: 'waiting', blockReason: null })
          expect(await w.commits()).toEqual([arrives, 'aw: feat: 第一轮'])
          expect(await w.names()).not.toContain(HALF)
        },
        JOURNEY_MS,
      )
  })

  test.each([
    { when: 'once the platform has noticed the push', noticed: true },
    { when: 'before the platform has noticed the push', noticed: false },
  ])(
    'a merge conflict that was repaired wrongly is left to the person, and the task takes their resolution over when they go on $when',
    async ({ noticed }) => {
      const w = await onCodeHost(turns(firstWork), {
        'repair-conflict': turns((call) => {
          expect(call.read('src/booking.js')).toContain('<<<<<<<')
          // Nothing was handed to the task since its merge request was opened; the approved basis is there all the same.
          const [, care] = /读取 (\S+\/care\.json) /.exec(call.instructions!)!
          expect(JSON.parse(call.read(care!)).basis.id).toBe(j.approved.basisId)
          call.write('src/booking.js', WRONG_RULE)
          return { report: { outcome: 'completed', commitMessage: 'fix: 合并 main' } }
        }),
      })
      const { j } = w
      await w.publish()
      await w.colleague(
        'main',
        commit('src/booking.js', 'export const reserve = () => undefined\n', 'main moves on'),
      )
      await w.tell('conflict')
      expect(await j.drive()).toMatchObject({
        state: 'blocked',
        currentWorkItemRef: 'publish-conflict',
        blockReason: '候选校验未通过：checks@1 步骤 unit 退出码 7。',
      })
      const { id } = (await j.verifications())[0]!
      expect(await j.repair()).toMatchObject({
        state: 'conflict',
        verificationId: id,
        failures: [{ kind: 'step-failed', step: 'unit', exitCode: 7 }],
        published: true,
      })
      await expect(j.request({ repair: { verificationId: id } })).rejects.toMatchObject({
        code: 'graph-repair-nothing-to-repair',
      })

      // What the page asks for: resolve it in the merge request, push, and let the task go on.
      await w.colleague(await w.branch(), (folder) =>
        git(folder, 'merge', '-q', '-X', 'ours', '-m', 'resolved by a person', 'origin/main'),
      )
      const resolved = await w.head()
      const verified = await j.verifications()
      if (noticed) await w.tell('lifecycle')
      await j.resume()
      expect(await j.drive()).toMatchObject({ state: 'waiting' })
      if (!noticed) {
        await w.tell('lifecycle')
        expect(await j.drive()).toMatchObject({ state: 'waiting' })
      }
      // What is out of date is not verified once more.
      expect(await j.verifications()).toEqual(verified)
      expect(await j.repair()).toBeNull()
      expect(await w.head()).toBe(resolved)
      expect(await w.commits()).toEqual(['resolved by a person', 'aw: feat: 第一轮'])
      expect(await j.graph.care.continuationHead(j.designId)).toEqual({
        baselineSha: resolved,
        published: true,
      })
    },
    JOURNEY_MS,
  )
})
