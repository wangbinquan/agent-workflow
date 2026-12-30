// What a verification of the whole candidate lacked: one list for its record, the page, the reason a task stopped with
// and the next implementation round. Every item is decided from facts; no sentence is ever read back.
import type {
  GraphImplementationBasis,
  GraphObligation,
  GraphRepairOmission,
  GraphToolFailureKind,
  GraphVerificationFailure,
  GraphVerificationFailureKind,
  GraphVerificationRepair,
} from '@agent-workflow/shared'

const REPAIRABLE: ReadonlySet<GraphVerificationFailureKind> = new Set<GraphToolFailureKind>([
  'candidate-invalid',
  'step-failed',
  'step-timeout',
  'program-missing',
  'program-not-started',
  'behavior-failed',
  'trace-invalid',
  'requirement-untraced',
  'test-reference-missing',
  'acceptance-failed',
])

/** What one repair round gets at most; whatever does not fit is named, never dropped silently. */
export const REPAIR_LIMITS = {
  failures: 50,
  earlierReports: 10,
  files: 64,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  textBytes: 512 * 1024,
} as const

const SUMMARY_LIMIT = 400
const REASON_LIMIT = 2_000
const REASON_ITEMS = 5

export type GraphNotRunStep = GraphVerificationRepair['notRun'][number]
type ExecutionVerification = Extract<GraphObligation['verification'], { kind: 'execution' }>
type ProfileRef = ExecutionVerification['profileRef']

/** One check of the design that a verification profile answers. */
export interface GraphExecutionCheck {
  readonly id: string
  readonly statement: string
  readonly verification: ExecutionVerification
}

/** What `execution.json` keeps of one profile. */
export interface GraphProfileExecution {
  readonly receipt: {
    readonly steps: readonly {
      readonly stepId: string
      readonly ok: boolean
      readonly exitCode: number | null
      readonly timedOut: boolean
      readonly notStarted?: 'missing' | 'failed' | undefined
    }[]
  } | null
  readonly behavior: readonly {
    readonly result: 'passed' | 'failed' | 'inconclusive' | 'not-run'
    readonly limitations: readonly string[]
    readonly cases: readonly { readonly passed: boolean }[]
  }[]
  readonly testReferencesChecked: boolean
}

export interface GraphProfileFacts {
  /** `id@revision`: the same whatever the profile is called later. */
  readonly key: string
  /** `name@revision`, as people know it. */
  readonly label: string
  readonly checks: readonly GraphExecutionCheck[]
  /** The steps of exactly this version, in order; null when it is not available. */
  readonly steps: readonly { readonly stepId: string; readonly programRef: string }[] | null
  /** Null when its stored record cannot be read. */
  readonly execution: GraphProfileExecution | null
}

export interface GraphVerificationFacts {
  readonly basis: GraphImplementationBasis
  /** The report's traces, in its order. */
  readonly traces: readonly { readonly elementId: string; readonly path: string }[]
  /** Those of them that were found in the candidate, by their place in the report. */
  readonly checkedTraces: ReadonlyMap<number, CheckedTrace>
  /** What each of the others names in vain. Records of earlier versions do not say it. */
  readonly traceGaps?: ReadonlyMap<number, readonly string[]>
  /** The limitations of the report that nobody has ruled on. */
  readonly limitations: readonly string[]
  readonly structure: readonly {
    readonly code: string
    readonly subjectId: string
    readonly detail: string
  }[]
  readonly environmentKnown: boolean
  readonly profiles: readonly GraphProfileFacts[]
}
interface CheckedTrace {
  readonly elementId: string
  readonly testRef: string | null
}

export const repairable = (failure: Pick<GraphVerificationFailure, 'kind'>): boolean =>
  REPAIRABLE.has(failure.kind)

/** Cuts a text without leaving half of a surrogate pair behind. */
export function cutText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const last = text.charCodeAt(limit - 2)
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 2 : limit - 1
  return `${text.slice(0, end)}…`
}

export function verificationFailure(
  kind: GraphVerificationFailureKind,
  summary: string,
  at: {
    /** What the item is about when it is not a step: a requirement, a check, a place in a list. */
    readonly subject?: string
    readonly profile?: Pick<GraphProfileFacts, 'key' | 'label'>
    readonly step?: string
    readonly exitCode?: number
  } = {},
): GraphVerificationFailure {
  return {
    key: [at.profile?.key, at.step, at.subject]
      .filter((part) => part !== undefined)
      .reduce<string>((key, part) => `${key}:${part}`, kind),
    kind,
    summary: cutText(summary, SUMMARY_LIMIT),
    ...(at.profile === undefined ? {} : { profile: at.profile.label }),
    ...(at.step === undefined ? {} : { step: at.step }),
    ...(at.exitCode === undefined ? {} : { exitCode: at.exitCode }),
  }
}

const CANDIDATE_REASONS: Readonly<Record<string, (detail: string) => string>> = {
  'candidate-empty': () => '与基线相比没有任何改动',
  'candidate-forbidden-path': (detail) => `改动了不许写的路径 ${detail}`,
  'overlay-symlink': (detail) => `留下了符号链接 ${detail}`,
  'upload-entry-missing-from-diff': (detail) => `改动里没有上传的文件 ${detail}`,
  'upload-preserve-digest-mismatch': (detail) => `不许改的上传文件 ${detail} 内容变了`,
  'upload-editable-target-missing': (detail) => `上传的文件 ${detail} 不见了`,
  'upload-already-present-changed': (detail) => `仓库里已有的上传文件 ${detail} 被改动了`,
}
/** Why the workspace gave no candidate. Any other reason is the platform's own, so the tool cannot repair it. */
export function candidateFailure(code: string, detail: string): GraphVerificationFailure {
  const reason = CANDIDATE_REASONS[code]
  return reason
    ? verificationFailure('candidate-invalid', `没有形成候选：${reason(detail)}`, { subject: code })
    : verificationFailure('other', `没有形成候选：${code}: ${detail}`, { subject: code })
}

/** The profiles the approved checks name, each with the checks it answers. */
export function verificationProfiles(
  basis: Pick<GraphImplementationBasis, 'document' | 'obligationIds'>,
): readonly {
  readonly key: string
  readonly ref: ProfileRef
  readonly checks: readonly GraphExecutionCheck[]
}[] {
  const profiles = new Map<
    string,
    { key: string; ref: ProfileRef; checks: GraphExecutionCheck[] }
  >()
  for (const obligation of basis.document.obligations) {
    const { id, statement, verification } = obligation
    if (!basis.obligationIds.includes(id) || verification.kind !== 'execution') continue
    const ref = verification.profileRef
    const key = `${ref.id}@${ref.revision}`
    const profile = profiles.get(key) ?? { key, ref, checks: [] }
    profile.ref = ref
    profile.checks.push({ id, statement, verification })
    profiles.set(key, profile)
  }
  return [...profiles.values()]
}

/** What a trace names in vain: everything at once, so that one round can correct it. Empty for a trace that holds. */
export function traceGaps(
  trace: {
    readonly elementId: string
    readonly obligationId: string | null
    readonly path: string
    readonly symbol: string | null
    readonly testRef: string | null
  },
  basis: Pick<GraphImplementationBasis, 'document' | 'includedElementIds' | 'obligationIds'>,
  /** The text of a file of the candidate; null when it has no such text file. */
  textOf: (path: string) => string | null,
): string[] {
  const { elementId, obligationId, path, symbol, testRef } = trace
  const gaps: string[] = []
  if (
    !basis.includedElementIds.includes(elementId) ||
    !basis.document.elements.some((element) => element.id === elementId)
  )
    gaps.push(`批准的依据里没有 ${elementId}`)
  const text = textOf(path)
  if (text === null) gaps.push(`候选里没有文本文件 ${path}`)
  else if (symbol && !text.includes(symbol)) gaps.push(`${path} 里没有 ${symbol}`)
  if (testRef) {
    const [testPath = '', ...name] = testRef.split('#')
    const test = textOf(testPath)
    const testName = name.join('#')
    if (test === null) gaps.push(`候选里没有测试文件 ${testPath}`)
    else if (!test.includes(testName)) gaps.push(`${testPath} 里没有测试 ${testName}`)
  }
  if (obligationId && !basis.obligationIds.includes(obligationId))
    gaps.push(`批准的依据里没有核对 ${obligationId}`)
  return gaps
}

/** A checked named test also locates its file. A trace that names only the file proves no particular test. */
export function checkedTestRefs(traces: Iterable<CheckedTrace>): ReadonlySet<string> {
  const refs = new Set<string>()
  for (const { testRef } of traces)
    if (testRef) {
      refs.add(testRef)
      refs.add(testRef.split('#')[0]!)
    }
  return refs
}

/** The approved requirements that no checked trace answers. */
export function untracedRequirements(
  basis: Pick<GraphImplementationBasis, 'document' | 'includedElementIds'>,
  traces: Iterable<CheckedTrace>,
) {
  const traced = new Set([...traces].map((trace) => trace.elementId))
  return basis.document.elements.filter(
    (element) =>
      element.kind === 'requirement' &&
      basis.includedElementIds.includes(element.id) &&
      !traced.has(element.id),
  )
}

/** What the report leaves open and nobody has ruled on. */
export const limitationFailures = (limitations: readonly string[]): GraphVerificationFailure[] =>
  limitations.map((limitation, index) =>
    verificationFailure('limitation-reported', `工具声明的限制：${limitation}`, {
      subject: String(index),
    }),
  )

export const profileUnavailable = (
  profile: Pick<GraphProfileFacts, 'key' | 'label'>,
): GraphVerificationFailure =>
  verificationFailure('profile-unavailable', `批准的校验方案 ${profile.label} 暂不可用`, {
    profile,
  })

/** Everything a verification found lacking, except the acceptances: people give those afterwards. */
export function verificationFailures(facts: GraphVerificationFacts): {
  readonly failures: GraphVerificationFailure[]
  readonly notRun: GraphNotRunStep[]
} {
  const checked = [...facts.checkedTraces.values()]
  const tests = checkedTestRefs(checked)
  const profiles = facts.profiles.map((profile) => profileFailures(profile, tests))
  return {
    failures: [
      ...profiles.flatMap((profile) => profile.failures),
      ...facts.traces.flatMap(({ elementId, path }, index) => {
        if (facts.checkedTraces.has(index)) return []
        const gaps = facts.traceGaps?.get(index)
        return [
          verificationFailure(
            'trace-invalid',
            `追溯在候选里对不上：${elementId} → ${path}${gaps ? `（${gaps.join('，')}）` : ''}`,
            { subject: String(index) },
          ),
        ]
      }),
      ...untracedRequirements(facts.basis, checked).map(({ id, label }) =>
        verificationFailure('requirement-untraced', `需求没有有效的代码追溯：${label}（${id}）`, {
          subject: id,
        }),
      ),
      ...limitationFailures(facts.limitations),
      ...facts.structure.map(({ code, subjectId, detail }, index) =>
        verificationFailure('structure-invalid', `设计结构有问题：${code} ${subjectId} ${detail}`, {
          subject: String(index),
        }),
      ),
      ...(facts.environmentKnown
        ? []
        : [verificationFailure('environment-unknown', '执行端没有提供环境快照')]),
    ],
    notRun: profiles.flatMap((profile) => profile.notRun),
  }
}

function profileFailures(profile: GraphProfileFacts, tests: ReadonlySet<string>) {
  const { label, checks, steps, execution } = profile
  // Two checks can name the same test; it is missing once.
  const failures = new Map<string, GraphVerificationFailure>()
  const notRun: GraphNotRunStep[] = []
  const add = (
    kind: GraphVerificationFailureKind,
    summary: string,
    at: { subject?: string; step?: string; exitCode?: number } = {},
  ) => {
    const item = verificationFailure(kind, summary, { ...at, profile })
    failures.set(item.key, item)
  }
  if (execution === null) {
    add('evidence-unreadable', `${label} 的执行记录暂不可读`)
    return { failures: [...failures.values()], notRun }
  }
  if (!steps?.length) {
    const item = profileUnavailable(profile)
    failures.set(item.key, item)
  }
  if (!execution.testReferencesChecked)
    for (const { id, statement, verification } of checks) {
      if (!verification.testRefs.length)
        add('check-names-no-test', `设计里的核对没有点名测试，${label} 没有运行：${statement}`, {
          subject: id,
        })
      for (const test of verification.testRefs)
        if (!tests.has(test))
          add(
            'test-reference-missing',
            `没有一条对得上的追溯点名测试 ${test}（只写在 testRefs 里不算），${label} 没有运行`,
            { subject: test },
          )
    }
  for (const { stepId: step, ok, exitCode, timedOut, notStarted } of execution.receipt?.steps ??
    []) {
    if (ok) continue
    const program = steps?.find((item) => item.stepId === step)?.programRef ?? ''
    if (timedOut) add('step-timeout', `${label} 步骤 ${step} 超时`, { step })
    else if (exitCode !== null)
      add('step-failed', `${label} 步骤 ${step} 退出码 ${exitCode}`, { step, exitCode })
    else if (notStarted === 'failed')
      add('program-not-started', `${label} 步骤 ${step} 的脚本 ${program} 启动不了`, { step })
    else add('program-missing', `${label} 步骤 ${step} 找不到脚本 ${program}`, { step })
  }
  if (execution.receipt) {
    const ran = new Set(execution.receipt.steps.map((step) => step.stepId))
    for (const { stepId } of steps ?? [])
      if (!ran.has(stepId)) notRun.push({ profile: label, step: stepId })
  }
  const modelled = checks.filter((check) => check.verification.modelCheck)
  for (const [index, { result, limitations, cases }] of execution.behavior.entries()) {
    if (result === 'passed') continue
    const check = modelled[index]
    const subject = check?.id ?? String(index)
    const about = check?.statement ?? subject
    if (result === 'failed') {
      const wrong = cases.filter((item) => !item.passed).length
      add(
        'behavior-failed',
        `${label} 行为核对不符，${cases.length} 种情形里有 ${wrong} 种与设计不同：${about}`,
        { subject },
      )
    } else
      add(
        'behavior-inconclusive',
        // The first line says what any such check covers; the reason is behind it.
        `${label} 行为核对没有结论：${about}；${(limitations.length > 1 ? limitations.slice(1) : limitations).join('；')}`,
        { subject },
      )
  }
  return { failures: [...failures.values()], notRun }
}

/** The newest judgment of a person about exactly this candidate. */
export interface GraphAcceptanceJudgment {
  readonly result: 'passed' | 'failed' | 'inconclusive'
  readonly comment: string
  readonly readable: boolean
}

/** The approved manual checks that nobody has passed for this candidate. An item never says who judged. */
export function acceptanceFailures(
  checks: readonly {
    readonly id: string
    readonly statement: string
    /** The design says what a person should see. */
    readonly expectationConfirmed: boolean
    readonly judgment: GraphAcceptanceJudgment | null
  }[],
): GraphVerificationFailure[] {
  return checks.flatMap(({ id, statement, expectationConfirmed, judgment }) => {
    const item = (
      kind: 'acceptance-failed' | 'acceptance-pending' | 'expectation-unconfirmed',
      summary: string,
    ) => [verificationFailure(kind, summary, { subject: id })]
    const comment = judgment?.comment.trim() ? `；意见：${judgment.comment.trim()}` : ''
    if (judgment?.result === 'failed')
      return item('acceptance-failed', `人工验收不通过：${statement}${comment}`)
    if (!expectationConfirmed)
      return item('expectation-unconfirmed', `验收的预期还没有确认：${statement}`)
    if (!judgment) return item('acceptance-pending', `还没有人工验收：${statement}`)
    if (judgment.result === 'inconclusive')
      return item('acceptance-pending', `人工验收没有结论：${statement}${comment}`)
    return judgment.readable
      ? []
      : item(
          'acceptance-pending',
          `人工验收的记录暂不可读，先重新验证候选，仍读不到再重新验收：${statement}`,
        )
  })
}

/** What the tool can take first, so that a cut list still starts with it. */
export function repairableFirst(
  failures: readonly GraphVerificationFailure[],
): GraphVerificationFailure[] {
  return [
    ...failures.filter((failure) => repairable(failure)),
    ...failures.filter((failure) => !repairable(failure)),
  ]
}

/** Why the task stopped: the first items in full, the others counted. */
export function verificationBlockReason(failures: readonly GraphVerificationFailure[]): string {
  const ordered = repairableFirst(failures)
  for (let named = Math.min(REASON_ITEMS, ordered.length); ; named--) {
    const rest = ordered.length - named
    // A quoted sentence brings its own full stop.
    const items = ordered.slice(0, named).map((failure) => failure.summary.replace(/。$/, ''))
    if (rest) items.push(`另有 ${rest} 项`)
    const reason = `候选校验未通过${items.length ? `：${items.join('；')}` : ''}。`
    if (reason.length <= REASON_LIMIT) return reason
  }
}

/** A list of at most the limit; its last item counts what is not in it. */
export function listedFailures(
  failures: readonly GraphVerificationFailure[],
): GraphVerificationFailure[] {
  if (failures.length <= REPAIR_LIMITS.failures) return [...failures]
  const listed = failures.slice(0, REPAIR_LIMITS.failures - 1)
  const rest = failures.length - listed.length
  return [
    ...listed,
    verificationFailure('other', `另有 ${rest} 项没有列出`, { subject: 'not-listed' }),
  ]
}

/** Which files a repair round gets: those of the failed steps first, within the limits left by its own texts. */
export function fitRepairFiles<
  File extends { readonly path: string; readonly bytes: number; readonly failed: boolean },
>(
  files: readonly File[],
  taken: { readonly files: number; readonly bytes: number },
): { readonly placed: File[]; readonly omitted: GraphRepairOmission[] } {
  const placed: File[] = []
  const omitted: GraphRepairOmission[] = []
  let bytes = taken.bytes
  for (const file of [
    ...files.filter((item) => item.failed),
    ...files.filter((item) => !item.failed),
  ]) {
    const reason =
      file.bytes > REPAIR_LIMITS.fileBytes
        ? 'too-large'
        : taken.files + placed.length >= REPAIR_LIMITS.files ||
            bytes + file.bytes > REPAIR_LIMITS.totalBytes
          ? 'too-many'
          : null
    if (reason) omitted.push({ path: file.path, bytes: file.bytes, reason })
    else {
      placed.push(file)
      bytes += file.bytes
    }
  }
  return { placed, omitted }
}
