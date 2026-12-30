import type {
  GraphDesignDocument,
  GraphEvidenceBinding,
  GraphWatchChange,
  GraphPresentation,
  GraphTraceLink,
  GraphVerificationRepair,
  GraphViewSpec,
} from '@agent-workflow/shared'

export interface GraphWorkspaceData {
  document: GraphDesignDocument
  currentRevision: number
  decisionHistory?: GraphWatchChange['judgments']
  presentationRevision: number
  presentation: Record<string, GraphPresentation>
  host: {
    caseId: string
    delivery?: { mergeRequest: boolean; pipeline: boolean }
    state: string
    workItemRef: string | null
    executionRef: string | null
    editableClarify: { taskId: string; roundId: string } | null
  }
  revisions: { revision: number; createdAt: number }[]
  proposals: { id: string; status: string; createdAt: number }[]
  requests: { id: string; kind: string; status: string; payload: unknown; updatedAt: number }[]
  bases: { id: string; createdAt: number }[]
  executionLinks: {
    kind?: string
    taskId?: string
    workItemRef?: string
    receipt?: {
      id: string
      basisDigest: string
      taskId: string
      decision: string
      reason: string
      decidedAt: number
    }
    commitSha?: string
    publication?: { remoteRef: string; newSha: string } | null
  }[]
}
export interface GraphViewData {
  view: GraphViewSpec
  available: boolean
  renderings: {
    modelId: string
    format: 'mermaid' | 'markdown'
    source: string
    elementIndex: { renderId: string; elementId: string; label: string }[]
  }[]
  elements: GraphDesignDocument['elements']
  relations: GraphDesignDocument['relations']
  scope: {
    total: number
    completeTotal?: number
    offset: number
    limit: number
    truncated: boolean
  }
  relationScope?: {
    total: number
    completeTotal: number
    offset: number
    limit: number
    truncated: boolean
  }
}
export interface GraphEvidenceData {
  candidate?: {
    basisId: string
    basisDigest: string
    candidateTreeOid: string
    obligationIds: string[]
  } | null
  evidence: {
    evidence: GraphEvidenceBinding
    freshness: 'current' | 'stale' | 'unknown'
    reasons: string[]
  }[]
  traces: GraphTraceLink[]
  obligations: {
    obligationId: string
    state: 'passed' | 'failed' | 'pending'
    evidenceIds: string[]
  }[]
  repair: GraphVerificationRepair | null
}
export interface GraphVerificationProfile {
  id: string
  name: string
  revision: number
  digest: string
}

const collections = [
  'concerns',
  'elements',
  'relations',
  'models',
  'views',
  'sources',
  'obligations',
] as const
type GraphChangeField = 'title' | 'goals' | (typeof collections)[number]
export interface GraphDocumentChange {
  id: string
  field: GraphChangeField
  entityId?: string
  before: string
  after: string
}

export function graphChangeLabel(change: GraphDocumentChange, zh: boolean) {
  const labels: Record<GraphChangeField, [string, string]> = {
    title: ['设计标题', 'Design title'],
    goals: ['目标', 'Goals'],
    concerns: ['关注问题', 'Concern'],
    elements: ['设计元素', 'Element'],
    relations: ['关系', 'Relation'],
    models: ['语义模型', 'Model'],
    views: ['视图', 'View'],
    sources: ['来源', 'Source'],
    obligations: ['验收要求', 'Acceptance requirement'],
  }
  return `${labels[change.field][zh ? 0 : 1]}${change.entityId ? ` · ${change.entityId}` : ''}`
}

export function graphDocumentChanges(
  before: GraphDesignDocument,
  after: GraphDesignDocument,
  readSet?: readonly { id: string }[],
) {
  const changes: GraphDocumentChange[] = []
  const reads = readSet ? new Set(readSet.map((ref) => ref.id)) : null
  for (const field of ['title', 'goals'] as const) {
    if (
      (!reads || reads.has(`${before.id}:scope`)) &&
      JSON.stringify(before[field]) !== JSON.stringify(after[field])
    )
      changes.push({
        id: field,
        field,
        before: typeof before[field] === 'string' ? before[field] : before[field].join('\n'),
        after: typeof after[field] === 'string' ? after[field] : after[field].join('\n'),
      })
  }
  for (const field of collections) {
    const prior = new Map(before[field].map((value) => [value.id, value]))
    for (const next of after[field]) {
      const old = prior.get(next.id)
      if ((!old || !reads || reads.has(next.id)) && JSON.stringify(old) !== JSON.stringify(next))
        changes.push({
          id: `${field}:${next.id}`,
          field,
          entityId: next.id,
          before: old ? JSON.stringify(old, null, 2) : '—',
          after: JSON.stringify(next, null, 2),
        })
      prior.delete(next.id)
    }
    for (const old of [...prior.values()].filter((value) => !reads || reads.has(value.id)))
      changes.push({
        id: `${field}:${old.id}`,
        field,
        entityId: old.id,
        before: JSON.stringify(old, null, 2),
        after: '—',
      })
  }
  return changes
}

export interface GraphDraftConflict {
  path: string
  local: unknown
  remote: unknown
}

/** Preserve concurrent edits, requiring an explicit choice only for divergent fields. */
export function rebaseGraphDraft(
  base: GraphDesignDocument,
  draft: GraphDesignDocument,
  latest: GraphDesignDocument,
  resolutions: Record<string, 'local' | 'remote'> = {},
): { document: GraphDesignDocument; conflicts: GraphDraftConflict[] } {
  const conflicts: GraphDraftConflict[] = []
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  const merge = (before: unknown, local: unknown, remote: unknown, path: string): unknown => {
    if (equal(local, before)) return remote
    if (equal(remote, before) || equal(local, remote)) return local
    if (record(before) && record(local) && record(remote)) {
      const result: Record<string, unknown> = {}
      for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
        const value =
          key === 'revision'
            ? remote[key]
            : merge(before[key], local[key], remote[key], `${path}.${key}`)
        if (value !== undefined) result[key] = value
      }
      return result
    }
    const resolution = resolutions[path]
    if (!resolution) conflicts.push({ path, local, remote })
    return resolution === 'local' ? local : remote
  }
  const next = structuredClone(latest)
  next.title = merge(base.title, draft.title, latest.title, 'title') as string
  next.goals = merge(base.goals, draft.goals, latest.goals, 'goals') as string[]
  for (const field of collections) {
    // Original material and human answers are immutable in the design editor.
    if (field === 'sources') continue
    const before = new Map<string, unknown>(base[field].map((item) => [item.id, item]))
    const local = new Map<string, unknown>(draft[field].map((item) => [item.id, item]))
    const remote = new Map<string, unknown>(latest[field].map((item) => [item.id, item]))
    const values: unknown[] = []
    for (const id of new Set([...remote.keys(), ...local.keys()])) {
      const value = merge(before.get(id), local.get(id), remote.get(id), `${field}.${id}`)
      if (value !== undefined) values.push(value)
    }
    Object.assign(next, { [field]: values })
  }
  return { document: next, conflicts }
}

export function graphStateLabel(state: string, zh: boolean): string {
  const labels: Record<string, [string, string]> = {
    conflict: ['记录冲突', 'Conflicting receipts'],
    changed: ['已有变化', 'Changed'],
    unchanged: ['无变化', 'Unchanged'],
    removed: ['已移出', 'Removed'],
    excluded: ['未纳入', 'Excluded'],
    maintain: ['维持', 'Maintain'],
    reconsider: ['重议', 'Reconsider'],
    'needs-evidence': ['待补证', 'Needs evidence'],
    waiting: ['待观察', 'Awaiting observation'],
    inconclusive: ['无法判定', 'Inconclusive'],
    active: ['进行中', 'Active'],
    merged: ['已合入', 'Merged'],
    closed: ['已关闭', 'Closed'],
    'not-run': ['未运行', 'Not run'],
    'different-candidate-content': ['候选内容已变化', 'Candidate changed'],
    'different-implementation-basis': ['实现依据已变化', 'Implementation basis changed'],
    'different-verification-profile': ['验证配置已变化', 'Verification profile changed'],
    'different-environment': ['环境已变化', 'Environment changed'],
    'evidence-artifact-unreadable': ['产物暂不可读', 'Artifact unavailable'],
    'no-execution-receipt': ['当前候选没有执行回执', 'No execution receipt for this candidate'],
    'no-acceptance-receipt': ['当前候选没有人工验收回执', 'No manual receipt for this candidate'],
    'profile-level-only': [
      '只有整组执行回执，无法单独证明这一场景已运行。',
      'Only a profile receipt is available. It cannot prove this scenario ran.',
    ],
    'expectation-unconfirmed': ['预期或来源仍待确认', 'Expectation or source unconfirmed'],
    'needs-observation': ['需补充观察材料', 'Observation required'],
    'evidence-unavailable': ['缺少可读材料或结论', 'Missing evidence or result'],
    'mr-not-created': ['创建 MR 后观察', 'Observe after MR creation'],
    'history-unavailable': ['交付历史暂不可读', 'Delivery history unavailable'],
    'incomplete-history': ['交付历史不完整', 'Incomplete delivery history'],
    'awaiting-disposition': ['等待合入或关闭', 'Awaiting merge or closure'],
    'multiple-mrs': ['发现多个 MR', 'Multiple MRs'],
    'pipeline-running': ['流水线运行中', 'Pipeline running'],
    'pipeline-missing': ['没有该提交的流水线', 'No matching pipeline'],
    'pipeline-unavailable': ['流水线连接不可用', 'Pipeline unavailable'],
    'different-head-or-target': ['提交或目标基线已变化', 'Head or target changed'],
    'pipeline-receipt-missing': [
      '该轮未保存流水线回执',
      'No pipeline receipt was saved for this round',
    ],
    'pipeline-receipt-ambiguous': [
      '该轮有多份回执，无法确定使用哪一份',
      'Multiple receipts match this round',
    ],
    'graph-pipeline-binding': [
      '流水线清单与本次提交或目标不一致',
      'The manifest does not match this commit and target',
    ],
    'graph-pipeline-missing': ['缺少可核对的流水线清单', 'No verifiable pipeline manifest'],
    'pipeline-manifest-unavailable': [
      '暂时无法读取流水线清单',
      'The pipeline manifest could not be read',
    ],
    'pipeline-unreadable': ['流水线回执或材料不完整', 'Incomplete pipeline receipt or material'],
    'first-run-unverified': ['首次流水线尚无法核实', 'First run unverified'],
    'missing-files': ['缺少原始文件', 'Files missing'],
    'first-run-did-not-fail': ['首次流水线没有失败', 'First run did not fail'],
    'no-repair-receipt': ['缺少修复及后继提交记录', 'Missing repair and next commit'],
    'care-conflict': [
      '人工材料与系统回执冲突，请核对双方记录。',
      'Manual and system results disagree. Review both.',
    ],
    'graph-candidate-reverify': [
      '候选或环境已变化或暂不可读，请重读或重新验证。',
      'Candidate changed or unavailable. Reload or verify again.',
    ],
    'verification-required': ['待整体验证', 'Verify the full candidate'],
    'no-basis': ['尚未冻结依据', 'No frozen basis'],
    'basis-stale': ['依据已过期', 'Stale basis'],
    'missing-candidate': ['缺少候选检查', 'Missing candidate check'],
    'missing-trace': ['没有候选代码引用', 'No references to candidate code'],
    'confirm-stage': ['尚未确认时点', 'Confirm check timing'],
    'verification-unassigned': ['未分配验证方式', 'Assign a method'],
    'pipeline-required': ['缺少流水线配置', 'Configure a pipeline'],
    'mr-required': ['未启用 MR 交付', 'MR delivery disabled'],
    'tests-required': ['缺少测试引用', 'Missing test references'],
    'manual-timing-conflict': ['需拆分验证时点', 'Split the check timing'],
    'graph-basis-content-missing': ['实现依据暂不可读', 'Basis unavailable'],
    'unbound-observation': ['未绑定当前依据', 'No current binding'],
    missing: ['依赖已丢失', 'Dependency missing'],
    'unverified-path': ['无法核对路径', 'Cannot verify path'],
    'check-path': ['路径内容变化，需人工核对影响', 'Path changed. Check the impact.'],
    required: ['必须覆盖', 'Required'],
    important: ['重要', 'Important'],
    optional: ['可选', 'Optional'],
    open: ['待解决', 'Open'],
    addressed: ['已解决', 'Addressed'],
    deferred: ['暂缓', 'Deferred'],
    'out-of-scope': ['不在范围', 'Out of scope'],
    passed: ['通过', 'Passed'],
    failed: ['失败', 'Failed'],
    pending: ['待处理', 'Pending'],
    current: ['适用于当前版本', 'Current'],
    stale: ['已过期', 'Stale'],
    unknown: ['尚未确认', 'Unknown'],
    proposed: ['待确认', 'Proposed'],
    accepted: ['已受理', 'Accepted'],
    rejected: ['已拒绝', 'Rejected'],
    running: ['执行中', 'Running'],
    interrupted: ['已中断', 'Interrupted'],
    canceled: ['已取消', 'Canceled'],
    queued: ['已排队', 'Queued'],
    completed: ['已完成', 'Completed'],
    'reference-checked': ['引用已核对', 'Reference checked'],
    'coverage-reviewed': ['覆盖已复核', 'Coverage reviewed'],
    clarify: ['原始澄清', 'Original clarification'],
    material: ['需求材料', 'Requirement material'],
    code: ['代码事实', 'Code fact'],
    review: ['审核回执', 'Review receipt'],
    model: ['模型推导', 'Model inference'],
    evidence: ['验证证据', 'Verification evidence'],
    needs_review: ['需要复核', 'Needs review'],
  }
  const split = state.indexOf(':')
  if (split > 0 && labels[state.slice(0, split)])
    return labels[state.slice(0, split)]![zh ? 0 : 1] + ' · ' + state.slice(split + 1)
  return labels[state]?.[zh ? 0 : 1] ?? state
}

export function graphSelectionAnchor(
  document: GraphDesignDocument,
  selectedIds: readonly string[],
  viewId?: string,
) {
  return {
    artifactRef: document.id,
    elementIds: selectedIds.filter((id) => document.elements.some((element) => element.id === id)),
    relationIds: selectedIds.filter((id) =>
      document.relations.some((relation) => relation.id === id),
    ),
    ...(viewId ? { viewId } : {}),
  }
}
