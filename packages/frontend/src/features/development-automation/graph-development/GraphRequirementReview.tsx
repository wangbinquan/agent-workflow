import { useState, useEffect, useRef, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type {
  GraphAcceptanceReview,
  GraphObservationRequest,
  GraphReviewItem,
  GraphTraceLink,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { DecisionReadback } from '@/components/clarify/mindmap/DecisionDetails'
import { Dialog } from '@/components/Dialog'
import { NoticeBanner } from '@/components/NoticeBanner'
import { StatusChip } from '@/components/StatusChip'
import { EmptyState } from '@/components/EmptyState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { TextArea, Field, Switch } from '@/components/Form'
import { Select } from '@/components/Select'
import { GraphDecisionReview, GraphDraftGuard, type ReviewControls } from './GraphDecisionReview'
import { graphStateLabel, type GraphWorkspaceData } from './graphDesignModel'
import { sourceName, factNames } from './graphCheckModel'

type Binding = GraphAcceptanceReview['target']
interface Props extends ReviewControls {
  jump: number
  review: GraphAcceptanceReview
  bases: GraphWorkspaceData['bases']
  compare: string
  onCompare: (value: string) => void
  onLocate: (id: string) => void
  onBasis: (id: string | null) => void
  onVerify: () => void
  canVerify: boolean
  verifyDisabled: boolean
  /** What the verification lacked, with the way to have it repaired. */
  failure: ReactNode
  onEdit: (id: string) => void
  onRead: () => void
  actions: { open: (id: string) => void; accept: (id: string) => void; showHistory: () => void }
}
function Observation({
  controls,
  item,
  target,
  close,
}: {
  controls: Props
  item: GraphReviewItem
  target: Binding
  close: () => void
}) {
  const { zh, busy, review, submit } = controls
  const [summary, setSummary] = useState('')
  const [material, setMaterial] = useState('')
  const [result, setResult] = useState<GraphObservationRequest['result']>('inconclusive')
  const v = item.obligation.verification
  const stale =
    review.target.revision !== target.revision ||
    review.target.basisDigest !== target.basisDigest ||
    review.target.mergeRequestRef !== target.mergeRequestRef ||
    !review.requirements.some((r) =>
      r.items.some((i) => i.obligation.id === item.obligation.id && i.binding === item.binding),
    )
  if (v.kind !== 'mr') return null
  return (
    <GraphDraftGuard
      dirty={!!(summary || material) || result !== 'inconclusive'}
      close={close}
      zh={zh}
    >
      {(requestClose) => (
        <Dialog
          open
          title={zh ? '提交 MR 观察材料' : 'Record MR evidence'}
          onClose={requestClose}
          dismissDisabled={busy}
          footer={
            <>
              <button type="button" className="btn" onClick={requestClose} disabled={busy}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={
                  !controls.canRecord || busy || stale || !material.trim() || !summary.trim()
                }
                onClick={() =>
                  void submit('mr-observations', {
                    expectedRevision: target.revision,
                    basisId: target.basisId,
                    basisDigest: target.basisDigest,
                    mergeRequestRef: target.mergeRequestRef,
                    obligationId: item.obligation.id,
                    binding: item.binding,
                    result,
                    material,
                    summary,
                  }).then((ok) => {
                    if (ok) close()
                  })
                }
              >
                {zh ? '保存观察' : 'Save observation'}
              </button>
            </>
          }
        >
          <div className="graph-design graph-design__stack" inert={busy} aria-busy={busy}>
            {controls.error != null && <ErrorBanner error={controls.error} />}
            {stale && (
              <NoticeBanner tone="warning">
                {zh
                  ? '绑定对象已变化。保留当前内容供核对，请重新打开并取证。'
                  : 'The target changed. Keep this input for comparison and reopen to collect fresh evidence.'}
              </NoticeBanner>
            )}
            <strong>{item.obligation.statement}</strong>
            <span>
              {target.mergeRequestRef} · {factNames[v.fact][zh ? 0 : 1]} · v{target.revision}
            </span>
            <code>
              {v.scope === 'head'
                ? [target.commitSha, target.targetSha].join(' → ')
                : item.observed.join(' · ') || target.commitSha}
            </code>
            <p>{v.instructions}</p>
            <Field label={v.requiredEvidence}>
              <TextArea value={material} onChange={setMaterial} rows={6} />
            </Field>
            <Field label={zh ? '观察摘要' : 'Observation summary'}>
              <TextArea value={summary} onChange={setSummary} rows={2} />
            </Field>
            <Field group label={zh ? '结论' : 'Result'}>
              <Select
                ariaLabel={zh ? '结论' : 'Result'}
                value={result}
                onChange={setResult}
                options={(['inconclusive', 'passed', 'failed'] as const).map((value) => ({
                  value,
                  label: graphStateLabel(value, zh),
                }))}
              />
            </Field>
            <p className="muted">
              {zh
                ? '仅追加观察记录，不启动交付或重开已结束的 Case。'
                : 'Saves an observation only. Delivery and case state stay unchanged.'}
            </p>
          </div>
        </Dialog>
      )}
    </GraphDraftGuard>
  )
}

function Outcome({ item, zh }: { item: GraphReviewItem; zh: boolean }) {
  return (
    <StatusChip
      kind={
        item.state === 'failed' || item.state === 'conflict'
          ? 'danger'
          : item.state === 'passed'
            ? 'success'
            : item.state === 'waiting'
              ? 'info'
              : 'warn'
      }
    >
      {graphStateLabel(item.state, zh)}
    </StatusChip>
  )
}

export function GraphRequirementReview(props: Props) {
  const { zh, review, target, bases, compare, onCompare, canEdit, canRecord, busy, actions } = props
  const { t } = useTranslation()
  const [onlyChanged, setOnlyChanged] = useState(false)
  const [gaps, setGaps] = useState(false)
  const [selection, setSelection] = useState<{ id: string; item?: string; label: string } | null>(
    null,
  )
  const [observation, setObservation] = useState<{ target: Binding; item: GraphReviewItem } | null>(
    null,
  )
  const materialTrigger = useRef<HTMLButtonElement>(null)
  const [original, setOriginal] = useState<{
    kind: 'mr-observations' | 'checked-files'
    id: string
  } | null>(null)
  const raw = useQuery<{ material?: string | null; content?: string; trace?: GraphTraceLink }>({
    queryKey: ['graph-original', props.document.id, original],
    enabled: !!original,
    queryFn: ({ signal }) =>
      api.get(
        props.base + '/' + original!.kind + '/' + encodeURIComponent(original!.id),
        undefined,
        signal,
      ),
  })
  const detailRef = useRef<HTMLDivElement>(null)
  const checkHeading = useRef<HTMLHeadingElement>(null)
  const checkTriggers = useRef(new Map<string, HTMLButtonElement>())
  const triggers = useRef(new Map<string, HTMLButtonElement>())
  const lastJump = useRef(0)
  useEffect(() => {
    if (!props.jump || props.jump === lastJump.current) return
    lastJump.current = props.jump
    const observations = review.requirements.flatMap((r) =>
      r.items
        .filter((item) => item.obligation.stage === 'mergeRequest')
        .map((item) => ({ r, item })),
    )
    const selected =
      observations.find(({ item }) =>
        ['failed', 'conflict', 'stale', 'unknown'].includes(item.state),
      ) ??
      observations.find(({ item }) => item.state === 'pending') ??
      observations.find(({ item }) => item.state === 'waiting') ??
      observations[0]
    const r = selected?.r,
      first = selected?.item
    if (!r || !first) return
    setOnlyChanged(false)
    setGaps(false)
    setSelection({
      id: r.requirement.id,
      item: first.obligation.id,
      label: first.obligation.statement,
    })
    requestAnimationFrame(() => {
      checkHeading.current?.focus({ preventScroll: true })
      checkHeading.current?.scrollIntoView?.({ block: 'nearest' })
    })
  }, [props.jump, review.requirements])
  const rows = review.requirements.filter(
    (r) =>
      (!onlyChanged || review.comparisonUnavailable || r.changed) && (!gaps || r.requiresAttention),
  )
  const hidden = review.requirements.filter((r) => r.requiresAttention && !rows.includes(r)).length
  const row = selection ? rows.find((r) => r.requirement.id === selection.id) : rows[0]
  const item = selection?.item
    ? row?.items.find((i) => i.obligation.id === selection.item)
    : (row?.items.find((i) => i.state !== 'passed' && i.state !== 'waiting') ?? row?.items[0])
  const authors = useUserLookup(item?.receipts.map((r) => r.actor) ?? [])
  const o = item?.obligation
  const references = row?.traces.filter((t) => !t.obligationId || t.obligationId === o?.id) ?? []
  const method = o?.verification
  const e = o?.expectation
  const reset = () => {
    setGaps(false)
    setOnlyChanged(false)
  }
  const label = (s: string) => graphStateLabel(s, zh)
  const verification = review.verification
  const reason = (value: string) => {
    const [code, id] = value.split(':')
    const linked = row?.items.find((i) => i.obligation.id === (id ?? code))
    if (!id && linked) return linked.obligation.statement + ' · ' + label(linked.state)
    return [label(code!), linked?.obligation.statement ?? id].filter(Boolean).join(' · ')
  }
  return (
    <div className="graph-design__stack" data-testid="graph-acceptance-review">
      <div className="graph-design__actions" aria-live="polite">
        <strong>
          {zh ? '需处理' : 'Needs attention'} {review.attention} / {review.requirements.length}
        </strong>
        <StatusChip kind={review.blockers ? 'warn' : 'neutral'}>
          {zh ? '候选阻塞' : 'Candidate blocked'} {review.blockers}
        </StatusChip>
        <StatusChip kind="info">
          {zh ? '待观察' : 'Awaiting MR'} {review.waiting}
        </StatusChip>
        <button type="button" className="btn btn--sm" onClick={props.onRead}>
          {zh ? '重读记录' : 'Reload records'}
        </button>
      </div>
      <div className="graph-design__actions">
        <span>v{target.revision}</span>
        <button
          type="button"
          className="btn btn--sm"
          disabled={!target.basisId && !canEdit}
          onClick={() => props.onBasis(target.basisId)}
        >
          {target.basisId
            ? (zh ? '查看依据' : 'View basis') + ' · ' + target.basisDigest?.slice(0, 10)
            : zh
              ? '预览实现依据'
              : 'Preview basis'}
        </button>
        <span>
          {zh ? '候选' : 'Candidate'} ·{' '}
          {target.candidateTreeOid?.slice(0, 12) ??
            (zh ? '暂无可核对候选' : 'No verified candidate')}
        </span>
        {target.mergeRequestRef && (
          <span>
            {target.webUrl ? (
              <a href={target.webUrl} target="_blank" rel="noreferrer">
                {target.mergeRequestRef}
              </a>
            ) : (
              target.mergeRequestRef
            )}{' '}
            · {label(target.status ?? 'unknown')} · {target.commitSha?.slice(0, 12)}
          </span>
        )}
      </div>
      {!canEdit && (
        <p className="muted">
          {canRecord
            ? zh
              ? '设计已结束，可补记架构复核判断和已安排的 MR 观察。需要改动时请启动后续工作。'
              : 'Design closed. Record decision assessments and planned MR observations here. Start follow-on work for changes.'
            : zh
              ? '只读，可查阅来源和原始结果。'
              : 'Read only. Inspect sources and original results.'}
        </p>
      )}
      {verification && verification.state !== 'ready' && (
        <NoticeBanner tone="info">
          {verification.state === 'missing'
            ? target.basisId
              ? zh
                ? '尚未形成候选。打开依据，完成审核和实现。'
                : 'No candidate yet. Open the basis to finish review and implementation.'
              : zh
                ? '先选择本次实现范围，预览并审核依据。'
                : 'Select the scope and review the basis first.'
            : verification.state === 'stale'
              ? zh
                ? '原实现已不适用于当前设计。请重新预览、审核并实现。'
                : 'The implementation is out of date. Preview, review and implement the updated design.'
              : zh
                ? '无法读取已实现的依据，请重新读取。'
                : 'Could not read the basis used for implementation. Refresh to try again.'}
        </NoticeBanner>
      )}
      {verification?.state === 'ready' &&
        // Work that gave no candidate has failed even while the candidate before it still counts as passed.
        (props.failure ??
          (verification.outcome !== 'passed' && (
            <NoticeBanner tone="warning">
              {verification.outcome === 'blocked'
                ? t('graphRepair.notice.incomplete')
                : zh
                  ? '本次实现还没有验证结果。'
                  : 'This implementation has no verification result yet.'}
            </NoticeBanner>
          )))}
      {review.verificationGaps.length > 0 && (
        <details>
          <summary>
            {zh ? '整次验证的限制和缺口' : 'Verification gaps and limitations'} ·{' '}
            {review.verificationGaps.length}
          </summary>
          {review.verificationGaps.map((gap, index) => (
            <p key={index}>{label(gap)}</p>
          ))}
        </details>
      )}
      <div className="graph-design__actions">
        <Field group label={zh ? '对照依据' : 'Compare with'}>
          <Select
            ariaLabel={zh ? '对照依据' : 'Compare with'}
            value={compare}
            options={[
              { value: '', label: zh ? '选择历史依据' : 'Select historical basis' },
              ...bases.map((b) => ({
                value: b.id,
                label:
                  (b.id === target.basisId
                    ? zh
                      ? '自当前依据冻结以来 · '
                      : 'Since current freeze · '
                    : '') +
                  new Date(b.createdAt).toLocaleString() +
                  ' · ' +
                  b.id.slice(-7),
              })),
            ]}
            onChange={(value) => {
              onCompare(value)
              setOnlyChanged(!!value)
              if (value) setGaps(false)
            }}
          />
        </Field>
        <Switch
          label={zh ? '只看变化' : 'Changes only'}
          checked={onlyChanged && !review.comparisonUnavailable}
          disabled={!compare || review.comparisonUnavailable}
          onChange={(v) => {
            setOnlyChanged(v)
            if (v) setGaps(false)
          }}
        />
        <Switch
          label={zh ? '只看缺口' : 'Gaps only'}
          checked={gaps}
          onChange={(v) => {
            setGaps(v)
            if (v) setOnlyChanged(false)
          }}
        />
      </div>
      {compare && !review.comparisonUnavailable && (
        <div className="muted">
          {zh ? '设计与证据变化' : 'Design and evidence changes'} ·{' '}
          {review.requirements.filter((r) => r.changed).length} · {zh ? '移出' : 'Removed'}{' '}
          {review.excluded.filter((r) => r.reason === 'removed').length}
          {review.requirements.some((r) => r.evidenceUnavailable) && (
            <p>
              {zh
                ? '部分场景没有可还原的对照回执，只比较可核对的变化。未解决的问题可通过“只看缺口”查看。'
                : 'Some earlier receipts are unavailable. Use Gaps only to see unresolved checks.'}
            </p>
          )}
        </div>
      )}
      {review.comparisonUnavailable && (
        <NoticeBanner tone="warning">
          {zh
            ? '无法读取对照依据，显示全部当前要求。'
            : 'Comparison unavailable. Showing current requirements.'}
        </NoticeBanner>
      )}
      {hidden > 0 && (
        <NoticeBanner
          tone="warning"
          action={
            <button type="button" className="btn btn--sm" onClick={reset}>
              {zh ? '显示全部' : 'Show all'}
            </button>
          }
        >
          {zh ? '筛选隐藏了需处理的要求' : 'Hidden requirements needing attention'} · {hidden}
        </NoticeBanner>
      )}
      <div className="graph-design__columns">
        <nav className="graph-design__list" aria-label={zh ? '业务要求' : 'Business requirements'}>
          {rows.map((r) => (
            <button
              type="button"
              className={
                'btn graph-design__requirement' + (row === r ? ' graph-design__selected' : '')
              }
              key={r.requirement.id}
              aria-pressed={row === r}
              ref={(node) => {
                if (node) triggers.current.set(r.requirement.id, node)
                else triggers.current.delete(r.requirement.id)
              }}
              onClick={() => {
                setSelection({ id: r.requirement.id, label: r.requirement.label })
                if (window.matchMedia('(max-width: 720px)').matches)
                  requestAnimationFrame(() => detailRef.current?.focus())
              }}
            >
              <strong>{r.requirement.label}</strong>
              <span>
                {r.blockers.length
                  ? zh
                    ? '阻塞候选'
                    : 'Blocking'
                  : r.requiresAttention
                    ? zh
                      ? '需处理'
                      : 'Review'
                    : r.items.some((i) => i.state === 'waiting')
                      ? zh
                        ? '待观察'
                        : 'Waiting'
                      : zh
                        ? '已核对'
                        : 'Checked'}{' '}
                · {r.items.length} {zh ? '项检查' : r.items.length === 1 ? 'check' : 'checks'}
              </span>
            </button>
          ))}
          {!rows.length && (
            <EmptyState title={zh ? '没有符合条件的要求' : 'No matching requirements'} />
          )}
          {(onlyChanged || gaps) && (
            <button className="btn btn--sm" type="button" onClick={reset}>
              {zh ? '清除筛选' : 'Clear filters'}
            </button>
          )}
        </nav>
        <div
          className="graph-design__stack"
          ref={detailRef}
          tabIndex={-1}
          role="region"
          aria-label={zh ? '要求详情' : 'Requirement details'}
        >
          {selection && (!row || (selection.item && !item)) && (
            <NoticeBanner tone="warning">
              {selection.label} ·{' '}
              {zh
                ? '该项已移出或被筛选隐藏，请重新选择。'
                : 'This item was removed or hidden. Select a requirement again.'}
            </NoticeBanner>
          )}
          {row && (
            <>
              <div className="graph-design__actions">
                <button
                  type="button"
                  className="btn btn--sm graph-design__return"
                  onClick={() => triggers.current.get(row.requirement.id)?.focus()}
                >
                  {zh ? '返回要求列表' : 'Back to requirements list'}
                </button>
                <strong>{row.requirement.label}</strong>
                <button
                  className="btn btn--sm"
                  type="button"
                  onClick={() => props.onLocate(row.requirement.id)}
                >
                  {zh ? '定位设计' : 'Locate design'}
                </button>
                {canEdit && (
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={busy}
                    onClick={() => props.onEdit(o?.id ?? row.requirement.id)}
                  >
                    {zh ? '调整检查' : 'Edit checks'}
                  </button>
                )}
              </div>
              <p>{row.requirement.description}</p>
              {compare &&
                row.changes?.map((c, i) => {
                  const kinds = {
                    added: zh ? '新增' : 'Added',
                    removed: zh ? '移出' : 'Removed',
                    requirement: zh ? '要求变化' : 'Requirement changed',
                    method: zh ? '方法变化' : 'Method changed',
                    expectation: zh ? '预期变化' : 'Expectation changed',
                    expired: zh ? '回执失效' : 'Expired evidence',
                    decision: zh ? '架构决定需复核' : 'Decision to review',
                    source: zh ? '依据变化' : 'Source changed',
                  }
                  return (
                    <p key={i}>
                      <strong>{kinds[c.kind]}</strong> ·{' '}
                      {[c.before, c.after].filter(Boolean).join(' → ')}
                    </p>
                  )
                })}
              {!!row.blockers.length && (
                <details>
                  <summary>
                    {zh ? '候选阻塞原因' : 'Why the candidate is blocked'} · {row.blockers.length}
                  </summary>
                  <ul>
                    {row.blockers.map((b, i) => (
                      <li key={i}>{reason(b)}</li>
                    ))}
                  </ul>
                </details>
              )}
              {row.sources
                .filter(
                  (s) => row.requirement.sourceIds.includes(s.id) || e?.sourceIds.includes(s.id),
                )
                .map((s) => (
                  <div key={s.id}>
                    <strong>
                      {e?.sourceIds.includes(s.id)
                        ? zh
                          ? '本项依据'
                          : 'Scenario source'
                        : zh
                          ? '要求出处'
                          : 'Requirement source'}{' '}
                      · {label(s.kind)} ·{' '}
                    </strong>
                    {sourceName(s, zh)}
                    {s.kind === 'material' && (
                      <details>
                        <summary>{zh ? '查看需求原文' : 'Original requirement'}</summary>
                        <p className="graph-design__instructions">
                          {review.materials?.find((m) => m.id === s.id)?.body ||
                            (zh
                              ? '原始材料暂不可读，请重读。'
                              : 'Material unavailable. Refresh to try again.')}
                        </p>
                      </details>
                    )}
                    {s.kind === 'clarify' && (
                      <details>
                        <summary>{zh ? '查看原澄清决定' : 'Original clarification'}</summary>
                        <p>{s.originalAnswer}</p>
                        {s.confirmedBasis && (
                          <p>
                            {zh ? '确认依据' : 'Confirmed basis'} · {s.confirmedBasis}
                          </p>
                        )}
                        {s.decision && <DecisionReadback decision={s.decision} />}
                      </details>
                    )}
                  </div>
                ))}
              {!row.items.length && (
                <NoticeBanner tone="warning">
                  {zh ? '还没有候选检查。请补充验证安排。' : 'Add a candidate check before review.'}
                </NoticeBanner>
              )}
              <div className="graph-design__scenarios">
                {row.items.map((i) => (
                  <button
                    type="button"
                    key={i.obligation.id}
                    ref={(node) => {
                      if (node) checkTriggers.current.set(i.obligation.id, node)
                      else checkTriggers.current.delete(i.obligation.id)
                    }}
                    aria-pressed={item === i}
                    className="btn graph-design__requirement"
                    onClick={() => {
                      setSelection({
                        id: row.requirement.id,
                        label: i.obligation.statement,
                        item: i.obligation.id,
                      })
                      if (window.matchMedia('(max-width: 720px)').matches)
                        requestAnimationFrame(() => {
                          checkHeading.current?.focus({ preventScroll: true })
                          checkHeading.current?.scrollIntoView?.({ block: 'start' })
                        })
                    }}
                  >
                    <span>
                      {i.obligation.stage === 'mergeRequest' ? 'MR' : zh ? '候选' : 'Candidate'} ·{' '}
                      {i.obligation.statement}
                    </span>
                    <Outcome item={i} zh={zh} />
                  </button>
                ))}
              </div>
              {item && o && (
                <section
                  className="graph-design__stack graph-design__selected"
                  aria-label={o.statement}
                >
                  <h4 tabIndex={-1} ref={checkHeading} className="graph-design__return">
                    {o.statement}
                  </h4>
                  <button
                    type="button"
                    className="btn btn--sm graph-design__return"
                    onClick={() => checkTriggers.current.get(o.id)?.focus()}
                  >
                    {zh ? '返回所选检查' : 'Back to selected check'}
                  </button>
                  <div className="graph-design__diff">
                    <div>
                      <strong>{zh ? '预期' : 'Expected'}</strong>
                      <p>{e?.expected || (zh ? '尚待明确' : 'Needs confirmation')}</p>
                      {!!e?.pending && (
                        <p>
                          {zh ? '待确认' : 'Open'} · {e.pending}
                        </p>
                      )}
                      {!!e?.inference && (
                        <p className="muted">
                          {zh ? '模型推断' : 'Model inference'} · {e.inference}
                        </p>
                      )}
                      {method?.kind === 'execution' && (
                        <p>
                          {method.profileRef.id} · v{method.profileRef.revision} ·{' '}
                          {method.testRefs.join(', ')}
                        </p>
                      )}
                      {method?.kind === 'mr' && (
                        <p>
                          {factNames[method.fact][zh ? 0 : 1]} ·{' '}
                          {method.method === 'care'
                            ? zh
                              ? '自动看护'
                              : 'Care history'
                            : method.requiredEvidence}
                        </p>
                      )}
                      {(method?.kind === 'manual' || method?.kind === 'mr') &&
                        method.instructions.trim() &&
                        method.instructions.trim() !== e?.expected.trim() && (
                          <p>
                            {zh ? '核对方法' : 'How to check'} · {method.instructions}
                          </p>
                        )}
                    </div>
                    <div>
                      <strong>{zh ? '实际观察' : 'Observed'}</strong>
                      {item.observed.length ? (
                        item.observed.map((v, i) => <p key={i}>{v}</p>)
                      ) : (
                        <p>{label(item.state)}</p>
                      )}
                      {[...new Set(item.reasons)].map((r) => (
                        <p key={r} className="muted">
                          {label(r)}
                        </p>
                      ))}
                    </div>
                  </div>
                  <div className="graph-design__actions">
                    {canEdit && item.reasons.includes('expectation-unconfirmed') && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() =>
                          props.clarify(
                            row.requirement.id,
                            [o.statement, e?.pending].filter(Boolean).join('\n'),
                          )
                        }
                      >
                        {zh ? '请求澄清' : 'Request clarification'}
                      </button>
                    )}
                    {canEdit && method?.kind === 'manual' && target.candidateTreeOid && (
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={busy}
                        onClick={() => actions.accept(o.id)}
                      >
                        {zh ? '记录人工验收' : 'Record acceptance'}
                      </button>
                    )}
                    {canRecord &&
                      method?.kind === 'mr' &&
                      method.method === 'manual' &&
                      item.binding && (
                        <button
                          type="button"
                          className="btn btn--primary"
                          disabled={busy}
                          onClick={() => setObservation({ item, target })}
                        >
                          {zh ? '补充 MR 观察' : 'Add MR observation'}
                        </button>
                      )}
                    {props.canVerify && method?.kind !== 'mr' && target.basisId && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || props.verifyDisabled}
                        onClick={props.onVerify}
                      >
                        {zh ? '验证本次候选' : 'Verify this candidate'}
                      </button>
                    )}
                  </div>
                  {item.evidence.map(({ evidence: r, freshness, reasons }, index) => {
                    const current = item.currentEvidenceId === r.id
                    const caption = [
                      current
                        ? zh
                          ? '当前回执'
                          : 'Current receipt'
                        : zh
                          ? '历史回执'
                          : 'Earlier receipt',
                      r.candidateTreeOid?.slice(0, 12),
                      new Date(r.recordedAt).toLocaleString(),
                      (zh ? '候选回执 #' : 'Candidate receipt #') +
                        item.evidence
                          .slice(index)
                          .filter(
                            (v) =>
                              v.evidence.candidateTreeOid === r.candidateTreeOid &&
                              v.evidence.basisDigest === r.basisDigest,
                          ).length,
                      label(r.result),
                      label(freshness),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <details key={r.id} open={current}>
                        <summary>{caption}</summary>
                        <div className="graph-design__stack">
                          <span>{r.summary}</span>
                          <span className="muted">
                            {reasons.map(label).join(' · ')}{' '}
                            {r.limitations
                              .map((v) =>
                                !zh &&
                                r.kind === 'acceptance' &&
                                v === '仅记录指定候选和范围的人工作出的验收判断。'
                                  ? 'Human assessment applies only to this candidate and scope.'
                                  : v,
                              )
                              .join(' ')}
                          </span>
                          {!!r.artifactRef && (
                            <button
                              type="button"
                              className="btn btn--sm"
                              onClick={() => actions.open(r.id)}
                            >
                              {zh ? '查看原始结果' : 'View original result'} · {caption}
                            </button>
                          )}
                        </div>
                      </details>
                    )
                  })}
                  {item.receipts.map((r) => (
                    <div key={r.requestId} className="graph-design__stack">
                      <strong>
                        {label(r.result)} ·{' '}
                        <AttributionChip userId={r.actor} user={authors.get(r.actor)} /> ·{' '}
                        {new Date(r.recordedAt).toLocaleString()}
                      </strong>
                      <span>
                        {r.summary} · {r.observed.join(' · ')} ·{' '}
                        {r.binding === item.binding && r.basisDigest === target.basisDigest
                          ? label('current')
                          : label('stale')}
                      </span>
                      <button
                        className="btn btn--sm"
                        type="button"
                        onClick={(e) => {
                          materialTrigger.current = e.currentTarget
                          setOriginal({ kind: 'mr-observations', id: r.requestId })
                        }}
                      >
                        {r.readable
                          ? zh
                            ? '查看材料'
                            : 'View material'
                          : zh
                            ? '材料不可读，重试'
                            : 'Material unavailable, retry'}
                      </button>
                    </div>
                  ))}
                  {o.stage === 'candidate' &&
                    target.candidateTreeOid &&
                    !references.some((t) => t.obligationId === o.id) && (
                      <span className="muted">
                        {zh
                          ? '此检查暂无单独的代码引用。'
                          : 'No code reference is linked to this check.'}
                      </span>
                    )}
                  {references.map((t) => (
                    <div key={t.id} className="graph-design__actions">
                      {t.status === 'proposed' ? (
                        <span>
                          {t.path} {t.testRef}
                        </span>
                      ) : (
                        <button
                          className="btn btn--sm"
                          type="button"
                          onClick={(e) => {
                            materialTrigger.current = e.currentTarget
                            setOriginal({ kind: 'checked-files', id: t.id })
                          }}
                        >
                          {zh ? '打开代码' : 'Open code'} · {t.path} {t.testRef}
                        </button>
                      )}
                      <span className="muted">
                        {t.obligationId
                          ? zh
                            ? '本项检查'
                            : 'This check'
                          : zh
                            ? '整条要求'
                            : 'Whole requirement'}{' '}
                        · {label(t.status)}
                      </span>
                    </div>
                  ))}
                </section>
              )}
              <GraphDecisionReview
                controls={{
                  ...props,
                  openChecked: (id, button) => {
                    materialTrigger.current = button
                    setOriginal({ kind: 'checked-files', id })
                  },
                }}
                changes={review.decisionChanges}
                requirementId={row.requirement.id}
              />
            </>
          )}
        </div>
      </div>
      {!!review.excluded.length && (
        <details>
          <summary>
            {zh ? '未纳入和已移出' : 'Excluded and removed'} · {review.excluded.length}
          </summary>
          {review.excluded.map((r) => (
            <p key={r.id}>
              {r.label} · {label(r.reason)}
            </p>
          ))}
        </details>
      )}
      {observation && (
        <Observation controls={props} {...observation} close={() => setObservation(null)} />
      )}
      <Dialog
        triggerRef={materialTrigger}
        open={!!original}
        title={
          original?.kind === 'checked-files'
            ? zh
              ? '已核对代码'
              : 'Checked code'
            : zh
              ? '原始观察材料'
              : 'Original observation'
        }
        size="lg"
        onClose={() => setOriginal(null)}
      >
        {raw.isLoading && <LoadingState />}
        {raw.error && <ErrorBanner error={raw.error} onRetry={() => void raw.refetch()} />}
        {raw.data && (
          <div className="graph-design">
            {raw.data.trace && (
              <p>
                {raw.data.trace.path} · {raw.data.trace.blobOid}
              </p>
            )}
            <pre>
              {raw.data.content ??
                raw.data.material ??
                (zh ? '材料暂不可读' : 'Material unavailable')}
            </pre>
          </div>
        )}
      </Dialog>
    </div>
  )
}
