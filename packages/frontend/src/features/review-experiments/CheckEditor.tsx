import { useState, useRef } from 'react'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  missingReviewFields,
  reviewReceiptSettled,
  type ReviewCheckContent,
  type ReviewCheckSummary,
  type ReviewCheckDetail,
  type ReviewCheckRevision,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { Link } from '@tanstack/react-router'
import { Reconsideration } from './Reconsideration'
import { EvaluationEntry } from './EvaluationEntry'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Field, TextArea, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { ChipsInput } from '@/components/ChipsInput'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import {
  ArchivedCommentPicker,
  emptySelection,
  sourceRef,
  useArchivedComment,
} from './ArchivedCommentPicker'
import { MethodPicker } from './MethodPicker'
import { readTime, shortDigest, term, useReviewCommand } from './ReviewMaterial'
import type { CheckView } from './ReviewCheckWorkspace'

export const fieldText = {
  name: ['检查名称', 'Check name'],
  constraint: ['业务约束', 'Business constraint'],
  counterexample: ['失败输入或最小反例', 'Failing input or counterexample'],
  expected: ['应当发生什么', 'Expected behavior'],
  expectationSource: ['独立预期的出处', 'Independent expectation source'],
  observed: ['原观察', 'Original observation'],
  repair: ['修复差异', 'Repair evidence'],
  applies: ['何时适用', 'Applies when'],
  exceptions: ['例外条件', 'Exceptions'],
  method: ['如何检查', 'How to check'],
  steps: ['人工步骤', 'Steps'],
  requiredEvidence: ['必传证据', 'Required evidence'],
} as const
type TextKey = Exclude<keyof typeof fieldText, 'method' | 'steps' | 'requiredEvidence'>
const textFields: TextKey[] = [
  'name',
  'constraint',
  'counterexample',
  'observed',
  'expected',
  'expectationSource',
  'applies',
  'exceptions',
  'repair',
]
function VersionFacts({
  value,
  zh,
  compare,
}: {
  value: ReviewCheckRevision
  zh: boolean
  compare?: ReviewCheckContent
}) {
  return (
    <div className="review-experiment__stack">
      <div className="review-experiment__meta">
        v{value.revision} · {value.author} · {readTime(value.createdAt)} ·{' '}
        <code>{shortDigest(value.digest)}</code>
      </div>
      {textFields.map((k) => (
        <div key={k} className="review-experiment__row">
          <strong>
            {fieldText[k][zh ? 0 : 1]}{' '}
            {compare && compare[k] !== value.content[k] ? (zh ? ' · 有变化' : ' · Changed') : ''}
          </strong>
          {value.content[k] || '—'}
        </div>
      ))}
      <strong>{term(zh, value.content.method.kind)}</strong>
      {value.content.method.kind === 'workflow' ? (
        <code>
          {value.content.method.workflow.id} · v{value.content.method.workflow.revision}
        </code>
      ) : value.content.method.kind === 'manual' ? (
        <pre>{value.content.method.steps + '\n' + value.content.method.requiredEvidence}</pre>
      ) : null}
      {value.content.references.map((r) => (
        <code key={r}>{r}</code>
      ))}
      {value.events.map((e, i) => (
        <span key={i}>
          {term(zh, e.state)} · {e.actor} · {readTime(e.at)} {e.reason}
        </span>
      ))}
    </div>
  )
}
// Suggestions are append-only. A delayed response can carry older revisions,
// trials or decisions, so only take a longer suggestion history for this check.
export function withSuggestions(current: ReviewCheckDetail, response: ReviewCheckDetail) {
  return current.id === response.id && response.suggestions.length > current.suggestions.length
    ? { ...current, suggestions: response.suggestions }
    : current
}
export function CheckEditor({ view, go }: { view: CheckView; go: (next: () => void) => void }) {
  const { zh, check, path, send, busy, setDirty, pick, revision } = view
  // A saved draft can acquire a newer head during a refetch. Keep the mounted
  // editor and its base until the author explicitly reconciles the two.
  const [followHead] = useState(() => !view.pinned && revision === check.editHead)
  const selected =
    check.revisions.find((r) => r.revision === (followHead ? check.editHead : revision)) ??
    check.revisions.at(-1)!
  const active = check.revisions.find((r) => r.revision === check.activeRevision)
  const [base, setBase] = useState(selected)
  const [draft, setDraft] = useState(base.content)
  // Switching the type to inspect another option must not erase typed steps
  // or an exact workflow selection. Only the current method is persisted.
  type Method = ReviewCheckContent['method']
  const methods = useRef<Partial<Record<Method['kind'], Method>>>({})
  const [confirm, setConfirm] = useState(false)
  const [savingVersion, setSavingVersion] = useState(check.version)
  const [showMissing, setShowMissing] = useState(false)
  const editing = check.canManage && check.status === 'open' && selected.revision === check.editHead
  const dirty = JSON.stringify(base.content) !== JSON.stringify(draft)
  const changed = savingVersion !== check.version || base.revision !== selected.revision
  const missing = missingReviewFields(draft)
  const source = check.sources[0]
  const authors = useUserLookup(check.sources.map((s) => s.comment.author))
  const suggestion = useReviewCommand()
  const client = useQueryClient()
  const execution = useExecutionAvailability('memory')
  const form = useRef<HTMLDivElement>(null)
  const label = (key: keyof typeof fieldText) => fieldText[key][zh ? 0 : 1]
  const patch = (next: Partial<ReviewCheckContent>) => {
    const updated = { ...draft, ...next }
    setDraft(updated)
    setDirty(JSON.stringify(updated) !== JSON.stringify(base.content))
  }
  const reset = (keep: boolean) => {
    setConfirm(false)
    setBase(selected)
    setSavingVersion(check.version)
    if (!keep) {
      methods.current = {}
      setDraft(selected.content)
      setMethod(selected.content.method.kind)
      setDirty(false)
    } else setDirty(JSON.stringify(draft) !== JSON.stringify(selected.content))
  }
  const save = async () => {
    const result = await send(path + '/revisions', {
      expectedVersion: savingVersion,
      expectedRevision: base.revision,
      content: draft,
    })
    if (result) {
      const version = result.revisions.at(-1)!
      setBase(version)
      methods.current = {}
      setDraft(version.content)
      setSavingVersion(result.version)
      pick(check.id, 'edit', undefined, version.revision)
    }
  }
  const ready = ['draft', 'needs-evidence'].includes(check.state)
  const manual = draft.method.kind === 'manual' ? draft.method : null
  const chosen = draft.method.kind === 'workflow' ? draft.method.workflow : null
  const [method, setMethod] = useState(draft.method.kind)
  const latestSuggestion = check.suggestions.at(-1)
  const ask = async () => {
    const result = await suggestion.send<ReviewCheckDetail>(path + '/suggestions', {
      expectedVersion: check.version,
      expectedRevision: check.editHead,
    })
    if (!result) return
    client.setQueryData<ReviewCheckDetail>(
      ['review-check', check.id],
      (current) => current && withSuggestions(current, result),
    )
    if (result.version > check.version) view.refresh()
  }
  function editField(key: TextKey) {
    const hint = latestSuggestion?.fields[key]
    return (
      <div key={key} data-field={key}>
        <Field
          label={label(key)}
          required={key !== 'repair'}
          error={
            showMissing && missing.includes(key)
              ? zh
                ? '确认生效前请补齐。'
                : 'Required before activation.'
              : undefined
          }
          hint={
            key === 'counterexample'
              ? zh
                ? '自动试用会把这项输入交给检视工作流，勿包含答案。'
                : 'Sent to the review workflow. Keep answers out.'
              : undefined
          }
        >
          {key === 'name' ? (
            <TextInput
              maxLength={250}
              value={draft[key]}
              onChange={(value) => patch({ [key]: value })}
            />
          ) : (
            <TextArea rows={3} value={draft[key]} onChange={(value) => patch({ [key]: value })} />
          )}
        </Field>
        {hint && hint !== draft[key] && (
          <NoticeBanner
            tone="info"
            size="compact"
            action={
              <button type="button" className="btn btn--sm" onClick={() => patch({ [key]: hint })}>
                {zh ? '采用此项' : 'Use field'}
              </button>
            }
          >
            {hint}
          </NoticeBanner>
        )}
      </div>
    )
  }
  return (
    <div className="review-experiment__stack" ref={form} inert={busy} aria-busy={busy}>
      {source && (
        <Card title={zh ? '来源与上下文' : 'Source and context'}>
          {check.sources.map((s) => (
            <div className="review-experiment__row" key={s.docVersionId + '/' + s.commentId}>
              <strong>{s.comment.commentText}</strong>
              <blockquote className="review-experiment__quote">{s.excerpt}</blockquote>
              <span className="review-experiment__meta">
                {s.target.name} · v{s.versionIndex} · {term(zh, s.decision)} ·{' '}
                <AttributionChip
                  userId={s.comment.author}
                  user={authors.get(s.comment.author)}
                  role={s.comment.authorRole}
                />
                {s.comment.anchor.sectionPath && <> · {s.comment.anchor.sectionPath}</>}
              </span>
              <div className="review-experiment__bar">
                <Link target="_blank" to="/tasks/$id" params={{ id: s.taskId }}>
                  {zh ? '原任务' : 'Source task'}
                </Link>
                {s.nodeRunId && (
                  <Link
                    target="_blank"
                    to="/reviews/$nodeRunId"
                    params={{ nodeRunId: s.nodeRunId }}
                    search={{ version: s.docVersionId }}
                  >
                    {zh ? '原评语所在文档 v' : 'Review document v'}
                    {s.versionIndex}
                  </Link>
                )}
              </div>
              <details className="review-experiment__meta">
                <summary>{zh ? '查看来源编号' : 'Source references'}</summary>
                <p>
                  {zh ? '检视文档' : 'Review document'} · <code>{s.docVersionId}</code>
                </p>
                <p>
                  {zh ? '评语' : 'Comment'} · <code>{s.commentId}</code>
                </p>
              </details>
            </div>
          ))}
        </Card>
      )}
      <div className="review-experiment__fields">
        <Field group label={zh ? '查看修订' : 'View revision'}>
          <Select
            ariaLabel={zh ? '查看修订' : 'View revision'}
            value={String(selected.revision)}
            onChange={(v) => go(() => pick(check.id, 'edit', undefined, Number(v)))}
            options={[...check.revisions].reverse().map((v) => ({
              value: String(v.revision),
              label:
                'v' +
                v.revision +
                ' · ' +
                term(zh, v.events.at(-1)!.state) +
                ' · ' +
                readTime(v.createdAt),
            }))}
          />
        </Field>
        <div className="review-experiment__actions">
          {active && (
            <button type="button" className="btn" onClick={() => go(() => pick(check.id, 'trial'))}>
              {zh ? '试用生效版' : 'Try active revision'} v{active.revision}
            </button>
          )}
          <EvaluationEntry checkId={check.id} title={zh ? '关联评测' : 'Related evaluations'} />
          {active && selected.revision === active.revision && (
            <ReviewEvaluationImport view={{ ...view, revision: selected.revision }} />
          )}
        </div>
      </div>
      {active && active.revision !== selected.revision && (
        <details open>
          <summary>{zh ? '生效版与所选版本' : 'Active and selected revisions'}</summary>
          <div className="review-experiment__split">
            <Card title={zh ? '试用中' : 'Active'}>
              <VersionFacts value={active} compare={selected.content} zh={zh} />
            </Card>
            <Card title={term(zh, selected.events.at(-1)!.state)}>
              <VersionFacts value={selected} compare={active.content} zh={zh} />
            </Card>
          </div>
        </details>
      )}
      {!editing ? (
        <>
          <NoticeBanner tone="info">
            {zh
              ? '此版本只读。可查阅来源、状态和历次试用。'
              : 'Read only. Sources, decisions and previous trials remain available.'}
          </NoticeBanner>
          <VersionFacts value={selected} zh={zh} />
        </>
      ) : (
        <>
          {changed && (
            <NoticeBanner
              tone="warning"
              action={
                <div className="review-experiment__actions">
                  <button className="btn btn--sm" type="button" onClick={() => reset(false)}>
                    {zh ? '读取新版' : 'Load latest'}
                  </button>
                  <button className="btn btn--sm" type="button" onClick={() => reset(true)}>
                    {zh ? '保留输入继续编辑' : 'Keep my edits'}
                  </button>
                </div>
              }
            >
              {zh
                ? '其他人已更新检查，先核对新版本。'
                : 'The check was updated. Compare the new revision first.'}
              <VersionFacts value={selected} zh={zh} />
            </NoticeBanner>
          )}
          <Card
            title={
              ready ? (zh ? '编辑草稿' : 'Edit draft') : zh ? '基于此版修订' : 'Revise this version'
            }
            actions={
              <button
                type="button"
                className="btn btn--sm"
                disabled={suggestion.busy || busy || !check.sourceAvailable || !execution.available}
                onClick={() => void ask()}
              >
                {suggestion.busy
                  ? zh
                    ? '正在起草…'
                    : 'Drafting…'
                  : zh
                    ? '请 Agent 起草'
                    : 'Ask agent to draft'}
              </button>
            }
          >
            <div className="review-experiment__stack">
              <span className="review-experiment__meta">
                {zh
                  ? 'Agent 只读取原话、上下文和评审结论。可继续手填，建议逐项采用。'
                  : 'Only the quote, context and decision are sent. Keep editing and accept suggestions one field at a time.'}
              </span>
              {suggestion.banner(view.refresh)}
              {latestSuggestion?.error ? (
                <NoticeBanner tone="warning">
                  {zh
                    ? '起草失败，可重试或手填。'
                    : 'Draft failed. Retry or write the check manually.'}
                </NoticeBanner>
              ) : latestSuggestion ? (
                <NoticeBanner tone="info">
                  {zh ? '有来自下列版本的建议' : 'Suggestions based on'} v
                  {latestSuggestion.revision}
                </NoticeBanner>
              ) : null}
              <div className="review-experiment__fields">{textFields.map(editField)}</div>
              <Field group label={zh ? '材料引用' : 'References'}>
                <ChipsInput
                  value={draft.references}
                  onChange={(references) => patch({ references })}
                />
              </Field>
              <Field
                label={label('method')}
                group
                required
                hint={
                  zh
                    ? '切换方式可保留本次填写的内容，仅保存最后选择的方式。'
                    : 'Switch back to recover your entries. Only the selected method will be saved.'
                }
              >
                <Select
                  ariaLabel={label('method')}
                  value={method}
                  options={(['unassigned', 'manual', 'workflow'] as const).map((v) => ({
                    value: v,
                    label: term(zh, v),
                  }))}
                  onChange={(v) => {
                    methods.current[draft.method.kind] = draft.method
                    setMethod(v)
                    patch({
                      method:
                        methods.current[v] ??
                        (v === 'manual'
                          ? { kind: 'manual', steps: '', requiredEvidence: '' }
                          : { kind: 'unassigned' }),
                    })
                  }}
                />
              </Field>
              {manual && (
                <div className="review-experiment__split">
                  <Field label={label('steps')} required>
                    <TextArea
                      rows={4}
                      value={manual.steps}
                      onChange={(steps) => patch({ method: { ...manual, steps } })}
                    />
                  </Field>
                  <Field
                    label={label('requiredEvidence')}
                    hint={
                      zh
                        ? '每行一个材料名称，最多 10 项。'
                        : 'One evidence name per line, up to 10.'
                    }
                    required
                  >
                    <TextArea
                      rows={4}
                      value={manual.requiredEvidence}
                      onChange={(requiredEvidence) =>
                        patch({ method: { ...manual, requiredEvidence } })
                      }
                    />
                  </Field>
                </div>
              )}
              {method === 'workflow' && (
                <MethodPicker
                  label={zh ? '工作流修订' : 'Workflow revision'}
                  zh={zh}
                  value={chosen?.digest ?? ''}
                  onChange={({ id, revision, digest }) =>
                    patch({ method: { kind: 'workflow', workflow: { id, revision, digest } } })
                  }
                />
              )}
              {missing.length > 0 && (
                <NoticeBanner tone="info">
                  {zh
                    ? '可以先保存。确认前待补全'
                    : 'Save now and complete these fields before confirmation'}{' '}
                  · {missing.map((k) => label(k as keyof typeof fieldText)).join('、')}
                </NoticeBanner>
              )}
              <div className="review-experiment__actions">
                <button
                  type="button"
                  className={'btn' + (dirty ? ' btn--primary' : '')}
                  disabled={busy || !dirty || changed}
                  onClick={() => void save()}
                >
                  {zh ? '保存新草稿' : 'Save new draft'}
                </button>
                {ready && (
                  <button
                    className="btn btn--primary"
                    type="button"
                    disabled={busy || dirty || changed || !check.sourceAvailable}
                    onClick={() => {
                      if (!missing.length) {
                        setConfirm(true)
                        return
                      }
                      setShowMissing(true)
                      form.current
                        ?.querySelector<HTMLElement>(
                          '[data-field="' +
                            missing[0] +
                            '"] input,[data-field="' +
                            missing[0] +
                            '"] textarea',
                        )
                        ?.focus()
                    }}
                  >
                    {zh ? '确认同仓可选' : 'Confirm for this repository'}
                  </button>
                )}
                {dirty && (
                  <button className="btn" type="button" onClick={() => go(() => reset(false))}>
                    {zh ? '撤销编辑' : 'Discard edits'}
                  </button>
                )}
              </div>
              <details>
                <summary>{zh ? '修订与处置历史' : 'Revision history'}</summary>
                <VersionFacts value={selected} zh={zh} />
              </details>
            </div>
          </Card>
          <ConfirmDialog
            open={confirm && !changed}
            title={(zh ? '确认生效 v' : 'Activate v') + selected.revision + '?'}
            confirmLabel={zh ? '确认生效' : 'Activate'}
            onClose={() => setConfirm(false)}
            onConfirm={async () => {
              const result = await send(path + '/actions', {
                expectedVersion: savingVersion,
                action: 'confirm',
                expectedRevision: selected.revision,
                activeRevision: check.activeRevision,
              })
              setConfirm(false)
              if (result) {
                setSavingVersion(result.version)
                pick(check.id, 'trial')
              }
            }}
            description={
              <div className="review-experiment__stack">
                <strong>{draft.name}</strong>
                {draft.applies}
                <p>
                  {active
                    ? zh
                      ? '将替代原生效版，已开始的试用不受影响。'
                      : 'The active revision will be replaced. Existing trials keep their version.'
                    : zh
                      ? '同仓任务可选用，不会自动运行或注入记忆。'
                      : 'Available in this repository. No run or memory injection starts automatically.'}
                </p>
              </div>
            }
          />
        </>
      )}
      <Disposition
        go={go}
        key={check.id}
        view={view}
        editable={editing && !dirty && !changed}
        ready={ready}
        applied={(v) => setSavingVersion(v)}
      />
    </div>
  )
}
function ReviewEvaluationImport({ view }: { view: CheckView }) {
  const ref = { id: view.check.id, revision: view.revision }
  return (
    <>
      <EvaluationEntry checkRef={ref} />
      <EvaluationEntry
        checkRef={ref}
        useExperience
        title={view.zh ? '验证这条经验' : 'Test this experience'}
      />
      <span className="review-experiment__meta">
        {view.zh
          ? '试一个改法仅复用开发题。验证经验还会将检查加入 B。'
          : 'Try a change reuses the development case. Test this experience also adds the check to B.'}
      </span>
    </>
  )
}
function Disposition({
  go,
  view,
  editable,
  ready,
  applied,
}: {
  go: (next: () => void) => void
  view: CheckView
  editable: boolean
  ready: boolean
  applied: (v: number) => void
}) {
  const { check, zh, path, send, busy } = view
  const [action, setAction] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const body = drafts[action] ?? ''
  const setBody = (v: string) => setDrafts({ ...drafts, [action]: v })
  const [dest, setDest] = useState('')
  const [kind, setKind] = useState('regression')
  const [reference, setRef] = useState('')
  const [continuing, setContinuing] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [extra, setExtra] = useState(emptySelection)
  const exact = sourceRef(check.repoId, extra)
  const archive = useArchivedComment(exact, action === 'link-source')
  const duplicate = archive.data?.existing
  const [q, setQ] = useState('')
  const matching = useQuery({
    queryKey: ['review-checks', check.repoId, 'merge', q],
    queryFn: ({ signal }) =>
      api.get<{ items: ReviewCheckSummary[] }>(
        '/api/review-checks',
        { repoId: check.repoId, filter: 'all', size: 50, q },
        signal,
      ),
    enabled: action === 'merge',
  })
  const candidates = matching.data?.items.filter((o) => o.status === 'open' && o.id !== check.id)
  const selected = candidates?.find((r) => r.id === dest)
  const destination = useQuery({
    queryKey: ['review-check', dest],
    enabled: action === 'merge' && !!selected,
    queryFn: ({ signal }) =>
      api.get<ReviewCheckDetail>(
        '/api/review-checks/' + encodeURIComponent(dest),
        undefined,
        signal,
      ),
  })
  const actions: Record<string, string> = zh
    ? {
        'needs-evidence': '待补证',
        file: '仅记录',
        reject: '驳回草稿',
        handoff: '移交材料',
        merge: '合并到已有检查',
        disable: '停用检查',
        'link-source': '补充来源',
      }
    : {
        'needs-evidence': 'Request evidence',
        file: 'File only',
        reject: 'Reject draft',
        handoff: 'Hand off materials',
        merge: 'Merge into another check',
        disable: 'Disable',
        'link-source': 'Add source',
      }
  const kinds: Record<string, string> = zh
    ? {
        regression: '回归用例',
        memory: '记忆候选',
        rule: '规则',
        environment: '环境改进',
        reconsider: '重议建议',
      }
    : {
        regression: 'Regression case',
        memory: 'Memory candidate',
        rule: 'Rule',
        environment: 'Environment change',
        reconsider: 'Reconsideration',
      }
  const running = check.trials.filter((t) => !reviewReceiptSettled(t.receipt.state))
  const submit = async () => {
    const extraInput =
      action === 'merge'
        ? { destination: dest, reason: body }
        : action === 'link-source'
          ? { source: exact }
          : action === 'handoff'
            ? {
                kind,
                revision: check.editHead,
                body,
                reference: kind === 'memory' ? '' : reference,
              }
            : { expectedRevision: check.editHead, reason: body }
    const result = await send(path + '/actions', {
      expectedVersion: check.version,
      action,
      ...extraInput,
    })
    setConfirm(false)
    if (result) {
      applied(result.version)
      setAction('')
      setDrafts({})
      setExtra(emptySelection)
      setDest('')
      setRef('')
      view.setDirty(false)
    }
  }
  return (
    <Card title={zh ? '处置与移交' : 'Decisions and handoffs'}>
      <div className="review-experiment__stack">
        {check.handoffs.map((h) => (
          <details key={h.id}>
            <summary>
              v{h.revision} · {kinds[h.kind]} ·{' '}
              {h.state === 'declined'
                ? zh
                  ? '未采纳'
                  : 'Declined'
                : h.state === 'linked'
                  ? h.kind !== 'memory' && !h.design
                    ? zh
                      ? '已登记引用'
                      : 'Reference recorded'
                    : zh
                      ? '已关联'
                      : 'Linked'
                  : term(zh, h.state)}{' '}
              {h.candidateStatus && ' · ' + term(zh, h.candidateStatus)}
            </summary>
            <pre>{h.body}</pre>
            <code>{h.reference}</code>
            {h.error && <NoticeBanner tone="warning">{term(zh, h.error)}</NoticeBanner>}
            {h.kind === 'reconsider' && (
              <Reconsideration
                view={view}
                handoff={h}
                editable={editable && !continuing && !action}
              />
            )}
            {h.state !== 'linked' && h.state !== 'declined' && editable && (
              <div className="review-experiment__stack">
                {continuing === h.id && (
                  <Field label={zh ? '已确认的外部引用' : 'Confirmed external reference'} required>
                    <TextInput
                      value={reference}
                      onChange={(value) => {
                        setRef(value)
                        view.setDirty(!!value)
                      }}
                    />
                  </Field>
                )}
                <div className="review-experiment__actions">
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={
                      busy ||
                      !!action ||
                      (!!continuing && (continuing !== h.id || !reference.trim()))
                    }
                    onClick={async () => {
                      if (h.kind !== 'memory' && !continuing) {
                        setContinuing(h.id)
                        setRef('')
                        return
                      }
                      const result = await send(path + '/actions', {
                        action: 'resume-handoff',
                        handoffId: h.id,
                        ...(h.kind === 'memory' ? {} : { reference }),
                      })
                      if (result) {
                        setContinuing('')
                        setRef('')
                        view.setDirty(false)
                      }
                    }}
                  >
                    {continuing === h.id
                      ? zh
                        ? '关联原移交'
                        : 'Link this handoff'
                      : zh
                        ? '继续移交'
                        : 'Resume handoff'}
                  </button>
                  {continuing === h.id && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() => {
                        setContinuing('')
                        setRef('')
                        view.setDirty(false)
                      }}
                    >
                      {zh ? '取消' : 'Cancel'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </details>
        ))}
        {editable ? (
          <>
            <Field group label={zh ? '选择处置' : 'Choose an action'}>
              <Select
                disabled={busy || !!continuing}
                ariaLabel={zh ? '处置' : 'Action'}
                value={action}
                placeholder={zh ? '可选' : 'Optional'}
                options={Object.entries(actions)
                  .filter(([k]) => ready || !['file', 'reject', 'needs-evidence'].includes(k))
                  .map(([value, label]) => ({ value, label }))}
                onChange={setAction}
              />
            </Field>
            {action && (
              <>
                {action === 'merge' && (
                  <>
                    <Field label={zh ? '查找合并目标' : 'Find destination'}>
                      <TextInput value={q} onChange={setQ} />
                    </Field>
                    {matching.error ? (
                      <ErrorBanner error={matching.error} onRetry={() => void matching.refetch()} />
                    ) : !candidates ? (
                      <LoadingState size="compact" />
                    ) : (
                      <Field label={zh ? '合并到' : 'Merge into'} group>
                        <Select
                          ariaLabel={zh ? '合并到' : 'Merge into'}
                          value={dest}
                          onChange={setDest}
                          options={candidates.map((c) => ({
                            value: c.id,
                            label: c.name,
                            description: c.source.taskId + ' · ' + c.source.commentId,
                          }))}
                        />
                      </Field>
                    )}
                    {selected &&
                      (destination.error ? (
                        <ErrorBanner
                          error={destination.error}
                          onRetry={() => void destination.refetch()}
                        />
                      ) : !destination.data ? (
                        <LoadingState size="compact" />
                      ) : (
                        <div className="review-experiment__split">
                          {[check, destination.data].map((v, i) => (
                            <Card
                              key={v.id}
                              title={
                                (i
                                  ? zh
                                    ? '合并目标'
                                    : 'Destination'
                                  : zh
                                    ? '当前检查'
                                    : 'Current check') +
                                ' · ' +
                                v.name
                              }
                            >
                              <p>
                                {term(zh, v.state)} · {zh ? '生效版本' : 'Active revision'}{' '}
                                {v.activeRevision ? 'v' + v.activeRevision : '—'} ·{' '}
                                {zh ? '试用' : 'Trials'} {v.trials.length}
                              </p>
                              <strong>
                                {
                                  v.revisions.find(
                                    (r) => r.revision === (v.activeRevision ?? v.editHead),
                                  )?.content.constraint
                                }
                              </strong>
                              {v.sources.map((s) => (
                                <p key={s.commentId}>
                                  {s.target.name} · v{s.versionIndex} · {s.comment.commentText}
                                </p>
                              ))}
                            </Card>
                          ))}
                        </div>
                      ))}
                  </>
                )}
                {action === 'handoff' && (
                  <>
                    <Field group label={zh ? '去向' : 'Destination'}>
                      <Select
                        ariaLabel={zh ? '去向' : 'Destination'}
                        value={kind}
                        onChange={setKind}
                        options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
                      />
                    </Field>
                    {kind === 'memory' ? (
                      <NoticeBanner tone="info">
                        {zh
                          ? '将按仓库范围新建记忆候选，须另行审批。'
                          : 'A repository memory candidate will require separate approval.'}
                      </NoticeBanner>
                    ) : (
                      <Field
                        label={zh ? '已确认的外部引用' : 'Confirmed external reference'}
                        hint={zh ? '留空仅存移交草稿。' : 'Leave blank to save a handoff draft.'}
                      >
                        <TextInput
                          value={reference}
                          onChange={(v) => {
                            setRef(v)
                            view.setDirty(true)
                          }}
                        />
                      </Field>
                    )}
                  </>
                )}
                {action === 'link-source' ? (
                  <>
                    <ArchivedCommentPicker
                      zh={zh}
                      repoId={check.repoId}
                      value={extra}
                      change={(v) => {
                        setExtra(v)
                        view.setDirty(true)
                      }}
                    />
                    {archive.isLoading && <LoadingState size="compact" />}
                    {archive.error && (
                      <ErrorBanner error={archive.error} onRetry={() => void archive.refetch()} />
                    )}
                    {archive.data && (
                      <blockquote className="review-experiment__quote">
                        {archive.data.source.excerpt}
                      </blockquote>
                    )}
                    {duplicate && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => go(() => view.pick(duplicate.id, 'edit'))}
                      >
                        {zh ? '查看已有检查' : 'View existing check'} · {duplicate.name}
                      </button>
                    )}
                  </>
                ) : (
                  <Field
                    label={
                      action === 'handoff'
                        ? zh
                          ? '移交正文'
                          : 'Handoff text'
                        : zh
                          ? '处置理由'
                          : 'Reason'
                    }
                    required
                  >
                    <TextArea
                      value={body}
                      onChange={(v) => {
                        setBody(v)
                        view.setDirty(true)
                      }}
                      rows={3}
                    />
                  </Field>
                )}
                <button
                  type="button"
                  className="btn"
                  disabled={
                    busy ||
                    (action === 'link-source' ? !archive.data || !!duplicate : !body.trim()) ||
                    (action === 'merge' &&
                      (!selected || !destination.data || destination.data.status !== 'open'))
                  }
                  onClick={() => setConfirm(true)}
                >
                  {actions[action]}
                </button>
                <ConfirmDialog
                  open={confirm}
                  tone={['disable', 'merge', 'reject'].includes(action) ? 'danger' : 'default'}
                  title={actions[action]!}
                  confirmLabel={zh ? '确认提交' : 'Confirm'}
                  onClose={() => setConfirm(false)}
                  onConfirm={submit}
                  description={
                    <div className="review-experiment__stack">
                      <strong>
                        {check.name} · v{check.editHead}
                      </strong>
                      <span>
                        {actions[action]} · {zh ? '已有试用' : 'Existing trials'}{' '}
                        {check.trials.length}
                      </span>
                      {action === 'merge' && destination.data && (
                        <span>
                          → {destination.data.name} · v
                          {destination.data.activeRevision ?? destination.data.editHead} ·{' '}
                          {zh
                            ? '目标试用将重新核对来源'
                            : 'Destination trials will be checked against merged sources'}{' '}
                          {destination.data.trials.length}
                        </span>
                      )}
                      {action === 'link-source' && archive.data && (
                        <p>
                          {archive.data.source.target.name} · v{archive.data.source.versionIndex} ·{' '}
                          {archive.data.source.comment.commentText}
                        </p>
                      )}
                      {action === 'handoff' && (
                        <span>
                          {kinds[kind]} · {kind !== 'memory' && reference}
                        </span>
                      )}
                      {action !== 'link-source' && <p>{body}</p>}
                      {['disable', 'merge'].includes(action) && (
                        <>
                          <p>
                            {zh
                              ? '不再接受新试用，以下在途记录会保留。'
                              : 'New trials will stop. In-flight trials remain visible.'}{' '}
                            · {running.length}
                          </p>
                          {running.map((t) => (
                            <p key={t.id}>
                              {t.target.name} · {term(zh, t.receipt.state)}
                            </p>
                          ))}
                        </>
                      )}
                    </div>
                  }
                />
              </>
            )}
          </>
        ) : (
          <span className="review-experiment__meta">
            {zh
              ? '处置在最新已保存的可编辑版上进行。'
              : 'Make decisions on the latest saved, editable revision.'}
          </span>
        )}
      </div>
    </Card>
  )
}
