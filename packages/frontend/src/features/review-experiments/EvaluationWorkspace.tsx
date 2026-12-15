import { useEffect, useRef, useState, type RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EvaluationSpec, EvaluationSummary, ReviewCheckDetail } from '@agent-workflow/shared'
import { api } from '@/api/client'
import { useActor, usePermission } from '@/hooks/useActor'
import { Dialog } from '@/components/Dialog'
import { Field, NumberInput, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { EmptyState } from '@/components/EmptyState'
import { Card } from '@/components/Card'
import { ProgressBar, progressPercent } from '@/components/ProgressBar'
import { Pagination, pageCountOf } from '@/components/Pagination'
import type {
  EvaluationEntryProps,
  EvaluationLocation,
  EvaluationHistoryFilters,
} from './EvaluationEntry'
import { readTime, useReviewExit, useReviewLanguage, useReviewMethods } from './ReviewMaterial'
import {
  evaluationBase,
  initialPlan,
  importCase,
  updateVariant,
  label,
  options,
  activeStatus,
} from './evaluationModel'
import { EvaluationWizard } from './EvaluationWizard'
import { EvaluationRun } from './EvaluationRun'
import { EvaluationReview } from './EvaluationReview'
import { ReviewTemplate } from './EvaluationCandidate'

type Move = (place: EvaluationLocation | null) => void
export default function EvaluationWorkspace({
  entry,
  trigger,
  initial,
  keep,
  close,
}: {
  entry: EvaluationEntryProps
  trigger: RefObject<HTMLButtonElement | null>
  initial: EvaluationLocation | null
  keep: Move
  close: () => void
}) {
  const zh = useReviewLanguage(),
    exit = useReviewExit(zh)
  const [loc, setLoc] = useState<EvaluationLocation | null>(
    () =>
      initial ??
      (entry.evaluationId
        ? { id: entry.evaluationId, view: 'report', revision: entry.report }
        : null),
  )
  const [history, setHistory] = useState<EvaluationHistoryFilters>(
    () =>
      initial?.history ?? {
        status: 'all',
        page: 1,
        from: '',
        to: '',
        revision: entry.workflowRevision,
        subject: entry.workflowId,
      },
  )
  const [returnTo, setReturnTo] = useState('')
  const [editing, setEditing] = useState(!!(entry.origin || entry.checkRef) && !loc)
  const [sourceLocation, setSourceLocation] = useState<EvaluationLocation | null>(null)
  const [copy, setCopy] = useState<EvaluationSpec>()
  const [busy, setBusy] = useState(false)
  const canRun = usePermission('tasks:execute'),
    actor = useActor()
  const user = actor.data?.user.id ?? ''
  const move: Move = (next) => {
    exit.setDirty(false)
    setBusy(false)
    setEditing(false)
    if (next) setReturnTo(next.id)
    const saved = next ? { ...next, history } : null
    setLoc(saved)
    keep(saved)
  }
  const home = () =>
    exit.go(() => {
      setCopy(undefined)
      move(null)
    })
  const create = (spec?: EvaluationSpec) => {
    setCopy(spec)
    const source = spec ? loc : null
    setSourceLocation(source)
    setLoc(null)
    keep(source)
    setEditing(true)
  }
  const actions = { zh, user, canRun, go: exit.go, busy, setBusy, move, setDirty: exit.setDirty }
  return (
    <>
      <Dialog
        open
        size="full"
        triggerRef={trigger}
        title={
          editing
            ? zh
              ? '新建对照评测'
              : 'New comparison'
            : loc?.view === 'review'
              ? zh
                ? '独立复核'
                : 'Independent review'
              : zh
                ? '工作流对照评测'
                : 'Workflow comparisons'
        }
        onClose={() => exit.go(close)}
        dismissDisabled={busy}
        footer={
          <>
            {editing && sourceLocation && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  exit.go(() => {
                    setCopy(undefined)
                    move(sourceLocation)
                  })
                }
              >
                {zh ? '返回来源报告' : 'Return to source report'}{' '}
                {sourceLocation.revision ? 'v' + sourceLocation.revision : ''}
              </button>
            )}
            {(editing || loc) && (
              <button type="button" className="btn" onClick={home} disabled={busy}>
                {zh ? '返回批次' : 'All evaluations'}
              </button>
            )}
            <button type="button" className="btn" disabled={busy} onClick={() => exit.go(close)}>
              {zh ? '关闭' : 'Close'}
            </button>
          </>
        }
      >
        <div className="review-experiment">
          {loc?.view === 'review' ? (
            <EvaluationReview key={loc.id} {...actions} id={loc.id} />
          ) : loc ? (
            <EvaluationRun {...actions} key={loc.id} loc={loc} copy={create} />
          ) : editing && canRun ? (
            <Prepare key={copy?.datasetId ?? 'new'} {...actions} entry={entry} copy={copy} />
          ) : (
            <History
              {...actions}
              entry={entry}
              create={() => create()}
              history={history}
              setHistory={setHistory}
              returnTo={returnTo}
            />
          )}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}
export interface EvaluationActions {
  zh: boolean
  user: string
  canRun: boolean
  go: (next: () => void) => void
  busy: boolean
  setBusy: (v: boolean) => void
  setDirty: (dirty: boolean) => void
  move: Move
}
function Prepare({
  entry,
  copy,
  ...actions
}: EvaluationActions & { entry: EvaluationEntryProps; copy?: EvaluationSpec }) {
  const { zh, user } = actions
  const methods = useReviewMethods()
  const ref = entry.checkRef
  const check = useQuery({
    queryKey: ['review-check', ref?.id],
    enabled: !!ref && !copy,
    queryFn: ({ signal }) =>
      api.get<ReviewCheckDetail>('/api/review-checks/' + ref!.id, undefined, signal),
  })
  if (methods.isLoading || check.isLoading) return <LoadingState />
  if ((methods.error && !methods.data) || check.error)
    return (
      <ErrorBanner
        error={methods.error ?? check.error}
        onRetry={() => {
          void methods.refetch()
          if (ref) void check.refetch()
        }}
      />
    )
  const selected = entry.templateOnly
    ? undefined
    : methods.data?.items.find(
        (m) =>
          m.id === (entry.workflowId ?? entry.origin?.subjectId) &&
          (entry.workflowRevision === undefined || entry.workflowRevision === m.revision),
      )
  const method = check.data?.revisions.find((r) => r.revision === ref?.revision)?.content.method
  const baseline =
    entry.useExperience && method?.kind === 'workflow'
      ? methods.data?.items.find(
          (m) =>
            m.id === method.workflow.id &&
            m.revision === method.workflow.revision &&
            m.digest === method.workflow.digest &&
            !m.limitations.length,
        )
      : undefined
  let value = copy ?? initialPlan(user, baseline ?? selected, entry.origin)
  if (!copy && ref && check.data) {
    value.cases[0] = importCase(value.cases[0]!, check.data, ref)
    if (!value.cases[0].checkRef)
      return (
        <NoticeBanner tone="warning">
          {zh
            ? '原修订或试用已变化。请返回检查，重新核对。'
            : 'The revision or trial changed. Return to the check and verify it again.'}
        </NoticeBanner>
      )
    value.name = value.cases[0].title
    if (entry.useExperience)
      value = updateVariant(value, {
        ...value.variants[1]!,
        experience: { id: ref.id, revision: ref.revision },
      })
  }
  return (
    <>
      {!copy && entry.workflowId && !selected && (
        <NoticeBanner tone="warning">
          {zh
            ? '所选版本没有可回放的检视入口。请选择支持快照输入的工作流。'
            : 'This revision has no replayable review input. Choose a workflow that accepts snapshots.'}
        </NoticeBanner>
      )}
      <EvaluationWizard {...actions} initial={value} />
    </>
  )
}
function History({
  zh,
  entry,
  user,
  create,
  move,
  canRun,
  history,
  setHistory,
  returnTo,
}: EvaluationActions & {
  entry: EvaluationEntryProps
  create: () => void
  history: EvaluationHistoryFilters
  setHistory: (f: EvaluationHistoryFilters) => void
  returnTo: string
}) {
  const { status, page, revision, from, to, subject } = history
  const update = (patch: Partial<EvaluationHistoryFilters>) =>
    setHistory({ ...history, page: 1, ...patch })
  const focus = useRef<HTMLButtonElement>(null)
  const restored = useRef(false)
  const query = {
    page,
    size: 12,
    checkId: entry.checkId,
    groupId: entry.scenario?.groupId,
    originId: entry.scenario?.subjectId,
    originType: entry.scenario?.type,
    ...(subject ? { workflowId: subject } : {}),
    revision,
    status: status === 'all' ? undefined : status,
    from: from ? new Date(from).getTime() : undefined,
    to: to ? new Date(to).getTime() : undefined,
  }
  const list = useQuery({
    queryKey: ['workflow-evaluations', user, query],
    queryFn: ({ signal }) =>
      api.get<{ items: EvaluationSummary[]; total: number }>(evaluationBase, query, signal),
    refetchInterval: (q) =>
      q.state.data?.items.some((r) => activeStatus(r.status)) ? 5000 : false,
  })
  const count = pageCountOf({ total: list.data?.total ?? 0, pageSize: query.size })
  useEffect(() => {
    if (!list.data) return
    if (page > count) setHistory({ ...history, page: count })
    else if (!restored.current && focus.current) {
      focus.current.focus()
      restored.current = true
    }
  }, [list.data, count, page, history, setHistory])
  const refresh = () => void list.refetch()
  return (
    <>
      <div className="review-experiment__bar">
        <strong>
          {entry.scenario || entry.checkId
            ? entry.title
            : zh
              ? '我的批次与待复核结果'
              : 'My evaluations and assigned reviews'}
        </strong>
        <button className="btn btn--sm" type="button" onClick={refresh}>
          {zh ? '刷新' : 'Refresh'}
        </button>
        {canRun && !entry.scenario && !entry.checkId && (
          <>
            <ReviewTemplate zh={zh} />
            <button
              type="button"
              className="btn btn--primary"
              onClick={create}
              data-testid="evaluation-create"
            >
              {zh ? '新建评测' : 'New evaluation'}
            </button>
          </>
        )}
      </div>
      {!canRun && (
        <NoticeBanner tone="info">
          {zh
            ? '可查看批次和完成已分配复核。运行需任务执行权限。'
            : 'View evaluations and complete assigned reviews. Launching needs task execution access.'}
        </NoticeBanner>
      )}
      <div className="review-experiment__fields">
        {entry.workflowId && (
          <Field label={zh ? '范围' : 'Scope'} group>
            <Select
              value={subject ?? 'all'}
              ariaLabel={zh ? '范围' : 'Scope'}
              onChange={(v) => {
                update({ subject: v === 'all' ? undefined : v, revision: undefined })
              }}
              options={[
                { value: entry.workflowId, label: zh ? '本工作流' : 'This workflow' },
                { value: 'all', label: zh ? '全部与待复核' : 'All and assigned' },
              ]}
            />
          </Field>
        )}
        <Field label={zh ? '工作流版本' : 'Workflow revision'}>
          <NumberInput
            min={1}
            value={revision}
            onChange={(v) => {
              update({ revision: v ?? undefined })
            }}
          />
        </Field>
        <Field label={zh ? '批次状态' : 'Status'} group>
          <Select
            ariaLabel={zh ? '批次状态' : 'Status'}
            value={status}
            options={options(zh, [
              'all',
              'queued',
              'running',
              'stopping',
              'stopped',
              'completed',
              'failed',
            ])}
            onChange={(v) => {
              update({ status: v })
            }}
          />
        </Field>
        <Field label={zh ? '创建自' : 'Created from'}>
          <TextInput
            type="datetime-local"
            value={from}
            onChange={(v) => {
              update({ from: v })
            }}
          />
        </Field>
        <Field label={zh ? '创建至' : 'Created before'}>
          <TextInput
            type="datetime-local"
            value={to}
            onChange={(v) => {
              update({ to: v })
            }}
          />
        </Field>
      </div>
      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorBanner error={list.error} onRetry={refresh} />
      ) : !list.data?.items.length ? (
        <EmptyState
          title={zh ? '当前范围暂无批次' : 'No evaluations in this scope'}
          description={
            zh
              ? '新建评测，或清除版本和日期条件查看已分配的复核。'
              : 'Start a comparison or clear the revision and date filters to see assigned reviews.'
          }
        />
      ) : (
        <>
          {list.data.items.map((item) => (
            <Card
              key={item.id}
              title={
                item.reviewOnly
                  ? zh
                    ? '匿名评测 · ' + item.id.slice(-8)
                    : 'Blind review · ' + item.id.slice(-8)
                  : item.name
              }
              actions={
                <>
                  {user === item.reviewer && (
                    <button
                      className="btn btn--primary"
                      type="button"
                      ref={returnTo === item.id && item.reviewOnly ? focus : undefined}
                      onClick={() => move({ id: item.id, view: 'review' })}
                      disabled={activeStatus(item.status)}
                    >
                      {zh ? '待复核' : 'Review'} · {item.pendingReviews}
                    </button>
                  )}
                  {!item.reviewOnly && (
                    <>
                      <button
                        className="btn btn--sm"
                        type="button"
                        ref={returnTo === item.id ? focus : undefined}
                        onClick={() => move({ id: item.id, view: 'detail' })}
                      >
                        {zh ? '查看批次' : 'Open evaluation'}
                      </button>
                      {!!item.reports.length && (
                        <button
                          className="btn btn--sm"
                          type="button"
                          onClick={() => move({ id: item.id, view: 'report' })}
                        >
                          {zh ? '查看报告' : 'View report'}
                        </button>
                      )}
                    </>
                  )}
                </>
              }
            >
              <div className="review-experiment__stack">
                <div className="review-experiment__meta">
                  {readTime(item.createdAt)} · {label(zh, item.status)}{' '}
                  {!item.reviewOnly && ' · v' + item.workflowRevision}
                </div>
                {item.origin && (
                  <div>
                    <strong>
                      {item.origin.templateOnly || item.origin.subjectId !== item.workflowId
                        ? zh
                          ? '替代模板评测'
                          : 'Template evaluation'
                        : zh
                          ? '原版直接评测'
                          : 'Direct evaluation'}
                    </strong>{' '}
                    · {item.workflowId} v{item.workflowRevision}
                    <p>
                      {item.origin.theme}{' '}
                      {item.origin.groupRevision ? ' · v' + item.origin.groupRevision : ''}
                    </p>
                    {readTime(item.origin.from)} – {readTime(item.origin.to)}
                  </div>
                )}
                {item.reviewOnly ? (
                  activeStatus(item.status) ? (
                    zh ? (
                      '在途结算后开放匿名结果。'
                    ) : (
                      'Blind results are available after settlement.'
                    )
                  ) : zh ? (
                    '请依据独立判据判断所有已完成结果，包括双方放行的题。'
                  ) : (
                    'Judge every completed result, including shared approvals.'
                  )
                ) : (
                  <ProgressBar
                    label={(zh ? '已结算 ' : 'Settled ') + item.settled + ' / ' + item.planned}
                    percent={progressPercent(item.settled, item.planned)}
                    detail={
                      (zh ? '待复核 ' : 'Pending review ') +
                      item.pendingReviews +
                      ' · ' +
                      (zh ? '重试待定 ' : 'Retry decisions ') +
                      item.retryable
                    }
                  />
                )}
              </div>
            </Card>
          ))}
          <Pagination
            page={page}
            pageCount={count}
            onPageChange={(page) => update({ page })}
            disabled={list.isFetching}
          />
        </>
      )}
    </>
  )
}
