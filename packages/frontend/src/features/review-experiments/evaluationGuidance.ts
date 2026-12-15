import {
  EvaluationCaseSchema,
  EvaluationSpecSchema,
  type EvaluationCase,
  type EvaluationSpec,
} from '@agent-workflow/shared'

export type EvaluationAnchor = (field: string) => string

export interface EvaluationGap {
  field: string
  label: string
  sample?: string
}

// Keep validation in the shared contract. Convert its paths to controls in reading
// order and show just the first outstanding action per sample, even for long sets.
const sampleFields = [
  ['title', '题目名称', 'Case name'],
  ['scenario', '场景', 'Scenario'],
  ['family', '来源族', 'Source family'],
  ['target.taskId', '来源任务', 'Source task'],
  ['target.repoId', '仓库', 'Repository'],
  ['target.paths', '候选文件', 'Candidate files'],
  ['input', '执行端输入', 'Execution input'],
  ['preFixVerified', '确认修复前材料', 'Confirm pre-fix materials'],
  ['oracle.version', '判据版本', 'Oracle revision'],
  ['oracle.owner', '判据负责人', 'Oracle owner'],
  ['oracle.applies', '适用条件', 'Applicability'],
  ['oracle.basis', '独立判断依据', 'Independent reference'],
  ['oracle.issues', '预期发现', 'Expected finding'],
  ['oracle.requiredChecks', '强制检查编号', 'Required check IDs'],
] as const

export function sampleGap(item: EvaluationCase, zh: boolean): EvaluationGap | undefined {
  const result = EvaluationCaseSchema.safeParse(item)
  const issues = result.error?.issues ?? []
  if (result.success && item.target.paths.length && item.preFixVerified) return
  const gap = (field: string, text: string) => ({
    sample: item.key,
    field,
    label: item.key + ' · ' + text,
  })
  for (const [field, cn, en] of sampleFields) {
    const issue = issues.find((i) => {
      const path = i.path.map(String).join('.')
      return path === field || path.startsWith(field + '.')
    })
    if (
      issue ||
      (field === 'target.paths' && !item.target.paths.length) ||
      (field === 'preFixVerified' && !item.preFixVerified)
    ) {
      const suffix = field === 'oracle.issues' ? '.' + String(issue?.path[2] ?? 0) : ''
      return gap(field + suffix, zh ? cn : en)
    }
  }
  return gap('oracle.requiredChecks', zh ? '检查判据与编号' : 'Check the reference and IDs')
}

const limits: Record<string, [string, string]> = {
  repeats: ['每题重复次数', 'Repeats per case'],
  retries: ['每格额外重试上限', 'Extra retries per cell'],
  stopAfterFailures: ['失败停止条件', 'Stop after failures'],
  maxDurationMs: ['每次限时', 'Seconds per run'],
  maxTotalTokens: ['每次 Token 上限', 'Tokens per run'],
  totalDurationMs: ['总时长上限', 'Total seconds'],
  totalTokens: ['总 Token 上限', 'Total token limit'],
  minHoldout: ['最少留出族', 'Minimum holdout families'],
  minPairs: ['最少完整配对', 'Minimum complete pairs'],
  maxAdditionalCriticalMisses: ['新增关键漏检上限', 'Additional critical misses'],
  maxAdditionalFalsePositives: ['新增误报上限', 'Additional false positives'],
}

export function evaluationGaps(value: EvaluationSpec, step: number, user: string, zh: boolean) {
  const gaps: EvaluationGap[] = []
  const add = (field: string, cn: string, en: string) => {
    gaps.push({ field, label: zh ? cn : en })
  }
  if (step === 1) {
    if (!value.datasetId.trim() || value.datasetId.length > 200)
      add('datasetId', '题集编号', 'Dataset ID')
    if (!Number.isInteger(value.datasetRevision) || value.datasetRevision < 1)
      add('datasetRevision', '题集版本', 'Dataset revision')
    for (const sample of value.cases) {
      const gap = sampleGap(sample, zh)
      if (gap) gaps.push(gap)
    }
    return gaps
  }
  const issues = EvaluationSpecSchema.safeParse(value).error?.issues ?? []
  if (step === 0) {
    if (!value.name.trim() || value.name.length > 200) add('name', '批次名称', 'Evaluation name')
    for (const [index, row] of value.variants.entries()) {
      const issue = issues.find((i) => i.path[0] === 'variants' && i.path[1] === index)
      if (!issue) continue
      const field = issue.path[2]
      const key = row.key + ' · '
      if (field === 'add' || field === 'remove')
        add(row.key + '.' + field, key + '提示长度', key + 'Instruction length')
      else add(row.key, key + '检视工作流', key + 'Review workflow')
    }
    if (value.variants.some((r) => r.experience) && !value.declared.includes('memory'))
      add('declared', '请声明已确认经验', 'Declare confirmed experience')
    else if (
      value.variants.some((r) => r.add.trim() || r.remove) &&
      !value.declared.includes('prompt')
    )
      add('declared', '请声明提示词改动', 'Declare prompt edits')
    else if (!value.declared.length) add('declared', '允许变化的内容', 'Declared variables')
    if (issues.some((i) => i.path[1] === 'requiredSteps'))
      add('requiredSteps', '必须保留的步骤或断言', 'Required steps or assertions')
    return gaps
  }
  if (!value.reviewerId.trim() || value.reviewerId === user || value.reviewerId.length > 200)
    add('reviewerId', '另选一名复核人', 'Select a different reviewer')
  for (const issue of issues) {
    if (issue.path[0] === 'reviewerId') continue
    const key = String(issue.path.at(-1))
    const text = limits[key]
    if (text) add(key, text[0], text[1])
    else if (!gaps.some((g) => g.field === 'previous'))
      add('previous', '返回前两步核对方案', 'Check the previous steps')
  }
  return gaps
}
