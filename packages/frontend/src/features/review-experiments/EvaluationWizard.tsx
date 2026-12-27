import { useId, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  EvaluationDimensionSchema,
  EvaluationSpecSchema,
  type EvaluationDetail,
  type EvaluationPolicy,
  type EvaluationPreview,
  type EvaluationSpec,
  type UserPublic,
} from '@agent-workflow/shared'
import { Stepper } from '@/components/Stepper'
import { UserPicker } from '@/components/UserPicker'
import { Field, NumberInput, Switch, TextArea, TextInput } from '@/components/Form'
import { ChipsInput } from '@/components/ChipsInput'
import { Select } from '@/components/Select'
import { Segmented } from '@/components/Segmented'
import { NoticeBanner } from '@/components/NoticeBanner'
import { Card } from '@/components/Card'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import { usePermission } from '@/hooks/useActor'
import { showAndFocus } from '@/lib/show-and-focus'
import {
  ReviewAttribution,
  MaterialSummary,
  FrozenMethod,
  RunBudget,
  readTime,
  shortDigest,
  useReviewCommand,
  useReviewMethods,
  term,
} from './ReviewMaterial'
import type { EvaluationActions } from './EvaluationWorkspace'
import { MethodPicker } from './MethodPicker'
import { PinnedCheck } from './CheckEvidence'
import { EvaluationCases } from './EvaluationCases'
import { evaluationGaps, type EvaluationAnchor, type EvaluationGap } from './evaluationGuidance'
import {
  evaluationBase,
  applyTemplate,
  updateVariant,
  methodRef,
  options,
  label,
  duration,
  money,
} from './evaluationModel'

interface Editor {
  anchor: EvaluationAnchor
  zh: boolean
  value: EvaluationSpec
  change: (s: EvaluationSpec) => void
}
function Variants({ anchor, zh, value: v, change }: Editor) {
  const methods = useReviewMethods()
  const checks = v.cases.filter(
    (c) => c.checkRef && !c.checkRef.trial && c.partition === 'development',
  )
  const hasD = v.variants.some((row) => row.key === 'D')
  const titles = {
    A: zh ? '已发布基线' : 'Published baseline',
    B:
      v.template === 'upgrade' ? (zh ? '只更换模型' : 'Model only') : zh ? '候选方案' : 'Candidate',
    C:
      v.template === 'combined'
        ? zh
          ? '组合候选'
          : 'Combined candidate'
        : zh
          ? '新模型，精简流程'
          : 'New model, simplified',
    D: zh ? '原模型，精简流程' : 'Original model, simplified',
  }
  return (
    <>
      {v.origin && (
        <Card title={zh ? '来自过程主题' : 'From a process theme'}>
          <div className="review-experiment__stack">
            <div className="review-experiment__quote">{v.origin.theme}</div>
            <div className="review-experiment__meta">
              {v.origin.type} · {v.origin.subjectId} · {readTime(v.origin.from)} –{' '}
              {readTime(v.origin.to)}
            </div>
            {v.origin.type !== 'workflow' && (
              <NoticeBanner tone="info">
                {zh
                  ? '先选择具体工作流。原主题只用于选题。'
                  : 'Select a workflow. The original theme is retained for reference.'}
              </NoticeBanner>
            )}
            <div className="review-experiment__actions">
              {v.origin.unitIds.map((id) =>
                v.origin!.type === 'digital-employee' ? (
                  <code key={id}>{id}</code>
                ) : (
                  <Link key={id} to="/tasks/$id" params={{ id }} target="_blank">
                    {id}
                  </Link>
                ),
              )}
            </div>
          </div>
        </Card>
      )}
      <div className="review-experiment__fields">
        <Field labelId={anchor('name')} label={zh ? '批次名称' : 'Evaluation name'} required>
          <TextInput
            value={v.name}
            maxLength={200}
            onChange={(name) => change({ ...v, name })}
            placeholder={zh ? '例如减少通知漏检' : 'e.g. Detect missed deliveries'}
          />
        </Field>
        <Field label={zh ? '比较方式' : 'Comparison'} group>
          <Segmented
            ariaLabel={zh ? '比较方式' : 'Comparison'}
            value={v.template}
            options={options(zh, ['change', 'upgrade', 'combined'] as const)}
            onChange={(next) => change(applyTemplate(v, next, hasD))}
          />
        </Field>
      </div>
      {v.template === 'combined' && (
        <NoticeBanner tone="warning">{label(zh, 'combined-only')}</NoticeBanner>
      )}
      {v.template === 'upgrade' && (
        <>
          <NoticeBanner tone="info">
            {zh
              ? '先为 B 选择只更换模型的工作流。C 会沿用 B 的选择，可移除一段原文，或选择步骤更少的版本。'
              : 'Choose a model-only change for B. C follows that choice. Remove a passage from C or select a workflow with fewer steps.'}
          </NoticeBanner>
          <Switch
            label={
              zh
                ? '加入 D，比较两种模型下的精简效果'
                : 'Include D to compare simplification on both models'
            }
            checked={hasD}
            onChange={(withD) => change(applyTemplate(v, 'upgrade', withD))}
          />
        </>
      )}
      <div className="review-experiment__split">
        {v.variants.map((row) => {
          const selected = methods.data?.items.find((m) => m.digest === row.method.digest)
          const baseline = methods.data?.items.find(
            (m) => m.digest === v.variants[0]!.method.digest,
          )
          const canEdit = row.key !== 'A' && !(v.template === 'upgrade' && row.key === 'B')
          const differences = EvaluationDimensionSchema.options.filter(
            (key) =>
              (selected && baseline && selected.dimensions[key] !== baseline.dimensions[key]) ||
              (key === 'prompt' && (row.add || row.remove)) ||
              (key === 'memory' && row.experience),
          )
          const experience = checks.find(
            (c) =>
              c.checkRef?.id === row.experience?.id &&
              c.checkRef?.revision === row.experience?.revision,
          )
          return (
            <Card
              key={row.key}
              title={row.key + ' · ' + titles[row.key]}
              actions={
                selected && (
                  <Link
                    to="/workflows/$id"
                    params={{ id: selected.id }}
                    target="_blank"
                    className="btn btn--xs"
                  >
                    {zh ? '查看原版' : 'Open source'}
                  </Link>
                )
              }
            >
              <div className="review-experiment__stack" id={anchor(row.key)}>
                <MethodPicker
                  label={row.key + ' · ' + (zh ? '检视工作流' : 'Review workflow')}
                  zh={zh}
                  value={row.method.digest}
                  onChange={(m) => change(updateVariant(v, { ...row, method: methodRef(m) }))}
                />
                {row.key === 'A' && (
                  <NoticeBanner tone="info">
                    {zh
                      ? '保留已发布版本。两侧读取同一份输入，不执行真实交付。'
                      : 'Keep the published baseline. All variants use identical inputs with delivery disabled.'}
                  </NoticeBanner>
                )}
                {canEdit && (
                  <>
                    <Field
                      labelId={anchor(row.key + '.add')}
                      label={zh ? '追加提示' : 'Append instructions'}
                      hint={
                        zh
                          ? '追加至最后的检视节点。保留输入与输出契约。'
                          : 'Added to the final review node. Preserve its inputs and outputs.'
                      }
                    >
                      <TextArea
                        rows={3}
                        maxLength={20000}
                        value={row.add}
                        onChange={(add) => change(updateVariant(v, { ...row, add }))}
                      />
                    </Field>
                    <Field
                      labelId={anchor(row.key + '.remove')}
                      label={zh ? '移除一段原文' : 'Remove exact passage'}
                    >
                      <TextArea
                        rows={2}
                        maxLength={20000}
                        value={row.remove}
                        onChange={(remove) => change(updateVariant(v, { ...row, remove }))}
                      />
                    </Field>
                    {v.template === 'change' && !!(checks.length || row.experience) && (
                      <Field label={zh ? '引入一条开发集经验' : 'Add development experience'} group>
                        <Select
                          ariaLabel={zh ? '开发集经验' : 'Development experience'}
                          value={experience?.key ?? ''}
                          options={[
                            { value: '', label: zh ? '不引入' : 'None' },
                            ...checks.map((c) => ({
                              value: c.key,
                              label: c.title + ' · v' + c.checkRef!.revision,
                            })),
                          ]}
                          onChange={(id) =>
                            change(
                              updateVariant(v, {
                                ...row,
                                experience: checks.find((c) => c.key === id)?.checkRef,
                              }),
                            )
                          }
                        />
                      </Field>
                    )}
                  </>
                )}
                {!!differences.length && (
                  <span>
                    {zh ? '相对 A 的变化' : 'Changes from A'} ·{' '}
                    {differences.map((d) => label(zh, d)).join(' / ')}
                  </span>
                )}
              </div>
            </Card>
          )
        })}
      </div>
      <Card title={zh ? '允许变化的内容' : 'Declared variables'}>
        <div className="review-experiment__stack">
          <div className="review-experiment__actions" id={anchor('declared')}>
            {EvaluationDimensionSchema.options.map((key) => (
              <Switch
                key={key}
                label={label(zh, key)}
                checked={v.declared.includes(key)}
                onChange={(on) =>
                  change({
                    ...v,
                    declared: on ? [...v.declared, key] : v.declared.filter((k) => k !== key),
                  })
                }
              />
            ))}
          </div>
          <Field
            labelId={anchor('requiredSteps')}
            label={zh ? '必须保留的步骤或断言' : 'Required step IDs or exact assertions'}
            group
            hint={
              zh
                ? '输入节点编号或必须保留的原文后按 Enter。'
                : 'Press Enter after each node ID or required phrase.'
            }
          >
            <ChipsInput
              ariaLabel={zh ? '强制条件' : 'Required conditions'}
              value={v.policy.requiredSteps}
              onChange={(requiredSteps) => change({ ...v, policy: { ...v.policy, requiredSteps } })}
            />
          </Field>
        </div>
      </Card>
    </>
  )
}
function PlanBudget({
  anchor,
  zh,
  value: v,
  change,
  reviewer,
  setReviewer,
  user,
}: Editor & { reviewer: UserPublic[]; setReviewer: (r: UserPublic[]) => void; user: string }) {
  const policy = v.policy
  const canSearch = usePermission('users:search')
  const patch = (fields: Partial<EvaluationPolicy>) =>
    change({ ...v, policy: { ...policy, ...fields } })
  const cells = v.variants.length * v.cases.length * policy.repeats
  const attempts = cells * (1 + policy.retries)
  const all = {
    totalDurationMs: attempts * policy.budget.maxDurationMs,
    totalTokens: attempts * policy.budget.maxTotalTokens,
  }
  const rules = EvaluationSpecSchema.shape.policy.shape
  const canCover =
    rules.totalDurationMs.safeParse(all.totalDurationMs).success &&
    rules.totalTokens.safeParse(all.totalTokens).success &&
    rules.budget.safeParse(policy.budget).success &&
    rules.repeats.safeParse(policy.repeats).success &&
    rules.retries.safeParse(policy.retries).success
  return (
    <>
      <Card title={zh ? '运行与费用' : 'Runs and budget'}>
        <div className="review-experiment__stack">
          <strong>
            {v.cases.length} × {v.variants.length} × {policy.repeats} = {cells}{' '}
            {zh ? '次首轮，含重试最多 ' : 'first attempts, up to '}
            {attempts} {zh ? '次' : 'runs'}
          </strong>
          <div className="review-experiment__fields">
            <Field labelId={anchor('repeats')} label={zh ? '每题重复次数' : 'Repeats per case'}>
              <NumberInput
                min={1}
                max={10}
                value={policy.repeats}
                onChange={(n) => patch({ repeats: n ?? 0 })}
              />
            </Field>
            <Field
              labelId={anchor('retries')}
              label={zh ? '每格额外重试上限' : 'Extra retries per cell'}
            >
              <NumberInput
                min={0}
                max={3}
                value={policy.retries}
                onChange={(n) => patch({ retries: n ?? 0 })}
              />
            </Field>
            <Field
              labelId={anchor('stopAfterFailures')}
              label={zh ? '失败多少次后停止' : 'Stop after failures'}
              hint={zh ? '0 表示不提前停止。' : '0 disables early stopping.'}
            >
              <NumberInput
                min={0}
                max={1000}
                value={policy.stopAfterFailures}
                onChange={(n) => patch({ stopAfterFailures: n ?? 0 })}
              />
            </Field>
          </div>
          {policy.retries > 0 && (
            <Field label={zh ? '允许手动重试的终态' : 'Eligible outcomes for manual retries'} group>
              <div className="review-experiment__actions">
                {(['timeout', 'environment-missing', 'failed', 'canceled'] as const).map(
                  (state) => (
                    <Switch
                      key={state}
                      label={label(zh, state)}
                      checked={policy.retryOn.includes(state)}
                      onChange={(on) =>
                        patch({
                          retryOn: on
                            ? [...policy.retryOn, state]
                            : policy.retryOn.filter((s) => s !== state),
                        })
                      }
                    />
                  ),
                )}
              </div>
            </Field>
          )}
          <RunBudget
            anchor={anchor}
            zh={zh}
            budget={policy.budget}
            onChange={(budget) => patch({ budget })}
          />
          <div className="review-experiment__fields">
            <Field
              labelId={anchor('totalDurationMs')}
              label={zh ? '总时长上限（秒）' : 'Total seconds'}
            >
              <NumberInput
                min={1}
                max={
                  rules.totalDurationMs.maxValue
                    ? Math.floor(rules.totalDurationMs.maxValue / 1000)
                    : undefined
                }
                value={policy.totalDurationMs / 1000}
                onChange={(n) => patch({ totalDurationMs: (n ?? 0) * 1000 })}
              />
            </Field>
            <Field
              labelId={anchor('totalTokens')}
              label={zh ? '总 Token 上限' : 'Total token limit'}
            >
              <NumberInput
                min={1}
                max={rules.totalTokens.maxValue ?? undefined}
                value={policy.totalTokens}
                onChange={(n) => patch({ totalTokens: n ?? 0 })}
              />
            </Field>
          </div>
          <div className="review-experiment__actions">
            <button
              className="btn btn--sm"
              type="button"
              disabled={!canCover}
              onClick={() => patch(all)}
            >
              {zh ? '按所有尝试计算预算' : 'Cover all attempts'}
            </button>
            <span className="review-experiment__meta">
              {!canCover
                ? zh
                  ? '无法覆盖所有尝试。请检查重复和重试次数、每次预算，或在上面的范围内手动填写总预算。'
                  : 'Check repeats, retries and per-run limits, or enter a total within the ranges above.'
                : zh
                  ? '按每次上限预留，剩余额度不够时停止派发。'
                  : 'Each attempt reserves its limit. Dispatch stops when the balance is too low.'}
            </span>
          </div>
        </div>
      </Card>
      <Card title={zh ? '质量界限与独立复核' : 'Thresholds and independent review'}>
        <div className="review-experiment__stack">
          <div className="review-experiment__fields">
            {(
              [
                ['minHoldout', zh ? '最少留出族' : 'Minimum holdout families'],
                ['minPairs', zh ? '最少完整配对' : 'Minimum complete pairs'],
                [
                  'maxAdditionalCriticalMisses',
                  zh ? '新增关键漏检上限' : 'Additional critical misses',
                ],
                ['maxAdditionalFalsePositives', zh ? '新增误报上限' : 'Additional false positives'],
              ] as const
            ).map(([k, title]) => (
              <Field labelId={anchor(k)} label={title} key={k}>
                <NumberInput
                  min={k === 'minPairs' ? 1 : 0}
                  value={policy[k]}
                  onChange={(n) => patch({ [k]: n ?? 0 })}
                />
              </Field>
            ))}
          </div>
          <Field
            labelId={anchor('reviewerId')}
            label={zh ? '独立复核人' : 'Independent reviewer'}
            required
            group
            hint={
              zh
                ? '另选一名成员，匿名复核全部有效结果，包括没有发现问题的结果。'
                : 'Choose another member to review every usable result blind, including approvals.'
            }
          >
            {canSearch ? (
              <UserPicker
                single
                activeOnly
                excludeIds={[user]}
                value={reviewer}
                onChange={(next) => {
                  setReviewer(next)
                  change({ ...v, reviewerId: next[0]?.id ?? '' })
                }}
                aria-label={zh ? '独立复核人' : 'Independent reviewer'}
                testidPrefix="evaluation-reviewer"
              />
            ) : (
              <TextInput
                value={v.reviewerId}
                placeholder={zh ? '成员 ID' : 'Member ID'}
                onChange={(reviewerId) => change({ ...v, reviewerId })}
              />
            )}
          </Field>
          {!reviewer.length && v.reviewerId && <ReviewAttribution value={v.reviewerId} />}
        </div>
      </Card>
    </>
  )
}
export function FrozenSummary({
  zh,
  preview,
  jump,
}: {
  zh: boolean
  preview: EvaluationPreview
  jump?: (field: string) => void
}) {
  return (
    <div className="review-experiment__stack">
      {[...preview.blockers, ...preview.warnings].map((b, i) => (
        <NoticeBanner key={i} tone={i < preview.blockers.length ? 'error' : 'warning'}>
          {jump ? (
            <button type="button" className="btn btn--xs" onClick={() => jump(b.field)}>
              {b.field} · {zh ? '定位' : 'Edit'}
            </button>
          ) : (
            b.field
          )}{' '}
          {label(zh, b.code)} {b.detail && ' · ' + label(zh, b.detail)}
        </NoticeBanner>
      ))}
      <Card title={zh ? '冻结清单' : 'Frozen manifest'}>
        <div className="review-experiment__stack">
          <strong>
            {preview.samples.length} {zh ? '题' : preview.samples.length === 1 ? 'case' : 'cases'} ·{' '}
            {preview.holdoutFamilies}{' '}
            {zh
              ? '个留出来源族'
              : preview.holdoutFamilies === 1
                ? 'holdout family'
                : 'holdout families'}{' '}
            · {preview.cells} {zh ? '格' : 'cells'} · {preview.maxAttempts}{' '}
            {zh ? '次尝试上限' : 'maximum attempts'}
          </strong>
          <span>
            {zh ? '按最高单价估算' : 'Estimate at the highest token rate'} ·{' '}
            {money(preview.maxCost)} · {preview.reservationTokens.toLocaleString()} tokens ·{' '}
            {duration(preview.reservationMs)}
          </span>
          <div className="review-experiment__meta">
            {zh
              ? '费用按实际价格版本结算。模型不支持固定随机种子，结果可能变化。'
              : 'Charges follow recorded prices. Seeds cannot be pinned, so output may vary.'}
          </div>
          <div className="review-experiment__split">
            {preview.variants.map((v) => (
              <details key={v.key}>
                <summary>
                  {v.key} · {v.method.name} v{v.method.revision} ·{' '}
                  {v.changes.map((k) => label(zh, k)).join(' / ') || 'A'} · {money(v.maxCost)}
                </summary>
                <FrozenMethod method={v.method} zh={zh} />
                {v.experience && (
                  <p>
                    {zh ? '显式加入检查' : 'Explicit check'} · {v.experience.id} v
                    {v.experience.revision}
                  </p>
                )}
                {v.steps.map((s, i) => (
                  <div className="review-experiment__row" key={s.id}>
                    <strong>
                      {s.id} · {s.model}
                    </strong>
                    <code>
                      {s.agent} · {v.method.agents[i]?.revision} · {v.method.agents[i]?.runtime} v
                      {v.method.agents[i]?.runtimeRevision}
                    </code>
                    <span>
                      {zh ? '价格版本' : 'Price revision'} · {v.prices[i]?.priceId ?? '—'}
                    </span>
                    <pre>{JSON.stringify(v.method.agents[i]?.parameters, null, 2)}</pre>
                    <pre>{s.prompt}</pre>
                  </div>
                ))}
              </details>
            ))}
          </div>
          <div className="review-experiment__meta">
            {zh ? '题集' : 'Dataset'} · {shortDigest(preview.datasetDigest)} ·{' '}
            {zh ? '判据' : 'Oracle'} · {shortDigest(preview.oracleDigest)} ·{' '}
            {zh ? '预览' : 'Preview'} · {shortDigest(preview.digest)}
          </div>
        </div>
      </Card>
      {preview.samples.map((item) => (
        <details key={item.key} className="review-experiment__row">
          <summary>
            {item.key} · {item.title} · {label(zh, item.partition)} · {shortDigest(item.familyKey)}
          </summary>
          <div className="review-experiment__bar">
            <Link to="/tasks/$id" params={{ id: item.target.taskId }} target="_blank">
              {zh ? '原任务' : 'Source task'} · {item.snapshot.name}
            </Link>
            {item.checkRef && (
              <>
                <code>
                  {item.checkRef.id} · {shortDigest(item.checkDigest ?? '')}
                </code>
                <PinnedCheck
                  pinned={{
                    repoId: item.target.repoId,
                    id: item.checkRef.id,
                    revision: item.checkRef.revision,
                    digest: item.checkDigest,
                  }}
                />
              </>
            )}
          </div>
          {item.trialEvidence && item.checkRef && (
            <details>
              <summary>
                {zh ? '所选试用与复核依据' : 'Selected trial and judgment'} ·{' '}
                {item.trialEvidence.id} · #{item.trialEvidence.sequence}
              </summary>
              <strong>{term(zh, item.trialEvidence.classification)}</strong>
              <p>{item.trialEvidence.independentExpectation}</p>
              <p>{item.trialEvidence.observedFailure}</p>
              <p>{item.trialEvidence.explanation}</p>
              <p>{item.trialEvidence.evidenceRefs.join(' · ')}</p>
              <PinnedCheck
                pinned={{
                  repoId: item.target.repoId,
                  id: item.checkRef.id,
                  revision: item.checkRef.revision,
                  trialId: item.trialEvidence.id,
                  digest: item.checkDigest,
                  sequence: item.trialEvidence.sequence,
                  targetDigest: item.trialEvidence.digest,
                }}
              />
            </details>
          )}
          <div className="review-experiment__split">
            <div>
              <strong>{zh ? '执行端可见' : 'Execution only'}</strong>
              <pre>{item.input}</pre>
              <MaterialSummary
                zh={zh}
                target={item.snapshot}
                files={preview.materials?.find((s) => s.key === item.key)?.files}
              />
            </div>
            <div>
              <strong>
                {zh ? '仅供复核' : 'Reviewer only'} · v{item.oracle.version} ·{' '}
                <ReviewAttribution value={item.oracle.owner} />
              </strong>
              <p>{item.oracle.basis}</p>
              <p>{item.oracle.applies}</p>
              {item.oracle.normal
                ? zh
                  ? '预期无问题'
                  : 'No findings expected'
                : item.oracle.issues.map((i) => (
                    <p key={i.id}>
                      {label(zh, i.severity)} · {i.description}
                    </p>
                  ))}
              {item.oracle.requiredChecks.join(', ')}
            </div>
          </div>
        </details>
      ))}
    </div>
  )
}

export function EvaluationWizard({
  zh,
  user,
  initial,
  move,
  setDirty,
  setBusy,
}: EvaluationActions & { initial: EvaluationSpec }) {
  const [value, setValue] = useState(initial),
    [step, setStep] = useState(0),
    [selected, select] = useState(initial.cases[0]!.key)
  const [preview, setPreview] = useState<EvaluationPreview | null>(null),
    [ack, setAck] = useState(false)
  const [reviewer, setReviewer] = useState<UserPublic[]>([])
  const heading = useRef<HTMLDivElement>(null),
    summary = useRef<HTMLDivElement>(null)
  const command = useReviewCommand(),
    execution = useExecutionAvailability('task')
  const steps = [
    { key: 'change', title: zh ? '选改法' : 'Select change' },
    { key: 'samples', title: zh ? '选样本' : 'Choose samples' },
    { key: 'run', title: zh ? '确认运行' : 'Review and run' },
  ]
  const scope = useId()
  const anchor: EvaluationAnchor = (field) => scope + '-' + field
  const gaps = evaluationGaps(value, step, user, zh)
  const missing = gaps.length > 0
  const incomplete = new Set(gaps.flatMap((gap) => (gap.sample ? [gap.sample] : [])))
  const currentGap = gaps.find((g) => g.sample === selected)
  const shown = gaps.slice(0, 5)
  if (currentGap && !shown.includes(currentGap)) shown[4] = currentGap
  function focusField(field: string) {
    // Field labels carry a scoped ID. Selects and switches expose their focusable
    // controls through the same field, including those in a nested check dialog.
    const marker = document.getElementById(anchor(field))
    const group = marker?.closest('.form-field') ?? marker
    const input =
      group?.querySelector<HTMLElement>(
        'input:not(:disabled), textarea:not(:disabled), [role="combobox"]:not(:disabled)',
      ) ?? group?.querySelector<HTMLElement>('button:not(:disabled), summary')
    const target =
      input ?? (field.startsWith('target.') ? document.getElementById(anchor('taskSearch')) : null)
    if (target && heading.current?.contains(target)) {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center', inline: 'nearest' })
    } else {
      heading.current?.focus()
    }
  }
  function follow(gap: EvaluationGap) {
    if (gap.field === 'previous') return jump(1)
    showAndFocus(
      () => gap.sample && select(gap.sample),
      () => focusField(gap.field),
    )
  }
  function change(next: EvaluationSpec) {
    setValue(next)
    setDirty(true)
    setPreview(null)
    setAck(false)
    command.clear()
  }
  function jump(n: number) {
    showAndFocus(
      () => setStep(n),
      () => {
        heading.current?.focus()
        heading.current?.closest('.stepper')?.scrollIntoView({ block: 'start' })
      },
    )
  }
  function locate(field: string) {
    const sample = value.cases.find((c) => c.key === field)
    if (sample) {
      select(sample.key)
      jump(1)
    } else if (field === 'datasetRevision') jump(1)
    else if (['A', 'B', 'C', 'D', 'declared', 'variants'].includes(field)) jump(0)
    else jump(2)
  }
  async function resolve() {
    setBusy(true)
    setAck(false)
    const response = await command.send<EvaluationPreview>(evaluationBase + '/preview', value, true)
    showAndFocus(
      () => {
        setPreview(response)
        setBusy(false)
      },
      () => {
        // Nothing to show after a failure: the focus stays where it is.
        summary.current?.focus()
        summary.current?.scrollIntoView({ block: 'start' })
      },
    )
  }
  async function run() {
    if (!preview || !ack || !execution.available || preview.blockers.length) return
    setBusy(true)
    const created = await command.send<EvaluationDetail>(evaluationBase, {
      spec: value,
      previewDigest: preview.digest,
      budgetConfirmed: true,
    })
    setBusy(false)
    if (created) move({ id: created.id, view: 'detail' })
    else {
      setPreview(null)
      setAck(false)
    }
  }
  const actions = (
    <>
      <button
        className="btn"
        type="button"
        data-testid="evaluation-preview"
        disabled={missing || command.busy}
        onClick={() => void resolve()}
      >
        {preview
          ? zh
            ? '重新预览'
            : 'Refresh preview'
          : zh
            ? '预览差异与预算'
            : 'Preview changes and budget'}
      </button>
      {preview && (
        <button
          type="button"
          className="btn btn--primary"
          data-testid="evaluation-run"
          disabled={!ack || !!preview.blockers.length || command.busy || !execution.available}
          title={execution.unavailableReason}
          onClick={() => void run()}
        >
          {zh
            ? '冻结并运行 ' + preview.cells + ' 次'
            : 'Freeze and run ' + preview.cells + ' cells'}
        </button>
      )}
    </>
  )
  return (
    <Stepper
      steps={steps}
      current={step}
      onNavigate={jump}
      nextEnabled={!missing}
      navigationDisabled={command.busy}
      nextLabel={
        step === 0
          ? zh
            ? '下一步，选样本'
            : 'Choose samples'
          : zh
            ? '下一步，确认预算'
            : 'Review budget'
      }
      finalActions={actions}
      rootTestid="evaluation-wizard"
    >
      <div
        ref={heading}
        role="group"
        aria-label={steps[step]?.title}
        tabIndex={-1}
        className="review-experiment"
        key={step}
      >
        {missing && (
          <NoticeBanner tone="info">
            <div className="review-experiment__actions">
              <span>{zh ? '请核对以下内容' : 'Check these fields'}</span>
              {shown.map((gap) => (
                <button
                  key={gap.sample ?? gap.field}
                  type="button"
                  className="btn btn--sm"
                  onClick={() => follow(gap)}
                >
                  {gap.label}
                </button>
              ))}
              {gaps.length > 5 && (
                <span>{zh ? '另有 ' + (gaps.length - 5) + ' 项' : gaps.length - 5 + ' more'}</span>
              )}
            </div>
          </NoticeBanner>
        )}
        {step === 0 ? (
          <Variants anchor={anchor} zh={zh} value={value} change={change} />
        ) : step === 1 ? (
          <EvaluationCases
            anchor={anchor}
            incomplete={incomplete}
            zh={zh}
            value={value}
            change={change}
            selected={selected}
            select={select}
            user={user}
          />
        ) : (
          <>
            <Card as="fieldset" disabled={command.busy}>
              <PlanBudget
                anchor={anchor}
                zh={zh}
                value={value}
                change={change}
                reviewer={reviewer}
                setReviewer={setReviewer}
                user={user}
              />
            </Card>
            {command.banner(() => void resolve())}
            {!execution.available && (
              <NoticeBanner tone="warning">{execution.unavailableReason}</NoticeBanner>
            )}
            {preview && (
              <div ref={summary} tabIndex={-1} className="review-experiment__stack">
                <FrozenSummary zh={zh} preview={preview} jump={locate} />
                {!preview.blockers.length && (
                  <Switch
                    checked={ack}
                    onChange={setAck}
                    disabled={command.busy}
                    data-testid="evaluation-ack"
                    label={
                      zh
                        ? '已核对执行材料、判据、变更与总预算'
                        : 'I checked the inputs, references, changes and total budget'
                    }
                    hint={
                      zh
                        ? '冻结后只能复制为新方案。所有尝试计费，重试不改变首轮结果。'
                        : 'Copy a frozen plan to edit it. All attempts incur costs. Retries preserve the first result.'
                    }
                  />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Stepper>
  )
}
