import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  reviewHandoffRef,
  type GraphDesignDocument,
  type GraphAcceptanceReview,
  type ReviewCheckDetail,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Dialog } from '@/components/Dialog'
import { Field, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { EditDecision } from '@/features/development-automation/graph-development/GraphDecisionReview'
import type { CheckView } from './ReviewCheckWorkspace'

type Handoff = ReviewCheckDetail['handoffs'][number]
type Props = { view: CheckView; handoff: Handoff; editable: boolean }
export function Reconsideration({ view, handoff: h, editable }: Props) {
  const { zh, send, path, busy } = view
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  if (h.design)
    return (
      <Link
        to="/tasks/employee-cases/$caseId"
        target="_blank"
        params={{ caseId: h.design.caseId }}
        search={{
          tab: 'design',
          designRevision: h.design.revision,
          designSelection: [h.design.requirementId],
        }}
      >
        {zh ? '查看关联设计' : 'Open linked design'} v{h.design.revision} · {h.design.requirementId}{' '}
        · {h.design.anchor} v{h.design.sourceRevision}
      </Link>
    )
  if (h.declinedReason) return <p>{h.declinedReason}</p>
  if (!editable || h.state !== 'draft') return null
  return (
    <>
      <button className="btn" type="button" disabled={busy} onClick={() => setOpen(true)}>
        {zh ? '带到设计复核' : 'Review in design'}
      </button>
      {open && <Destination view={view} handoff={h} close={() => setOpen(false)} />}
      <details>
        <summary>{zh ? '不采纳建议' : 'Decline suggestion'}</summary>
        <Field label={zh ? '未采纳原因' : 'Reason for declining'}>
          <TextInput value={reason} onChange={setReason} />
        </Field>
        <button
          type="button"
          className="btn"
          disabled={busy || !reason.trim()}
          onClick={() =>
            void send(path + '/actions', {
              action: 'resume-handoff',
              handoffId: h.id,
              decline: reason,
            })
          }
        >
          {zh ? '确认不采纳' : 'Confirm decline'}
        </button>
      </details>
    </>
  )
}

function Destination({ view, handoff: h, close }: Omit<Props, 'editable'> & { close: () => void }) {
  const { check, zh, path, send } = view
  const client = useQueryClient()
  const [q, setQ] = useState('')
  const [id, select] = useState('')
  const [requirement, pick] = useState('')
  const [editing, edit] = useState(false)
  const [busy, lock] = useState(false)
  const [failure, fail] = useState<unknown>(null)
  const choices = useQuery({
    queryKey: ['handoff-designs', check.id, q],
    queryFn: ({ signal }) =>
      api.get<Array<{ id: string; title: string; revision: number }>>(
        path,
        { lookup: 'designs', designName: q },
        signal,
      ),
  })
  const base = '/api/development-designs/' + encodeURIComponent(id)
  const target = useQuery({
    queryKey: ['handoff-design', check.id, id],
    enabled: !!id,
    queryFn: async ({ signal }) => {
      const [{ document }, review] = await Promise.all([
        api.get<{ document: GraphDesignDocument }>(base, undefined, signal),
        api.get<GraphAcceptanceReview>(base + '/acceptance-review', undefined, signal),
      ])
      return { document, review }
    },
  })
  const current = target.data
  const content = check.revisions.find((r) => r.revision === h.revision)?.content
  const marker = reviewHandoffRef(check.id, h.revision, h.id)
  const saved = current?.document.decisionWatches?.find((w) => w.alternatives.endsWith(marker))
  async function finish(doc: GraphDesignDocument) {
    const watch = doc.decisionWatches?.find((w) => w.alternatives.endsWith(marker))
    if (!watch) throw new Error(zh ? '未找到保存的关联' : 'Saved watch unavailable')
    const result = await send(path + '/actions', {
      action: 'resume-handoff',
      handoffId: h.id,
      watch: { designId: doc.id, revision: doc.revision, watchId: watch.id },
    })
    if (!result)
      throw new Error(
        zh ? '设计已保存，返回后重试回填。' : 'Design saved. Return to retry the reference.',
      )
    return true
  }
  if (editing && current && content)
    return (
      <EditDecision
        form={{ action: 'link', revision: current.document.revision, requirementId: requirement }}
        suggestion={{
          body: h.body,
          premise: content.constraint,
          condition: content.applies,
          marker,
        }}
        changes={current.review.decisionChanges}
        close={close}
        controls={{
          zh,
          base,
          busy,
          canEdit: true,
          canRecord: false,
          error: failure,
          document: current.document,
          target: current.review.target,
          clarify: () => {},
          submit: async (route, input) => {
            lock(true)
            try {
              const doc = await api.post<GraphDesignDocument>(base + '/' + route, {
                ...input,
                requestId: 'handoff-' + h.id,
              })
              void client.invalidateQueries({ queryKey: ['handoff-design', check.id, id] })
              return await finish(doc)
            } catch (error) {
              fail(error)
              return false
            } finally {
              lock(false)
            }
          },
        }}
      />
    )
  const error = choices.error ?? target.error ?? failure
  return (
    <Dialog
      open
      title={zh ? '带到设计复核' : 'Review in design'}
      dismissDisabled={busy}
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={close}>
            {zh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={
              busy ||
              !current ||
              (!saved && !requirement) ||
              !content ||
              current.document.repositoryId !== check.repoId
            }
            onClick={() => {
              if (!saved || !current) return edit(true)
              lock(true)
              void finish(current.document)
                .then(close)
                .catch(fail)
                .finally(() => lock(false))
            }}
          >
            {saved
              ? zh
                ? '补记已保存的关联'
                : 'Record saved link'
              : zh
                ? '选择原决定'
                : 'Select original decision'}
          </button>
        </>
      }
    >
      <div className="review-experiment__stack">
        <blockquote>{h.body}</blockquote>
        <Field label={zh ? '搜索同仓设计' : 'Search repository designs'}>
          <TextInput
            value={q}
            onChange={(v) => {
              setQ(v)
              select('')
              pick('')
            }}
          />
        </Field>
        {error != null && <ErrorBanner error={error} />}
        {choices.isLoading || target.isLoading ? (
          <LoadingState />
        ) : !choices.data?.length ? (
          <NoticeBanner tone="info">
            {zh
              ? '暂无可编辑的同仓设计，请核对名称和案例权限。建议仍保留。'
              : 'No editable design found. Check the name and case access. The suggestion is retained.'}
          </NoticeBanner>
        ) : null}
        {!!choices.data?.length && (
          <Select
            ariaLabel={zh ? '接收设计' : 'Destination design'}
            value={id}
            options={choices.data.map((d) => ({
              value: d.id,
              label: d.title + ' · v' + d.revision,
              description: d.id,
            }))}
            onChange={(v) => {
              select(v)
              pick('')
            }}
          />
        )}
        {current && !saved && (
          <Field group label={zh ? '关联业务要求' : 'Business requirement'}>
            <Select
              ariaLabel={zh ? '关联业务要求' : 'Business requirement'}
              value={requirement}
              options={current.review.requirements.map(({ requirement: r }) => ({
                value: r.id,
                label: r.label,
                description: r.id,
              }))}
              onChange={pick}
            />
          </Field>
        )}
      </div>
    </Dialog>
  )
}
