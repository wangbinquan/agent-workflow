import { useState } from 'react'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type {
  EvaluationCell,
  EvaluationReport,
  EvaluationDetail,
  EvaluationSample,
  EvaluationSpec,
  EvaluationOracle,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { ProgressBar, progressPercent } from '@/components/ProgressBar'
import { StatusChip } from '@/components/StatusChip'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Dialog } from '@/components/Dialog'
import { Field, TextArea } from '@/components/Form'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { TabBar, tabDomIds } from '@/components/TabBar'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import type { EvaluationActions } from './EvaluationWorkspace'
import type { EvaluationLocation } from './EvaluationEntry'
import { OracleFields } from './EvaluationCases'
import { FrozenSummary } from './EvaluationWizard'
import { AnswerConflictNotice, ReportView } from './EvaluationReport'
import {
  ReviewAttribution,
  readTime,
  shortDigest,
  useReviewCommand,
  useReviewExit,
} from './ReviewMaterial'
import {
  reportingBase,
  evaluationBase,
  activeStatus,
  duration,
  money,
  label,
} from './evaluationModel'

type Action = 'stop' | 'finish' | 'resume' | 'retry'
function Correction({
  row,
  rerun,
  zh,
  sample,
  close,
  save,
  busy,
  error,
}: {
  zh: boolean
  row: EvaluationDetail
  rerun: (draft: EvaluationOracle) => void
  sample: EvaluationSample
  close: () => void
  busy: boolean
  error: React.ReactNode
  save: (oracle: EvaluationOracle, reason: string) => void
}) {
  const [oracle, setOracle] = useState({ ...sample.oracle, version: sample.oracle.version + 1 }),
    [reason, setReason] = useState('')
  const exit = useReviewExit(zh)
  const current = useQuery({
    queryKey: ['evaluation-report', row.id, row.owner, { revision: row.version }],
    queryFn: ({ signal }) =>
      api.get<EvaluationReport>(
        reportingBase + '/' + row.id + '/report',
        { revision: row.version },
        signal,
      ),
  })
  const report = current.data
  const affected =
    report?.rows.filter((s) => s.variant === report.pair[0] && s.caseKey === sample.key && s.paired)
      .length ?? 0
  return (
    <>
      <Dialog
        open
        size="lg"
        title={sample.key + ' · ' + (zh ? '修订独立判据' : 'Revise oracle')}
        dismissDisabled={busy}
        onClose={() => exit.go(close)}
        footer={
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => exit.go(close)}>
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || !reason.trim()}
              onClick={() => save(oracle, reason)}
            >
              {row.revealed
                ? zh
                  ? '修订并补记非盲判断'
                  : 'Revise for non-blind records'
                : zh
                  ? '提交并全部重判'
                  : 'Apply and rejudge'}
            </button>
          </>
        }
      >
        <div className="review-experiment" inert={busy} aria-busy={busy}>
          <NoticeBanner tone="warning">
            {zh
              ? '同题所有变体都要按新版重判，旧报告仍可查阅。若新判据出现在原输入、文件或提示中，需调整材料后重跑。已解盲后无法补记为盲评。'
              : 'Rejudge every variant of this case. Prior reports remain available. Answers present in the original input, files or prompts require a new run with revised materials. Unblinded reviews cannot become blind.'}
          </NoticeBanner>
          {report && (
            <p>
              {report.pair} ·{' '}
              {zh ? '修订后首轮可比对数上限' : 'First-pair ceiling immediately after correction'}{' '}
              {report.complete - affected}/{report.planned}
            </p>
          )}
          {row.revealed && (
            <NoticeBanner tone="warning">
              {zh
                ? '已解盲，这一题只能补记非盲判断，重判后仍为 0 对。需由负责人复制方案重新指定独立复核人。'
                : 'Revealed. This case will have zero comparable pairs even after rejudging. Only the owner can arrange a new blind run.'}
              <button type="button" className="btn" onClick={() => rerun(oracle)}>
                {zh ? '复制重跑并安排独立复核' : 'Copy for independent review'}
              </button>
            </NoticeBanner>
          )}
          <OracleFields
            correction
            zh={zh}
            value={oracle}
            change={(v) => {
              setOracle(v)
              exit.setDirty(true)
            }}
          />
          <Field label={zh ? '修改依据' : 'Reason for changing the oracle'} required>
            <TextArea
              value={reason}
              rows={2}
              onChange={(v) => {
                setReason(v)
                exit.setDirty(true)
              }}
            />
          </Field>
          {error}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}

function Attempts({ zh, cell }: { zh: boolean; cell: EvaluationCell }) {
  return (
    <div className="review-experiment__stack">
      {cell.attempts.map((a) => {
        const r = a.receipt
        return (
          <div key={a.number} className="review-experiment__row">
            <div className="review-experiment__bar">
              <strong>
                #{a.number} · {a.number === 1 ? (zh ? '首轮' : 'First') : zh ? '额外重试' : 'Retry'}{' '}
                · {label(zh, r.state)}
              </strong>
              {r.taskId && r.startedAt !== null && (
                <Link to="/tasks/$id" target="_blank" params={{ id: r.taskId }}>
                  {zh ? '任务记录' : 'Task record'}
                </Link>
              )}
            </div>
            <div className="review-experiment__meta">
              {readTime(a.requestedAt)} · {r.taskId} · {r.models.join(', ')} ·{' '}
              {r.digest && shortDigest(r.digest)}
            </div>
            <span>
              {zh ? '模型费用' : 'Model'} {money(r.modelCost)} · {zh ? '工具费用' : 'Tools'}{' '}
              {money(r.toolCost)} · {zh ? '价格版本' : 'Price revision'} {r.priceRevision ?? '—'}
            </span>
            {r.error && <NoticeBanner tone="warning">{label(zh, r.error)}</NoticeBanner>}
            {r.output && (
              <>
                <pre>{r.output.actual}</pre>
                {r.output.findings.map((f) => (
                  <p key={f.id}>
                    {f.id} · {f.text}
                  </p>
                ))}
              </>
            )}
            {r.raw && (
              <details>
                <summary>{zh ? '原始回执' : 'Raw receipt'}</summary>
                <pre>{r.raw}</pre>
              </details>
            )}
            {a.verdicts.map((v) => (
              <details key={v.sequence}>
                <summary>
                  {zh ? '复核' : 'Judgment'} #{v.sequence} · {zh ? '判据' : 'Oracle'} v
                  {v.oracleVersion} · {v.blind ? (zh ? '盲评' : 'Blind') : label(zh, 'unblinded')}
                </summary>
                <p>
                  <ReviewAttribution value={v.actor} /> · {readTime(v.at)} · {duration(v.humanMs)}
                </p>
                <pre>{v.basis}</pre>
                <p>{v.reason}</p>
                {v.matches.map((m) => (
                  <div key={m.issueId}>
                    {m.findingId} → {m.issueId}
                  </div>
                ))}
                <div>
                  {zh ? '误报' : 'False positives'} · {v.falsePositives.join(', ') || '—'} ·{' '}
                  {zh ? '未决' : 'Unresolved'} · {v.unresolved.join(', ') || '—'}
                </div>
              </details>
            ))}
          </div>
        )
      })}
    </div>
  )
}
export function independentCopy(
  spec: EvaluationSpec,
  revision: number,
  zh: boolean,
  key?: string,
  draft?: EvaluationOracle,
): EvaluationSpec {
  return {
    ...spec,
    reviewerId: '',
    name: ((zh ? '副本' : 'Copy') + ' v' + revision + ' · ' + spec.name).slice(0, 200),
    datasetRevision: spec.datasetRevision + 1,
    cases: spec.cases.map((c) => (draft && c.key === key ? { ...c, oracle: draft } : c)),
  }
}
export function EvaluationRun({
  zh,
  user,
  loc,
  move,
  canRun,
  setBusy,
  busy,
  copy,
}: EvaluationActions & { loc: EvaluationLocation; copy: (v: EvaluationSpec) => void }) {
  const command = useReviewCommand(),
    client = useQueryClient(),
    execution = useExecutionAvailability('task')
  const path = evaluationBase + '/' + loc.id,
    key = ['evaluation-detail', loc.id, user]
  const [pending, ask] = useState<{
    action: Action
    version: number
    cell?: EvaluationCell
  } | null>(null)
  const [edit, setEdit] = useState<EvaluationSample>()
  const [tab, setTab] = useState<'progress' | 'report' | 'manifest'>(
    loc.view === 'report' ? 'report' : 'progress',
  )
  const result = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.get<EvaluationDetail>(path, undefined, signal),
    refetchInterval: (q) => (q.state.data && activeStatus(q.state.data.status) ? 2500 : false),
  })
  const reviewers = useUserLookup([result.data?.reviewer])
  const latest = result.data
  const pinned = loc.revision !== undefined && loc.revision !== latest?.version
  const snapshot = useQuery({
    queryKey: [...key, loc.revision],
    enabled: pinned && !!latest,
    queryFn: ({ signal }) => api.get<EvaluationDetail>(path, { revision: loc.revision }, signal),
  })
  const frozen = useQuery({
    queryKey: [...key, 'materials', loc.revision],
    enabled: tab === 'manifest' && !!latest,
    queryFn: ({ signal }) =>
      api.get<EvaluationDetail>(path, { revision: loc.revision, materials: '1' }, signal),
    retry: false,
  })
  const row = pinned ? snapshot.data : latest,
    refresh = () => void result.refetch()
  if (pinned && snapshot.error)
    return (
      <>
        <ErrorBanner error={snapshot.error} onRetry={() => void snapshot.refetch()} />
        <button type="button" className="btn" onClick={() => move({ ...loc, revision: undefined })}>
          {zh ? '返回最新版本' : 'Return to latest'}
        </button>
      </>
    )
  if (!row || !latest)
    return result.error ? (
      <ErrorBanner
        message={
          zh
            ? '批次已不可用，或当前账号无权查看这份报告。'
            : 'This evaluation is unavailable or your account cannot read this report.'
        }
        error={result.error}
        onRetry={refresh}
      />
    ) : (
      <LoadingState />
    )
  const owner = canRun && row.owner === user && !pinned,
    active = activeStatus(row.status)
  const names = {
    stop: zh ? '停止派发' : 'Stop dispatch',
    resume: zh ? '续跑未开始项' : 'Resume unstarted cells',
    finish: zh ? '结束并生成报告' : 'Finish and generate report',
    retry: zh ? '重试此项' : 'Retry this cell',
  }
  const allowOne =
    row.remainingMs >= row.spec.policy.budget.maxDurationMs &&
    row.remainingTokens >= row.spec.policy.budget.maxTotalTokens
  const actions = (action: Action, cell?: EvaluationCell) => (
    <button
      className={'btn btn--sm' + (action === 'finish' ? ' btn--primary' : '')}
      type="button"
      data-testid={'evaluation-' + action}
      disabled={
        busy || (['retry', 'resume'].includes(action) && (!execution.available || !allowOne))
      }
      onClick={() => ask({ action, cell, version: row.version })}
    >
      {names[action]}
    </button>
  )
  async function send(route: string, input: object) {
    setBusy(true)
    const response = await command.send<EvaluationDetail>(path + '/' + route, input)
    setBusy(false)
    if (response) {
      client.setQueryData(key, response)
      setEdit(undefined)
      if (route === 'finish') {
        setTab('report')
        move({ id: response.id, view: 'report' })
      }
    }
  }
  const rerun = (draft?: EvaluationOracle) =>
    copy(independentCopy(row.spec, loc.revision ?? row.version, zh, edit?.key, draft))
  const remaining =
    (zh ? '剩余额度 ' : 'Remaining ') +
    row.remainingTokens.toLocaleString() +
    ' tokens · ' +
    duration(row.remainingMs)
  const tabs = tabDomIds('evaluation-sections', tab)
  const status = label(zh, row.status)
  const suggestions = {
    stop: zh
      ? '停止分配新任务。在途任务继续结算，已保存结果保留。'
      : 'No more tasks will start. Tasks already reserved will settle and results are kept.',
    resume: zh
      ? '仅补未开始的格，使用原始冻结材料。'
      : 'Only unstarted cells run on the frozen inputs.',
    retry: zh
      ? '沿用该题和变体，预留一次预算。首轮结果和计划分母都会保留。'
      : 'Reserve one more attempt using the same case. The first result and planned count stay fixed.',
    finish: zh
      ? '放弃所有剩余重试，结束后开放匿名复核。'
      : 'Waive remaining retries and release results for blind review.',
  }
  return (
    <>
      <div className="review-experiment__bar">
        <strong>{row.name}</strong>
        <StatusChip
          kind={
            row.status === 'completed' ? 'success' : row.status === 'failed' ? 'danger' : 'info'
          }
        >
          {status}
        </StatusChip>
        <button className="btn btn--sm" type="button" onClick={refresh}>
          {zh ? '刷新' : 'Refresh'}
        </button>
        {canRun && row.owner === user && (
          <button className="btn btn--sm" type="button" onClick={() => rerun()}>
            {zh ? '复制为新方案' : 'Copy as new plan'} · v{loc.revision ?? row.version}
            {row.revealed && (zh ? ' · 重新安排独立复核' : ' · Assign independent reviewer')}
          </button>
        )}
        {!pinned && user === row.reviewer && (
          <button
            type="button"
            className="btn"
            onClick={() => move({ id: row.id, view: 'review' })}
          >
            {zh ? '复核记录' : 'Review judgments'}
          </button>
        )}
      </div>
      <div className="review-experiment__meta">
        {readTime(row.createdAt)} · {zh ? '题集' : 'Dataset'} {row.spec.datasetId} v
        {row.spec.datasetRevision} · {zh ? '独立复核人' : 'Reviewer'}{' '}
        <AttributionChip userId={row.reviewer} user={reviewers.get(row.reviewer)} />
        <details>
          <summary>{zh ? '批次编号' : 'Evaluation ID'}</summary>
          <code>{row.id}</code>
        </details>
      </div>
      {result.error && <ErrorBanner error={result.error} onRetry={refresh} />}
      {!edit && command.banner(refresh)}
      {pinned && (
        <NoticeBanner tone="info">
          <strong>
            {zh ? '固定报告' : 'Pinned report'} v{loc.revision} ·{' '}
            {zh ? '最新报告' : 'Latest report'} v{latest.version}
          </strong>
          {row.preview.samples.map((s, i) => (
            <div key={s.key}>
              {s.key} · {zh ? '判据' : 'Oracle'} v{s.oracle.version} ·{' '}
              {zh ? '最新判据' : 'Latest oracle'} v{latest.preview.samples[i]?.oracle.version}
            </div>
          ))}
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => move({ ...loc, revision: undefined })}
          >
            {zh ? '切换到最新版' : 'Switch to latest'}
          </button>
        </NoticeBanner>
      )}
      <TabBar
        idPrefix="evaluation-sections"
        ariaLabel={zh ? '评测详情' : 'Evaluation detail'}
        tabs={[
          { key: 'progress', label: zh ? '运行与证据' : 'Runs and evidence' },
          { key: 'report', label: zh ? '对照报告' : 'Report' },
          { key: 'manifest', label: zh ? '冻结清单' : 'Manifest' },
        ]}
        active={tab}
        onSelect={(t) => {
          setTab(t)
          move({ ...loc, view: t === 'report' ? 'report' : 'detail' })
        }}
      />
      <div
        className="review-experiment__stack"
        role="tabpanel"
        id={tabs.panelId}
        aria-labelledby={tabs.tabId}
      >
        {tab !== 'report' && <AnswerConflictNotice zh={zh} conflicts={row.answerConflicts} />}
        {tab === 'report' ? (
          <ReportView
            zh={zh}
            user={user}
            row={latest}
            revision={loc.revision}
            filters={loc.filters}
            setFilters={(filters) => move({ ...loc, view: 'report', filters })}
            remember={(revision) => move({ ...loc, view: 'report', revision })}
            refresh={refresh}
          />
        ) : tab === 'manifest' ? (
          <>
            {frozen.error ? (
              <ErrorBanner
                message={
                  zh
                    ? '无法读取冻结文件。请确认批次访问权限和材料是否仍可用。'
                    : 'Frozen files unavailable. Check batch access and material availability.'
                }
                error={frozen.error}
                onRetry={() => void frozen.refetch()}
              />
            ) : frozen.isLoading ? (
              <LoadingState />
            ) : null}
            <FrozenSummary
              preview={{ ...row.preview, materials: frozen.data?.preview.materials }}
              zh={zh}
            />
            <Card title={zh ? '变更记录' : 'Change history'}>
              {row.changes.map((v, i) => (
                <p key={i}>
                  {readTime(v.at)} · <ReviewAttribution value={v.actor} /> · {label(zh, v.action)} ·{' '}
                  {v.reason}
                </p>
              ))}
            </Card>
          </>
        ) : (
          <>
            {!pinned && (
              <Card
                title={zh ? '执行计划' : 'Execution plan'}
                actions={
                  owner && (
                    <>
                      {['running', 'queued'].includes(row.status) && actions('stop')}
                      {row.status === 'stopped' && !row.revealed && allowOne && actions('resume')}
                      {row.status === 'running' &&
                        !row.inFlight &&
                        !row.unstarted &&
                        actions('finish')}
                    </>
                  )
                }
              >
                <div className="review-experiment__stack">
                  <ProgressBar
                    label={(zh ? '已结算 ' : 'Settled ') + row.settled + ' / ' + row.planned}
                    percent={progressPercent(row.settled, row.planned)}
                    detail={
                      (zh ? '在途 ' : 'In flight ') +
                      row.inFlight +
                      ' · ' +
                      (zh ? '未开始 ' : 'Unstarted ') +
                      row.unstarted +
                      ' · ' +
                      (zh ? '待复核 ' : 'Pending review ') +
                      row.pendingReviews
                    }
                  />
                  <strong>{remaining}</strong>
                  {row.retryable > 0 && (
                    <NoticeBanner tone="info">
                      {row.retryable}{' '}
                      {zh
                        ? '项可重试。首次尝试全部结束后，请决定是否放弃剩余重试。'
                        : 'eligible retries. After the first attempts settle, retry or waive outstanding retries.'}
                    </NoticeBanner>
                  )}
                  {row.stopReason && (
                    <NoticeBanner tone="info">
                      {label(zh, row.stopReason)}{' '}
                      {row.status === 'stopped' &&
                        (!allowOne || row.revealed) &&
                        (zh ? '请复制后调整方案。' : 'Copy the plan to make changes.')}
                    </NoticeBanner>
                  )}
                  {row.cells.some((c) => c.attempts.at(-1)?.receipt.state === 'unverified') && (
                    <NoticeBanner tone="warning">
                      {zh
                        ? '在途任务状态未明，正在核对原任务，不会自动重派。'
                        : 'Reconciling an uncertain task. It will not be relaunched automatically.'}
                    </NoticeBanner>
                  )}
                </div>
              </Card>
            )}
            {row.preview.samples.map((sample) => (
              <Card
                key={sample.key}
                title={sample.key + ' · ' + sample.title}
                actions={
                  owner &&
                  !active && (
                    <button
                      type="button"
                      className="btn btn--xs"
                      onClick={() => {
                        command.clear()
                        setEdit(sample)
                      }}
                    >
                      {zh ? '修订判据' : 'Revise oracle'} · v{sample.oracle.version}
                    </button>
                  )
                }
              >
                <div className="review-experiment__split">
                  {row.cells
                    .filter((c) => c.caseKey === sample.key)
                    .map((c) => (
                      <div className="review-experiment__row" key={c.id}>
                        <div className="review-experiment__bar">
                          <strong>
                            {c.variant} · #{c.repeat} ·{' '}
                            {label(zh, c.attempts.at(-1)?.receipt.state ?? 'not-started')}
                          </strong>
                          {owner && row.retryableIds.includes(c.id) && actions('retry', c)}
                        </div>
                        {!!c.attempts.length && (
                          <details>
                            <summary>
                              {zh ? '尝试与证据' : 'Attempts and evidence'} · {c.attempts.length}
                            </summary>
                            <Attempts zh={zh} cell={c} />
                          </details>
                        )}
                      </div>
                    ))}
                </div>
              </Card>
            ))}
          </>
        )}
      </div>
      <ConfirmDialog
        open={!!pending}
        title={pending ? names[pending.action] : ''}
        description={
          pending && (
            <div className="review-experiment__stack">
              {pending.cell && (
                <strong>
                  {pending.cell.caseKey} · {pending.cell.variant} · #{pending.cell.repeat}
                </strong>
              )}
              {suggestions[pending.action]}
              <span>{remaining}</span>
            </div>
          )
        }
        onClose={() => ask(null)}
        confirmLabel={pending ? names[pending.action] : ''}
        onConfirm={async () => {
          if (!pending) return
          const { cell, version, action } = pending
          await send(cell ? 'cells/' + cell.id + '/retries' : action, {
            expectedVersion: version,
            ...(cell ? { expectedAttempt: cell.attempts.length } : {}),
          })
        }}
      />
      {edit && !pinned && (
        <Correction
          row={row}
          rerun={rerun}
          zh={zh}
          sample={edit}
          close={() => setEdit(undefined)}
          busy={busy}
          error={command.banner(refresh)}
          save={(oracle, reason) =>
            void send('oracle', { caseKey: edit.key, oracle, reason, expectedVersion: row.version })
          }
        />
      )}
    </>
  )
}
