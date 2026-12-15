import { Link } from '@tanstack/react-router'
import { Pagination, pageCountOf } from '@/components/Pagination'
import { Segmented } from '@/components/Segmented'
import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  ArchivedCommentPicker,
  emptySelection,
  sourceRef,
  useArchivedComment,
} from './ArchivedCommentPicker'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReviewCheckDetail, ReviewCheckList, ReviewCheckSummary } from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Dialog } from '@/components/Dialog'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { StatusChip } from '@/components/StatusChip'
import { Field, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { usePermission } from '@/hooks/useActor'
import type { CheckEntryProps, CheckLocation } from './ReviewCheckEntry'
import {
  term,
  useReviewCommand,
  useReviewExit,
  useReviewLanguage,
  useReviewTargets,
} from './ReviewMaterial'
import { CheckEditor } from './CheckEditor'
import { CheckTrialPanel, CheckEffects } from './CheckTrials'

const base = '/api/review-checks'
export type CheckTab = 'edit' | 'trial' | 'effects'
export interface CheckView {
  zh: boolean
  check: ReviewCheckDetail
  taskId: string
  revision: number
  pinned?: boolean
  path: string
  busy: boolean
  command: ReturnType<typeof useReviewCommand>
  refresh: () => void
  pick: (id: string, tab: CheckTab, trialId?: string, revision?: number) => void
  setDirty: (dirty: boolean) => void
  send: (path: string, body: object) => Promise<ReviewCheckDetail | null>
}
function mark(
  pageId: string,
  check: ReviewCheckSummary,
  taskId: string,
  action: 'shown' | 'selected',
) {
  if (!check.activeRevision) return
  const requestId = [pageId, check.id, check.activeRevision, action].join('-')
  void api
    .post(base + '/' + check.id + '/actions', {
      action,
      revision: check.activeRevision,
      targetTaskId: taskId,
      requestId,
    })
    .catch(() => undefined)
}

export default function ReviewCheckWorkspace({
  entry,
  initial,
  keep,
  close,
  trigger,
}: {
  entry: CheckEntryProps
  initial: CheckLocation | null
  keep: (loc: CheckLocation) => void
  close: () => void
  trigger: RefObject<HTMLButtonElement | null>
}) {
  const zh = useReviewLanguage()
  const { taskId, commentId, docVersionId } = entry
  const tasks = useReviewTargets({ taskId, source: 'comment' }, !entry.pinned)
  const [copied, setCopied] = useState(false)
  const citation = [taskId, docVersionId, commentId].filter(Boolean).join(' · ')
  const copyRef = (
    <div className="review-experiment__bar">
      <code>{citation}</code>
      <button
        type="button"
        className="btn"
        onClick={() =>
          void navigator.clipboard
            ?.writeText(citation)
            .then(() => setCopied(true))
            .catch(() => setCopied(false))
        }
      >
        {copied ? (zh ? '已复制' : 'Copied') : zh ? '复制出处' : 'Copy reference'}
      </button>
      <Link to="/tasks" target="_blank">
        {zh ? '查找同仓任务' : 'Find repository tasks'}
      </Link>
    </div>
  )
  const repos = entry.pinned
    ? [{ id: entry.pinned.repoId, name: entry.pinned.repoId }]
    : (tasks.data?.items[0]?.repos ?? [])
  const [repo, setRepo] = useState(initial?.repoId ?? '')
  const repoId = repo || (repos.length === 1 ? repos[0]!.id : '')
  const [id, setId] = useState(initial?.id ?? '')
  const [tab, setTab] = useState<CheckTab>(
    initial?.trialId ? 'trial' : commentId || initial?.revision ? 'edit' : 'trial',
  )
  const [revision, setRevision] = useState<number | null>(initial?.revision ?? null)
  const [trial, setTrial] = useState(initial?.trialId ?? '')
  const [filter, setFilter] = useState<ReviewCheckList['filter']>('active')
  const [query, setQuery] = useState('')
  const [sourceOnly, setSourceOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [pageId] = useState(() => crypto.randomUUID())
  const canDraft = usePermission('tasks:update')
  const focus = useRef<HTMLDivElement>(null)
  const exit = useReviewExit(zh)
  const client = useQueryClient()
  const command = useReviewCommand()
  const [selection, selectArchive] = useState(emptySelection)
  const exact = commentId
    ? { taskId, repoId, commentId, docVersionId: docVersionId ?? '' }
    : sourceRef(repoId, selection)
  const origin = useArchivedComment(exact, !id)
  const list = useQuery({
    queryKey: ['review-checks', repoId, filter, query, page, sourceOnly, taskId],
    queryFn: ({ signal }) =>
      api.get<{ items: ReviewCheckSummary[]; total: number }>(
        base,
        { repoId, filter, q: query, page, size: 10, sourceTaskId: sourceOnly ? taskId : undefined },
        signal,
      ),
    enabled: !!repoId && !id && !commentId,
  })
  const pageCount = pageCountOf({ total: list.data?.total ?? 0, pageSize: 10 })
  useEffect(() => {
    if (list.data && page > pageCount) setPage(pageCount)
  }, [list.data, page, pageCount])
  const path = base + '/' + encodeURIComponent(id)
  const record = useQuery({
    queryKey: ['review-check', id],
    queryFn: ({ signal }) => api.get<ReviewCheckDetail>(path, undefined, signal),
    enabled: !!id,
    retry: false,
    refetchInterval: (q) =>
      q.state.data?.trials.some((t) => ['queued', 'running', 'canceling'].includes(t.receipt.state))
        ? 3000
        : false,
  })
  const check = record.data
  const update = (data: ReviewCheckDetail) => {
    client.setQueryData(['review-check', data.id], data)
    void client.invalidateQueries({ queryKey: ['review-checks', data.repoId] })
    void client.invalidateQueries({ queryKey: ['review-source'] })
  }
  const pick = (nextId: string, next: CheckTab, nextTrial = '', rev?: number) => {
    command.clear()
    exit.setDirty(false)
    setId(nextId)
    setTab(next)
    setRevision(rev ?? null)
    setTrial(nextTrial)
    keep({ repoId, id: nextId, trialId: nextTrial, revision: rev ?? null })
  }
  const send = async (url: string, input: object) => {
    const saved = await command.send<ReviewCheckDetail>(url, input)
    if (saved) update(saved)
    return saved
  }
  const shown = useRef(new Set<string>())
  useEffect(() => {
    if (!id)
      for (const item of list.data?.items ?? []) {
        const key = item.id + '-' + item.activeRevision
        if (item.activeRevision && !shown.current.has(key)) {
          shown.current.add(key)
          mark(pageId, item, taskId, 'shown')
        }
      }
  }, [list.data, pageId, id, taskId])
  useEffect(() => {
    focus.current?.focus()
  }, [id, tab, trial, revision])
  const refresh = () => {
    if (id) void record.refetch()
    else if (exact.commentId) void origin.refetch()
    else void list.refetch()
  }
  const view: CheckView | undefined = check
    ? {
        zh,
        check,
        path,
        taskId,
        pinned: !!entry.pinned,
        revision: revision ?? check.editHead,
        send,
        busy: command.busy,
        command,
        refresh,
        pick,
        setDirty: exit.setDirty,
      }
    : undefined
  const home = () =>
    exit.go(() => {
      pick('', commentId ? 'edit' : 'trial')
      refresh()
    })
  const found = origin.data?.existing
  return (
    <>
      <Dialog
        open
        size={id ? 'full' : 'lg'}
        triggerRef={trigger}
        onClose={() => exit.go(close)}
        dismissDisabled={command.busy}
        title={
          id
            ? check?.name || (zh ? '检查详情' : 'Check details')
            : commentId
              ? zh
                ? '下次也检查'
                : 'Check next time'
              : zh
                ? '同仓检查'
                : 'Repository checks'
        }
        footer={
          <>
            {!!id && !entry.pinned && (
              <button type="button" className="btn" onClick={home} disabled={command.busy}>
                {commentId
                  ? zh
                    ? '返回原评语'
                    : 'Back to comment'
                  : zh
                    ? '返回清单'
                    : 'Back to list'}
              </button>
            )}
            <button
              type="button"
              className="btn"
              onClick={() => exit.go(close)}
              disabled={command.busy}
            >
              {zh ? '关闭' : 'Close'}
            </button>
          </>
        }
      >
        <div className="review-experiment" tabIndex={-1} ref={focus}>
          {command.banner(refresh)}
          {tasks.error ? (
            <ErrorBanner error={tasks.error} onRetry={() => void tasks.refetch()} />
          ) : tasks.isLoading ? (
            <LoadingState />
          ) : !repos.length ? (
            <>
              <EmptyState
                title={zh ? '此任务没有可用的仓库快照' : 'No repository snapshot for this task'}
                description={
                  zh
                    ? '选择具有仓库基线的任务，原评审仍可照常进行。'
                    : 'Choose a task with a repository baseline. Review remains available.'
                }
              />
              {copyRef}
            </>
          ) : (
            <>
              {tasks.data?.items[0]?.sourceCaseId && (
                <>
                  <NoticeBanner tone="info">
                    {zh
                      ? '设计评语仅作出处。保存检查后，请选择同仓公开任务的快照试用。'
                      : 'This design comment is a source only. Save it, then choose a public task snapshot from the same repository.'}
                  </NoticeBanner>
                  {copyRef}
                </>
              )}
              <div className="review-experiment__bar">
                <strong>{tasks.data?.items[0]?.name}</strong>
                {repos.length > 1 && !id ? (
                  <Select
                    value={repoId}
                    options={repos.map((r) => ({ value: r.id, label: r.name }))}
                    placeholder={zh ? '先选择仓库' : 'Choose a repository'}
                    ariaLabel={zh ? '仓库' : 'Repository'}
                    onChange={(v) => {
                      selectArchive(emptySelection)
                      setRepo(v)
                      setPage(1)
                    }}
                  />
                ) : (
                  <span>{repos.find((r) => r.id === repoId)?.name}</span>
                )}
                {check && (
                  <>
                    <StatusChip kind={check.activeRevision ? 'success' : 'neutral'}>
                      {check.activeRevision
                        ? (zh ? '试用中 v' : 'Active v') + check.activeRevision
                        : term(zh, check.state) + ' v' + check.editHead}
                    </StatusChip>
                    {check.activeRevision !== null && check.activeRevision !== check.editHead && (
                      <StatusChip kind="info">
                        {term(zh, check.state)} v{check.editHead}
                      </StatusChip>
                    )}
                  </>
                )}
              </div>
              {repoId &&
                !id &&
                !commentId &&
                list.data &&
                (!list.data.items.length || !!selection.run) && (
                  <Card
                    title={
                      zh
                        ? '从本仓已决定的评审选评语'
                        : 'Select a submitted review in this repository'
                    }
                  >
                    <ArchivedCommentPicker
                      zh={zh}
                      repoId={repoId}
                      value={selection}
                      change={selectArchive}
                    />
                  </Card>
                )}
              {repoId &&
                !id &&
                exact.commentId &&
                (origin.error ? (
                  <ErrorBanner
                    error={origin.error}
                    message={
                      zh
                        ? '无法读取这条归档意见，请核对版本后重试。'
                        : 'This archived comment is unavailable.'
                    }
                    onRetry={() => void origin.refetch()}
                  />
                ) : !origin.data ? (
                  <LoadingState />
                ) : (
                  <Card
                    title={
                      'v' +
                      origin.data.source.versionIndex +
                      ' · ' +
                      term(zh, origin.data.source.decision)
                    }
                  >
                    <div className="review-experiment__stack">
                      <blockquote className="review-experiment__quote">
                        {origin.data.source.excerpt}
                      </blockquote>
                      <strong>{origin.data.source.comment.commentText}</strong>
                      <span className="review-experiment__meta">
                        {origin.data.source.comment.anchor.sectionPath} ·{' '}
                        {origin.data.source.comment.author}
                      </span>
                      {found ? (
                        <button
                          type="button"
                          className="btn btn--primary"
                          onClick={() => pick(found.id, 'edit')}
                        >
                          {zh ? '查看检查' : 'View check'} · {found.name}
                        </button>
                      ) : canDraft ? (
                        <>
                          <span>
                            {zh
                              ? '先保存原话和出处，之后可手填或请 Agent 起草。保存不会自动生效。'
                              : 'Save the quote and source first. Write a draft or ask an agent next. Activation is separate.'}
                          </span>
                          <button
                            type="button"
                            className="btn btn--primary"
                            disabled={command.busy}
                            onClick={() =>
                              void send(base, exact).then((data) => {
                                if (data) pick(data.id, 'edit')
                              })
                            }
                          >
                            {zh ? '保存来源' : 'Save source'}
                          </button>
                        </>
                      ) : (
                        <NoticeBanner tone="info">
                          {zh
                            ? '只读，需任务编辑权限才能保存来源。'
                            : 'Read only. Editing a task is required to save a check.'}
                        </NoticeBanner>
                      )}
                    </div>
                  </Card>
                ))}
              {repoId && !id && !commentId && (
                <>
                  <div className="review-experiment__fields">
                    <Field label={zh ? '查找检查' : 'Find checks'}>
                      <TextInput
                        type="search"
                        placeholder={zh ? '名称、任务或评论 ID' : 'Name, task or comment ID'}
                        value={query}
                        onChange={(v) => {
                          setQuery(v)
                          setPage(1)
                        }}
                      />
                    </Field>
                    <Field label={zh ? '状态' : 'Status'} group>
                      <Select
                        ariaLabel={zh ? '筛选状态' : 'Filter state'}
                        value={filter}
                        options={(
                          ['active', 'draft', 'pending', 'disabled', 'merged', 'all'] as const
                        ).map((v) => ({ value: v, label: term(zh, v) }))}
                        onChange={(v) => {
                          setFilter(v)
                          setPage(1)
                        }}
                      />
                    </Field>
                    <Field label={zh ? '来源' : 'Source'} group>
                      <Select
                        ariaLabel={zh ? '来源' : 'Source'}
                        value={sourceOnly ? 'task' : 'repo'}
                        options={[
                          { value: 'repo', label: zh ? '本仓全部' : 'Repository' },
                          { value: 'task', label: zh ? '本任务' : 'This task' },
                        ]}
                        onChange={(v) => {
                          setSourceOnly(v === 'task')
                          setPage(1)
                        }}
                      />
                    </Field>
                  </div>
                  {list.error ? (
                    <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />
                  ) : !list.data ? (
                    <LoadingState />
                  ) : !list.data.items.length ? (
                    <EmptyState
                      title={zh ? '没有符合条件的检查' : 'No matching checks'}
                      description={
                        zh
                          ? '查看尚待补证的草稿，或从已提交评语选择“下次也检查”。'
                          : 'Look for drafts or select “Check next time” on a submitted review.'
                      }
                      action={
                        <div className="review-experiment__actions">
                          <button
                            className="btn"
                            type="button"
                            onClick={() => {
                              setFilter('draft')
                              setQuery('')
                              setPage(1)
                            }}
                          >
                            {zh ? '查看草稿' : 'View drafts'}
                          </button>
                        </div>
                      }
                    />
                  ) : (
                    <>
                      {list.data.items.map((item) => (
                        <Card
                          key={item.id}
                          title={item.name}
                          actions={
                            <StatusChip kind={item.activeRevision ? 'success' : 'neutral'}>
                              {item.activeRevision
                                ? (zh ? '可试用 v' : 'Ready v') + item.activeRevision
                                : term(zh, item.state)}
                            </StatusChip>
                          }
                        >
                          <div className="review-experiment__actions">
                            <span className="review-experiment__meta">
                              {zh ? '来源任务' : 'Source task'} · {item.source.taskId}
                            </span>
                            {item.activeRevision !== null && (
                              <button
                                type="button"
                                className="btn btn--sm btn--primary"
                                onClick={() => {
                                  mark(pageId, item, taskId, 'selected')
                                  pick(item.id, 'trial')
                                }}
                              >
                                {zh ? '为什么适用' : 'Why it applies'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn--sm"
                              onClick={() => pick(item.id, 'edit')}
                            >
                              {zh ? '版本与范围' : 'Versions and scope'}
                            </button>
                            <button
                              type="button"
                              className="btn btn--sm"
                              onClick={() => pick(item.id, 'effects')}
                            >
                              {zh ? '后续效果' : 'Results'}
                            </button>
                          </div>
                        </Card>
                      ))}
                      <Pagination
                        page={page}
                        pageCount={pageCount}
                        onPageChange={setPage}
                        disabled={command.busy || list.isFetching}
                      />
                    </>
                  )}
                </>
              )}
              {id &&
                (record.error && (!check || entry.pinned) ? (
                  <ErrorBanner
                    message={
                      zh
                        ? '检查不可用或无权查看，请确认原任务的访问权限。'
                        : 'Check unavailable. Verify access to the source task.'
                    }
                    error={record.error}
                    onRetry={refresh}
                  />
                ) : !view || !check ? (
                  <LoadingState />
                ) : entry.pinned &&
                  (check.repoId !== entry.pinned.repoId ||
                    !check.revisions.some((r) => r.revision === entry.pinned!.revision) ||
                    (entry.pinned.trialId &&
                      !check.trials.some((t) => t.id === entry.pinned!.trialId))) ? (
                  <NoticeBanner tone="warning">
                    {zh
                      ? '无法读取指定修订或试用，仍可核对冻结清单。'
                      : 'The pinned revision or trial is unavailable. The manifest is retained.'}
                  </NoticeBanner>
                ) : (
                  <>
                    <div className="review-experiment__actions">
                      <Segmented
                        ariaLabel={zh ? '检查详情' : 'Check details'}
                        value={tab}
                        disabled={command.busy}
                        onChange={(key) => exit.go(() => pick(id, key))}
                        options={[
                          { value: 'edit', label: zh ? '版本与范围' : 'Versions and scope' },
                          { value: 'trial', label: zh ? '试用与判断' : 'Trials and judgments' },
                          { value: 'effects', label: zh ? '后续效果' : 'Results' },
                        ]}
                      />
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={command.busy}
                        onClick={refresh}
                      >
                        {zh ? '刷新' : 'Refresh'}
                      </button>
                      {check.destination && (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={command.busy}
                          onClick={() => exit.go(() => pick(check.destination!, 'edit'))}
                        >
                          {zh ? '查看合并去向' : 'View merge destination'}
                        </button>
                      )}
                    </div>
                    {record.error && <ErrorBanner error={record.error} onRetry={refresh} />}
                    {!check.sourceAvailable && (
                      <NoticeBanner tone="warning">
                        {zh
                          ? '原文无法重读，保留历史记录。恢复来源后才能确认和开始新试用。'
                          : 'The source is unavailable. History is retained. Restore it before confirming or starting another trial.'}
                      </NoticeBanner>
                    )}
                    {tab === 'edit' ? (
                      <CheckEditor key={id + '-' + (revision ?? 'head')} view={view} go={exit.go} />
                    ) : tab === 'trial' ? (
                      <CheckTrialPanel view={view} key={id + trial} trialId={trial} go={exit.go} />
                    ) : (
                      <CheckEffects view={view} />
                    )}
                  </>
                ))}
            </>
          )}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}
