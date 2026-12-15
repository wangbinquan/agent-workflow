import { useEffect, useState } from 'react'
import { Pagination, pageCountOf } from '@/components/Pagination'
import { useQuery } from '@tanstack/react-query'
import type {
  EvaluationCase,
  EvaluationOracle,
  EvaluationPartition,
  EvaluationSpec,
  ReviewCheckDetail,
  ReviewCheckSummary,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Field, NumberInput, TextInput, TextArea, Switch } from '@/components/Form'
import { ChipsInput } from '@/components/ChipsInput'
import { Card } from '@/components/Card'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { Select } from '@/components/Select'
import { TabBar, tabDomIds } from '@/components/TabBar'
import { Segmented } from '@/components/Segmented'
import { MaterialFiles, readTime, useReviewTargets, lines } from './ReviewMaterial'
import type { EvaluationAnchor } from './evaluationGuidance'
import { importCase, initialCase, label, options } from './evaluationModel'

type Edit<T> = { zh: boolean; value: T; change: (v: T) => void }
export function OracleFields({
  anchor,
  zh,
  value: o,
  change,
  correction = false,
}: Edit<EvaluationOracle> & { correction?: boolean; anchor?: EvaluationAnchor }) {
  const patch = (v: Partial<EvaluationOracle>) => change({ ...o, ...v })
  const issue = () => {
    let n = o.issues.length + 1
    while (o.issues.some((i) => i.id === 'issue-' + n)) n++
    return { id: 'issue-' + n, description: '', severity: 'critical' as const }
  }
  return (
    <div className="review-experiment__stack">
      <div className="review-experiment__fields">
        <Field labelId={anchor?.('oracle.version')} label={zh ? '判据版本' : 'Oracle revision'}>
          <NumberInput
            value={o.version}
            min={1}
            disabled={correction}
            onChange={(v) => patch({ version: v ?? 0 })}
          />
        </Field>
        <Field
          labelId={anchor?.('oracle.owner')}
          label={zh ? '判据负责人' : 'Oracle owner'}
          required
        >
          <TextInput value={o.owner} onChange={(owner) => patch({ owner })} />
        </Field>
      </div>
      <Field
        labelId={anchor?.('oracle.applies')}
        label={zh ? '适用条件' : 'Applicability'}
        required
      >
        <TextInput value={o.applies} onChange={(applies) => patch({ applies })} />
      </Field>
      <Field
        labelId={anchor?.('oracle.basis')}
        label={zh ? '独立判断依据' : 'Independent reference'}
        required
        hint={
          zh
            ? '例如已确认的契约条款、独立测试结果。'
            : 'Use an approved contract or an independent test result.'
        }
      >
        <TextArea rows={2} value={o.basis} onChange={(basis) => patch({ basis })} />
      </Field>
      <Switch
        label={zh ? '正常题，预期无问题' : 'Normal case with no expected findings'}
        checked={o.normal}
        onChange={(normal) => patch({ normal, issues: normal ? [] : [issue()] })}
      />
      {!o.normal && (
        <>
          {o.issues.map((item, i) => {
            const edit = (v: Partial<typeof item>) =>
              patch({ issues: o.issues.map((old, j) => (i === j ? { ...old, ...v } : old)) })
            return (
              <div className="review-experiment__row" key={item.id}>
                <div className="review-experiment__actions">
                  <strong>{item.id}</strong>
                  <Select
                    value={item.severity}
                    options={options(zh, ['critical', 'required', 'advisory'] as const)}
                    ariaLabel={(zh ? '严重程度 ' : 'Severity ') + item.id}
                    onChange={(severity) => edit({ severity })}
                  />
                  {o.issues.length > 1 && (
                    <button
                      type="button"
                      className="btn btn--xs"
                      onClick={() => patch({ issues: o.issues.filter((_, k) => i !== k) })}
                    >
                      {zh ? '移除问题' : 'Remove issue'}
                    </button>
                  )}
                </div>
                <Field
                  labelId={anchor?.('oracle.issues.' + i)}
                  label={zh ? '预期发现' : 'Expected finding'}
                  required
                >
                  <TextArea
                    rows={2}
                    value={item.description}
                    onChange={(description) => edit({ description })}
                  />
                </Field>
              </div>
            )
          })}
          <div>
            <button
              className="btn btn--sm"
              type="button"
              disabled={o.issues.length >= 40}
              onClick={() => patch({ issues: o.issues.concat(issue()) })}
            >
              {zh ? '添加问题' : 'Add issue'}
            </button>
          </div>
        </>
      )}
      <Field
        labelId={anchor?.('oracle.requiredChecks')}
        label={zh ? '强制检查编号' : 'Required check IDs'}
        group
        hint={
          zh
            ? '按 Enter 添加。缺少检查回执时该项待判。'
            : 'Press Enter to add. A missing check stays unjudged.'
        }
      >
        <ChipsInput
          ariaLabel={zh ? '强制检查编号' : 'Required check IDs'}
          value={o.requiredChecks}
          onChange={(requiredChecks) => patch({ requiredChecks })}
        />
      </Field>
    </div>
  )
}
export function ImportCheck({ zh, value, change }: Edit<EvaluationCase>) {
  const repoId = value.target.repoId
  const [id, setId] = useState('')
  const [q, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const size = 10
  const choices = useQuery({
    queryKey: ['review-checks', repoId, 'evaluation', q, page],
    enabled: !!repoId && !value.checkRef,
    queryFn: ({ signal }) =>
      api.get<{ items: ReviewCheckSummary[]; total: number }>(
        '/api/review-checks',
        { repoId, filter: 'active', size, q, page },
        signal,
      ),
  })
  const pageCount = pageCountOf({ total: choices.data?.total ?? 0, pageSize: size })
  useEffect(() => {
    if (choices.data && page > pageCount) {
      setId('')
      setPage(pageCount)
    }
  }, [pageCount, choices.data, page])
  const available = choices.data?.items.filter((c) => !!c.activeRevision) ?? []
  const selected = available.find((c) => c.id === id)
  const linked = value.checkRef?.id ?? id
  const detail = useQuery({
    queryKey: ['review-check', linked],
    enabled: !!value.checkRef?.trial || (!!selected && !value.checkRef),
    queryFn: ({ signal }) =>
      api.get<ReviewCheckDetail>('/api/review-checks/' + linked, undefined, signal),
  })
  const trial = detail.data?.trials?.find((t) => t.id === value.checkRef?.trial?.id)
  if (value.checkRef)
    return (
      <div className="review-experiment__bar">
        <strong>
          {zh ? '已导入检查' : 'Linked check'} · v{value.checkRef.revision} · {value.checkRef.id}
        </strong>
        {value.checkRef.trial && (
          <span>
            {zh ? '试用仅用作开发题' : 'Trial for development only'} · {value.checkRef.trial.id} · #
            {value.checkRef.trial.sequence}
          </span>
        )}
        {value.checkRef.trial &&
          (trial && !trial.stale && trial.judgments.length === value.checkRef.trial.sequence ? (
            <div className="review-experiment__split">
              <div>
                <strong>{zh ? '原评语' : 'Original comments'}</strong>
                {detail.data?.sources.map((s) => (
                  <p key={s.commentId}>
                    {s.comment.commentText} · v{s.versionIndex}
                  </p>
                ))}
              </div>
              <div>
                <strong>{trial.target.name}</strong>
                <p>{trial.target.candidate}</p>
                {trial.target.files.map((f) => (
                  <p key={f.path}>
                    {f.path} · <code>{f.digest}</code>
                  </p>
                ))}
                <p>{trial.judgments.at(-1)?.explanation}</p>
              </div>
            </div>
          ) : detail.isLoading ? (
            <LoadingState />
          ) : (
            <NoticeBanner tone="warning">
              {zh
                ? '材料不可用或复核有变化，请返回重选。'
                : 'Materials unavailable or judgment changed. Select the trial again.'}
            </NoticeBanner>
          ))}
        <button
          type="button"
          className="btn btn--xs"
          onClick={() => change({ ...value, checkRef: undefined })}
        >
          {zh ? '解除关联' : 'Unlink'}
        </button>
      </div>
    )
  if (!repoId) return null
  return (
    <details>
      <summary>{zh ? '从同仓检查导入' : 'Import a repository check'}</summary>
      <div className="review-experiment__stack">
        <Field label={zh ? '查找已确认检查' : 'Find a confirmed check'}>
          <TextInput
            type="search"
            value={q}
            onChange={(v) => {
              setQuery(v)
              setPage(1)
              setId('')
            }}
          />
        </Field>
        {choices.error ? (
          <ErrorBanner error={choices.error} onRetry={() => void choices.refetch()} />
        ) : choices.isLoading ? (
          <LoadingState size="compact" />
        ) : !available.length ? (
          <span className="muted">
            {zh ? '当前范围没有匹配的已确认检查' : 'No matching confirmed checks'}
          </span>
        ) : (
          <Select
            value={selected?.id ?? ''}
            ariaLabel={zh ? '已确认检查' : 'Confirmed check'}
            options={available.map((c) => ({
              value: c.id,
              label: c.name + ' · v' + c.activeRevision,
            }))}
            onChange={setId}
          />
        )}
        {pageCount > 1 && (
          <Pagination
            page={page}
            pageCount={pageCount}
            disabled={choices.isFetching}
            onPageChange={(p) => {
              setId('')
              setPage(p)
            }}
          />
        )}
        {selected &&
          (detail.error ? (
            <ErrorBanner error={detail.error} onRetry={() => void detail.refetch()} />
          ) : detail.isLoading ? (
            <LoadingState size="compact" />
          ) : (
            detail.data && (
              <button
                className="btn btn--sm"
                type="button"
                disabled={
                  !detail.data.activeRevision ||
                  detail.data.activeRevision !== selected.activeRevision
                }
                onClick={() => {
                  const row = detail.data!
                  if (row.activeRevision)
                    change(importCase(value, row, { id, revision: row.activeRevision }))
                }}
              >
                {zh ? '用该检查填入原题与判据' : 'Fill the original sample and oracle'}
              </button>
            )
          ))}
        {selected && detail.data && detail.data.activeRevision !== selected.activeRevision && (
          <ErrorBanner
            error={null}
            message={
              zh
                ? '检查版本有变化，请刷新后重选。'
                : 'The active revision changed. Refresh and select it again.'
            }
            retryLabel={zh ? '刷新' : 'Refresh'}
            onRetry={() => {
              setId('')
              void choices.refetch()
            }}
          />
        )}
      </div>
    </details>
  )
}
function InputFields({
  anchor,
  zh,
  value,
  change,
  origin,
}: Edit<EvaluationCase> & { origin?: EvaluationSpec['origin']; anchor: EvaluationAnchor }) {
  const [search, setSearch] = useState(''),
    [paths, setPaths] = useState(value.target.paths.join('\n'))
  const { target } = value
  const linkedRepo = value.checkRef ? target.repoId : undefined
  const results = useReviewTargets({ q: search, repoId: linkedRepo })
  const exact = useReviewTargets({ taskId: target.taskId }, !!target.taskId)
  const items = results.data?.items ?? []
  const selected =
    exact.data?.items.find((t) => t.id === target.taskId) ??
    items.find((t) => t.id === target.taskId)
  const tasks = selected && !items.some((t) => t.id === selected.id) ? [selected, ...items] : items
  const refs = new Set(origin?.unitIds)
  const pick = (taskId: string) => {
    const task = tasks.find((t) => t.id === taskId)
    change({
      ...value,
      ...(refs.has(taskId)
        ? { relation: 'original' as const, partition: 'development' as const }
        : {}),
      target: {
        taskId,
        repoId: linkedRepo ?? (task?.repos.length === 1 ? task.repos[0]!.id : ''),
        paths: target.paths,
      },
      preFixVerified: false,
    })
  }
  return (
    <div className="review-experiment__stack">
      <Field label={zh ? '搜索任务名称或 ID' : 'Find task by name or ID'}>
        <TextInput id={anchor('taskSearch')} type="search" value={search} onChange={setSearch} />
      </Field>
      {results.error || exact.error ? (
        <ErrorBanner
          error={results.error ?? exact.error}
          onRetry={() => {
            void results.refetch()
            if (target.taskId) void exact.refetch()
          }}
        />
      ) : results.isLoading ? (
        <LoadingState size="compact" />
      ) : (
        <Field
          labelId={anchor('target.taskId')}
          label={zh ? '来源任务' : 'Source task'}
          group
          required
        >
          <Select
            disabled={!!value.checkRef?.trial}
            ariaLabel={zh ? '来源任务' : 'Source task'}
            placeholder={zh ? '请选择带仓库的任务' : 'Choose a repository task'}
            value={target.taskId}
            onChange={pick}
            options={[...tasks]
              .sort((a, b) => Number(refs.has(b.id)) - Number(refs.has(a.id)))
              .map((t) => ({
                value: t.id,
                label: (refs.has(t.id) ? (zh ? '主题样本 · ' : 'Theme · ') : '') + t.name,
                description: t.id + ' · ' + readTime(t.startedAt),
              }))}
          />
        </Field>
      )}
      {target.taskId && !selected && !exact.isLoading && (
        <NoticeBanner tone="warning">
          {zh
            ? '原任务不可读或没有可用仓库，请替换。'
            : 'Choose another task. The previous task or repository is unavailable.'}
        </NoticeBanner>
      )}
      {selected && (
        <Field labelId={anchor('target.repoId')} label={zh ? '仓库' : 'Repository'} group required>
          <Select
            ariaLabel={zh ? '仓库' : 'Repository'}
            value={target.repoId}
            disabled={!!value.checkRef}
            options={selected.repos.map((r) => ({ value: r.id, label: r.name, description: r.id }))}
            onChange={(repoId) =>
              change({ ...value, target: { ...target, repoId }, preFixVerified: false })
            }
          />
        </Field>
      )}
      <ImportCheck
        key={target.repoId}
        zh={zh}
        value={value}
        change={(v) => {
          setPaths(v.target.paths.join('\n'))
          change(v)
        }}
      />
      <fieldset disabled={!!value.checkRef?.trial}>
        <MaterialFiles
          required
          labelId={anchor('target.paths')}
          zh={zh}
          paths={paths}
          change={(v) => {
            setPaths(v)
            change({ ...value, target: { ...target, paths: lines(v) }, preFixVerified: false })
          }}
        />
        <Field
          labelId={anchor('input')}
          label={zh ? '执行端输入' : 'Execution input'}
          required
          hint={
            zh
              ? '只写检视任务，不要写复核答案或后续补丁。'
              : 'Give the task without disclosing answers or subsequent fixes.'
          }
        >
          <TextArea
            value={value.input}
            rows={4}
            onChange={(input) => change({ ...value, input })}
          />
        </Field>
      </fieldset>
      <div id={anchor('preFixVerified')}>
        <Switch
          checked={value.preFixVerified}
          onChange={(preFixVerified) => change({ ...value, preFixVerified })}
          label={zh ? '已核对这是修复前的材料' : 'I verified these are the pre-fix materials'}
          hint={
            zh
              ? '预览时再核对基线、候选摘要和文件。'
              : 'Check the baseline, candidate digest and files at preview.'
          }
        />
      </div>
    </div>
  )
}
export function EvaluationCases({
  anchor,
  incomplete,
  zh,
  value,
  change,
  selected,
  select,
  user,
}: Edit<EvaluationSpec> & {
  selected: string
  select: (key: string) => void
  user: string
  anchor: EvaluationAnchor
  incomplete: ReadonlySet<string>
}) {
  const [remove, setRemove] = useState(false)
  const cases = value.cases,
    item = cases.find((c) => c.key === selected) ?? cases[0]!
  const update = (v: EvaluationCase) =>
    change({ ...value, cases: cases.map((c) => (c.key === item.key ? v : c)) })
  const patch = (v: Partial<EvaluationCase>) => update({ ...item, ...v })
  const group = (partition: EvaluationPartition) => {
    const related = (c: EvaluationCase) =>
      c.key === item.key || (!!item.family.trim() && c.family.trim() === item.family.trim())
    change({ ...value, cases: cases.map((c) => (related(c) ? { ...c, partition } : c)) })
  }
  const tabs = tabDomIds('evaluation-samples', item.key)
  return (
    <>
      <Card
        title={zh ? '题集与来源族' : 'Dataset and source families'}
        actions={
          <button
            type="button"
            className="btn btn--sm"
            disabled={cases.length >= 60}
            onClick={() => {
              let next = cases.length + 1
              while (cases.some((c) => c.key === 'Q' + next)) next++
              const added = initialCase(user, next)
              change({ ...value, cases: [...cases, added] })
              select(added.key)
            }}
          >
            {zh ? '添加样本' : 'Add sample'}
          </button>
        }
      >
        <div className="review-experiment__fields">
          <Field labelId={anchor('datasetId')} label={zh ? '题集编号' : 'Dataset ID'} required>
            <TextInput
              maxLength={200}
              value={value.datasetId}
              onChange={(datasetId) => change({ ...value, datasetId })}
            />
          </Field>
          <Field
            labelId={anchor('datasetRevision')}
            label={zh ? '题集版本' : 'Dataset revision'}
            required
          >
            <NumberInput
              min={1}
              value={value.datasetRevision}
              onChange={(v) => change({ ...value, datasetRevision: v ?? 0 })}
            />
          </Field>
        </div>
        <TabBar
          idPrefix="evaluation-samples"
          ariaLabel={zh ? '选择样本' : 'Select sample'}
          tabs={cases.map((c) => ({
            key: c.key,
            label:
              c.key +
              ' · ' +
              (c.title || label(zh, c.partition)) +
              (incomplete.has(c.key) ? (zh ? ' · 待补齐' : ' · Incomplete') : ''),
          }))}
          active={item.key}
          onSelect={select}
        />
      </Card>
      <div
        className="review-experiment__stack"
        role="tabpanel"
        id={tabs.panelId}
        aria-labelledby={tabs.tabId}
      >
        <div className="review-experiment__bar">
          <strong>
            {item.key} ·{' '}
            {zh
              ? '共 ' + cases.length + ' 题'
              : cases.length === 1
                ? '1 case'
                : cases.length + ' cases'}
          </strong>
          <button
            type="button"
            className="btn btn--xs"
            disabled={cases.length === 1}
            onClick={() => setRemove(true)}
          >
            {zh ? '移除本题' : 'Remove sample'}
          </button>
        </div>
        <div className="review-experiment__stack">
          <div className="review-experiment__fields">
            <Field labelId={anchor('title')} label={zh ? '题目名称' : 'Case name'} required>
              <TextInput
                maxLength={200}
                value={item.title}
                onChange={(title) => patch({ title })}
              />
            </Field>
            <Field labelId={anchor('scenario')} label={zh ? '场景' : 'Scenario'} required>
              <TextInput
                value={item.scenario}
                maxLength={200}
                placeholder={zh ? '例如并发通知' : 'e.g. Concurrent delivery'}
                onChange={(scenario) => patch({ scenario })}
              />
            </Field>
            <Field
              labelId={anchor('family')}
              label={zh ? '来源族' : 'Source family'}
              hint={
                zh
                  ? '同源题填写同一名称。系统还会核对来源链和输入。'
                  : 'Use the same name for related cases. Ancestry and inputs are checked too.'
              }
            >
              <TextInput
                maxLength={200}
                value={item.family}
                onChange={(family) => patch({ family })}
              />
            </Field>
            <Field label={zh ? '与原问题的关系' : 'Relationship'} group>
              <Select
                ariaLabel={zh ? '与原问题的关系' : 'Relationship'}
                options={options(zh, ['original', 'related', 'new', 'unknown'] as const)}
                value={item.relation}
                onChange={(relation) =>
                  patch({
                    relation,
                    partition:
                      relation === 'unknown'
                        ? 'exploratory'
                        : relation === 'new'
                          ? item.partition
                          : 'development',
                  })
                }
              />
            </Field>
          </div>
          <div className="review-experiment__actions">
            <Segmented
              ariaLabel={zh ? '整族分组' : 'Family partition'}
              disabled={
                !!item.checkRef?.trial ||
                cases.some((c) => c.checkRef?.trial && c.family === item.family)
              }
              value={item.partition}
              onChange={group}
              options={options(zh, ['development', 'holdout', 'exploratory'] as const)}
            />
            <Switch
              label={zh ? '已看答案并用于调参' : 'Answers used for tuning'}
              checked={item.usedForTuning}
              onChange={(usedForTuning) =>
                patch({ usedForTuning, partition: usedForTuning ? 'development' : item.partition })
              }
            />
          </div>
          {item.usedForTuning && (
            <NoticeBanner tone="warning">
              {zh
                ? '冻结后，同系列后续评测将把这一族保留在开发集。'
                : 'After freezing, later evaluations in this series keep the family in development.'}
            </NoticeBanner>
          )}
        </div>
        <div className="review-experiment__split" key={item.key}>
          <Card title={zh ? '执行端可见' : 'Visible to the workflow'}>
            <InputFields
              anchor={anchor}
              zh={zh}
              value={item}
              origin={value.origin}
              change={update}
            />
          </Card>
          <Card title={zh ? '仅复核端可见' : 'Reviewer only'}>
            <OracleFields
              anchor={anchor}
              zh={zh}
              value={item.oracle}
              change={(oracle) => patch({ oracle })}
            />
          </Card>
        </div>
      </div>
      <ConfirmDialog
        open={remove}
        title={zh ? '移除这道题？' : 'Remove this sample?'}
        description={
          item.key + ' · ' + item.title + ' · ' + (zh ? '剩余 ' : 'Remaining ') + (cases.length - 1)
        }
        confirmLabel={zh ? '确认移除' : 'Remove'}
        tone="danger"
        onClose={() => setRemove(false)}
        onConfirm={() => {
          const remaining = cases.filter((c) => c.key !== item.key)
          change({ ...value, cases: remaining })
          select(remaining[0]!.key)
        }}
      />
    </>
  )
}
