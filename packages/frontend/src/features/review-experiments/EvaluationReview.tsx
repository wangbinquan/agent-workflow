import { useState, useRef, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  EvaluationBlindItem,
  EvaluationBlindQueue,
  EvaluationDetail,
  ReviewSample,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { LoadingState } from '@/components/LoadingState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { EmptyState } from '@/components/EmptyState'
import { ProgressBar, progressPercent } from '@/components/ProgressBar'
import { Field, TextArea, NumberInput, Switch } from '@/components/Form'
import { Select } from '@/components/Select'
import { showAndFocus } from '@/lib/show-and-focus'
import { evaluationBase, label } from './evaluationModel'
import { ReviewAttribution, shortDigest, useReviewCommand } from './ReviewMaterial'
import type { EvaluationActions } from './EvaluationWorkspace'

export function EvaluationReview(props: EvaluationActions & { id: string }) {
  const { id, zh, move, user, setBusy, busy } = props
  const base = evaluationBase + '/' + id
  const client = useQueryClient(),
    command = useReviewCommand()
  const queryKey = ['evaluation-review', id, user]
  const [pinned, pin] = useState<EvaluationBlindItem>(),
    [reveal, setReveal] = useState(false)
  const [epoch, reset] = useState(0)
  const top = useRef<HTMLDivElement>(null)
  const view = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.get<EvaluationBlindQueue>(base + '/reviews', undefined, signal),
    refetchInterval: (q) => (q.state.data && !q.state.data.ready ? 5000 : false),
    refetchOnWindowFocus: false,
  })
  const queue = view.data
  // The server can reorder pending items after another review is saved.
  // A form always belongs to its anonymous receipt, never to a queue index.
  const current = pinned
    ? queue?.items.find((i) => i.reviewId === pinned.reviewId)
    : (queue?.items.find((i) => !i.previous) ?? queue?.items[0])
  useEffect(() => {
    if (current && !pinned) pin(current)
  }, [current, pinned])
  const refresh = () => void view.refetch()
  if (!queue)
    return view.error ? <ErrorBanner error={view.error} onRetry={refresh} /> : <LoadingState />
  const item = current ?? pinned
  const next = (which: string, items = queue.items) => {
    showAndFocus(
      () => {
        props.setDirty(false)
        pin(items.find((i) => i.reviewId === which))
        reset((n) => n + 1)
      },
      () => top.current?.focus(),
    )
  }
  return (
    <div className="review-experiment__stack" tabIndex={-1} ref={top}>
      <ProgressBar
        label={
          (zh ? '已复核 ' : 'Reviewed ') +
          (queue.required - queue.remaining) +
          ' / ' +
          queue.required
        }
        percent={progressPercent(queue.required - queue.remaining, queue.required)}
        detail={
          zh
            ? '匿名顺序，逐一复核所有有效结果，包括没有提出意见的结果。'
            : 'Random order. Review all valid outputs, including those without findings.'
        }
      />
      {queue.revealed && (
        <NoticeBanner tone="warning">
          {zh
            ? '已解盲。后续只能补记非盲判断，待办清零也不能恢复独立收益。请由负责人复制重跑并安排独立复核。'
            : 'Assignments are visible. Added judgments are non-blind records only. They cannot restore comparable pairs. The owner can copy and rerun with an independent reviewer.'}
        </NoticeBanner>
      )}
      {!queue.ready ? (
        <NoticeBanner tone="info">
          {zh ? '等待批次结算，再显示匿名结果。' : 'The blind queue opens after settlement.'}
        </NoticeBanner>
      ) : (
        <div className="review-experiment__bar">
          <strong>
            {queue.remaining
              ? (zh ? '待复核 ' : 'Pending ') + queue.remaining
              : zh
                ? '已处理所有可复核结果'
                : 'All available outputs reviewed'}
          </strong>
          {!!item && (
            <Select
              disabled={busy}
              value={item.reviewId}
              ariaLabel={zh ? '切换匿名结果' : 'Choose anonymous output'}
              options={queue.items.map((i, n) => ({
                value: i.reviewId,
                label:
                  n +
                  1 +
                  ' · ' +
                  shortDigest(i.reviewId) +
                  (i.previous ? (zh ? ' · 已复核' : ' · Reviewed') : ''),
              }))}
              onChange={(v) => props.go(() => next(v))}
            />
          )}
          <button type="button" className="btn btn--sm" onClick={refresh} disabled={busy}>
            {zh ? '刷新' : 'Refresh'}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy}
            onClick={() =>
              props.go(() => (queue.revealed ? move({ id, view: 'report' }) : setReveal(true)))
            }
          >
            {queue.revealed
              ? zh
                ? '查看报告'
                : 'View report'
              : queue.remaining
                ? zh
                  ? '提前解盲'
                  : 'Reveal early'
                : zh
                  ? '解盲并查看报告'
                  : 'Reveal and view report'}
          </button>
        </div>
      )}
      {command.banner(refresh)}
      {item ? (
        <JudgmentForm
          key={item.reviewId + '/' + epoch}
          {...props}
          base={base}
          item={item}
          missing={!current}
          reload={() => props.go(() => next(current?.reviewId ?? queue.items[0]?.reviewId ?? ''))}
          saved={(received) => {
            client.setQueryData(queryKey, received)
            next(received.items.find((i) => !i.previous)?.reviewId ?? item.reviewId, received.items)
          }}
          refresh={refresh}
        />
      ) : queue.ready ? (
        <EmptyState
          title={zh ? '没有可复核输出' : 'No results to review'}
          description={zh ? '执行缺失会保留在报告里。' : 'Missing outcomes remain in the report.'}
        />
      ) : null}
      <ConfirmDialog
        open={reveal}
        title={zh ? '确认结束盲评？' : 'End blind review?'}
        tone={queue.remaining ? 'danger' : 'default'}
        description={
          zh
            ? '查看后无法恢复匿名状态。未完成复核和后续改判都无法计为盲评。已停止的批次解盲后无法续跑。'
            : 'Revealing is permanent. Later judgments only document the result and cannot count toward independent gains. A stopped batch can no longer resume.'
        }
        confirmLabel={zh ? '解盲并查看报告' : 'Reveal and view report'}
        onClose={() => setReveal(false)}
        onConfirm={async () => {
          setBusy(true)
          const result = await command.send<EvaluationDetail>(base + '/reveal', {
            expectedVersion: queue.version,
          })
          setBusy(false)
          if (result) move({ id, view: 'report' })
        }}
      />
    </div>
  )
}
function JudgmentForm({
  base,
  item,
  zh,
  setBusy,
  setDirty,
  saved,
  refresh,
  busy,
  user,
  reload,
  missing,
}: EvaluationActions & {
  reload: () => void
  missing: boolean
  base: string
  item: EvaluationBlindItem
  saved: (q: EvaluationBlindQueue) => void
  refresh: () => void
}) {
  const command = useReviewCommand()
  const [editing, edit] = useState(!item.previous)
  const [opened, open] = useState(false)
  const material = useQuery({
    queryKey: ['evaluation-material', base, user, item.reviewId],
    enabled: opened,
    queryFn: ({ signal }) =>
      api.get<{ files: ReviewSample['files'] }>(
        base + '/reviews/' + item.reviewId + '/material',
        undefined,
        signal,
      ),
  })
  const [original, setOriginal] = useState(item)
  const [basis, setBasis] = useState(original.previous?.basis ?? ''),
    [reason, setReason] = useState('')
  const [seconds, setSeconds] = useState<number>()
  const [abstain, setAbstain] = useState(false)
  const [matches, setMatches] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      item.findings.map((f) => {
        const prev = item.previous,
          match = prev?.matches.find((m) => m.findingId === f.id)
        return [
          f.id,
          match
            ? 'issue/' + match.issueId
            : prev?.falsePositives.includes(f.id)
              ? 'fp'
              : prev?.unresolved.includes(f.id)
                ? 'open'
                : '',
        ]
      }),
    ),
  )
  const classified = item.findings.every((f) => !!matches[f.id])
  const stale =
    missing ||
    original.sequence !== item.sequence ||
    original.oracle.version !== item.oracle.version
  const valid =
    (abstain || classified) && !!basis.trim() && (!item.previous || !!reason.trim()) && !stale
  async function submit() {
    if (!valid || busy) return
    setBusy(true)
    const updates = Object.entries(matches)
    const result = await command.send<EvaluationBlindQueue>(base + '/verdicts', {
      reviewId: item.reviewId,
      oracleVersion: item.oracle.version,
      expectedSequence: item.sequence,
      matches: updates.flatMap(([findingId, v]) =>
        v.startsWith('issue/') ? [{ findingId, issueId: v.slice(6) }] : [],
      ),
      falsePositives: updates.filter(([, v]) => v === 'fp').map(([k]) => k),
      unresolved: updates.filter(([, v]) => v === 'open').map(([k]) => k),
      abstain,
      basis,
      reason,
      humanMs: seconds ? Math.round(seconds * 1000) : null,
    })
    setBusy(false)
    if (result) saved(result)
    else refresh()
  }
  const { oracle } = item
  return (
    <>
      {stale && (
        <NoticeBanner tone="warning">
          {zh
            ? '复核或判据已变。保留了本次输入，请对照后重新确认。'
            : 'The oracle or judgment changed. Compare the saved version with this input.'}
          <pre>{item.previous?.basis}</pre>
          {missing ? (
            <p>
              {zh
                ? '本条已移出队列，现有输入留在此处，不能提交到另一条结果。'
                : 'This result left the queue. Your notes cannot be submitted against another result.'}
            </p>
          ) : (
            <button
              type="button"
              className="btn btn--xs"
              disabled={busy}
              onClick={() => {
                setOriginal(item)
                setMatches({})
                setReason('')
                setAbstain(false)
                setDirty(true)
                edit(true)
                command.clear()
              }}
            >
              {zh ? '保留依据，重新匹配' : 'Keep notes and match again'}
            </button>
          )}
          <button type="button" className="btn btn--xs" onClick={reload}>
            {zh ? '重读' : 'Reload'}
          </button>
        </NoticeBanner>
      )}
      <div className="review-experiment__split">
        <Card title={zh ? '原题与独立判据' : 'Original input and oracle'}>
          <div className="review-experiment__stack">
            <strong>{item.scenario}</strong>
            <pre>{item.input}</pre>
            <details onToggle={(event) => open(event.currentTarget.open)}>
              <summary>
                {zh ? '核对原始材料' : 'Inspect frozen files'} · {item.files.length}
              </summary>
              {material.isLoading ? (
                <LoadingState size="compact" />
              ) : material.error ? (
                <ErrorBanner error={material.error} onRetry={() => void material.refetch()} />
              ) : (
                material.data?.files.map((f) => (
                  <div key={f.path}>
                    <strong>
                      {f.path} · {shortDigest(f.digest)}
                    </strong>
                    <pre>{f.content}</pre>
                  </div>
                ))
              )}
            </details>
            <strong>
              {zh ? '判据' : 'Oracle'} v{oracle.version} ·{' '}
              <ReviewAttribution value={oracle.owner} />
            </strong>
            <div>{oracle.applies}</div>
            <div className="review-experiment__quote">{oracle.basis}</div>
            {oracle.normal
              ? zh
                ? '正常题，预期无问题'
                : 'No expected issues'
              : oracle.issues.map((i) => (
                  <div key={i.id}>
                    <strong>
                      {i.id} · {label(zh, i.severity)}
                    </strong>
                    <p>{i.description}</p>
                  </div>
                ))}
            {oracle.requiredChecks.length > 0 && (
              <div>
                {zh ? '强制检查' : 'Required checks'} · {oracle.requiredChecks.join(', ')}
              </div>
            )}
          </div>
        </Card>
        <Card title={(zh ? '匿名结果 ' : 'Anonymous output ') + shortDigest(item.reviewId)}>
          <div className="review-experiment__stack" inert={busy} aria-busy={busy}>
            <pre>{item.actual}</pre>
            {item.checks.map((c) => (
              <div key={c.id}>
                {c.id} · {label(zh, c.passed ? 'passed' : 'failed')} · {c.observation}
              </div>
            ))}
            {!item.findings.length && (
              <NoticeBanner tone="info">
                {zh
                  ? '未提出问题。请依据原题判断是否存在漏检。'
                  : 'No findings. Check the reference for missed issues.'}
              </NoticeBanner>
            )}
            {item.findings.map((f) => (
              <div key={f.id} className="review-experiment__row">
                <strong>{f.text}</strong>
                <Select
                  ariaLabel={f.id}
                  value={matches[f.id] ?? ''}
                  disabled={!editing || busy}
                  options={[
                    ...oracle.issues.map((i) => ({
                      value: 'issue/' + i.id,
                      label: i.id + ' · ' + i.description,
                      disabled:
                        matches[f.id] !== 'issue/' + i.id &&
                        Object.values(matches).includes('issue/' + i.id),
                    })),
                    { value: 'fp', label: zh ? '确认误报' : 'Confirmed false positive' },
                    { value: 'open', label: zh ? '新问题或待裁决' : 'New finding or unresolved' },
                  ]}
                  onChange={(v) => {
                    setDirty(true)
                    setMatches({ ...matches, [f.id]: v })
                  }}
                />
              </div>
            ))}
            {!editing && item.previous ? (
              <>
                <div className="review-experiment__quote">{item.previous.basis}</div>
                <button type="button" className="btn" onClick={() => edit(true)}>
                  {zh ? '更改判定' : 'Revise judgment'}
                </button>
              </>
            ) : (
              <>
                <Switch
                  checked={abstain}
                  label={zh ? '依据不足，暂不判定' : 'Abstain for insufficient evidence'}
                  onChange={(v) => {
                    setDirty(true)
                    setAbstain(v)
                  }}
                />
                <Field label={zh ? '复核依据' : 'Review evidence'} required>
                  <TextArea
                    rows={3}
                    value={basis}
                    onChange={(v) => {
                      setDirty(true)
                      setBasis(v)
                    }}
                  />
                </Field>
                {!!item.previous && (
                  <Field label={zh ? '改判原因' : 'Reason for revision'} required>
                    <TextArea
                      rows={2}
                      value={reason}
                      onChange={(v) => {
                        setDirty(true)
                        setReason(v)
                      }}
                    />
                  </Field>
                )}
                <Field
                  label={zh ? '本次人工复核秒数' : 'Seconds spent reviewing'}
                  hint={
                    zh
                      ? '仅填实测用时，未知留空。'
                      : 'Enter measured time only. Leave blank if unknown.'
                  }
                >
                  <NumberInput
                    min={1}
                    value={seconds}
                    onChange={(v) => {
                      setDirty(true)
                      setSeconds(v)
                    }}
                  />
                </Field>
                {command.banner(refresh)}
                <button
                  type="button"
                  className="btn btn--primary"
                  data-testid="evaluation-verdict"
                  disabled={busy || !valid}
                  onClick={() => void submit()}
                >
                  {!item.blind
                    ? zh
                      ? '补记非盲判断'
                      : 'Record non-blind judgment'
                    : zh
                      ? '保存并看下一题'
                      : 'Save and continue'}
                </button>
              </>
            )}
          </div>
        </Card>
      </div>
    </>
  )
}
