// RFC-748: whatever a verification of the candidate lacked is one list, and the page, the reason a task stopped with and
// the next implementation round all read it. These cases catch a kind or a step with the wrong name, a step that never
// ran and counts as failed, and a verification that fails without saying why.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalJson,
  type GraphDesignDocument,
  type GraphImplementationBasis,
  type GraphVerificationFailure,
  type GraphVerificationFailureKind,
} from '@agent-workflow/shared'
import { createGraphVerificationReader } from '@/modules/development-automation/application/graph-development/verificationRecords'
import {
  acceptanceFailures,
  candidateFailure,
  cutText,
  fitRepairFiles,
  listedFailures,
  repairable,
  REPAIR_LIMITS,
  traceGaps,
  verificationBlockReason,
  verificationFailure,
  verificationFailures,
} from '@/modules/development-automation/domain/graph-development/verificationFailure'
import { describeEachProvider } from './helpers/eachProvider'
import { bookingDesign } from './helpers/graphDesign'
import type { ImplementationResult } from './helpers/graphEmployeeJourney'
import { codeFeedbackProposal, limitationReviewCommand } from './helpers/graphLimitationReview'
import {
  BOOKING_TEST,
  bookingReport,
  DESIGN,
  graphVerificationBench,
  type BenchOptions,
  type GraphVerificationBench,
} from './helpers/graphVerificationBench'
import { useScopedSpy } from './helpers/scopedSpy'

const spies = useScopedSpy()
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function emptyFolder() {
  const root = mkdtempSync(join(tmpdir(), 'rfc748-failures-'))
  roots.push(root)
  return root
}
const items = (count: number, kind: GraphVerificationFailureKind = 'step-failed') =>
  Array.from({ length: count }, (_, index) =>
    verificationFailure(kind, `第 ${index + 1} 项`, { subject: String(index + 1) }),
  )

describe('RFC-748 the list of failures', () => {
  test('every kind is either for the implementing tool or for a person', () => {
    const forTheTool: Record<GraphVerificationFailureKind, boolean> = {
      'candidate-invalid': true,
      'step-failed': true,
      'step-timeout': true,
      'program-missing': true,
      'program-not-started': true,
      'behavior-failed': true,
      'trace-invalid': true,
      'requirement-untraced': true,
      'test-reference-missing': true,
      'acceptance-failed': true,
      'acceptance-pending': false,
      'expectation-unconfirmed': false,
      'behavior-inconclusive': false,
      'check-names-no-test': false,
      'limitation-reported': false,
      'environment-unknown': false,
      'environment-changed': false,
      'profile-unavailable': false,
      'structure-invalid': false,
      'evidence-unreadable': false,
      other: false,
    }
    const kinds = Object.keys(forTheTool) as GraphVerificationFailureKind[]
    expect(Object.fromEntries(kinds.map((kind) => [kind, repairable({ kind })]))).toEqual(
      forTheTool,
    )
  })

  test('an item keeps its key when the profile gets another name, and says at most 400 characters', () => {
    const at = { step: 'unit', exitCode: 7 }
    const before = verificationFailure('step-failed', '校验 A 的步骤 unit', {
      ...at,
      profile: { key: 'p-1@3', label: '校验 A@3' },
    })
    const after = verificationFailure('step-failed', '校验 B 的步骤 unit', {
      ...at,
      profile: { key: 'p-1@3', label: '校验 B@3' },
    })
    expect(before).toEqual({
      key: 'step-failed:p-1@3:unit',
      kind: 'step-failed',
      summary: '校验 A 的步骤 unit',
      profile: '校验 A@3',
      step: 'unit',
      exitCode: 7,
    })
    expect(after.key).toBe(before.key)
    expect(verificationFailure('other', '长'.repeat(1_000)).summary).toBe(`${'长'.repeat(399)}…`)
    // Half of a pair would not survive being written as UTF-8.
    expect(cutText('ab😀cd', 4)).toBe('ab…')
    expect(cutText('ab😀cd', 5)).toBe('ab😀…')
    expect(cutText('ab😀cd', 6)).toBe('ab😀cd')
  })

  test('a design whose structure broke is for a person, and names what broke', () => {
    const { failures, notRun } = verificationFailures({
      basis: {
        document: bookingDesign(),
        includedElementIds: [],
      } as unknown as GraphImplementationBasis,
      traces: [],
      checkedTraces: new Map(),
      limitations: [],
      structure: [{ code: 'missing-reference', subjectId: 'flow', detail: 'gone' }],
      environmentKnown: true,
      profiles: [],
    })
    expect(failures).toEqual([
      {
        key: 'structure-invalid:0',
        kind: 'structure-invalid',
        summary: '设计结构有问题：missing-reference flow gone',
      },
    ])
    expect(notRun).toEqual([])
  })

  test('every reason the workspace itself gives for having no candidate can be repaired', () => {
    for (const [code, detail, summary] of [
      ['candidate-empty', 'nothing', '没有形成候选：与基线相比没有任何改动'],
      [
        'candidate-forbidden-path',
        '.github/ci.yml',
        '没有形成候选：改动了不许写的路径 .github/ci.yml',
      ],
      ['overlay-symlink', 'bin/tool', '没有形成候选：留下了符号链接 bin/tool'],
      ['upload-entry-missing-from-diff', 'a.pdf', '没有形成候选：改动里没有上传的文件 a.pdf'],
      ['upload-preserve-digest-mismatch', 'a.pdf', '没有形成候选：不许改的上传文件 a.pdf 内容变了'],
      ['upload-editable-target-missing', 'a.pdf', '没有形成候选：上传的文件 a.pdf 不见了'],
      [
        'upload-already-present-changed',
        'a.pdf',
        '没有形成候选：仓库里已有的上传文件 a.pdf 被改动了',
      ],
    ] as const)
      expect(candidateFailure(code, detail)).toEqual({
        key: `candidate-invalid:${code}`,
        kind: 'candidate-invalid',
        summary,
      })
    // The machine could not do it: nothing the tool changes helps.
    expect(candidateFailure('candidate-workspace-failed', 'no space left')).toEqual({
      key: 'other:candidate-workspace-failed',
      kind: 'other',
      summary: '没有形成候选：candidate-workspace-failed: no space left',
    })
  })

  test('a judgment of a person says what was judged and why, never who', () => {
    const check = { id: 'wording', statement: '名称读起来自然', expectationConfirmed: true }
    const judged = (result: 'passed' | 'failed' | 'inconclusive', readable = true, comment = '') =>
      acceptanceFailures([{ ...check, judgment: { result, comment, readable } }])
    expect(judged('failed', true, ' 太生硬 ')).toEqual([
      {
        key: 'acceptance-failed:wording',
        kind: 'acceptance-failed',
        summary: '人工验收不通过：名称读起来自然；意见：太生硬',
      },
    ])
    expect(judged('passed')).toEqual([])
    const pending = (summary: string) => [
      { key: 'acceptance-pending:wording', kind: 'acceptance-pending' as const, summary },
    ]
    expect(judged('inconclusive', true, '看不出来')).toEqual(
      pending('人工验收没有结论：名称读起来自然；意见：看不出来'),
    )
    expect(judged('passed', false)).toEqual(
      pending('人工验收的记录暂不可读，先重新验证候选，仍读不到再重新验收：名称读起来自然'),
    )
    expect(acceptanceFailures([{ ...check, judgment: null }])).toEqual(
      pending('还没有人工验收：名称读起来自然'),
    )
    // Nobody can accept it, whatever they say: the design has to settle what is expected.
    for (const judgment of [null, { result: 'passed' as const, comment: '', readable: true }])
      expect(acceptanceFailures([{ ...check, expectationConfirmed: false, judgment }])).toEqual([
        {
          key: 'expectation-unconfirmed:wording',
          kind: 'expectation-unconfirmed',
          summary: '验收的预期还没有确认：名称读起来自然',
        },
      ])
  })

  test('a trace that does not hold says everything it names in vain, so that one round can correct it', () => {
    const document = bookingDesign()
    document.elements.push({ ...document.elements[0]!, id: 'cancelling' })
    const files: Record<string, string> = {
      'src/booking.js': 'export const reserve = () => null',
      'test/booking.test.js': 'booking-test',
    }
    const holds = {
      elementId: 'booking',
      obligationId: 'unique',
      path: 'src/booking.js',
      symbol: 'reserve',
      testRef: BOOKING_TEST,
    }
    const gaps = (change: Partial<Parameters<typeof traceGaps>[0]>) =>
      traceGaps(
        { ...holds, ...change },
        { document, includedElementIds: ['booking', 'gone'], obligationIds: ['unique'] },
        (path) => files[path] ?? null,
      )
    for (const change of [
      {},
      { symbol: null, testRef: null, obligationId: null },
      // Only the file of the tests is named.
      { testRef: 'test/booking.test.js' },
    ])
      expect(gaps(change)).toEqual([])
    expect(gaps({ path: 'src/none.js' })).toEqual(['候选里没有文本文件 src/none.js'])
    expect(gaps({ symbol: 'cancel' })).toEqual(['src/booking.js 里没有 cancel'])
    expect(gaps({ testRef: 'test/none.js#a' })).toEqual(['候选里没有测试文件 test/none.js'])
    expect(gaps({ testRef: 'test/booking.test.js#a#b' })).toEqual([
      'test/booking.test.js 里没有测试 a#b',
    ])
    expect(gaps({ obligationId: 'names' })).toEqual(['批准的依据里没有核对 names'])
    // The design does not have the one, and the other is not in the approved scope.
    for (const elementId of ['gone', 'cancelling'])
      expect(gaps({ elementId })).toEqual([`批准的依据里没有 ${elementId}`])
    expect(
      gaps({ path: 'src/none.js', testRef: 'test/booking.test.js#a', obligationId: 'names' }),
    ).toEqual([
      '候选里没有文本文件 src/none.js',
      'test/booking.test.js 里没有测试 a',
      '批准的依据里没有核对 names',
    ])
  })

  test('the reason a task stopped with names five items, counts the others and stays within 2,000 characters', () => {
    expect(verificationBlockReason(items(2))).toBe('候选校验未通过：第 1 项；第 2 项。')
    expect(verificationBlockReason(items(7))).toBe(
      '候选校验未通过：第 1 项；第 2 项；第 3 项；第 4 项；第 5 项；另有 2 项。',
    )
    // What the tool can repair comes first, wherever it stood in the list.
    expect(
      verificationBlockReason([
        verificationFailure('acceptance-pending', '还没有人工验收'),
        verificationFailure('step-failed', '步骤 unit 退出码 7'),
      ]),
    ).toBe('候选校验未通过：步骤 unit 退出码 7；还没有人工验收。')
    // A quoted sentence has a full stop already.
    expect(verificationBlockReason([verificationFailure('other', '请重新验证候选。')])).toBe(
      '候选校验未通过：请重新验证候选。',
    )
    const long = verificationBlockReason(
      Array.from({ length: 9 }, (_, index) =>
        verificationFailure('step-failed', `${index}${'长'.repeat(500)}`),
      ),
    )
    expect(long.length).toBeLessThanOrEqual(2_000)
    expect(long).toEndWith('；另有 5 项。')
  })

  test('a list gives at most 50 items, and the last one counts what is missing', () => {
    expect(listedFailures(items(50))).toEqual(items(50))
    const listed = listedFailures(items(200))
    expect(listed).toHaveLength(50)
    expect(listed.slice(0, 49)).toEqual(items(49))
    expect(listed.at(-1)).toEqual({
      key: 'other:not-listed',
      kind: 'other',
      summary: '另有 151 项没有列出',
    })
  })

  test('the files of the failed steps go first, and each one left out is named with its size and why', () => {
    const file = (path: string, bytes: number, failed = false) => ({ path, bytes, failed })
    const large = REPAIR_LIMITS.fileBytes + 1
    expect(
      fitRepairFiles(
        [file('passed.txt', 1), file('huge.xml', large, true), file('failed.txt', 1, true)],
        {
          files: 0,
          bytes: 0,
        },
      ),
    ).toEqual({
      placed: [file('failed.txt', 1, true), file('passed.txt', 1)],
      omitted: [{ path: 'huge.xml', bytes: large, reason: 'too-large' }],
    })
    const many = Array.from({ length: 500 }, (_, index) => file(`r${index}`, 1, index >= 490))
    const counted = fitRepairFiles(many, { files: 4, bytes: 0 })
    expect(counted.placed).toHaveLength(REPAIR_LIMITS.files - 4)
    expect(counted.placed[0]!.path).toBe('r490')
    expect(counted.omitted).toHaveLength(440)
    expect(counted.omitted.every((item) => item.reason === 'too-many')).toBe(true)
    // Nine files of 2 MiB: the texts of the material took a part of the 16 MiB.
    const heavy = Array.from({ length: 9 }, (_, index) =>
      file(`h${index}`, REPAIR_LIMITS.fileBytes),
    )
    const weighed = fitRepairFiles(heavy, { files: 0, bytes: 1 })
    expect(weighed.placed).toHaveLength(7)
    expect(weighed.omitted.map((item) => item.path)).toEqual(['h7', 'h8'])
  })
})

/** A requirement that a program of the candidate has to obey, state by state. */
function behaviorCheck(actionRef: string | null): NonNullable<BenchOptions['design']> {
  return (document, { checks }) => {
    const sourceIds = ['request']
    document.elements.push(
      ...(['idle', 'reserved'] as const).map((id) => ({
        id,
        kind: 'behavior' as const,
        role: 'state' as const,
        revision: 1,
        label: id,
        description: '',
        sourceIds,
      })),
    )
    document.relations.push({
      id: 'reserve',
      revision: 1,
      from: 'idle',
      to: 'reserved',
      kind: 'transition',
      label: 'reserve',
      sourceIds,
    })
    document.models.push({
      id: 'machine',
      revision: 1,
      kind: 'state',
      label: '预约的状态',
      sourceIds,
      initialStateId: 'idle',
      stateIds: ['idle', 'reserved'],
      terminalStateIds: ['reserved'],
      transitions: [
        {
          relationId: 'reserve',
          event: 'reserve',
          guards: [],
          actionRef,
          assertionRefs: ['unique'],
        },
      ],
    })
    document.obligations[0]!.verification = {
      kind: 'execution',
      profileRef: checks!,
      testRefs: [BOOKING_TEST],
      modelCheck: {
        modelId: 'machine',
        programRef: 'repo:adapter.js',
        inputs: [{}],
        depth: 2,
        paths: 8,
        timeoutMs: 5_000,
      },
    }
  }
}
const manually = (document: GraphDesignDocument) => {
  document.obligations[0]!.verification = {
    kind: 'manual',
    instructions: '发起两笔预约并检查',
    owner: null,
    when: null,
  }
}

const PROFILE = 'profile-checks@1'
const ofProfile = (
  kind: GraphVerificationFailureKind,
  about: string,
  summary: string,
  more: Partial<GraphVerificationFailure> = {},
): GraphVerificationFailure => ({
  key: `${kind}:${PROFILE}${about ? `:${about}` : ''}`,
  kind,
  profile: 'checks@1',
  summary,
  ...more,
})
// A report can list the test elsewhere and still get this, so the sentence says where the name has to stand.
const noTestFound = ofProfile(
  'test-reference-missing',
  BOOKING_TEST,
  `没有一条对得上的追溯点名测试 ${BOOKING_TEST}（只写在 testRefs 里不算），checks@1 没有运行`,
)
const untraced: GraphVerificationFailure = {
  key: 'requirement-untraced:booking',
  kind: 'requirement-untraced',
  summary: '需求没有有效的代码追溯：预约（booking）',
}
const LINT_NOT_RUN = [{ profile: 'checks@1', step: 'lint' }]

/** Every place where a verification does not pass, with exactly what it has to say. */
const CASES: readonly {
  readonly name: string
  readonly options?: BenchOptions
  readonly arrange?: (bench: GraphVerificationBench) => void
  readonly report?: ImplementationResult
  readonly failures: readonly GraphVerificationFailure[]
  readonly notRun?: readonly { readonly profile: string; readonly step: string }[]
  /** Records of earlier versions cannot say it: this ending left none. */
  readonly newOnly?: true
  /** A sentence of which such a record knows only the beginning. */
  readonly shorterBefore?: Readonly<Record<string, string>>
}[] = [
  {
    name: 'a step that ends with an exit code of its own',
    arrange: ({ world }) => {
      world.answers.unit = { exitCode: 7, output: 'expected booked, got null' }
    },
    failures: [
      ofProfile('step-failed', 'unit', 'checks@1 步骤 unit 退出码 7', {
        step: 'unit',
        exitCode: 7,
      }),
    ],
    notRun: LINT_NOT_RUN,
  },
  {
    name: 'a step that takes too long',
    arrange: ({ world }) => {
      world.answers.unit = { exitCode: 143, timedOut: true }
    },
    failures: [ofProfile('step-timeout', 'unit', 'checks@1 步骤 unit 超时', { step: 'unit' })],
    notRun: LINT_NOT_RUN,
  },
  {
    name: 'a step whose script the candidate does not have',
    arrange: ({ world }) => {
      world.missing.add('repo:checks/unit.js')
    },
    failures: [
      ofProfile('program-missing', 'unit', 'checks@1 步骤 unit 找不到脚本 repo:checks/unit.js', {
        step: 'unit',
      }),
    ],
    notRun: LINT_NOT_RUN,
  },
  {
    name: 'a step whose script cannot be started',
    arrange: ({ world }) => {
      world.answers.unit = { exitCode: null, output: 'EACCES: permission denied' }
    },
    failures: [
      ofProfile(
        'program-not-started',
        'unit',
        'checks@1 步骤 unit 的脚本 repo:checks/unit.js 启动不了',
        { step: 'unit' },
      ),
    ],
    notRun: LINT_NOT_RUN,
    newOnly: true,
  },
  {
    name: 'every failed step of a profile that goes on after a failure',
    options: {
      profiles: {
        checks: {
          schemaVersion: 1,
          stopPolicy: 'collect-all',
          maxParallel: 1,
          steps: ['unit', 'lint', 'build'].map((stepId) => ({
            stepId,
            programRef: `repo:checks/${stepId}.js`,
            argsRef: null,
            timeoutMs: 1_000,
            networkProfileRef: 'default',
            successExitCodes: [0],
            evidenceSelectors: [],
          })),
        },
      },
    },
    arrange: ({ world }) => {
      world.answers.unit = { exitCode: 1 }
      world.answers.build = { exitCode: 2 }
    },
    failures: [
      ofProfile('step-failed', 'unit', 'checks@1 步骤 unit 退出码 1', {
        step: 'unit',
        exitCode: 1,
      }),
      ofProfile('step-failed', 'build', 'checks@1 步骤 build 退出码 2', {
        step: 'build',
        exitCode: 2,
      }),
    ],
  },
  {
    name: 'a program that behaves differently from the design',
    options: { design: behaviorCheck('reserve') },
    arrange: ({ world }) => {
      world.behavior = { states: ['idle', 'idle'], assertions: { unique: true } }
    },
    failures: [
      ofProfile(
        'behavior-failed',
        'unique',
        'checks@1 行为核对不符，1 种情形里有 1 种与设计不同：并发只有一笔成功',
      ),
    ],
  },
  {
    name: 'a model that gives a behaviour check nothing to try',
    options: { design: behaviorCheck(null) },
    failures: [
      ofProfile(
        'behavior-inconclusive',
        'unique',
        'checks@1 行为核对没有结论：并发只有一笔成功；缺少动作或断言绑定：reserve',
      ),
    ],
  },
  {
    name: 'a trace to a file that is not in the candidate',
    report: bookingReport({
      traceProposals: [{ ...bookingReport().traceProposals[0]!, path: 'src/imaginary.js' }],
    }),
    failures: [
      noTestFound,
      {
        key: 'trace-invalid:0',
        kind: 'trace-invalid',
        summary:
          '追溯在候选里对不上：booking → src/imaginary.js（候选里没有文本文件 src/imaginary.js）',
      },
      untraced,
    ],
    shorterBefore: { 'trace-invalid:0': '追溯在候选里对不上：booking → src/imaginary.js' },
  },
  {
    name: 'a requirement without any trace',
    report: bookingReport({ traceProposals: [] }),
    failures: [noTestFound, untraced],
  },
  {
    name: 'a trace that names no test',
    report: bookingReport({
      traceProposals: [{ ...bookingReport().traceProposals[0]!, testRef: null }],
    }),
    failures: [noTestFound],
  },
  {
    name: 'a check of the design that names no test',
    options: {
      design: (document, { checks }) => {
        document.obligations[0]!.verification = {
          kind: 'execution',
          profileRef: checks!,
          testRefs: [],
        }
      },
    },
    failures: [
      ofProfile(
        'check-names-no-test',
        'unique',
        '设计里的核对没有点名测试，checks@1 没有运行：并发只有一笔成功',
      ),
    ],
  },
  {
    name: 'a limitation that the tool reports',
    report: bookingReport({ limitations: ['没有处理并发', '没有写文档'] }),
    failures: [
      {
        key: 'limitation-reported:0',
        kind: 'limitation-reported',
        summary: '工具声明的限制：没有处理并发',
      },
      {
        key: 'limitation-reported:1',
        kind: 'limitation-reported',
        summary: '工具声明的限制：没有写文档',
      },
    ],
  },
  {
    name: 'a machine that cannot say what it is',
    arrange: ({ world }) => {
      world.environment = null
    },
    failures: [
      {
        key: 'environment-unknown',
        kind: 'environment-unknown',
        summary: '执行端没有提供环境快照',
      },
    ],
  },
  {
    name: 'an approved profile that is not there',
    arrange: ({ profiles }) => {
      spies.spy(profiles, 'getRevision').mockResolvedValue(null)
    },
    failures: [ofProfile('profile-unavailable', '', '批准的校验方案 checks@1 暂不可用')],
  },
  {
    name: 'a workspace without any change',
    arrange: ({ world }) => {
      world.refusal = { code: 'candidate-empty', detail: 'nothing changed' }
    },
    failures: [candidateFailure('candidate-empty', '')],
    newOnly: true,
  },
  {
    name: 'a workspace that the platform cannot read',
    arrange: ({ world }) => {
      world.refusal = { code: 'candidate-workspace-failed', detail: 'no space left' }
    },
    failures: [candidateFailure('candidate-workspace-failed', 'no space left')],
    newOnly: true,
  },
]

describeEachProvider('RFC-748 what a verification says when it does not pass', (harness) => {
  const bench = (options?: BenchOptions) =>
    graphVerificationBench(harness.db, emptyFolder(), options)
  async function listed(b: GraphVerificationBench, round = 'verify-1') {
    const verification = (await b.verifications()).find((item) => item.round === round)!
    return await createGraphVerificationReader(b.dependencies).failures(
      verification,
      b.approved.basis,
      await b.store.links(DESIGN),
    )
  }
  /** The record as a platform before RFC-748 wrote it. */
  async function asBefore(b: GraphVerificationBench, round = 'verify-1') {
    const record = (await b.store.record(DESIGN, `verification:${round}`))!
    const {
      failures: _failures,
      notRun: _notRun,
      startedBy: _startedBy,
      baselineSha: _baselineSha,
      ...before
    } = JSON.parse(record.payloadJson) as Record<string, unknown>
    await b.store.updateRecord(
      { ...record, version: record.version + 1, payloadJson: canonicalJson(before) },
      record.version,
    )
  }

  for (const {
    name,
    options,
    arrange,
    report,
    failures,
    notRun = [],
    newOnly,
    shorterBefore = {},
  } of CASES)
    test(`${name}: the record, the page and the reason of the stop name exactly that`, async () => {
      const b = await bench(options)
      await b.implement('build-1', report)
      arrange?.(b)
      const result = await b.verify('verify-1')
      expect(result.passed).toBe(false)
      const stored = (await b.verifications())[0]!
      expect(stored.failures).toEqual([...failures])
      expect(stored.notRun).toEqual([...notRun])
      expect(stored).toMatchObject({ startedBy: 'verify-change', baselineSha: 'a'.repeat(40) })
      const shown = (await b.repair())!
      expect(shown.failures).toEqual(failures.filter(repairable))
      expect(shown.forPeople).toEqual(failures.filter((failure) => !repairable(failure)))
      expect(shown.notRun).toEqual([...notRun])
      expect(shown.state).toBe(failures.some(repairable) ? 'available' : 'nothing-to-repair')
      expect(await b.verification.blockReason(DESIGN, 'verify-1', result)).toBe(
        verificationBlockReason(failures),
      )
      // The round is executed again after a crash: the list stays, and nothing is in it twice.
      expect((await b.verify('verify-1')).passed).toBe(false)
      expect((await b.verifications())[0]!.failures).toEqual([...failures])
      if (newOnly) return
      await asBefore(b)
      const before = failures.map((failure) => ({
        ...failure,
        summary: shorterBefore[failure.key] ?? failure.summary,
      }))
      expect(await listed(b)).toEqual({ failures: before, notRun: [...notRun] })
      expect((await b.repair())!.failures).toEqual(before.filter(repairable))
    })

  test('a verification that passes has an empty list, and nothing is offered', async () => {
    const b = await bench()
    await b.implement('build-1')
    expect((await b.verify('verify-1')).passed).toBe(true)
    expect((await b.verifications())[0]).toMatchObject({ failures: [], notRun: [] })
    expect(await b.repair()).toBeNull()
  })

  test('a step of an earlier record that has neither an exit code nor a timeout was not found', async () => {
    const b = await bench()
    await b.implement('build-1')
    b.world.missing.add('repo:checks/unit.js')
    await b.verify('verify-1')
    // `execution.json` did not say yet why a step had not run.
    const link = (await b.store.links(DESIGN)).find((item) => item.id.startsWith('execution:'))!
    const { artifactRef } = JSON.parse(link.payloadJson) as { artifactRef: string }
    const read = b.artifacts.read.bind(b.artifacts)
    spies.spy(b.artifacts, 'read').mockImplementation(async (reference, path) => {
      const text = await read(reference, path)
      if (reference.artifactRef !== artifactRef || path !== 'execution.json') return text
      const execution = JSON.parse(text!)
      for (const step of execution.receipt.steps) delete step.notStarted
      return JSON.stringify(execution)
    })
    await asBefore(b)
    expect((await listed(b)).failures.map((failure) => failure.kind)).toEqual(['program-missing'])
  })

  test('an earlier record whose cause is gone quotes the sentences it kept, and is never empty', async () => {
    const b = await bench()
    await b.implement('build-1')
    const gone = spies.spy(b.profiles, 'getRevision').mockResolvedValue(null)
    await b.verify('verify-1')
    gone.mockRestore()
    await asBefore(b)
    expect((await listed(b)).failures).toEqual([
      {
        key: 'other:0',
        kind: 'other',
        summary: `校验未通过或未运行：${PROFILE}`,
      },
    ])
    // One that kept no sentence either still says what to do.
    const record = (await b.store.record(DESIGN, 'verification:verify-1'))!
    const payload = JSON.parse(record.payloadJson)
    await b.store.updateRecord(
      {
        ...record,
        version: record.version + 1,
        payloadJson: canonicalJson({ ...payload, result: { ...payload.result, limitations: [] } }),
      },
      record.version,
    )
    expect((await listed(b)).failures).toEqual([
      { key: 'other:0', kind: 'other', summary: '这次验证没有留下原因，请重新验证候选。' },
    ])
  })

  test('a verification that is asked again says what changed since, and forgets it when that is over', async () => {
    const b = await bench()
    await b.implement('build-1')
    expect((await b.verify('verify-1')).passed).toBe(true)
    b.world.environment = 'environment-2'
    expect((await b.verify('verify-1')).passed).toBe(false)
    expect((await b.verifications())[0]!.failures).toEqual([
      {
        key: 'environment-changed',
        kind: 'environment-changed',
        summary: '校验环境和上次不同，要重新验证候选',
      },
    ])
    b.world.environment = 'environment-1'
    expect((await b.verify('verify-1')).passed).toBe(true)
    expect((await b.verifications())[0]!.failures).toEqual([])

    const files = b.artifacts.files.bind(b.artifacts)
    const structure = (await b.store.links(DESIGN)).find(
      (link) => link.id === 'structure:verify-1',
    )!
    const { artifactRef } = JSON.parse(structure.payloadJson) as { artifactRef: string }
    const gone = spies.spy(b.artifacts, 'files').mockImplementation(async (reference) => {
      if (reference.artifactRef === artifactRef) throw new Error('gone')
      return await files(reference)
    })
    expect((await b.verify('verify-1')).passed).toBe(false)
    expect((await b.verifications())[0]!.failures).toEqual([
      {
        key: 'evidence-unreadable:structure:verify-1',
        kind: 'evidence-unreadable',
        summary: '存下的校验证据暂不可读：structure:verify-1',
      },
    ])
    gone.mockRestore()
    expect((await b.verify('verify-1')).passed).toBe(true)
    expect((await b.verifications())[0]!.failures).toEqual([])
  })

  test('a limitation that somebody rules on leaves the list when that verification is asked again', async () => {
    const b = await bench()
    const limitations = ['没有写文档']
    await b.implement('build-1', bookingReport({ limitations }))
    expect((await b.verify('verify-1')).passed).toBe(false)
    const proposal = await codeFeedbackProposal(b, b.approved.basis, 'build-1', limitations)
    await limitationReviewCommand(b)(
      DESIGN,
      proposal.id,
      { requestId: 'ruling', comment: '这次不要文档' },
      'owner',
    )
    expect((await b.verify('verify-1')).passed).toBe(true)
    expect((await b.verifications())[0]!.failures).toEqual([])
  })

  test('what a repeated verification does not look at again stays in the list', async () => {
    const b = await bench()
    await b.implement('build-1')
    b.world.answers.unit = { exitCode: 7 }
    await b.verify('verify-1')
    b.world.environment = 'environment-2'
    await b.verify('verify-1')
    const stored = (await b.verifications())[0]!
    expect(stored.failures!.map((failure) => failure.kind)).toEqual([
      'step-failed',
      'environment-changed',
    ])
    expect(stored.notRun).toEqual(LINT_NOT_RUN)
  })

  test('a person who judges a check changes the list at once, without another verification', async () => {
    const b = await bench({ design: manually })
    await b.implement('build-1')
    expect((await b.verify('verify-1')).passed).toBe(false)
    // An acceptance is given after the verification, so the record must not say anything about it.
    expect((await b.verifications())[0]!.failures).toEqual([])
    const shown = async () => {
      const { state, failures, forPeople } = (await b.repair())!
      return {
        state,
        failures: failures.map((f) => f.summary),
        forPeople: forPeople.map((f) => f.summary),
      }
    }
    expect(await shown()).toEqual({
      state: 'nothing-to-repair',
      failures: [],
      forPeople: ['还没有人工验收：并发只有一笔成功'],
    })
    await b.accept('unique', 'inconclusive', '看不出来')
    expect(await shown()).toEqual({
      state: 'nothing-to-repair',
      failures: [],
      forPeople: ['人工验收没有结论：并发只有一笔成功；意见：看不出来'],
    })
    await b.accept('unique', 'failed', '两笔都成功了')
    expect(await shown()).toEqual({
      state: 'available',
      failures: ['人工验收不通过：并发只有一笔成功；意见：两笔都成功了'],
      forPeople: [],
    })
    // Only a new verification can use the acceptance; until then the list says so instead of being empty.
    await b.accept('unique', 'passed', '已经改好')
    expect(await shown()).toEqual({
      state: 'nothing-to-repair',
      failures: [],
      forPeople: ['人工验收已经补齐，请重新验证候选。'],
    })
  })

  test('an acceptance of another candidate does not count, and an unconfirmed expectation is for a person', async () => {
    const b = await bench({
      version: 2,
      design: (document) => {
        manually(document)
        const [check] = document.obligations
        if (check!.stage) check!.expectation!.pending = '并发多少算并发'
      },
    })
    await b.implement('build-1')
    await b.verify('verify-1')
    await b.accept('unique', 'failed', '两笔都成功了')
    expect((await b.repair())!.failures.map((failure) => failure.kind)).toEqual([
      'acceptance-failed',
    ])
    b.world.files['src/booking.js'] = 'export const reserve = () => 1\n'
    await b.verify('verify-2')
    expect((await b.repair())!.failures).toEqual([])
    expect((await b.repair())!.forPeople).toEqual([
      {
        key: 'expectation-unconfirmed:unique',
        kind: 'expectation-unconfirmed',
        summary: '验收的预期还没有确认：并发只有一笔成功',
      },
    ])
  })

  test('a workspace that gives no candidate leaves a record that every reader of candidates passes over', async () => {
    const b = await bench()
    await b.implement('build-1')
    b.world.answers.unit = { exitCode: 7 }
    await b.verify('verify-1')
    b.world.refusal = { code: 'overlay-symlink', detail: 'bin/tool' }
    const refused = await b.verify('verify-2')
    expect(refused).toEqual({
      candidateRef: null,
      candidateTreeOid: null,
      evidenceIds: [],
      passed: false,
      limitations: ['overlay-symlink: bin/tool'],
    })
    expect((await b.verifications()).map((item) => item.round)).toEqual(['verify-2', 'verify-1'])
    expect((await b.repair())!.verificationId).toBe('verification:verify-2')
    // The page still shows the last candidate there was.
    expect((await b.acceptance.latestVerification(DESIGN))!.round).toBe('verify-1')
    expect((await b.acceptance.evidence(DESIGN)).repair!.failures[0]!.kind).toBe(
      'candidate-invalid',
    )
    // The same round again: its answer stands even though the workspace gives a candidate by now.
    b.world.refusal = null
    expect(await b.verify('verify-2')).toEqual(refused)
  })

  test('a candidate that is not the one to publish is refused without a record of its own', async () => {
    const b = await bench()
    await b.implement('build-1')
    const result = await b.verify('mr:moved', { expectedCandidateTreeOid: 'f'.repeat(40) })
    expect(result.passed).toBe(false)
    expect(await b.verifications()).toEqual([])
    expect(await b.verification.blockReason(DESIGN, 'mr:moved', result)).toBe(
      '候选校验未通过：待发布候选已变化，必须重新形成候选并校验。',
    )
  })
})
