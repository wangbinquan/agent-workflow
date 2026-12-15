import {
  defaultEvaluationPolicy,
  type EvaluationCase,
  type EvaluationOracle,
  type EvaluationCheckRef,
  type EvaluationSpec,
  type EvaluationOrigin,
  type EvaluationVariant,
  type EvaluationVariantKey,
  type ReviewMethodRef,
  type ReviewCheckDetail,
} from '@agent-workflow/shared'
import { term } from './ReviewMaterial'

export const evaluationBase = '/api/workflow-evaluations'
export const reportingBase = '/api/observability/evaluations'
export const groupBase = '/api/observability/capability-groups'
export const methodRef = ({ id, revision, digest }: ReviewMethodRef) => ({ id, revision, digest })
const dictionary: Record<string, [string, string]> = {
  change: ['单项改动', 'Single change'],
  upgrade: ['模型升级与精简', 'Model upgrade and simplification'],
  combined: ['组合改动', 'Combined change'],
  model: ['模型', 'Model'],
  steps: ['流程步骤', 'Steps'],
  prompt: ['提示词', 'Prompt'],
  memory: ['已确认经验', 'Confirmed experience'],
  tools: ['工具', 'Tools'],
  environment: ['运行环境', 'Runtime'],
  development: ['开发集', 'Development'],
  holdout: ['留出集', 'Holdout'],
  exploratory: ['仅探索', 'Exploratory'],
  'trial-changed': [
    '试用快照、输入或复核已变化，请重选试用',
    'Trial snapshot, input or judgment changed. Select the trial again.',
  ],
  'review-trial-unavailable': [
    '试用不可读或尚未确认，请重选',
    'Trial unavailable or unconfirmed. Select again.',
  ],
  original: ['原题', 'Original'],
  related: ['同源题', 'Related'],
  new: ['新任务', 'New task'],
  critical: ['关键问题', 'Critical'],
  advisory: ['建议', 'Advisory'],
  required: ['必查问题', 'Required'],
  stopped: ['已停止', 'Stopped'],
  stopping: ['在途结算中', 'Stopping'],
  budget: ['剩余额度不足', 'Budget exhausted'],
  'failure-limit': ['达到失败上限', 'Failure limit reached'],
  user: ['手动停止', 'Stopped by owner'],
  'retries-waived': ['已放弃剩余重试', 'Retries waived'],
  qualified: ['合格', 'Qualified'],
  consider: ['可考虑采用', 'Consider adopting'],
  'do-not-adopt': ['不建议采用', 'Do not adopt'],
  insufficient: ['证据不足', 'Insufficient evidence'],
  'not-started': ['未运行', 'Not started'],
  'awaiting-review': ['待独立复核', 'Awaiting review'],
  'missing-result': ['缺少结果', 'Missing output'],
  'oracle-changed': ['判据已变，需重判', 'Rejudge under the revised oracle'],
  unblinded: ['已解盲', 'Unblinded'],
  unresolved: ['仍有待裁决项', 'Unresolved findings'],
  'missed-required': ['漏掉必查问题', 'Required issue missed'],
  'missing-check': ['缺少强制检查回执', 'Required check missing'],
  'check-failed': ['强制检查未通过', 'Required check failed'],
  'runtime-drift': ['实测模型或环境不可核对', 'Model or runtime mismatch'],
  'holdout-short': ['独立留出族不足', 'Too few holdout families'],
  'pairs-short': ['完整配对不足', 'Incomplete pairs'],
  'multiple-changes': [
    '多个变量同时变化，只能比较组合结果',
    'Several variables changed. Results apply to the combination.',
  ],
  'environment-change': [
    '运行环境有变化，无法直接归因',
    'The runtime changed. Attribution is uncertain.',
  ],
  'theme-related': [
    '主题原题或派生题请标为原题或同源，并移出留出集',
    'Mark the theme example or its descendant as original or related and remove it from holdout.',
  ],
  'combined-only': [
    '缺少 B，只能解释组合变化',
    'Without B, only the combined change can be assessed',
  ],
  'price-unknown': ['缺少完整单价，无法估算费用', 'Incomplete prices, estimate unavailable'],
  'price-drift': ['结算价格版本有变化', 'Price revision changed'],
  'budget-partial': [
    '总预算可能不足以覆盖全部尝试，余额不足时停止派发',
    'Budget may not cover every attempt. Dispatch stops when exhausted.',
  ],
  'budget-too-small': ['总预算至少要覆盖一次运行', 'Reserve at least one attempt'],
  'required-step-removed': ['缺少强制步骤或断言', 'Required step or assertion removed'],
  'method-unavailable': ['无法隔离执行', 'Cannot replay this method'],
  'baseline-edited': ['请保留原基线', 'Keep the original baseline'],
  'input-not-rendered': ['未引用 reviewSample', 'Missing reviewSample input'],
  'model-only': ['B 只能更换模型', 'Change only the model in B'],
  'simplification-only': [
    'C 需要在 B 的基础上减少步骤，或缩短提示。其他设置须保持一致。',
    'Use fewer steps or shorter instructions for C. Keep the other settings from B.',
  ],
  'incomplete-square': [
    'D 需沿用原模型和 C 的流程',
    'D needs the original model and the C workflow',
  ],
  'unchanged-variant': ['与基线没有实际差异', 'No difference from A'],
  'undeclared-dimension': ['有未声明的变化', 'Undeclared change'],
  'unused-dimension': ['声明的改动未发生', 'No actual change in this dimension'],
  'remove-exactly-once': [
    '待删原文必须唯一且保留输入占位符',
    'Match one exact passage and keep input placeholders',
  ],
  'family-split': ['同一来源族分在不同组', 'One family spans partitions'],
  'used-for-tuning': [
    '看过答案并用于调参，整族转入开发集',
    'Tuned on these answers. Move the family to development.',
  ],
  'unknown-origin': ['来源不明，仅可探索', 'Unknown source, use exploratory only'],
  'holdout-relation': ['留出集需未参与调整的新任务', 'Use untouched new tasks for holdout'],
  'pre-fix-required': [
    '请确认修复前版本并选择可读文件',
    'Verify the pre-fix version and select readable files',
  ],
  'answer-in-path': ['文件路径含判据', 'Oracle content found in a file path'],
  'material-unavailable': [
    '原始材料不完整，无法核对',
    'Frozen materials unavailable for comparison',
  ],
  'oracle-material-conflict': [
    '修订判据与原执行材料无法独立核验',
    'Revised oracle cannot be evaluated independently of the original run',
  ],
  'qualification-regression': ['首轮合格数净减少', 'Net loss of first-attempt qualifications'],
  'answer-in-input': ['执行材料含判据或修复内容', 'Oracle or fix detected in execution input'],
  'answer-in-method': ['提示包含判定端材料', 'Oracle content found in prompts'],
  'snapshot-unavailable': ['无法重建快照', 'Snapshot unavailable'],
  'check-related': [
    '原题及同源任务不能标为新题',
    'A referenced task or relative cannot be a new task',
  ],
  'check-repository': ['请选择检查所属仓库', 'Select the source repository'],
  'experience-contamination': ['经验与留出题同源', 'Experience overlaps the holdout family'],
  'experience-needs-development': [
    '先把该检查作为开发题导入',
    'Import this check as a development sample first',
  ],
  'dataset-revision-conflict': [
    '题集内容已变，请递增题集版本',
    'Increment the dataset revision for changed materials',
  ],
  'review-method-changed': [
    '工作流或 Agent 已变，请重新选择',
    'Workflow or agent changed. Select it again.',
  ],
  'independent-reviewer': ['请选择另一名在用成员独立复核', 'Choose a different active reviewer'],
  provisional: ['尚在运行，仅显示临时进度', 'Running, progress only'],
  'zero-qualified': ['没有首轮合格项', 'No qualified first attempts'],
  'cost-missing': ['缺少费用记录', 'Cost gaps'],
  'time-missing': ['未确认人工用时', 'Missing review time'],
  'critical-regression': ['关键漏检增加', 'More critical misses'],
  'new-critical-miss': ['出现新的关键漏检', 'New critical misses'],
  'required-regression': ['必查项出现退化', 'Required checks regressed'],
  'false-positive-regression': ['新增误报超出界限', 'False positives above threshold'],
  gain: ['有改善', 'Improved'],
  regression: ['有退化', 'Regressed'],
  'no-gain': ['没有明确改善', 'No clear improvement'],
  'no-holdout-gain': ['独立新题未见收益，暂不推广', 'No gain on independent holdout cases'],
  'holdout-inconclusive': ['独立新题的证据不足', 'Inconclusive holdout results'],
  'no-evaluation': ['尚未试验', 'Not evaluated'],
  outdated: ['仅有过期报告', 'Older reports only'],
  'unknown-version': ['实际修订未知', 'Revision unknown'],
  unconfirmed: ['缺可比报告', 'Not comparable yet'],
  comparable: ['有可比报告', 'Comparable evidence'],
  unsupported: ['仅过程事实', 'Process facts only'],
  'digital-employee': ['数字员工', 'Digital employee'],
  workgroup: ['工作组', 'Workgroup'],
  agent: ['智能体', 'Agent'],
  AB: ['基线与候选', 'Baseline and candidate'],
  BC: ['精简流程', 'Simplification'],
  AD: ['原模型精简', 'Simplify on original model'],
  DC: ['精简后换模型', 'Upgrade after simplification'],
  AC: ['组合影响', 'Combined effect'],
  first: ['首轮', 'First'],
  final: ['最终', 'Final'],
  paired: ['完整配对', 'Complete pairs'],
}
export const label = (zh: boolean, key: string) => dictionary[key]?.[zh ? 0 : 1] ?? term(zh, key)
export const options = <T extends string>(zh: boolean, keys: readonly T[]) =>
  keys.map((value) => ({ value, label: label(zh, value) }))
export function initialOracle(owner: string): EvaluationOracle {
  return {
    owner,
    version: 1,
    applies: '',
    basis: '',
    normal: false,
    issues: [{ id: 'issue-1', severity: 'critical', description: '' }],
    requiredChecks: [],
  }
}
export function initialCase(owner: string, n: number): EvaluationCase {
  return {
    key: 'Q' + n,
    title: '',
    family: '',
    partition: 'development',
    scenario: '',
    input: '',
    preFixVerified: false,
    relation: 'unknown',
    usedForTuning: false,
    target: { taskId: '', repoId: '', paths: [] },
    oracle: initialOracle(owner),
  }
}
export function importCase(item: EvaluationCase, row: ReviewCheckDetail, ref: EvaluationCheckRef) {
  const source = row.sources[0],
    content = row.revisions.find((v) => v.revision === ref.revision)?.content
  const trial = ref.trial
    ? row.trials.find(
        (t) =>
          t.id === ref.trial!.id &&
          t.revision === ref.revision &&
          t.target.digest === ref.trial!.digest &&
          t.judgments.length === ref.trial!.sequence &&
          t.judgments.at(-1)?.confirmed &&
          t.judgments.at(-1)?.effective !== 'unverified' &&
          !t.stale,
      )
    : undefined
  if (!content || !source || (ref.trial && !trial)) return item
  const last = trial?.judgments.at(-1)
  const normal = last?.effective === 'no-issue' || last?.effective === 'false-positive'
  const noOracle = last?.effective === 'not-applicable' || last?.effective === 'design-change'
  const original = !trial || row.sources.some((s) => s.taskId === trial.target.taskId)
  return {
    ...item,
    checkRef: ref,
    title: content.name,
    scenario: content.name,
    partition: 'development' as const,
    relation: original ? ('original' as const) : ('related' as const),
    usedForTuning: item.usedForTuning,
    target: {
      repoId: row.repoId,
      taskId: trial?.target.taskId ?? (source.sourceCaseId ? '' : source.taskId),
      paths: trial?.target.paths ?? [],
    },
    preFixVerified: false,
    family: item.family || row.id,
    input: content.counterexample,
    oracle: {
      ...item.oracle,
      normal,
      applies: content.applies,
      basis: noOracle ? '' : last?.independentExpectation || content.expectationSource,
      issues:
        normal || noOracle
          ? []
          : [
              {
                id: 'issue-1',
                severity: 'critical' as const,
                description: last?.observedFailure || content.expected,
              },
            ],
    },
  }
}
const blank = (key: EvaluationVariantKey, method?: ReviewMethodRef): EvaluationVariant => ({
  key,
  add: '',
  remove: '',
  method: method ? methodRef(method) : { id: '', revision: 0, digest: '' },
})
export function comparableRevisions(
  id: string,
  revisions: (number | null)[],
  methods: Array<ReviewMethodRef & { limitations: string[] }>,
) {
  return revisions.filter(
    (r): r is number =>
      r !== null && methods.some((v) => v.id === id && v.revision === r && !v.limitations.length),
  )
}
export function initialPlan(
  owner: string,
  method?: ReviewMethodRef,
  origin?: EvaluationOrigin,
): EvaluationSpec {
  const item = initialCase(owner, 1)
  return {
    name: origin?.theme.slice(0, 120) ?? '',
    datasetId: 'set-' + crypto.randomUUID().slice(0, 8),
    datasetRevision: 1,
    reviewerId: '',
    ...(origin ? { origin } : {}),
    template: 'change',
    declared: ['prompt'],
    variants: [blank('A', method), blank('B', method)],
    cases: [item],
    policy: defaultEvaluationPolicy(),
  }
}
export function applyTemplate(
  spec: EvaluationSpec,
  template: EvaluationSpec['template'],
  withD = false,
): EvaluationSpec {
  const a = spec.variants[0]!,
    b = spec.variants.find((v) => v.key === 'B') ?? blank('B', a.method)
  const c = spec.variants.find((v) => v.key === 'C') ?? blank('C', b.method)
  const d = spec.variants.find((v) => v.key === 'D') ?? {
    ...blank('D', a.method),
    add: c.add,
    remove: c.remove,
  }
  return {
    ...spec,
    template,
    declared: template === 'change' ? ['prompt'] : ['model', 'prompt'],
    variants:
      template === 'change'
        ? [a, b]
        : template === 'combined'
          ? [a, c]
          : withD
            ? [a, blank('B', b.method), c, d]
            : [a, blank('B', b.method), c],
  }
}
export function updateVariant(spec: EvaluationSpec, next: EvaluationVariant) {
  const before = spec.variants.find((v) => v.key === next.key)!
  // Track explicit editor actions, not mere permissions carried over from a copied plan.
  const declared = new Set(spec.declared)
  if (spec.template === 'change' && next.key === 'B') {
    if (!before.experience && next.experience) {
      if (
        !next.add.trim() &&
        !next.remove &&
        next.method.digest === spec.variants[0]?.method.digest &&
        declared.size === 1
      )
        declared.delete('prompt')
      declared.add('memory')
    }
    if (before.experience && !next.experience) {
      declared.delete('memory')
      if (!declared.size) declared.add('prompt')
    }
    if (
      (next.add !== before.add || next.remove !== before.remove) &&
      (next.add.trim() || next.remove)
    )
      declared.add('prompt')
  }
  return {
    ...spec,
    declared: [...declared],
    variants: spec.variants.map((v) => {
      if (v.key === next.key) return next
      if (next.key === 'A' && (!v.method.id || v.method.digest === before.method.digest))
        return { ...v, method: next.method }
      if (
        spec.template === 'upgrade' &&
        next.key === 'B' &&
        v.key === 'C' &&
        v.method.digest === before.method.digest
      )
        return { ...v, method: next.method }
      if (
        spec.template === 'upgrade' &&
        next.key === 'C' &&
        v.key === 'D' &&
        v.add === before.add &&
        v.remove === before.remove
      )
        return { ...v, add: next.add, remove: next.remove }
      return v
    }),
  }
}
export const activeStatus = (status: string) => ['queued', 'running', 'stopping'].includes(status)
export const money = (amount: number | null) =>
  amount === null
    ? '—'
    : '¥' + Number(amount.toFixed(9)).toLocaleString(undefined, { maximumFractionDigits: 9 })
export const duration = (ms: number | null) =>
  ms === null ? '—' : Number((ms / 1000).toFixed(2)) + ' s'
