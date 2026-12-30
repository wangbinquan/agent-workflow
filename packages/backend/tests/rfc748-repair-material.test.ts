// RFC-748: the folder that a repair round reads, and the text in front of its work. These cases catch a round that floods
// the tool, one that leaves something out without a word, and notes about the merge request that are missing, answered
// already or about a state of the code that is gone.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { developmentEmployeeRuntimeCodec } from '@/modules/development-automation/application/employeeTypePackage'
import { REPAIR_LIMITS } from '@/modules/development-automation/domain/graph-development/verificationFailure'
import {
  decodeWorkspaceHelperArguments,
  workspaceHelperArguments,
} from '@/platform/crewstation/workspaceProtocol'
import { describeEachProvider } from './helpers/eachProvider'
import {
  BOOKING_TEST,
  bookingReport,
  checkStep,
  DESIGN,
  graphVerificationBench,
  profileOf,
  type BenchOptions,
  type GraphVerificationBench,
} from './helpers/graphVerificationBench'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const KIB = 1024
const MIB = 1024 * KIB
const TEXT_LIMIT = 512 * KIB
const DIRECTORY = '.agent-workflow/inputs/graph/round-of-the-repair'
type Material = Awaited<ReturnType<GraphVerificationBench['repairs']['material']>>

/** The material for the newest verification, as the start of a round asks for it. */
async function materialOf(
  b: GraphVerificationBench,
  change: { readonly superseded?: boolean; readonly workspaceChanged?: boolean } = {},
) {
  return await b.repairs.material(DESIGN, {
    verificationId: (await b.verifications())[0]!.id,
    directory: DIRECTORY,
    superseded: false,
    workspaceChanged: false,
    ...change,
  })
}
const content = (material: Material, path: string) =>
  material.texts.find((text) => text.path === path)?.content
const json = (material: Material, path: string) => JSON.parse(content(material, path)!)
const paths = (material: Material) => material.texts.map((text) => text.path)

// ---------------------------------------------------------------- what the care of a merge request stores
const HEAD = 'c'.repeat(40)
const stored = (typeId: string, state: unknown) => ({
  typeId,
  stateJson: developmentEmployeeRuntimeCodec.validateContextJson(typeId, JSON.stringify(state)),
})
const comment = {
  threadRef: 'thread-1',
  revision: '1:4',
  authorClass: 'human',
  resolved: false,
  body: '标题请写“预约服务”。',
  path: 'src/labels.js',
  messages: [
    {
      messageRef: 'note-4',
      parentMessageRef: null,
      authorClass: 'human',
      body: '标题请写“预约服务”。',
      path: 'src/labels.js',
      createdAt: null,
    },
  ],
}
const reviewProblems = (status: 'active' | 'resolved') =>
  stored('development.problem-set', {
    status,
    source: 'review',
    headSha: HEAD,
    remainingTypes: status === 'active' ? ['review'] : [],
    problems: [
      {
        problemId: comment.threadRef,
        type: 'review',
        summary: `${comment.path} · ${comment.body}`,
        evidenceArtifactRefs: [],
        reviewThread: comment,
      },
    ],
  })
const resolution = (published: string | null, answered: boolean) =>
  stored('development.review-resolution', {
    status: answered ? 'replied' : 'prepared',
    mergeRequestRef: 'repo!2',
    sourceHeadSha: HEAD,
    publishedHeadSha: published,
    commitSha: published,
    threads: [
      {
        threadRef: comment.threadRef,
        revision: comment.revision,
        acknowledgement: { marker: 'received', noteRef: 'note-5' },
        disposition: 'addressed',
        replyBody: '标题已改。',
        finalReply: answered ? { marker: 'resolved', noteRef: 'note-6' } : null,
      },
    ],
  })
const pipeline = (status: 'failed' | 'passed', check: 'failed' | 'canceled' | 'passed' = status) =>
  stored('development.pipeline', {
    status,
    mergeRequestRef: 'repo!2',
    headSha: HEAD,
    targetSha: null,
    evidenceArtifactRef: '.agent-workflow/pipeline/case-1/',
    failureTypes: status === 'failed' ? ['unit-test'] : [],
    checks: [
      {
        checkRef: 'job:1',
        name: 'unit tests',
        status: check,
        summary: { failed: '2 of 40 tests failed', canceled: 'stopped', passed: 'all passed' }[
          check
        ],
      },
      { checkRef: 'job:2', name: 'lint', status: 'passed' },
    ],
  })
const pipelineProblems = stored('development.problem-set', {
  status: 'active',
  source: 'pipeline',
  headSha: HEAD,
  remainingTypes: ['unit-test'],
  problems: [
    {
      problemId: 'unit-test:1',
      type: 'unit-test',
      summary: 'reserve() answers undefined',
      evidenceArtifactRefs: [],
    },
  ],
})

test('the longest text fits into one command of a hosted deployment, whatever it consists of', () => {
  // There a text travels on the command line inside JSON, where a quote, a backslash and a line break take two characters.
  for (const character of ['a', '"', '\\', '\n']) {
    const text = character.repeat(REPAIR_LIMITS.textBytes)
    const [, , ...request] = workspaceHelperArguments(
      'development-workspace',
      {
        path: `/work/ws/${DIRECTORY}/verification/failure.json`,
        method: 'writeText',
        args: [text],
      },
      '/work/.aw/command-results/1.json',
    )
    const { args } = decodeWorkspaceHelperArguments(request).input as { args: string[] }
    expect(args[0] === text).toBe(true)
  }
})

describeEachProvider('RFC-748 what a repair round reads', (harness) => {
  async function bench(options?: BenchOptions) {
    const root = mkdtempSync(join(tmpdir(), 'rfc748-material-'))
    roots.push(root)
    return await graphVerificationBench(harness.db, root, options)
  }
  /** A verification that failed in its first step. */
  async function failed(report = bookingReport()) {
    const b = await bench()
    b.world.answers.unit = { exitCode: 3, output: 'expected one booking, got two\n' }
    await b.implement('round-1', report)
    await b.verify('verify-1')
    return b
  }

  test('of 200 failures the first ones are listed, the others are counted', async () => {
    const wrong = Array.from({ length: 200 }, (_, index) => ({
      elementId: 'booking',
      obligationId: null,
      path: `src/part-${index}.js`,
      symbol: null,
      testRef: null,
      reason: '拆分',
    }))
    const b = await failed(
      bookingReport({ traceProposals: [...bookingReport().traceProposals, ...wrong] }),
    )
    const material = await materialOf(b)
    const { failures } = json(material, 'failure.json')
    expect(failures).toHaveLength(50)
    expect(failures[0]).toMatchObject({ kind: 'step-failed', evidenceFiles: ['logs/1.txt'] })
    expect(failures[48].summary).toBe(
      '追溯在候选里对不上：booking → src/part-47.js（候选里没有文本文件 src/part-47.js）',
    )
    expect(failures[49].summary).toBe('另有 152 项没有列出')
    expect(material.index.failures).toEqual(failures)
    // The page shows them all.
    expect((await b.repair())!.failures).toHaveLength(201)
    const reason = await b.verification.blockReason(
      DESIGN,
      'verify-1',
      (await b.verifications())[0]!.result!,
    )
    expect(reason).toStartWith('候选校验未通过：checks@1 步骤 unit 退出码 3；')
    expect(reason).toEndWith('；另有 196 项。')
  }, 30_000)

  test('a report of 5 MiB and the last of 500 files stay out and are named, for the tool and on the page', async () => {
    const b = await bench()
    const large = 'reports/a-large.xml'
    b.world.answers.unit = {
      exitCode: 3,
      output: 'the log\n',
      reports: {
        [large]: 'x'.repeat(5 * MIB),
        ...Object.fromEntries(
          Array.from({ length: 500 }, (_, index) => [
            `reports/part-${String(index).padStart(3, '0')}.txt`,
            `part ${index}\n`,
          ]),
        ),
      },
    }
    await b.implement('round-1')
    await b.verify('verify-1')
    const material = await materialOf(b)
    expect(paths(material)).toEqual(['failure.json', 'execution-1.json', 'earlier/1.json'])
    // 64 files in all; one place is kept for the notes about the merge request.
    expect(material.blobs).toHaveLength(60)
    expect(material.blobs[0]!.path).toBe('logs/1.txt')
    expect(material.blobs.at(-1)!.path).toBe('reports/59')
    const { omitted, files } = json(material, 'failure.json')
    expect(files.slice(-1)).toEqual([
      { file: 'reports/59', profile: 'checks@1', step: 'unit', path: 'reports/part-058.txt' },
    ])
    expect(omitted).toHaveLength(442)
    expect(omitted.slice(0, 2)).toEqual([
      { path: large, bytes: 5 * MIB, reason: 'too-large' },
      { path: 'reports/part-059.txt', bytes: 8, reason: 'too-many' },
    ])
    expect(material.index.omitted).toEqual(omitted.slice(0, 50))
    expect((await b.repair())!.omitted).toEqual(omitted)
  }, 30_000)

  test('two profiles keep their files apart although their steps share a name and a path', async () => {
    const b = await bench({
      profiles: {
        fast: profileOf(checkStep('unit')),
        slow: profileOf(checkStep('unit')),
      },
      design: (document, { fast, slow }) => {
        const first = document.obligations.find((obligation) => obligation.id === 'unique')!
        const check = (profileRef: typeof fast) => ({
          kind: 'execution' as const,
          profileRef: profileRef!,
          testRefs: [BOOKING_TEST],
        })
        first.verification = check(fast)
        document.obligations.push({
          ...first,
          id: 'unique-again',
          verification: check(slow),
        } as never)
        for (const element of document.elements)
          if (element.kind === 'requirement') element.obligationIds.push('unique-again')
      },
    })
    b.world.answers.unit = {
      exitCode: 3,
      output: 'the log\n',
      reports: { 'reports/unit.xml': '<testsuite/>' },
    }
    await b.implement('round-1')
    await b.verify('verify-1')
    const material = await materialOf(b)
    expect(json(material, 'failure.json').files).toEqual([
      { file: 'execution-1.json', profile: 'fast@1' },
      { file: 'execution-2.json', profile: 'slow@1' },
      { file: 'logs/1.txt', profile: 'fast@1', step: 'unit' },
      { file: 'reports/1', profile: 'fast@1', step: 'unit', path: 'reports/unit.xml' },
      { file: 'logs/2.txt', profile: 'slow@1', step: 'unit' },
      { file: 'reports/2', profile: 'slow@1', step: 'unit', path: 'reports/unit.xml' },
    ])
    expect(
      json(material, 'failure.json').failures.map(
        (failure: { profile: string; evidenceFiles: string[] }) => [
          failure.profile,
          failure.evidenceFiles,
        ],
      ),
    ).toEqual([
      ['fast@1', ['logs/1.txt', 'reports/1']],
      ['slow@1', ['logs/2.txt', 'reports/2']],
    ])
    expect(json(material, 'execution-2.json').receipt.steps).toHaveLength(1)
  })

  test('a list too long for one file is cut and says how much is missing; a record or a report too long for one stays out and is named', async () => {
    const b = await bench()
    const added = Array.from({ length: 20_000 }, (_, index) => `src/${'n'.repeat(60)}/${index}.js`)
    b.world.changed = { added, modified: [], deleted: [] }
    b.world.answers.unit = { exitCode: 3 }
    await b.implement('round-1', bookingReport({ limitations: ['长'.repeat(TEXT_LIMIT / 2)] }))
    await b.verify('verify-1')
    const material = await materialOf(b)
    for (const text of material.texts)
      expect([text.path, Buffer.byteLength(text.content) <= TEXT_LIMIT]).toEqual([text.path, true])
    const failure = json(material, 'failure.json')
    expect(failure.changedPaths.added.length).toBeGreaterThan(1_000)
    expect(failure.notListed).toEqual({
      'added paths': added.length - failure.changedPaths.added.length,
    })
    // The record of the run names the candidate with every path it changed.
    expect(paths(material)).toEqual(['failure.json'])
    expect(failure.report).toBeNull()
    expect(failure.omitted).toEqual([
      { path: 'execution-1.json', bytes: expect.any(Number), reason: 'too-large' },
      { path: 'earlier/1.json', bytes: expect.any(Number), reason: 'too-large' },
    ])
    expect((await b.repair())!.omitted).toEqual(failure.omitted)
  }, 30_000)

  test('of twelve rounds the reports of the last ten are there, the newest first', async () => {
    const b = await bench()
    b.world.answers.unit = { exitCode: 3 }
    const titled = (round: number) =>
      bookingReport({
        deliveryContent: { commitMessage: 'feat: 预约', title: `第 ${round} 轮`, description: '' },
      })
    for (let round = 1; round <= 12; round++) {
      await b.implement(
        `round-${round}`,
        titled(round),
        round === 1 ? undefined : { verificationId: `verification:verify-${round - 1}` },
      )
      await b.verify(`verify-${round}`)
    }
    const material = await materialOf(b)
    expect(paths(material)).toEqual([
      'failure.json',
      'execution-1.json',
      ...Array.from({ length: 10 }, (_, index) => `earlier/${index + 1}.json`),
    ])
    expect(json(material, 'earlier/1.json').deliveryContent.title).toBe('第 12 轮')
    expect(json(material, 'earlier/10.json').deliveryContent.title).toBe('第 3 轮')
    const failure = json(material, 'failure.json')
    expect(failure.report).toBe('earlier/1.json')
    expect(
      failure.earlierVerifications.map((earlier: { verificationId: string; report: string }) => [
        earlier.verificationId,
        earlier.report,
      ]),
    ).toEqual([
      ...Array.from({ length: 9 }, (_, index) => [
        `verification:verify-${11 - index}`,
        `earlier/${index + 2}.json`,
      ]),
      ['verification:verify-2', null],
    ])
    expect(failure.omitted.map((file: { path: string }) => file.path)).toEqual([
      'earlier/11.json',
      'earlier/12.json',
    ])
    expect(material.index.rounds).toBe(11)
  }, 30_000)

  test('a report on another approved basis is not among the earlier ones: its traces are about another design', async () => {
    const b = await failed()
    await b.change((document) => {
      document.elements[0]!.description = '同一时段最多两笔'
    })
    const title = '新的依据'
    await b.implement(
      'round-2',
      bookingReport({ deliveryContent: { commitMessage: 'feat: 预约', title, description: '' } }),
      undefined,
      await b.approve(),
    )
    await b.verify('verify-2')
    const material = await materialOf(b)
    expect(paths(material)).toEqual(['failure.json', 'execution-1.json', 'earlier/1.json'])
    expect(json(material, 'earlier/1.json').deliveryContent.title).toBe(title)
    expect(json(material, 'failure.json').earlierVerifications).toEqual([])
  })

  for (const { name, contexts, care } of [
    {
      name: 'before there is a merge request there are no notes about one',
      contexts: [],
      care: null,
    },
    {
      name: 'a review repair that is not published yet brings its comments and the replies it prepared',
      contexts: [reviewProblems('resolved'), resolution(null, false)],
      care: {
        reviewComments: [
          {
            threadRef: 'thread-1',
            path: 'src/labels.js',
            summary: 'src/labels.js · 标题请写“预约服务”。',
            body: '标题请写“预约服务”。',
            messages: [
              { authorClass: 'human', path: 'src/labels.js', body: '标题请写“预约服务”。' },
            ],
          },
        ],
        replies: [{ threadRef: 'thread-1', disposition: 'addressed', reply: '标题已改。' }],
        pipeline: null,
      },
    },
    {
      name: 'a review repair that did not finish brings the comments',
      contexts: [reviewProblems('active')],
      care: { reviewComments: [{ threadRef: 'thread-1' }], replies: [], pipeline: null },
    },
    {
      name: 'comments that a published commit answered are not repeated',
      contexts: [reviewProblems('resolved'), resolution('d'.repeat(40), true), pipeline('passed')],
      care: null,
    },
    {
      name: 'comments whose commit is published are done with, even before they are answered',
      contexts: [reviewProblems('resolved'), resolution('d'.repeat(40), false)],
      care: null,
    },
    {
      name: 'a pipeline fails by a check that was canceled as well, so that one is named',
      contexts: [pipelineProblems, pipeline('failed', 'canceled')],
      care: { pipeline: { failedChecks: [{ name: 'unit tests', summary: 'stopped' }] } },
    },
    {
      name: 'a repair for a failed pipeline brings what failed there',
      contexts: [pipelineProblems, pipeline('failed')],
      care: {
        reviewComments: [],
        replies: [],
        pipeline: {
          failedChecks: [{ name: 'unit tests', summary: '2 of 40 tests failed' }],
          problems: [{ type: 'unit-test', summary: 'reserve() answers undefined' }],
        },
      },
    },
  ])
    test(name, async () => {
      const b = await failed()
      b.head.published = contexts.length > 0
      b.caseWork.contexts = contexts
      const material = await materialOf(b)
      if (care) expect(json(material, 'care.json')).toMatchObject(care)
      else expect(paths(material)).not.toContain('care.json')
      // The sentence about the notes is there exactly when the notes are.
      expect(material.instructions.includes('`care.json`')).toBe(care !== null)
      expect(material.instructions.includes('合并请求的标题与说明已经发布')).toBe(b.head.published)
      // A failure of a state that is gone brings no notes: the changes they explain went with it.
      const late = await materialOf(b, { superseded: true, workspaceChanged: true })
      expect(paths(late)).not.toContain('care.json')
      expect(late.instructions).toContain('这次失败之后工作区变了：')
      expect(late.instructions).not.toContain('在现有改动上继续')
      expect(json(late, 'failure.json')).toMatchObject({ superseded: true, workspaceChanged: true })
    })

  test('a file that went missing after the page was read stops the round instead of leaving it out', async () => {
    const b = await failed()
    const { receipt } = json(await materialOf(b), 'execution-1.json')
    rmSync(b.evidence.blobPath(receipt.steps[0].outputTailRef))
    await expect(materialOf(b)).rejects.toMatchObject({
      code: 'graph-repair-evidence-unreadable',
      category: 'conflict',
    })
  })
})
