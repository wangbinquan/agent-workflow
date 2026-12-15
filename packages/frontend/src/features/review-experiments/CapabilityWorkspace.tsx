import { Fragment, useState, type RefObject } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type {
  CapabilityDraft,
  CapabilityGroups,
  CapabilityGroupRevision,
  CapabilityGroupSummary,
  CapabilityMember,
  CapabilityProjection,
  CapabilityUnit,
  ObservationScopes,
  ObservationScopesQuery,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { useActor } from '@/hooks/useActor'
import { Dialog } from '@/components/Dialog'
import { Card } from '@/components/Card'
import { ErrorBanner } from '@/components/ErrorBanner'
import { EmptyState } from '@/components/EmptyState'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { TableViewport } from '@/components/TableViewport'
import { Field, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { MultiSelect } from '@/components/MultiSelect'
import { TabBar, tabDomIds } from '@/components/TabBar'
import { useReviewMethods, readTime, useReviewCommand, useReviewExit } from './ReviewMaterial'
import { comparableRevisions, groupBase, label } from './evaluationModel'
import { EvaluationEntry } from './EvaluationEntry'

const keyOf = (v: { type: string; id: string }) => v.type + '/' + v.id
const version = (v: number | null, zh: boolean) =>
  v === null ? (zh ? '版本未知' : 'Unknown revision') : 'v' + v
function Units({ zh, items }: { zh: boolean; items: CapabilityUnit[] }) {
  if (!items.length)
    return <EmptyState size="compact" title={zh ? '没有可见执行记录' : 'No visible runs'} />
  return (
    <TableViewport label={zh ? '执行记录' : 'Runs'} minWidth="sm">
      <table className="data-table">
        <thead>
          <tr>
            {[
              zh ? '任务或交办' : 'Task or case',
              zh ? '实用版本' : 'Revision used',
              zh ? '开始时间' : 'Started',
              zh ? '人工介入' : 'Interventions',
            ].map((s) => (
              <th scope="col" key={s}>
                {s}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((u) => (
            <tr key={u.type + '/' + u.unitId}>
              <td>
                {u.archived ? (
                  u.name + (zh ? ' · 已归档' : ' · Archived')
                ) : u.taskId ? (
                  <Link target="_blank" to="/tasks/$id" params={{ id: u.taskId }}>
                    {u.name}
                  </Link>
                ) : u.type === 'digital-employee' ? (
                  <Link
                    target="_blank"
                    to="/tasks/employee-cases/$caseId"
                    params={{ caseId: u.unitId }}
                  >
                    {u.name}
                  </Link>
                ) : (
                  u.name
                )}
              </td>
              <td>{version(u.revision, zh)}</td>
              <td>{readTime(u.startedAt)}</td>
              <td>{u.interventions}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableViewport>
  )
}
function Projection({
  zh,
  view,
  groupId,
  groupRevision,
}: {
  zh: boolean
  view: CapabilityProjection
  groupId?: string
  groupRevision?: number
}) {
  const methods = useReviewMethods(
    view.members.some((m) => m.type === 'workflow' && m.status !== 'unavailable'),
  )
  const [drill, show] = useState<{ title: string; items: CapabilityUnit[] }>()
  return (
    <div className="review-experiment__stack">
      <div className="review-experiment__bar">
        <strong>
          {view.name} · {view.units} {zh ? '次执行' : view.units === 1 ? 'run' : 'runs'} ·{' '}
          {view.interventions}{' '}
          {zh ? '次人工介入' : view.interventions === 1 ? 'intervention' : 'interventions'}
        </strong>
        <button
          type="button"
          className="btn btn--sm"
          onClick={() => show({ title: zh ? '跨组重叠' : 'Overlaps', items: view.overlaps })}
        >
          {zh ? '跨组重叠' : 'Overlap'} · {view.overlaps.length}
        </button>
        <span>
          {zh ? '团队去重总量' : 'Distinct team runs'} · {view.teamTotal}
        </span>
      </div>
      <span className="review-experiment__meta">
        {readTime(view.window.from)} – {readTime(view.window.to)} · {zh ? '统计版本' : 'Projection'}{' '}
        {view.coverage.version}
      </span>
      {!!view.coverage.failedUnits && (
        <NoticeBanner tone="warning">
          {zh ? '未能更新的执行单元' : 'Projection failures'} · {view.coverage.failedUnits}
        </NoticeBanner>
      )}
      {view.members.map((m) => {
        const evidence = m.latest ?? m.historical
        const supported = comparableRevisions(m.id, m.revisions, methods.data?.items ?? [])
        const origin = {
          groupId,
          groupRevision,
          type: m.type,
          subjectId: m.id,
          theme: [view.name, m.name, m.source, m.proposal].filter(Boolean).join(' · '),
          from: view.window.from,
          to: view.window.to,
          unitIds: [...new Set(m.units.flatMap((u) => u.taskId ?? []))].slice(0, 100),
        }
        return (
          <Card
            key={keyOf(m)}
            title={(m.name ?? m.id) + ' · ' + label(zh, m.type)}
            actions={
              <>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => show({ title: m.name ?? m.id, items: m.units })}
                >
                  {zh ? '原始任务' : 'Open runs'} · {m.units.length}
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    show({
                      title: zh ? '人工介入' : 'Interventions',
                      items: m.units.filter((u) => u.interventions > 0),
                    })
                  }
                >
                  {zh ? '人工介入' : 'Interventions'} · {m.interventions}
                </button>
              </>
            }
          >
            <div className="review-experiment__stack">
              <div>
                {zh ? '实际使用版本' : 'Observed revisions'} ·{' '}
                {m.revisions.map((r) => version(r, zh)).join(', ') || '—'} ·{' '}
                {m.type === 'workflow' && (zh ? '本版直接评测 · ' : 'Direct comparison · ')}
                {label(zh, m.status)}
              </div>
              <span className="review-experiment__meta">
                {m.id} · {m.source}
              </span>
              <span>
                {zh ? '待试改法' : 'Proposed change'} ·{' '}
                {m.proposal || (zh ? '尚未填写' : 'Not specified')}
              </span>
              {evidence && (
                <>
                  <div>
                    {zh ? '覆盖场景' : 'Scenarios'} · {evidence.scenarios.join(' / ')} · v
                    {evidence.workflowRevision} · {label(zh, evidence.decision)}
                  </div>
                  <span>
                    {zh ? '基线已确认漏项' : 'Confirmed baseline misses'} ·{' '}
                    {evidence.misses.map((i) => i.caseKey + ' / ' + i.issue).join(', ') ||
                      (zh ? '该报告没有记录' : 'None recorded in this report')}
                  </span>
                </>
              )}
              <div className="review-experiment__actions">
                {evidence && (
                  <EvaluationEntry
                    evaluationId={evidence.id}
                    report={evidence.report}
                    title={
                      (m.latest
                        ? zh
                          ? '可比报告'
                          : 'Comparable report'
                        : zh
                          ? '历史报告'
                          : 'Historical report') +
                      ' v' +
                      evidence.report
                    }
                  />
                )}
                {m.type === 'workflow' && m.status !== 'unavailable' && (
                  <>
                    <EvaluationEntry
                      scenario={{ groupId, subjectId: m.id, type: m.type }}
                      title={zh ? '场景评测历史' : 'Scenario history'}
                    />
                    <EvaluationEntry
                      workflowId={m.id}
                      title={zh ? '评测历史' : 'Comparison history'}
                    />
                    {methods.isLoading ? (
                      <LoadingState size="compact" />
                    ) : methods.error ? (
                      <ErrorBanner error={methods.error} onRetry={() => void methods.refetch()} />
                    ) : (
                      <>
                        {supported.map((r) => (
                          <EvaluationEntry
                            key={r}
                            workflowId={m.id}
                            workflowRevision={r}
                            origin={origin}
                            title={(zh ? '直接评测' : 'Start comparison') + ' v' + r}
                          />
                        ))}
                        {(!supported.length || supported.length < m.revisions.length) && (
                          <>
                            <span>
                              {m.revisions
                                .filter((r) => r === null || !supported.includes(r))
                                .map((r) => version(r, zh))
                                .join(', ')}{' '}
                              ·{' '}
                              {zh
                                ? '没有可回放的检视版本。保留场景，改用快照检视模板。'
                                : 'No replayable review for this revision. Keep the scenario and use a snapshot review template.'}
                            </span>
                            <EvaluationEntry
                              workflowId={m.id}
                              origin={{ ...origin, templateOnly: true }}
                              templateOnly
                              title={zh ? '选择检视模板' : 'Choose review template'}
                            />
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
                {m.status === 'unsupported' && (
                  <span className="review-experiment__meta">
                    {zh
                      ? '可查看既有运行和人工介入，此类型暂不支持配对评测。'
                      : 'Runs and interventions only. Paired evaluation is unavailable for this type.'}
                  </span>
                )}
              </div>
            </div>
          </Card>
        )
      })}
      <Dialog
        open={!!drill}
        size="lg"
        title={drill?.title ?? ''}
        onClose={() => show(undefined)}
        footer={
          <button type="button" className="btn" onClick={() => show(undefined)}>
            {zh ? '返回分组' : 'Back to group'}
          </button>
        }
      >
        {drill && <Units zh={zh} items={drill.items} />}
      </Dialog>
    </div>
  )
}
interface WorkspaceProps {
  zh: boolean
  range: ObservationScopesQuery
  trigger: RefObject<HTMLButtonElement | null>
  close: () => void
}
export default function CapabilityWorkspace({ zh, range, trigger, close }: WorkspaceProps) {
  const user = useActor().data?.user.id
  const [selected, select] = useState(''),
    [revision, setRevision] = useState<number>()
  const [draft, setDraft] = useState<CapabilityDraft>()
  const [preview, setPreview] = useState<CapabilityProjection>()
  const exit = useReviewExit(zh),
    command = useReviewCommand()
  const list = useQuery({
    queryKey: ['capability-groups', user, range],
    queryFn: ({ signal }) => api.get<CapabilityGroups>(groupBase, { ...range }, signal),
  })
  const scopes = useQuery({
    queryKey: ['capability-sources', user, range],
    enabled: !!draft,
    queryFn: ({ signal }) =>
      api.get<ObservationScopes>('/api/observability/scopes', { ...range }, signal),
  })
  const current = list.data?.items.find((g) => g.id === selected) ?? list.data?.items[0]
  const tabs = tabDomIds('capability-groups', current?.id ?? '')
  const index = list.data?.items.findIndex((g) => g.id === current?.id) ?? -1
  const history = useQuery({
    queryKey: ['capability-saved', user, current?.id, revision],
    enabled: !!revision && !!current,
    queryFn: ({ signal }) =>
      api.get<CapabilityGroupRevision>(groupBase + '/' + current!.id, { revision }, signal),
  })
  const update = (next: CapabilityDraft) => {
    setDraft(next)
    setPreview(undefined)
    exit.setDirty(true)
    command.clear()
  }
  const home = () => {
    setPreview(undefined)
    setDraft(undefined)
    command.clear()
    exit.setDirty(false)
  }
  const reload = () => {
    void list.refetch()
    if (draft) void scopes.refetch()
  }
  function edit(item?: CapabilityGroupSummary) {
    setDraft({
      name: item?.name ?? '',
      expectedVersion: item?.version ?? 0,
      window: range,
      ...(item ? { id: item.id } : {}),
      members: item?.members ?? [],
    })
  }
  const members: CapabilityMember[] = (scopes.data?.types ?? []).flatMap((t) =>
    t.capabilities.flatMap((c) =>
      c.type !== 'platform' && c.id !== '-' && !c.deleted
        ? [{ type: c.type, id: c.id, source: c.name ?? c.id }]
        : [],
    ),
  )
  async function save() {
    if (!preview || !draft) return
    const saved = await command.send<CapabilityGroupRevision>(groupBase, {
      draft,
      previewDigest: preview.digest,
    })
    if (saved) {
      home()
      select(saved.id)
      setRevision(saved.version)
      await list.refetch()
    } else setPreview(undefined)
  }
  const projection = revision ? history.data : list.data?.groups[index]
  const create = (
    <button
      type="button"
      className="btn btn--primary"
      data-testid="capability-new"
      onClick={() => edit()}
    >
      {zh ? '选择已有资源' : 'Select existing resources'}
    </button>
  )
  return (
    <>
      <Dialog
        open
        size="full"
        triggerRef={trigger}
        title={zh ? '能力分组' : 'Capability groups'}
        onClose={() => exit.go(close)}
        dismissDisabled={command.busy}
        footer={
          <>
            {draft && (
              <button
                type="button"
                className="btn"
                disabled={command.busy}
                onClick={() => exit.go(home)}
              >
                {zh ? '取消编辑' : 'Cancel editing'}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={command.busy}
              onClick={() => exit.go(close)}
            >
              {zh ? '关闭' : 'Close'}
            </button>
            {draft && !preview && (
              <button
                type="button"
                className="btn btn--primary"
                data-testid="capability-preview"
                disabled={command.busy || !draft.name.trim() || !draft.members.length}
                onClick={async () =>
                  setPreview(
                    (await command.send<CapabilityProjection>(
                      groupBase + '/preview',
                      draft,
                      true,
                    )) ?? undefined,
                  )
                }
              >
                {zh ? '预览分组' : 'Preview group'}
              </button>
            )}
            {draft && preview && (
              <button
                type="button"
                className="btn btn--primary"
                disabled={command.busy}
                onClick={() => void save()}
              >
                {zh ? '保存新修订' : 'Save revision'} · v{draft.expectedVersion + 1}
              </button>
            )}
          </>
        }
      >
        <div className="review-experiment">
          <div className="review-experiment__bar">
            <strong>
              {readTime(range.from)} – {readTime(range.to)}
            </strong>
            {list.data && (
              <span>
                {list.data.scope === 'all'
                  ? zh
                    ? '全部可见任务'
                    : 'All tasks'
                  : zh
                    ? '我负责或参与的任务'
                    : 'My tasks and collaborations'}
              </span>
            )}
            {!draft && (
              <button type="button" className="btn btn--sm" onClick={reload}>
                {zh ? '刷新' : 'Refresh'}
              </button>
            )}
          </div>
          {list.isLoading ? (
            <LoadingState />
          ) : list.error ? (
            <ErrorBanner error={list.error} onRetry={reload} />
          ) : draft ? (
            <>
              <Card
                as="fieldset"
                disabled={command.busy}
                title={zh ? '成员与用途' : 'Resources and purpose'}
              >
                <div className="review-experiment__stack">
                  <Field label={zh ? '分组名称' : 'Group name'} required>
                    <TextInput
                      value={draft.name}
                      maxLength={200}
                      onChange={(name) => update({ ...draft, name })}
                    />
                  </Field>
                  {scopes.error ? (
                    <ErrorBanner error={scopes.error} onRetry={reload} />
                  ) : (
                    <Field
                      label={zh ? '本时段使用过的资源' : 'Resources used in this period'}
                      group
                    >
                      <MultiSelect
                        value={draft.members.map(keyOf)}
                        options={members.map((m) => ({
                          value: keyOf(m),
                          label: m.source,
                          description: label(zh, m.type) + ' · ' + m.id,
                        }))}
                        ariaLabel={zh ? '选择资源' : 'Select resources'}
                        searchable
                        openOnFocus={false}
                        allowCustom={false}
                        loading={scopes.isLoading}
                        onChange={(keys) =>
                          update({
                            ...draft,
                            members: keys.flatMap(
                              (k) =>
                                [...draft.members, ...members].find((m) => keyOf(m) === k) ?? [],
                            ),
                          })
                        }
                      />
                    </Field>
                  )}
                  {draft.members.map((m) => (
                    <Fragment key={keyOf(m)}>
                      <Field
                        label={label(zh, m.type) + ' · ' + m.id}
                        hint={zh ? '成员来源和适用场景。' : 'Source and target scenario.'}
                      >
                        <TextInput
                          value={m.source}
                          maxLength={400}
                          onChange={(source) =>
                            update({
                              ...draft,
                              members: draft.members.map((other) =>
                                other === m ? { ...m, source } : other,
                              ),
                            })
                          }
                        />
                      </Field>
                      <Field label={zh ? '待试改法' : 'Proposed change'}>
                        <TextInput
                          maxLength={400}
                          value={m.proposal ?? ''}
                          onChange={(proposal) =>
                            update({
                              ...draft,
                              members: draft.members.map((other) =>
                                other === m
                                  ? { ...m, proposal: proposal.trim() ? proposal : undefined }
                                  : other,
                              ),
                            })
                          }
                        />
                      </Field>
                    </Fragment>
                  ))}
                </div>
              </Card>
              {command.banner(reload)}
              {preview && <Projection zh={zh} view={preview} />}
            </>
          ) : !list.data?.items.length ? (
            <>
              <EmptyState
                title={zh ? '还没有能力分组' : 'No capability groups'}
                description={
                  zh
                    ? '把已有资源归为一组，查看实际版本、人工介入和评测依据。'
                    : 'Group existing resources to inspect revisions, interventions and evaluation evidence.'
                }
              />
              <div>{create}</div>
            </>
          ) : (
            <>
              <div className="review-experiment__bar">
                <strong>
                  {zh ? '本时段去重执行' : 'Distinct runs'} · {list.data.teamTotal} ·{' '}
                  {zh ? '跨组重叠' : 'Overlaps'} {list.data.overlaps.length} ·{' '}
                  {zh ? '人工介入' : 'Interventions'} {list.data.interventions}
                </strong>
                {create}
              </div>
              <TabBar
                idPrefix="capability-groups"
                ariaLabel={zh ? '能力分组' : 'Capability groups'}
                tabs={list.data.items.map((g) => ({ key: g.id, label: g.name }))}
                active={current!.id}
                onSelect={(id) => {
                  select(id)
                  setRevision(undefined)
                }}
              />
              <div
                className="review-experiment__stack"
                role="tabpanel"
                id={tabs.panelId}
                aria-labelledby={tabs.tabId}
              >
                <div className="review-experiment__fields">
                  <Field group label={zh ? '分组修订' : 'Group revision'}>
                    <Select
                      ariaLabel={zh ? '分组修订' : 'Group revision'}
                      value={revision ? String(revision) : 'live'}
                      options={[
                        {
                          value: 'live',
                          label: zh
                            ? '当前成员与本时段事实'
                            : 'Current members and selected period',
                        },
                        ...Array.from({ length: current!.version }, (_, i) => ({
                          value: String(current!.version - i),
                          label:
                            (zh ? '已保存快照 ' : 'Saved snapshot ') + 'v' + (current!.version - i),
                        })),
                      ]}
                      onChange={(v) => setRevision(v === 'live' ? undefined : Number(v))}
                    />
                  </Field>
                  <div className="review-experiment__actions">
                    <EvaluationEntry
                      scenario={{ groupId: current!.id }}
                      title={zh ? '本组发起的评测' : 'Evaluations from this group'}
                    />
                    <button type="button" className="btn" onClick={() => edit(current)}>
                      {zh ? '编辑当前分组' : 'Edit current group'} · v{current!.version}
                    </button>
                  </div>
                </div>
                {revision && history.error ? (
                  <ErrorBanner error={history.error} onRetry={() => void history.refetch()} />
                ) : projection ? (
                  <Projection
                    zh={zh}
                    view={projection}
                    groupId={current!.id}
                    groupRevision={revision ?? current!.version}
                  />
                ) : (
                  <LoadingState />
                )}
              </div>
            </>
          )}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}
