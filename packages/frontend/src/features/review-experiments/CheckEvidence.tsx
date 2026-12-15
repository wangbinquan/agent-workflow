import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type {
  ReviewCheckDetail,
  ReviewCheckContent,
  ReviewCheckRevision,
  ReviewTrial,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { Card } from '@/components/Card'
import { Dialog } from '@/components/Dialog'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { readTime, shortDigest, term, useReviewLanguage, MaterialSummary } from './ReviewMaterial'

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
export type TextKey = Exclude<keyof typeof fieldText, 'method' | 'steps' | 'requiredEvidence'>
export const textFields: TextKey[] = [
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
export function VersionFacts({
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

export function CheckSources({ check, zh }: { check: ReviewCheckDetail; zh: boolean }) {
  const authors = useUserLookup(check.sources.map((s) => s.comment.author))
  return (
    <>
      {' '}
      {!!check.sources.length && (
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
    </>
  )
}
export function RawObservation({ trial, zh }: { trial: ReviewTrial; zh: boolean }) {
  const { receipt, observation } = trial
  const contributors = useUserLookup([observation?.actor])
  return (
    <>
      {' '}
      {receipt.error && <NoticeBanner tone="warning">{term(zh, receipt.error)}</NoticeBanner>}
      {receipt.taskId && (
        <>
          <span>
            {zh ? '执行任务' : 'Execution'} · <code>{receipt.taskId}</code> ·{' '}
            {zh ? '代次' : 'Generation'} {receipt.generation ?? '—'}
          </span>
          <span>
            {receipt.models.join(', ') || '—'} · {receipt.inputTokens ?? '—'} /{' '}
            {receipt.outputTokens ?? '—'} tokens · {zh ? '模型费用' : 'Model cost'}{' '}
            {receipt.modelCost ?? '—'}
          </span>
        </>
      )}
      {observation && (
        <>
          <strong>
            {term(zh, observation.result)} ·{' '}
            <AttributionChip
              userId={observation.actor}
              user={contributors.get(observation.actor)}
            />
          </strong>
          <pre>{observation.actual}</pre>
          {observation.evidence.map((e) => (
            <details key={e.name}>
              <summary>{e.name}</summary>
              <pre>{e.content}</pre>
            </details>
          ))}
        </>
      )}
      {receipt.output && (
        <>
          <strong>{receipt.output.actual}</strong>
          {receipt.output.checks.map((c) => (
            <p key={c.id}>
              {c.id} · {term(zh, c.passed ? 'passed' : 'failed')} · {c.observation}
            </p>
          ))}
          {receipt.output.findings.map((f) => (
            <p key={f.id}>
              {f.id} · {f.text}
            </p>
          ))}
        </>
      )}
      {receipt.raw && (
        <details>
          <summary>{zh ? '回执原文与摘要' : 'Original receipt and digest'}</summary>
          <code>{receipt.digest}</code>
          <pre>{receipt.raw}</pre>
        </details>
      )}
    </>
  )
}

type EvidenceRef = {
  repoId: string
  id: string
  revision: number
  digest?: string
  trialId?: string
  sequence?: number
  targetDigest?: string
}
// A fixed reference is a reader. It never mounts a check editor, starts a trial,
// restores an unrelated draft, or silently substitutes the latest revision.
export function PinnedCheck({ pinned }: { pinned: EvidenceRef }) {
  const zh = useReviewLanguage()
  const [open, setOpen] = useState(false)
  const title =
    (pinned.trialId
      ? zh
        ? '查看试用 v'
        : 'View trial v'
      : zh
        ? '查看冻结检查 v'
        : 'View check v') + pinned.revision
  return (
    <>
      <button
        className="btn"
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
      >
        {title}
      </button>
      {open && (
        <Dialog
          open
          size="lg"
          title={title}
          onClose={() => setOpen(false)}
          footer={
            <button type="button" className="btn" onClick={() => setOpen(false)}>
              {zh ? '关闭' : 'Close'}
            </button>
          }
        >
          <Reader pinned={pinned} zh={zh} />
        </Dialog>
      )}
    </>
  )
}
function Reader({ pinned, zh }: { pinned: EvidenceRef; zh: boolean }) {
  const record = useQuery({
    queryKey: ['review-check-evidence', pinned.id],
    queryFn: ({ signal }) =>
      api.get<ReviewCheckDetail>(
        '/api/review-checks/' + encodeURIComponent(pinned.id),
        undefined,
        signal,
      ),
    retry: false,
    refetchOnMount: 'always',
    gcTime: 0,
  })
  if (record.error)
    return (
      <ErrorBanner
        message={
          zh
            ? '检查不可用或无权查看，请确认原任务的访问权限。'
            : 'Check unavailable. Verify access to the source task.'
        }
        error={record.error}
        onRetry={() => void record.refetch()}
      />
    )
  if (!record.data || record.isFetching) return <LoadingState />
  const check = record.data
  const version = check.revisions.find((r) => r.revision === pinned.revision)
  const trial = pinned.trialId
    ? check.trials.find((t) => t.id === pinned.trialId && t.revision === pinned.revision)
    : undefined
  const judgment = pinned.sequence ? trial?.judgments[pinned.sequence - 1] : undefined
  if (
    check.id !== pinned.id ||
    check.repoId !== pinned.repoId ||
    !version ||
    (pinned.digest && version.digest !== pinned.digest) ||
    (pinned.trialId && !trial) ||
    (pinned.sequence && !judgment) ||
    (pinned.targetDigest && trial?.target.digest !== pinned.targetDigest)
  )
    return (
      <NoticeBanner tone="warning">
        {zh
          ? '无法读取指定修订或试用，请核对原始引用。'
          : 'The pinned revision or trial is unavailable. Check the original reference.'}
      </NoticeBanner>
    )
  return (
    <div className="review-experiment review-experiment__stack">
      <h3>
        {version.content.name} · v{version.revision}
      </h3>
      {trial && (
        <Card title={zh ? '原始结果' : 'Raw observation'}>
          <MaterialSummary zh={zh} target={trial.target} />
          <RawObservation trial={trial} zh={zh} />
          {judgment && (
            <div>
              <strong>
                #{pinned.sequence} · {term(zh, judgment.effective)}
              </strong>
              <p>
                {judgment.actor} · {readTime(judgment.at)} · {judgment.explanation}
              </p>
              <pre>
                {[
                  judgment.observedFailure,
                  judgment.independentExpectation,
                  judgment.originalCheckEvidence,
                  judgment.originalCandidate,
                  ...judgment.evidenceRefs,
                ]
                  .filter(Boolean)
                  .join('\n')}
              </pre>
            </div>
          )}
        </Card>
      )}
      <CheckSources check={check} zh={zh} />
      <VersionFacts value={version} zh={zh} />
    </div>
  )
}
