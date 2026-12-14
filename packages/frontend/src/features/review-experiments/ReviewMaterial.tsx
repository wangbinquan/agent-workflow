import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import type {
  ReviewBudget,
  ReviewMethod,
  ReviewTarget,
  ReviewTaskOption,
} from '@agent-workflow/shared'
import { api, ApiError } from '@/api/client'
import { NumberInput, Field, TextArea } from '@/components/Form'
import { Select } from '@/components/Select'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { EmptyState } from '@/components/EmptyState'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { UnsavedChangesGuard } from '@/components/split/UnsavedChangesGuard'
import './ReviewExperiments.css'

export const taskReviewBase = '/api/review-runs'
export function useReviewLanguage() {
  const { i18n } = useTranslation()
  return (i18n.resolvedLanguage ?? i18n.language).startsWith('zh')
}
export const lines = (text: string) =>
  text
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean)
export const defaultBudget = (): ReviewBudget => ({ maxDurationMs: 300000, maxTotalTokens: 30000 })
export const shortDigest = (id: string) => id.slice(0, 12)
export const readTime = (n: number) => new Date(n).toLocaleString()
// The criterion owner can also be a named team or a reference from an
// imported dataset. Look up only platform user IDs and retain free text.
export function ReviewAttribution({ value }: { value: string }) {
  const id = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(value) ? value : undefined
  const authors = useUserLookup([id])
  return id ? <AttributionChip userId={id} user={authors.get(id)} /> : <>{value}</>
}
export function useReviewMethods(enabled = true) {
  return useQuery({
    queryKey: ['review-runs', 'methods'],
    queryFn: ({ signal }) =>
      api.get<{ items: ReviewMethod[] }>(taskReviewBase + '/methods', undefined, signal),
    enabled,
  })
}
export function useReviewTargets(
  { taskId, repoId, q }: { taskId?: string; repoId?: string; q?: string },
  enabled = true,
) {
  return useQuery({
    queryKey: ['review-runs', 'targets', taskId, repoId, q],
    queryFn: ({ signal }) =>
      api.get<{ items: ReviewTaskOption[] }>(
        taskReviewBase + '/targets',
        { taskId, repoId, q },
        signal,
      ),
    enabled,
  })
}
export function useReviewExit(zh: boolean) {
  const [dirty, setDirty] = useState(false)
  const [leave, setLeave] = useState<null | (() => void)>(null)
  const dirtyRef = useRef<string | null>(null)
  dirtyRef.current = dirty ? 'review-experiment' : null
  const guard = (
    <>
      {dirty && <UnsavedChangesGuard dirtyRef={dirtyRef} />}
      <ConfirmDialog
        open={!!leave}
        title={zh ? '放弃未保存的内容？' : 'Discard unsaved changes?'}
        description={
          zh
            ? '提交过的版本、判断和运行记录会保留。'
            : 'Saved revisions, judgments and runs will be kept.'
        }
        confirmLabel={zh ? '放弃修改' : 'Discard'}
        cancelLabel={zh ? '继续编辑' : 'Keep editing'}
        tone="danger"
        onConfirm={() => {
          setDirty(false)
          setLeave(null)
          leave?.()
        }}
        onClose={() => setLeave(null)}
      />
    </>
  )
  return {
    guard,
    dirty,
    setDirty,
    go: (next: () => void) => (dirty ? setLeave(() => next) : next()),
  }
}
export function useReviewCommand() {
  const requests = useRef(new Map<string, string>())
  const locked = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const alert = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (error) alert.current?.focus()
  }, [error])
  async function send<T>(
    path: string,
    input: object,
    preview = false,
    resumeKey?: string,
  ): Promise<T | null> {
    if (locked.current) return null
    locked.current = true
    setBusy(true)
    setError(null)
    const identity = JSON.stringify([path, input])
    let requestId = requests.current.get(identity) ?? crypto.randomUUID()
    // Only persist a nonce keyed by the actor and frozen trial identities.
    // Losing the response, including a reload, must not start another attempt.
    if (resumeKey) {
      try {
        requestId = sessionStorage.getItem(resumeKey) ?? requestId
        sessionStorage.setItem(resumeKey, requestId)
      } catch {
        // Storage can be unavailable. The in-memory command still replays.
      }
    }
    requests.current.set(identity, requestId)
    try {
      const result = await api.post<T>(path, preview ? input : { ...input, requestId })
      requests.current.delete(identity)
      if (resumeKey) {
        try {
          if (sessionStorage.getItem(resumeKey) === requestId) sessionStorage.removeItem(resumeKey)
        } catch {
          // A confirmed command must stay successful even when the browser refuses storage.
        }
      }
      return result
    } catch (cause) {
      setError(cause)
      return null
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const zh = useReviewLanguage()
  return {
    send,
    busy,
    error,
    clear: () => setError(null),
    banner: (refresh?: () => void) =>
      error ? (
        <div tabIndex={-1} ref={alert} className="review-experiment__stack">
          <ErrorBanner error={error} onRetry={refresh} retryLabel={zh ? '重新读取' : 'Refresh'} />
          {error instanceof ApiError && error.status === 409 ? (
            <NoticeBanner tone="warning">
              {zh
                ? '保留了本次输入。请重读当前记录，对比后重新确认。'
                : 'Your input is preserved. Reload the current record and compare before confirming again.'}
            </NoticeBanner>
          ) : null}
          {(!(error instanceof ApiError) || error.status >= 500 || !error.status) && (
            <NoticeBanner tone="warning">
              {zh
                ? '尚未确认回执。先重读记录，相同操作会沿用请求编号。'
                : 'Receipt unknown. Refresh before retrying. The same request ID will be reused.'}
            </NoticeBanner>
          )}
        </div>
      ) : null,
  }
}
const words: Record<string, [string, string]> = {
  draft: ['草稿', 'Draft'],
  'needs-evidence': ['待补证', 'Needs evidence'],
  'trial-ready': ['可试用', 'Ready to try'],
  filed: ['仅记录', 'Filed'],
  rejected: ['已驳回', 'Rejected'],
  superseded: ['已替代', 'Replaced'],
  merged: ['已合并', 'Merged'],
  disabled: ['已停用', 'Disabled'],
  approved: ['已批准', 'Approved'],
  iterated: ['已迭代', 'Iterated'],
  candidate: ['待审批', 'Candidate'],
  archived: ['已归档', 'Archived'],
  active: ['可试用', 'Active'],
  pending: ['待处理', 'Pending'],
  all: ['全部', 'All'],
  queued: ['等待中', 'Queued'],
  running: ['运行中', 'Running'],
  canceling: ['取消中', 'Canceling'],
  completed: ['执行完成', 'Completed'],
  timeout: ['超时', 'Timed out'],
  'environment-missing': ['缺环境', 'Environment missing'],
  failed: ['失败', 'Failed'],
  canceled: ['已取消', 'Canceled'],
  unverified: ['待核实', 'Unverified'],
  'awaiting-observation': ['待人工观察', 'Awaiting observation'],
  unavailable: ['不可用', 'Unavailable'],
  unjudged: ['业务待判', 'Awaiting judgment'],
  passed: ['通过', 'Passed'],
  inconclusive: ['证据不足', 'Inconclusive'],
  'new-finding': ['新增发现', 'New finding'],
  'already-covered': ['已有检查覆盖', 'Already covered'],
  'no-issue': ['无问题', 'No issue'],
  'false-positive': ['误报', 'False positive'],
  'not-applicable': ['不适用', 'Not applicable'],
  'design-change': ['设计阶段已改', 'Changed during design'],
  independent: ['独立目标', 'Independent target'],
  original: ['原题复验', 'Original task'],
  regression: ['同源复验', 'Related regression'],
  unknown: ['来源待核实', 'Unknown origin'],
  'original-task': ['原任务', 'Original task'],
  'shared-ancestor': ['共享父任务', 'Shared ancestor'],
  'shared-source': ['相同来源', 'Same source'],
  'same-family': ['同一来源族', 'Same family'],
  'same-input': ['相同输入', 'Identical input'],
  'distinct-input': ['输入不同', 'Distinct input'],
  'distinct-lineage': ['任务来源链不同', 'Distinct lineage'],
  'unknown-origin': ['缺少来源链或输入', 'Missing lineage or input'],
  'baseline-missing': ['缺基线', 'Missing baseline'],
  'candidate-missing': ['无法读取候选', 'Candidate unavailable'],
  'files-required': ['请选取候选文件', 'Select candidate files'],
  'file-unreadable': ['文件无法读取或过大', 'Unreadable or oversized file'],
  'unversioned-runtime': ['运行环境版本未固定', 'Pin the runtime revision'],
  'disconnected-node': ['节点未连通输入与输出', 'Node disconnected from input or output'],
  'missing-agent': ['找不到绑定的 Agent', 'Bound agent unavailable'],
  'unsupported-output': ['不支持此输出形式', 'Unsupported output format'],
  'missing-review-result': ['未收到检视结果', 'Missing review result'],
  'invalid-review-result': ['检视结果格式错误', 'Invalid review result'],
  'sample-id-mismatch': ['结果与样本编号不符', 'Result has a different sample ID'],
  'review-memory-handoff-failed': [
    '记忆移交未完成，继续移交可重试',
    'Memory handoff incomplete. Resume to retry.',
  ],
  'reserved-field': ['请移除工作流预留字段', 'Remove reserved workflow fields'],
  'review-launch-unverified': [
    '尚未确认执行回执，请重查',
    'Launch not verified. Recheck the receipt.',
  ],
  'frozen-package-mismatch': ['执行包与预览不一致', 'Execution package differs from preview'],
  'review-owner-mismatch': ['执行记录归属不一致', 'Execution owner differs'],
  interrupted: ['执行中断', 'Interrupted'],
  'unsupported-node': ['节点无法隔离', 'Node cannot be isolated'],
  'unsupported-tools': ['需要无工具的检视 Agent', 'A tool-free review agent is required'],
  'unsupported-runtime': ['需要已注册的 OpenCode 运行环境', 'Registered OpenCode runtime required'],
  'floating-model': ['需固定模型版本', 'Pin a model revision'],
  'runtime-unavailable': ['运行环境不可用', 'Runtime unavailable'],
  'source-unavailable': ['来源不可读', 'Source unavailable'],
  'review-result-output': ['缺少 reviewResult 输出', 'Missing reviewResult output'],
  'review-result-binding': ['请绑定 reviewResult 输出', 'Bind reviewResult output'],
  'review-sample-input': ['需要唯一文本输入 reviewSample', 'Expected one reviewSample text input'],
  manual: ['人工步骤', 'Manual steps'],
  workflow: ['已发布工作流', 'Published workflow'],
  unassigned: ['未选择', 'Not selected'],
}
export function term(zh: boolean, key: string) {
  const [code, ...rest] = key.split(':')
  const name = words[code!]?.[zh ? 0 : 1] ?? code
  return [name, ...rest].join(' · ')
}
export function RunBudget({
  anchor,
  budget,
  onChange,
  zh,
}: {
  anchor?: (field: string) => string
  budget: ReviewBudget
  onChange: (budget: ReviewBudget) => void
  zh: boolean
}) {
  return (
    <div className="review-experiment__fields">
      <Field labelId={anchor?.('maxDurationMs')} label={zh ? '每次限时（秒）' : 'Seconds per run'}>
        <NumberInput
          min={1}
          max={86400}
          value={budget.maxDurationMs / 1000 || undefined}
          onChange={(n) => onChange({ ...budget, maxDurationMs: (n ?? 0) * 1000 })}
        />
      </Field>
      <Field labelId={anchor?.('maxTotalTokens')} label={zh ? '每次 Token 上限' : 'Tokens per run'}>
        <NumberInput
          min={1}
          max={10000000}
          value={budget.maxTotalTokens || undefined}
          onChange={(n) => onChange({ ...budget, maxTotalTokens: n ?? 0 })}
        />
      </Field>
    </div>
  )
}
export function MaterialSummary({ target, zh }: { target: ReviewTarget; zh: boolean }) {
  return (
    <div className="review-experiment__stack">
      <strong>{target.name}</strong>
      <div className="review-experiment__meta">
        {zh ? '基线' : 'Baseline'}{' '}
        <code title={target.baseline}>{shortDigest(target.baseline) || '—'}</code> ·{' '}
        {zh ? '候选' : 'Candidate'}{' '}
        <code title={target.candidate}>{shortDigest(target.candidate) || '—'}</code> ·{' '}
        {zh ? '输入' : 'Input'} <code>{shortDigest(target.inputDigest)}</code>
      </div>
      <details>
        <summary>
          {zh ? '冻结材料' : 'Frozen materials'} · {target.files.length}
        </summary>
        <p>
          {zh ? '任务' : 'Task'} <code>{target.taskId}</code>
        </p>
        <p>
          {zh ? '候选摘要' : 'Candidate digest'} <code>{target.candidate || '—'}</code>
        </p>
        {target.files.map((f) => (
          <div key={f.path}>
            {f.path} · {f.bytes} B · <code>{shortDigest(f.digest)}</code>
          </div>
        ))}
      </details>
    </div>
  )
}
export function MethodPicker({
  value,
  zh,
  label,
  onChange,
}: {
  value: string
  zh: boolean
  label: string
  onChange: (method: ReviewMethod) => void
}) {
  const methods = useReviewMethods()
  const choices = methods.data?.items ?? []
  const selected = choices.find((m) => m.digest === value)
  if (methods.isLoading) return <LoadingState size="compact" />
  if (methods.error)
    return <ErrorBanner error={methods.error} onRetry={() => void methods.refetch()} />
  return (
    <div className="review-experiment__stack">
      {choices.length ? (
        <Field label={label} group>
          <Select
            ariaLabel={label}
            value={value}
            placeholder={zh ? '选择修订' : 'Select revision'}
            options={choices.map((m) => ({
              value: m.digest,
              label: m.name + ' · v' + m.revision,
              description: m.limitations.length
                ? m.limitations.map((k) => term(zh, k)).join(' · ')
                : m.agents.map((a) => a.model).join(', '),
            }))}
            onChange={(v) => {
              const selected = choices.find((m) => m.digest === v)
              if (selected) onChange(selected)
            }}
          />
        </Field>
      ) : (
        <EmptyState size="compact" title={zh ? '还没有检视工作流' : 'No review workflow yet'} />
      )}
      {value && !selected && (
        <NoticeBanner tone="warning">
          {zh ? '原修订已变化，请重新选择。' : 'This revision changed. Select it again.'}
        </NoticeBanner>
      )}
      {selected?.agents.map((a, i) => (
        <div key={i} className="review-experiment__meta">
          {a.name} · {a.runtime} · {a.model} · {shortDigest(a.promptDigest)}
        </div>
      ))}
      {!!selected?.limitations.length && (
        <NoticeBanner tone="warning">
          {selected.limitations.map((k) => term(zh, k)).join(' · ')}
        </NoticeBanner>
      )}
      <details>
        <summary>{zh ? '什么工作流可以检视？' : 'Which workflows can run?'}</summary>
        {zh
          ? '在工作流页创建检视模板。它接收 reviewSample 文本，通过无工具的 Agent 返回 reviewResult。固定 OpenCode 模型修订，不注入当前记忆。'
          : 'Create a review template on the Workflows page. It takes reviewSample text and returns reviewResult through tool-free agents. Pin an OpenCode model. Current memories stay out of the run.'}
      </details>
    </div>
  )
}
export function MaterialFiles({
  labelId,
  required,
  zh,
  paths,
  change,
}: {
  zh: boolean
  labelId?: string
  required?: boolean
  paths: string
  change: (v: string) => void
}) {
  return (
    <Field
      labelId={labelId}
      required={required}
      label={zh ? '候选文件' : 'Candidate files'}
      hint={
        zh
          ? '每行一个仓库相对路径，只读取所选文本。'
          : 'One repository-relative path per line. Only the selected text is sent.'
      }
    >
      <TextArea
        value={paths}
        onChange={change}
        rows={3}
        monospace
        placeholder="src/notifications.ts"
      />
    </Field>
  )
}
