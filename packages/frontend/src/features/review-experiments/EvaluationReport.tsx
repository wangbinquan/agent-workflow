import { useState, useRef } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type {
  EvaluationDetail,
  EvaluationAnswerConflict,
  EvaluationReport,
  EvaluationMetrics,
  EvaluationReportQuery,
  EvaluationScore,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Card } from '@/components/Card'
import { Dialog } from '@/components/Dialog'
import { Field } from '@/components/Form'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { EmptyState } from '@/components/EmptyState'
import { TableViewport } from '@/components/TableViewport'
import { Select } from '@/components/Select'
import { Segmented } from '@/components/Segmented'
import { readTime, shortDigest } from './ReviewMaterial'
import { reportingBase, label, options, money, duration } from './evaluationModel'
import { EvaluationCandidateAction } from './EvaluationCandidate'

export function attemptRows(rows: EvaluationScore[], which: 'first' | 'final') {
  return rows.map((r) => {
    const detail = r.byAttempt?.[which]
    return detail
      ? { ...r, ...detail, evidence: r.evidence.filter((a) => a.number === detail.number) }
      : r
  })
}
type Drill = { title: string; rows: EvaluationScore[]; excluded: EvaluationScore[] }
type Filter = (r: EvaluationScore) => boolean
const ratio = (n: number, d: number) => (d ? n + '/' + d : '—')
const quality = (zh: boolean, v: string) =>
  v === 'unknown'
    ? zh
      ? '未判'
      : 'Unknown'
    : v === 'failed'
      ? zh
        ? '不合格'
        : 'Not qualified'
      : label(zh, v)

export function reportHeadline(zh: boolean, report: EvaluationReport) {
  const left = report.metrics[0]!,
    right = report.metrics[1]!,
    d = report.differences
  const items: string[] = []
  if (d.criticalMisses === null)
    items.push(zh ? '暂无完整配对，差异待核实' : 'No complete pairs to compare')
  else if (d.criticalMisses !== 0)
    items.push(
      zh
        ? (d.criticalMisses < 0 ? '少漏 ' : '多漏 ') + Math.abs(d.criticalMisses) + ' 个关键问题'
        : Math.abs(d.criticalMisses) +
            (d.criticalMisses < 0 ? ' fewer' : ' more') +
            (Math.abs(d.criticalMisses) === 1 ? ' critical miss' : ' critical misses'),
    )
  if (d.additionalFalsePositives)
    items.push(
      zh
        ? '新增 ' + d.additionalFalsePositives + ' 次误报'
        : d.additionalFalsePositives +
            (d.additionalFalsePositives === 1
              ? ' additional false positive'
              : ' additional false positives'),
    )
  else if (d.falsePositives !== null && d.falsePositives < 0)
    items.push(
      zh
        ? '少报错 ' + -d.falsePositives + ' 次'
        : -d.falsePositives +
            (d.falsePositives === -1 ? ' fewer false positive' : ' fewer false positives'),
    )
  if (right.timeouts) items.push(zh ? right.timeouts + ' 题超时' : right.timeouts + ' timed out')
  if (!items.length) items.push(zh ? '暂无可确认的关键变化' : 'No confirmed critical change')
  return right.key + (zh ? ' 相比 ' : ' vs ') + left.key + ' · ' + items.join(zh ? '，' : ', ')
}

const resolved = (row: EvaluationScore) => row.confirmed && !row.pendingFindings
function pendingNotice(zh: boolean) {
  return zh
    ? '仍有待裁决项，暂不计算关键问题发现率和漏检。'
    : 'Findings pending. Excluded from critical detection and miss counts.'
}
function CheckEvidence({ zh, row }: { zh: boolean; row: EvaluationScore }) {
  return (
    <>
      {row.failedChecks.length > 0 && (
        <p>
          {zh ? '未通过的检查' : 'Failed checks'} · {row.failedChecks.join(', ')}
        </p>
      )}
      {row.missingChecks.length > 0 && (
        <p>
          {zh ? '缺回执的检查' : 'Missing checks'} · {row.missingChecks.join(', ')}
        </p>
      )}
    </>
  )
}

function Evidence({ zh, rows }: { zh: boolean; rows: EvaluationScore[] }) {
  if (!rows.length)
    return (
      <EmptyState size="compact" title={zh ? '该口径暂无样本' : 'No samples for this measure'} />
    )
  return (
    <div className="review-experiment__stack">
      {rows.map((r) => (
        <Card
          key={r.cellId}
          title={[
            r.caseKey,
            r.variant,
            zh ? '第 ' + r.repeat + ' 轮' : 'Repeat ' + r.repeat,
            r.evidence.length === 1
              ? zh
                ? '第 ' + r.evidence[0]!.number + ' 次尝试'
                : 'Attempt ' + r.evidence[0]!.number
              : '',
            r.quality === 'unknown' && r.reason ? label(zh, r.reason) : '',
            quality(zh, r.quality),
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          <div className="review-experiment__stack">
            <span>
              {r.scenario} · {label(zh, r.partition)} · {label(zh, r.relation)} ·{' '}
              {shortDigest(r.family)}
            </span>
            <strong>
              {label(zh, r.execution)} ·{' '}
              {r.reason ? label(zh, r.reason) : zh ? '符合冻结条件' : 'Met frozen criteria'}
            </strong>
            <span>
              {zh ? '首轮' : 'First'} {quality(zh, r.first)} · {zh ? '最终' : 'Final'}{' '}
              {quality(zh, r.final)} · {zh ? '判定版本' : 'Judgment'} {r.verdict ?? '—'}
            </span>
            {r.pendingFindings && <NoticeBanner tone="warning">{pendingNotice(zh)}</NoticeBanner>}
            {r.confirmed && (
              <div>
                {zh ? '发现' : 'Detected'} {r.detected.join(', ') || '—'} · {zh ? '漏检' : 'Missed'}{' '}
                {resolved(r) ? r.missed.join(', ') || '0' : '—'} · {zh ? '误报' : 'False positives'}{' '}
                {r.falsePositives.join(', ') || '—'}
              </div>
            )}
            <CheckEvidence zh={zh} row={r} />
            {r.evidence.map((a) => (
              <div className="review-experiment__row" key={a.number}>
                <div className="review-experiment__actions">
                  <strong>
                    #{a.number} · {label(zh, a.state)}
                  </strong>
                  {a.taskId && (
                    <Link target="_blank" to="/tasks/$id" params={{ id: a.taskId }}>
                      {zh ? '查看任务证据' : 'Open task evidence'}
                    </Link>
                  )}
                </div>
                <span>
                  {a.models.join(', ')} · {money(a.modelCost)} + {money(a.toolCost)} ·{' '}
                  {zh ? '价格版本' : 'Price'} {a.priceRevision ?? '—'}
                </span>
                <span className="review-experiment__meta">
                  {zh ? '判定次数' : 'Judgments'} {a.verdicts} · {a.digest ?? '—'}
                </span>
              </div>
            ))}
          </div>
        </Card>
      ))}
    </div>
  )
}
function Metrics({
  zh,
  m,
  data,
  open,
}: {
  zh: boolean
  m: EvaluationMetrics
  data: EvaluationReport
  open: (d: Drill, trigger: HTMLButtonElement) => void
}) {
  const all = data.rows.filter((r) => r.variant === m.key),
    scope = data.query.scope === 'paired' ? all.filter((r) => r.paired) : all
  function button(
    title: string,
    value: string | number,
    include: Filter = () => true,
    pool = scope,
    which?: 'first' | 'final',
  ) {
    const project = (rs: EvaluationScore[]) => (which ? attemptRows(rs, which) : rs)
    const rows = project(pool.filter(include))
    const excluded = project(
      all.filter((r) => !rows.some((v) => v.cellId === r.cellId) && (!r.confirmed || !r.paired)),
    )
    return (
      <button
        type="button"
        className="btn"
        aria-label={m.key + ' · ' + title + ' ' + value}
        onClick={(e) => open({ title: m.key + ' · ' + title, rows, excluded }, e.currentTarget)}
      >
        <span>{title}</span>
        <strong>{value}</strong>
      </button>
    )
  }
  return (
    <Card title={m.key + ' · ' + (zh ? '纳入 ' : 'Included ') + m.inScope + ' / ' + m.planned}>
      <div className="review-experiment__stack">
        <div className="review-experiment__metrics">
          {button(
            zh ? '关键问题发现' : 'Critical detected',
            ratio(m.criticalFound, m.criticalTotal),
            (r) => resolved(r) && !!r.critical.length,
          )}
          {button(
            zh ? '关键漏检' : 'Critical misses',
            m.criticalMisses,
            (r) => resolved(r) && r.missed.some((id) => r.critical.includes(id)),
          )}
          {button(
            zh ? '正常题误报' : 'Normal with FP',
            ratio(m.normalFalsePositives, m.normalTotal),
            (r) => r.confirmed && r.normal,
          )}
          {button(
            zh ? '误报总数' : 'False positives',
            m.falsePositives,
            (r) => !!r.falsePositives.length,
          )}
          {button(
            zh ? '首轮合格' : 'First qualified',
            ratio(m.firstQualified, m.inScope),
            (r) => r.first === 'qualified',
            scope,
            'first',
          )}
          {button(
            zh ? '首轮未判' : 'First unknown',
            m.firstUnknown,
            (r) => r.first === 'unknown',
            scope,
            'first',
          )}
          {button(
            zh ? '最终合格' : 'Final qualified',
            ratio(m.finalQualified, m.inScope),
            (r) => r.final === 'qualified',
            scope,
            'final',
          )}
          {button(
            zh ? '最终未判' : 'Final unknown',
            m.finalUnknown,
            (r) => r.final === 'unknown',
            scope,
            'final',
          )}
        </div>
        <div className="review-experiment__metrics">
          {button(zh ? '计划' : 'Planned', m.planned, () => true, all)}
          {button(zh ? '已运行' : 'Run', m.ran, (r) => r.attempts > 0)}
          {button(zh ? '可判' : 'Judged', m.judged, (r) => r.confirmed)}
          {button(zh ? '未判' : 'Unknown', m.unjudged, (r) => !r.confirmed)}
          {button(zh ? '执行失败' : 'Execution failures', m.failed, (r) =>
            ['environment-missing', 'failed'].includes(r.execution),
          )}
          {button(zh ? '超时' : 'Timeouts', m.timeouts, (r) => r.execution === 'timeout')}
          {button(zh ? '已取消' : 'Canceled', m.canceled, (r) => r.execution === 'canceled')}
          {button(zh ? '未运行' : 'Unstarted', m.notStarted, (r) => !r.attempts)}
        </div>
        <strong>{zh ? '成本与人工投入' : 'Cost and effort'}</strong>
        <div className="review-experiment__metrics">
          {button(zh ? '已知模型费用' : 'Known model spend', money(m.modelCost))}
          {button(zh ? '工具费用' : 'Tools', money(m.toolCost))}
          {button(zh ? '费用缺口' : 'Unpriced attempts', m.costGaps, (r) =>
            r.evidence.some((a) => a.modelCost === null || a.toolCost === null),
          )}
          {button(zh ? '当前范围总费用' : 'Total in scope', money(m.totalCost))}
          {button(zh ? '配对费用' : 'Paired spend', money(m.pairedCost), (r) => r.paired)}
          {button(zh ? '复核用时' : 'Review time', duration(m.humanMs), (r) =>
            r.evidence.some((a) => a.verdicts > 0),
          )}
          {button(zh ? '执行用时' : 'Elapsed execution', duration(m.runtimeMs))}
          {button(zh ? '排队等待' : 'Queue time', duration(m.waitMs))}
          {button('Tokens', m.tokens?.toLocaleString() ?? '—')}
        </div>
        <span className="review-experiment__meta">
          {zh
            ? '下列单位成本使用所选样本的全体尝试，含失败、超时和重试。'
            : 'Unit costs below include every attempt for the sample, including failures, timeouts and retries.'}
        </span>
        <div className="review-experiment__metrics">
          {button(
            (zh ? '每个首轮合格结果' : 'Per first qualification') + ' · ' + m.allFirstQualified,
            money(m.firstUnitCost),
            () => true,
            all,
          )}
          {button(
            (zh ? '每个最终合格结果' : 'Per final qualification') + ' · ' + m.allFinalQualified,
            money(m.finalUnitCost),
            () => true,
            all,
          )}
        </div>
        <details>
          <summary>{zh ? '按题核对重复结果' : 'Repeated outcomes by case'}</summary>
          {m.byCase.map((c) => (
            <div key={c.caseKey} className="review-experiment__row">
              {button(
                c.caseKey + ' · ' + quality(zh, c.quality),
                ratio(c.passed, c.planned),
                (r) => r.caseKey === c.caseKey,
                all,
              )}
            </div>
          ))}
        </details>
      </div>
    </Card>
  )
}
export function AnswerConflictNotice({
  zh,
  conflicts,
}: {
  zh: boolean
  conflicts: EvaluationAnswerConflict[] | undefined
}) {
  if (!conflicts?.length) return null
  return (
    <NoticeBanner
      tone="warning"
      title={zh ? '修订后的判据无法独立验证' : 'Revised oracle requires a fresh run'}
    >
      <p>
        {zh
          ? '相关题目保留原始结果和复核历史，不计入独立收益。重判无法消除材料冲突。请由评测负责人复制为新方案，调整材料后重新运行。'
          : 'Affected cases retain their original results and review history but cannot count toward independent gains. Rejudging cannot resolve a material conflict. The evaluation owner can use “Copy as new plan”, revise the materials and rerun.'}
      </p>
      <ul>
        {conflicts.map(({ caseKey, code, field }) => (
          <li key={JSON.stringify([caseKey, code, field])}>
            {caseKey} · {label(zh, code)} ·{' '}
            {code === 'answer-in-method' ? (zh ? '变体' : 'Variant') : zh ? '题目' : 'Case'} {field}
          </li>
        ))}
      </ul>
    </NoticeBanner>
  )
}
function ComparisonBasis({
  zh,
  data,
  open,
}: {
  zh: boolean
  data: EvaluationReport
  open: (d: Drill, trigger: HTMLButtonElement) => void
}) {
  const b = data.basis
  return (
    <>
      <strong>
        {zh ? '采用依据 · 首轮完整配对' : 'Decision basis · First pairs'} {b.complete}/{b.planned} ·{' '}
        {data.pair[0]} → {data.pair[1]}
      </strong>
      <span>
        {zh ? '净增合格' : 'Net qualifications'} {b.complete ? b.improved - b.regressed : '—'} ·{' '}
        {zh ? '关键漏检变化' : 'Critical miss delta'} {b.complete ? b.criticalDelta : '—'} ·{' '}
        {zh ? '误报变化' : 'FP delta'} {b.complete ? b.fpDelta : '—'}
      </span>
      <span>
        {zh ? '每个首轮合格费用' : 'Cost per first qualification'}{' '}
        {b.unitCost.map(money).join(' → ')} · {zh ? '同题单次盲评' : 'Matched single blind reviews'}{' '}
        ({b.timePairs}/{b.complete}) {b.reviewMs.map(duration).join(' → ')}
        {b.timePairs < b.complete &&
          (zh
            ? ' · 部分题有多次复核或用时不全，用时差不支持采用'
            : ' · Incomplete timing coverage. Time cannot support adoption.')}
      </span>
      <span>
        {zh
          ? '补记、改判和重试复核只计投入'
          : 'Additional judgments and retries count as effort only'}{' '}
        · {b.extraMs.map(duration).join(' → ')}
      </span>
      {data.metrics.map(({ key }) => {
        const rows = data.rows.filter(
          (r) =>
            r.variant === key &&
            !r.paired &&
            (r.pendingFindings ||
              r.falsePositives.length ||
              r.failedChecks.length ||
              r.missed.some((id) => r.critical.includes(id))),
        )
        if (!rows.length) return null
        const pending = rows.filter((r) => r.pendingFindings).length,
          fp = rows.flatMap((r) => r.falsePositives).length,
          failed = rows.flatMap((r) => r.failedChecks).length,
          missed = rows.flatMap((r) => r.missed.filter((id) => r.critical.includes(id))).length
        const title =
          key +
          ' · ' +
          (zh
            ? '未配对 ' +
              rows.length +
              ' 项，待裁决 ' +
              pending +
              ' 项，已确认 ' +
              fp +
              ' 次误报、' +
              failed +
              ' 项必要检查失败、' +
              missed +
              ' 个关键漏检'
            : 'Unpaired ' +
              rows.length +
              ' · ' +
              pending +
              ' pending · Confirmed FP ' +
              fp +
              ' · Failed checks ' +
              failed +
              ' · Critical misses ' +
              missed)
        return (
          <button
            className="btn"
            key={key}
            type="button"
            onClick={(e) => open({ title, rows, excluded: [] }, e.currentTarget)}
          >
            {title}
          </button>
        )
      })}
    </>
  )
}
export function ReportView({
  zh,
  user,
  row,
  revision,
  remember,
  filters = { scope: 'all', sample: 'all', attempt: 'first' },
  setFilters,
  refresh,
}: {
  zh: boolean
  user: string
  row: EvaluationDetail
  revision?: number
  remember: (v: number) => void
  filters?: EvaluationReportQuery
  setFilters: (next: EvaluationReportQuery) => void
  refresh: () => void
}) {
  const [drill, setDrill] = useState<Drill | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  function open(d: Drill | null, element?: HTMLButtonElement) {
    if (element) triggerRef.current = element
    setDrill(d)
  }
  const query = { ...filters, revision: revision ?? row.version }
  const result = useQuery({
    queryKey: ['evaluation-report', row.id, user, query],
    queryFn: ({ signal }) =>
      api.get<EvaluationReport>(reportingBase + '/' + row.id + '/report', query, signal),
  })
  const data = result.data
  if (result.error)
    return (
      <ErrorBanner
        error={result.error}
        onRetry={() => {
          refresh()
          void result.refetch()
        }}
      />
    )
  if (!data) return <LoadingState />
  const set = (patch: Partial<EvaluationReportQuery>) => setFilters({ ...filters, ...patch })
  const paired = data.query.scope === 'paired'
  const rows = paired ? data.rows.filter((r) => r.paired) : data.rows
  const excluded = data.rows.filter((r) => !r.paired)
  const versions = [...row.reports].reverse()
  if (!versions.some((r) => r.revision === data.report.revision)) versions.push(data.report)
  return (
    <>
      <AnswerConflictNotice zh={zh} conflicts={data.answerConflicts} />
      <NoticeBanner
        tone={
          data.decision === 'consider'
            ? 'success'
            : data.decision === 'do-not-adopt'
              ? 'error'
              : 'warning'
        }
        title={label(zh, data.report.provisional ? 'provisional' : data.decision)}
      >
        <div className="review-experiment__stack">
          {!data.report.provisional && <strong>{reportHeadline(zh, data)}</strong>}
          <ComparisonBasis zh={zh} data={data} open={open} />
          <span>
            {zh
              ? '差异仅按同题、同轮次的完整配对计算'
              : 'Differences use complete pairs for each case and repeat'}{' '}
            · {data.complete} / {data.planned}
          </span>
          {(['development', 'holdout'] as const).map((key) => {
            const effect = data.effects[key]
            const title =
              key === 'development'
                ? zh
                  ? '开发集回归'
                  : 'Development cases'
                : zh
                  ? '独立新题'
                  : 'Independent holdout'
            return (
              <span key={key}>
                <strong>
                  {title} ·{' '}
                  {effect.planned ? label(zh, effect.outcome) : zh ? '无样本' : 'No cases'}
                </strong>
                {effect.planned > 0 && (
                  <>
                    {' '}
                    · {zh ? '首轮完整配对' : 'Complete first pairs'} {effect.complete}/
                    {effect.planned} · {zh ? '已配对题族' : 'Paired families'} {effect.families}
                    {' · '}
                    {zh ? '转合格' : 'Improved'} {effect.improved} · {zh ? '转不合格' : 'Regressed'}{' '}
                    {effect.regressed}
                  </>
                )}
              </span>
            )
          })}
          <span>{data.reasons.map((reason) => label(zh, reason)).join(' · ')}</span>
          <span>
            {zh
              ? '采用建议同时核对全体首轮和独立新题的收益，不随下钻筛选改变。'
              : 'Adoption requires gains on both the full first attempts and the independent holdout. Filters do not change the recommendation.'}
          </span>
        </div>
      </NoticeBanner>
      <div className="review-experiment__fields">
        <Field group label={zh ? '固定报告' : 'Report revision'}>
          <Select
            ariaLabel={zh ? '固定报告' : 'Report revision'}
            value={String(data.report.revision)}
            options={versions.map((v) => ({
              value: String(v.revision),
              label: 'v' + v.revision + ' · ' + readTime(v.createdAt),
              description: shortDigest(v.oracleDigest),
            }))}
            onChange={(v) => remember(Number(v))}
          />
        </Field>
        <Field group label={zh ? '比较组' : 'Comparison pair'}>
          <Segmented
            ariaLabel={zh ? '比较组' : 'Comparison pair'}
            value={data.pair}
            options={data.pairs.map((value) => ({
              value,
              label: value[0] + ' / ' + value[1],
              title: label(zh, value),
            }))}
            onChange={(pair) => set({ pair })}
          />
        </Field>
        <Field label={zh ? '样本范围' : 'Samples'} group>
          <Select
            ariaLabel={zh ? '样本范围' : 'Samples'}
            value={filters.sample}
            options={options(zh, [
              'all',
              'holdout',
              'development',
              'exploratory',
              'original',
              'related',
              'new',
              'unknown',
            ] as const)}
            onChange={(sample) => set({ sample })}
          />
        </Field>
        <Field group label={zh ? '分母' : 'Denominator'}>
          <Segmented
            ariaLabel={zh ? '分母' : 'Denominator'}
            value={filters.scope}
            options={options(zh, ['all', 'paired'] as const)}
            onChange={(scope) => set({ scope })}
          />
        </Field>
        <Field group label={zh ? '选取尝试' : 'Attempt'}>
          <Segmented
            ariaLabel={zh ? '选取尝试' : 'Attempt'}
            value={filters.attempt}
            options={options(zh, ['first', 'final'] as const)}
            onChange={(attempt) => set({ attempt })}
          />
        </Field>
      </div>
      <div className="review-experiment__bar">
        <strong>
          {zh ? '完整配对' : 'Complete pairs'} · {data.complete} / {data.planned}
        </strong>
        <button
          type="button"
          className="btn btn--sm"
          onClick={(e) =>
            open(
              { title: zh ? '未配对原因' : 'Incomplete pairs', rows: excluded, excluded: [] },
              e.currentTarget,
            )
          }
        >
          {zh ? '查缺项' : 'Inspect gaps'} · {data.planned - data.complete}
        </button>
        <span className="review-experiment__meta">
          {zh ? '判据摘要' : 'Oracle digest'} · {shortDigest(data.report.oracleDigest)}
        </span>
      </div>
      {!data.planned ? (
        <EmptyState title={zh ? '此范围没有样本' : 'No matching samples'} />
      ) : (
        <>
          <div className="review-experiment__split">
            {data.metrics.map((m) => (
              <Metrics key={m.key} m={m} zh={zh} data={data} open={open} />
            ))}
          </div>
          <Card title={zh ? '逐题差异' : 'Case differences'}>
            <TableViewport label={zh ? '逐题差异' : 'Case differences'} minWidth="md">
              <table className="data-table">
                <thead>
                  <tr>
                    {[
                      zh ? '样本' : 'Sample',
                      zh ? '变体' : 'Variant',
                      zh ? '执行' : 'Execution',
                      zh ? '结论' : 'Quality',
                      zh ? '发现' : 'Found',
                      zh ? '漏检' : 'Misses',
                      zh ? '误报' : 'False positives',
                      zh ? '证据' : 'Evidence',
                    ].map((s) => (
                      <th scope="col" key={s}>
                        {s}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.cellId}>
                      <td>
                        {r.caseKey} · #{r.repeat}
                        <br />
                        {r.scenario}
                      </td>
                      <td>{r.variant}</td>
                      <td>{label(zh, r.execution)}</td>
                      <td>
                        {quality(zh, r.quality)}
                        <br />
                        {r.reason && r.reason !== 'unresolved' && label(zh, r.reason)}
                        <CheckEvidence zh={zh} row={r} />
                        {r.pendingFindings && <p>{pendingNotice(zh)}</p>}
                      </td>
                      <td>
                        {r.confirmed && r.detected.length
                          ? r.detected.join(', ')
                          : resolved(r)
                            ? '0'
                            : '—'}
                      </td>
                      <td>{resolved(r) ? r.missed.join(', ') || '0' : '—'}</td>
                      <td>{r.confirmed ? r.falsePositives.length : '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn--xs"
                          onClick={(e) =>
                            open(
                              {
                                title: r.caseKey,
                                rows: data.rows.filter(
                                  (x) => x.caseKey === r.caseKey && x.repeat === r.repeat,
                                ),
                                excluded: [],
                              },
                              e.currentTarget,
                            )
                          }
                        >
                          {zh ? '核对两侧' : 'Open pair'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableViewport>
          </Card>
          {!!data.interaction.length && (
            <Card
              title={zh ? '精简收益是否随模型变化' : 'Does simplification depend on the model?'}
            >
              <p>
                {zh
                  ? '按同一题的合格值计算，缺一侧则不计算。正值代表新模型下的精简效果更好。'
                  : 'Using matched qualifications only. A positive value favors simplification on the newer model.'}{' '}
                (C−B)−(D−A)
              </p>
              {data.interaction.map((item) => (
                <div className="review-experiment__row" key={item.caseKey + '/' + item.repeat}>
                  {item.caseKey} · #{item.repeat} · {item.delta ?? '—'}
                </div>
              ))}
            </Card>
          )}
        </>
      )}
      {user === row.owner && !data.report.provisional && row.version === data.report.revision && (
        <EvaluationCandidateAction
          key={data.report.revision + data.pair}
          zh={zh}
          row={row}
          report={data}
        />
      )}
      <Dialog
        triggerRef={triggerRef}
        titleRef={titleRef}
        initialFocusRef={titleRef}
        open={!!drill}
        title={drill?.title ?? ''}
        size="lg"
        onClose={() => open(null)}
        footer={
          <button className="btn" type="button" onClick={() => open(null)}>
            {zh ? '返回报告' : 'Back to report'}
          </button>
        }
      >
        {drill && (
          <div className="review-experiment">
            <Evidence zh={zh} rows={drill.rows} />
            {!!drill.excluded.length && (
              <>
                <strong>{zh ? '未计入及原因' : 'Excluded with reasons'}</strong>
                <Evidence zh={zh} rows={drill.excluded} />
              </>
            )}
          </div>
        )}
      </Dialog>
    </>
  )
}
