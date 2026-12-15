import { useRef, useState } from 'react'
import { EvaluationEntry } from './EvaluationEntry'
import { AttributionChip } from '@/components/AttributionChip'
import { useActor } from '@/hooks/useActor'
import { useUserLookup } from '@/hooks/useUserLookup'
import { api } from '@/api/client'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  checkEvidenceNames,
  reviewJudgmentGaps,
  reviewReceiptSettled,
  type ReviewCheckDetail,
  type ReviewTrial,
  type ReviewTrialPreview,
  type ReviewJudgmentInput,
  type ReviewTrialObservation,
  type ReviewCheckContent,
} from '@agent-workflow/shared'
import { Dialog } from '@/components/Dialog'
import { Card } from '@/components/Card'
import { EmptyState } from '@/components/EmptyState'
import { LoadingState } from '@/components/LoadingState'
import { ErrorBanner } from '@/components/ErrorBanner'
import { NoticeBanner } from '@/components/NoticeBanner'
import { StatusChip } from '@/components/StatusChip'
import { ConfirmButton } from '@/components/ConfirmButton'
import { Field, TextArea, Checkbox, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { FileDropzone } from '@/components/FileDropzone'
import { ChipsInput } from '@/components/ChipsInput'
import { useExecutionAvailability } from '@/hooks/useExecutionAvailability'
import {
  MaterialFiles,
  shortDigest,
  MaterialSummary,
  FrozenMethod,
  RunBudget,
  defaultBudget,
  lines,
  readTime,
  term,
  useReviewTargets,
  hasPendingTrial,
  useReviewExit,
} from './ReviewMaterial'
import type { CheckView } from './ReviewCheckWorkspace'

function EvaluateTrial({
  t,
  check,
  zh,
}: {
  t: ReviewTrial
  check: ReviewCheckDetail
  zh: boolean
}) {
  if (
    t.receipt.state !== 'completed' ||
    !t.judgments.at(-1)?.confirmed ||
    currentJudgment(t) === 'unverified'
  )
    return null
  if (
    !t.target.files.length ||
    !t.target.candidate ||
    !t.target.baseline ||
    t.target.limitations.length
  )
    return (
      <span>
        {zh
          ? '试用缺少可回放的候选文件，请选择文件重新试用。'
          : 'No replayable candidate files. Run another trial with files.'}
      </span>
    )
  if (t.stale || !check.sourceAvailable)
    return (
      <span>
        {zh ? '材料已变化或不可读，无法重放' : 'Materials changed or unavailable for replay'}
      </span>
    )
  return (
    <EvaluationEntry
      title={zh ? '选入评测' : 'Add to evaluation'}
      checkRef={{
        id: check.id,
        revision: t.revision,
        trial: { id: t.id, digest: t.target.digest, sequence: t.judgments.length },
      }}
    />
  )
}
function currentJudgment(t: ReviewTrial) {
  const saved = t.judgments.at(-1)?.effective ?? 'unjudged'
  return saved === 'new-finding' && (t.currentRelation ?? t.relation) !== 'independent'
    ? 'unverified'
    : saved
}
export function CheckTrialPanel({
  view,
  trialId,
  go,
}: {
  view: CheckView
  trialId: string
  go: (next: () => void) => void
}) {
  const { zh, check, pick } = view
  const trial = check.trials.find((t) => t.id === trialId)
  const active = check.revisions.find((r) => r.revision === check.activeRevision)
  return (
    <div className="review-experiment__stack">
      <div className="review-experiment__actions">
        {check.trials.length > 0 && (
          <Select
            ariaLabel={zh ? '选择试用' : 'Choose trial'}
            disabled={view.busy}
            value={trialId}
            placeholder={zh ? '历次试用' : 'Previous trials'}
            options={[...check.trials].reverse().map((t) => ({
              value: t.id,
              label: 'v' + t.revision + ' · ' + t.target.name + ' · ' + term(zh, t.receipt.state),
              description: readTime(t.requestedAt) + ' · ' + term(zh, currentJudgment(t)),
            }))}
            onChange={(v) => go(() => pick(check.id, 'trial', v))}
          />
        )}
        {trialId && active && trial?.receipt.state !== 'unverified' && (
          <button
            type="button"
            className="btn btn--sm"
            disabled={view.busy}
            onClick={() => go(() => pick(check.id, 'trial'))}
          >
            {zh ? '预览新试用' : 'Preview another trial'}
          </button>
        )}
      </div>
      {trial ? (
        <TrialResult view={view} trial={trial} />
      ) : trialId ? (
        <EmptyState title={zh ? '未找到此试用' : 'Trial unavailable'} />
      ) : active ? (
        <NewTrial view={view} go={go} content={active.content} revision={active.revision} />
      ) : (
        <EmptyState
          title={zh ? '当前没有生效版' : 'No active revision'}
          description={
            zh
              ? '从历史选择试用，或返回版本页确认草稿。'
              : 'Select a historical trial or confirm a draft in Versions.'
          }
        />
      )}
    </div>
  )
}
function NewTrial({
  view,
  content,
  revision,
  go,
}: {
  go: (next: () => void) => void
  view: CheckView
  content: ReviewCheckContent
  revision: number
}) {
  const { check, zh, path, pick, setDirty } = view
  const client = useQueryClient()
  const actorId = useActor().data?.user.id
  const [target, setTarget] = useState(
    check.sources.some((s) => s.sourceCaseId && s.taskId === view.taskId) ? '' : view.taskId,
  )
  const [search, setSearch] = useState('')
  const choices = useReviewTargets({ repoId: check.repoId, q: search })
  const [paths, setPaths] = useState('')
  const [budget, setBudget] = useState(defaultBudget)
  const [preview, setPreview] = useState<ReviewTrialPreview | null>(null)
  const [ack, setAck] = useState(false)
  const [same, setSame] = useState(false)
  const execution = useExecutionAvailability('task')
  const command = view.command
  const [bound, setBound] = useState('')
  const invalidate = () => {
    setSame(false)
    setAck(false)
    setPreview(null)
    setDirty(true)
  }
  const request = {
    revision,
    target: { taskId: target, repoId: check.repoId, paths: lines(paths) },
    budget,
  }
  const manual = content.method.kind === 'manual' ? content.method : null
  const snapshot = JSON.stringify([check.version, request])
  const stale = preview && (preview.revision !== revision || bound !== snapshot)
  const start = async () => {
    if (!preview || !ack || stale || command.busy) return
    // The preview changes after a declaration is accepted, even when its
    // response was lost. Recover the same nonce AND the original command.
    const key = (declared: boolean) =>
      actorId
        ? JSON.stringify([
            'review-trial',
            actorId,
            check.id,
            check.version,
            revision,
            preview.target.digest,
            preview.methodDigest,
            preview.budget,
            declared,
          ])
        : undefined
    const declared =
      (same && preview.relation === 'independent') ||
      (preview.reasons.includes('declared-related') && hasPendingTrial(key(true)))
    const result = await command.send<{ trialId: string; check: ReviewCheckDetail }>(
      path + '/trials',
      {
        ...request,
        budget: preview.budget,
        expectedVersion: check.version,
        targetDigest: preview.target.digest,
        methodDigest: preview.methodDigest,
        expectedRelation: declared ? 'independent' : preview.relation,
        ...(declared ? { declareRelated: true } : {}),
      },
      false,
      key(declared),
    )
    if (result) {
      client.setQueryData(['review-check', check.id], result.check)
      pick(check.id, 'trial', result.trialId)
    } else setAck(false)
  }
  const options = (choices.data?.items ?? []).map((t) => ({
    value: t.id,
    label: t.name,
    description: t.id,
  }))
  if (target && !options.some((o) => o.value === target))
    options.push({ value: target, label: target, description: '' })
  return (
    <div className="review-experiment__split">
      <Card title={(zh ? '为什么适用' : 'Why it applies') + ' · v' + revision}>
        <div className="review-experiment__stack">
          <strong>{content.constraint}</strong>
          <div className="review-experiment__quote">{content.applies}</div>
          <span>
            {zh ? '例外' : 'Exceptions'} · {content.exceptions}
          </span>
          <strong>{zh ? '试用输入' : 'Trial input'}</strong>
          <pre>{content.counterexample}</pre>
          <details>
            <summary>
              {zh ? '仅供复核 · 预期与独立依据' : 'Reviewer only · Expected behavior and basis'}
            </summary>
            <p>{content.expected}</p>
            <p>{content.expectationSource}</p>
          </details>
          {manual ? (
            <>
              <strong>{zh ? '人工步骤' : 'Manual steps'}</strong>
              <pre>{manual.steps}</pre>
              <strong>{zh ? '必传证据' : 'Required evidence'}</strong>
              <pre>{manual.requiredEvidence}</pre>
            </>
          ) : (
            content.method.kind === 'workflow' && (
              <code>
                {content.method.workflow.id} · v{content.method.workflow.revision}
              </code>
            )
          )}
        </div>
      </Card>
      <Card title={zh ? '选取试用目标' : 'Choose a trial target'}>
        <div className="review-experiment__stack" inert={command.busy} aria-busy={command.busy}>
          <Field label={zh ? '搜索同仓任务' : 'Search repository tasks'}>
            <TextInput type="search" value={search} onChange={setSearch} />
          </Field>
          {choices.error ? (
            <ErrorBanner error={choices.error} onRetry={() => void choices.refetch()} />
          ) : choices.isLoading ? (
            <LoadingState size="compact" />
          ) : (
            <Field label={zh ? '目标任务' : 'Target task'} group>
              {!options.length && (
                <p>
                  {zh
                    ? '暂无符合条件的同仓任务。原评语已保留。'
                    : 'No matching repository tasks. The comment remains saved.'}{' '}
                  <Link to="/tasks" target="_blank">
                    {zh ? '查看任务' : 'Browse tasks'}
                  </Link>
                </p>
              )}
              <Select
                value={target}
                options={options}
                ariaLabel={zh ? '目标任务' : 'Target task'}
                onChange={(v) => {
                  invalidate()
                  setTarget(v)
                }}
              />
            </Field>
          )}
          <MaterialFiles
            zh={zh}
            paths={paths}
            change={(v) => {
              invalidate()
              setPaths(v)
            }}
          />
          {!manual && (
            <RunBudget
              budget={budget}
              zh={zh}
              onChange={(v) => {
                invalidate()
                setBudget(v)
              }}
            />
          )}
          <button
            type="button"
            className="btn"
            disabled={command.busy || !target || !check.sourceAvailable}
            onClick={async () => {
              setAck(false)
              setSame(false)
              setBound(snapshot)
              setPreview(
                await command.send<ReviewTrialPreview>(path + '/trials/preview', request, true),
              )
            }}
          >
            {zh ? '预览试用' : 'Preview trial'}
          </button>
          {preview && (
            <>
              <strong>{zh ? '实际执行输入' : 'Execution input'}</strong>
              <pre>{preview.input}</pre>
              {preview.executionMethod && <FrozenMethod method={preview.executionMethod} zh={zh} />}
              <MaterialSummary target={preview.target} files={preview.files} zh={zh} />
              {!manual && (
                <span>
                  {zh ? '单次预算上限' : 'Trial limits'} ·{' '}
                  {preview.budget.maxTotalTokens.toLocaleString()} tokens ·{' '}
                  {preview.budget.maxDurationMs / 1000} s
                </span>
              )}
              <strong>
                {term(
                  zh,
                  same && preview.relation === 'independent' ? 'regression' : preview.relation,
                )}
              </strong>
              {(same || preview.relation === 'regression') && (
                <p>
                  {zh
                    ? '本次不计独立新增，影响已有试用 ' + preview.priorTrials + ' 次'
                    : 'Excluded from independent gains · Prior trials affected ' +
                      preview.priorTrials}
                </p>
              )}
              {same && preview.relation === 'independent' ? (
                <details>
                  <summary>{zh ? '系统初判与依据' : 'Initial assessment'}</summary>
                  <span>{term(zh, preview.relation)}</span> ·{' '}
                  {preview.reasons.map((k) => term(zh, k)).join(' · ')}
                </details>
              ) : (
                <div>{preview.reasons.map((k) => term(zh, k)).join(' · ')}</div>
              )}
              {preview.priorTrialId && (
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={command.busy}
                  onClick={() => go(() => pick(check.id, 'trial', preview.priorTrialId))}
                >
                  {zh ? '查看同源声明与更正记录' : 'Review declaration and corrections'}
                </button>
              )}
              {preview.relation === 'independent' && (
                <Checkbox
                  checked={same}
                  onChange={(v) => {
                    setSame(v)
                    setAck(false)
                  }}
                  label={
                    zh
                      ? '我确认这是复制或派生的同源任务，按复验计算'
                      : 'I know this task is related. Count it as a regression.'
                  }
                />
              )}
              {stale && (
                <NoticeBanner tone="warning">
                  {zh
                    ? '检查或试用参数已变化，请重新预览。'
                    : 'The check or trial settings changed. Preview again.'}
                </NoticeBanner>
              )}
              {preview.limitations.length ? (
                <NoticeBanner tone="warning">
                  {preview.limitations.map((k) => term(zh, k)).join(' · ')}
                  <p>
                    {zh
                      ? '可补齐材料重试，或另建人工修订并确认后重新预览。'
                      : 'Supply the materials or confirm a manual revision, then preview again.'}
                  </p>
                </NoticeBanner>
              ) : (
                <>
                  <NoticeBanner tone="info">
                    {manual
                      ? zh
                        ? '仅保存观察和材料，不创建自动任务。'
                        : 'Records a manual observation without starting an automatic task.'
                      : zh
                        ? '仅在副本中读取选定材料，不修改目标、审批或发布。记忆为空。'
                        : 'Reads selected materials in a copy. No changes to tasks, approvals or releases. Empty memory.'}
                  </NoticeBanner>
                  <Checkbox
                    checked={ack}
                    label={zh ? '已核对目标、来源关系和方法' : 'Target, origin and method verified'}
                    onChange={setAck}
                  />
                  {check.canTrial ? (
                    <button
                      type="button"
                      className="btn btn--primary"
                      title={execution.unavailableReason}
                      disabled={command.busy || !ack || !!stale || !execution.available}
                      onClick={() => void start()}
                    >
                      {manual
                        ? zh
                          ? '开始人工观察'
                          : 'Start manual observation'
                        : zh
                          ? '运行试用'
                          : 'Run trial'}
                    </button>
                  ) : (
                    <NoticeBanner tone="info">
                      {zh
                        ? '只读，需要任务执行权限。'
                        : 'Read only. Task execution permission required.'}
                    </NoticeBanner>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  )
}

function RelationHistory({ view, trial }: { view: CheckView; trial: ReviewTrial }) {
  const { check, zh, path, send, busy } = view
  const history = trial.relationHistory ?? []
  const people = useUserLookup(history.map((h) => h.actor))
  const [draft, setDraft] = useState<{ reason: string; version: number; related: boolean } | null>(
    null,
  )
  const exit = useReviewExit(zh)
  const allowed = check.canManage && trial.automaticRelation === 'independent'
  const related = history.at(-1)?.related ?? false
  if (!history.length && !allowed && !draft) return null
  const title = (flag: boolean) =>
    flag ? (zh ? '声明同源' : 'Declare related') : zh ? '更正同源声明' : 'Correct declaration'
  const close = () => {
    setDraft(null)
    exit.setDirty(false)
  }
  const changed =
    draft && (draft.version !== check.version || draft.related === related || !allowed)
  return (
    <>
      <div className="review-experiment__bar">
        {history.length > 0 && (
          <details>
            <summary>
              {zh ? '同源声明与更正记录' : 'Declaration history'} · {history.length}
            </summary>
            {history.map((h, index) => (
              <p key={index}>
                {h.related
                  ? zh
                    ? '已声明同源'
                    : 'Declared related'
                  : zh
                    ? '已撤销同源声明'
                    : 'Declaration withdrawn'}{' '}
                · {readTime(h.at)} · <AttributionChip userId={h.actor} user={people.get(h.actor)} />{' '}
                {h.reason}
              </p>
            ))}
          </details>
        )}
        {allowed && (
          <button
            type="button"
            className="btn btn--sm"
            disabled={busy}
            onClick={() => {
              view.command.clear()
              setDraft({ reason: '', version: check.version, related: !related })
            }}
          >
            {title(!related)}
          </button>
        )}
      </div>
      {draft && (
        <Dialog
          open
          title={title(draft.related)}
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
                disabled={busy || !!changed || !draft.reason.trim()}
                onClick={async () => {
                  if (
                    await send(path + '/actions', {
                      action: 'correct-relation',
                      trialId: trial.id,
                      expectedVersion: draft.version,
                      related: draft.related,
                      reason: draft.reason.trim(),
                    })
                  )
                    close()
                }}
              >
                {zh ? '保存声明变更' : 'Save declaration change'}
              </button>
            </>
          }
        >
          <div className="review-experiment__stack" inert={busy} aria-busy={busy}>
            {view.command.banner(view.refresh)}
            <p>
              {trial.target.name} · v{trial.revision} · {trial.target.candidate.slice(0, 12)}
            </p>
            <p>
              {zh
                ? '变更适用于这一版本、题族、候选和输入下的全部试用。历史判断予以保留，待核实的发现仍需重新判断。'
                : 'Applies to all trials for this revision, family, candidate and input. Earlier judgments stay on record. Unverified findings require reassessment.'}
            </p>
            {changed && (
              <NoticeBanner tone="warning">
                {allowed && draft.related !== related ? (
                  <>
                    {zh
                      ? '已读取新版本，请核对当前来源后确认。'
                      : 'Review the latest lineage before continuing.'}
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => {
                        view.command.clear()
                        setDraft({ ...draft, version: check.version })
                      }}
                    >
                      {zh ? '保留理由，按最新版本更正' : 'Keep reason and use current version'}
                    </button>
                  </>
                ) : zh ? (
                  '来源或声明已变化，请关闭后重新核对。'
                ) : (
                  'Lineage or declaration changed. Close and review again.'
                )}
              </NoticeBanner>
            )}
            <Field required label={zh ? '变更理由和依据' : 'Reason and evidence'}>
              <TextArea
                value={draft.reason}
                onChange={(reason) => {
                  setDraft({ ...draft, reason })
                  exit.setDirty(!!reason)
                }}
              />
            </Field>
          </div>
        </Dialog>
      )}
      {exit.guard}
    </>
  )
}

function TrialResult({ view, trial }: { view: CheckView; trial: ReviewTrial }) {
  const { check, zh, busy, send, refresh } = view
  const { receipt, observation, target, judgments } = trial
  const [pendingObservation, setPendingObservation] = useState(false)
  const content = check.revisions.find((r) => r.revision === trial.revision)!.content
  const contributors = useUserLookup([
    trial.requestedBy,
    observation?.actor,
    ...judgments.map((j) => j.actor),
  ])
  const classification = currentJudgment(trial)
  const settled = reviewReceiptSettled(receipt.state)
  const base = '/api/check-trials/' + trial.id
  return (
    <div className="review-experiment__stack">
      <div className="review-experiment__bar">
        <strong>
          v{trial.revision} · {target.name}
        </strong>
        <StatusChip kind={receipt.state === 'completed' ? 'success' : 'neutral'}>
          {observation
            ? zh
              ? '人工观察完成'
              : 'Manual observation complete'
            : term(zh, trial.cancelRequested && !settled ? 'canceling' : receipt.state)}
        </StatusChip>
        <StatusChip kind={['unverified', 'unjudged'].includes(classification) ? 'warn' : 'info'}>
          {term(zh, classification)}
        </StatusChip>
        <span>{term(zh, trial.currentRelation ?? trial.relation)}</span>
        {trial.currentRelation && trial.currentRelation !== trial.relation && (
          <span className="muted">
            {zh ? '发起时' : 'At launch'} · {term(zh, trial.relation)}
            {' · '}
            {trial.currentRelation === 'independent'
              ? zh
                ? '按更正后的关系统计'
                : 'Counted using the corrected relationship'
              : zh
                ? '按最新来源统计，不计独立收益'
                : 'Current sources exclude this trial from independent benefit'}
          </span>
        )}
      </div>
      <div className="review-experiment__meta">
        {readTime(trial.requestedAt)} · {zh ? '发起人' : 'Requested by'}{' '}
        <AttributionChip userId={trial.requestedBy} user={contributors.get(trial.requestedBy)} />
        <details>
          <summary>{zh ? '试用编号' : 'Trial ID'}</summary>
          <code>{trial.id}</code>
        </details>
      </div>
      <RelationHistory view={view} trial={trial} />
      {(trial.stale || trial.revision !== check.activeRevision) && (
        <NoticeBanner tone="warning">
          {trial.stale
            ? zh
              ? '目标已变或已不可读，旧结果只适用于原候选。'
              : 'The target changed or became unavailable. These results belong to the original candidate.'
            : zh
              ? '该版本已停用或被替代，结果仍归属原版本。'
              : 'This version is no longer active. Results keep their original revision.'}
        </NoticeBanner>
      )}
      <div className="review-experiment__split">
        <Card title={zh ? '输入与预期' : 'Input and expectations'}>
          <div className="review-experiment__stack">
            <MaterialSummary target={target} zh={zh} />
            <pre>{content.counterexample}</pre>
            <strong>{content.expected}</strong>
            <p>{content.expectationSource}</p>
            {content.method.kind === 'manual' ? (
              <pre>{content.method.steps}</pre>
            ) : (
              <span>
                {zh ? '每次预算' : 'Run budget'} · {trial.budget.maxDurationMs / 1000}s ·{' '}
                {trial.budget.maxTotalTokens} tokens
              </span>
            )}
          </div>
        </Card>
        <Card title={zh ? '原始结果' : 'Raw observation'}>
          <div className="review-experiment__stack">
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
            {content.method.kind === 'manual' && (
              <ManualForm
                view={view}
                path={base}
                method={content.method}
                closed={receipt.state !== 'awaiting-observation'}
                dirty={pendingObservation}
                setDirty={(dirty) => {
                  setPendingObservation(dirty)
                  view.setDirty(dirty)
                }}
              />
            )}
            {!settled && (
              <div className="review-experiment__actions">
                <button type="button" className="btn btn--sm" onClick={refresh}>
                  {zh ? '重查回执' : 'Recheck receipt'}
                </button>
                {!trial.cancelRequested && receipt.state !== 'unverified' && check.canTrial && (
                  <ConfirmButton
                    size="sm"
                    label={zh ? '取消试用' : 'Cancel trial'}
                    disabled={busy}
                    onConfirm={() => send(base + '/cancel', {})}
                  />
                )}
              </div>
            )}
            {!settled && receipt.state !== 'awaiting-observation' && (
              <span>
                {zh
                  ? '可以关闭，返回同仓检查查看后续结果。'
                  : 'You can close this window and return for results.'}
              </span>
            )}
          </div>
        </Card>
      </div>
      {settled && (
        <>
          {judgments.map((j, i) => (
            <Card key={i} title={'#' + (i + 1) + ' · ' + term(zh, j.effective)}>
              <div className="review-experiment__stack">
                <span>
                  <AttributionChip userId={j.actor} user={contributors.get(j.actor)} /> ·{' '}
                  {readTime(j.at)} · {j.explanation}
                </span>
                {j.missing.length > 0 && (
                  <NoticeBanner tone="warning">
                    {zh ? '待补齐' : 'Still required'} ·{' '}
                    {j.missing.map((k) => missingProof(zh, k)).join(' · ')}
                  </NoticeBanner>
                )}
                {j.replacementReason && (
                  <span>
                    {zh ? '改判理由' : 'Reason for change'} · {j.replacementReason}
                  </span>
                )}
                <details>
                  <summary>{zh ? '判断依据' : 'Basis'}</summary>
                  <pre>
                    {[
                      j.observedFailure,
                      j.independentExpectation,
                      j.originalCheckEvidence,
                      j.originalCandidate,
                      ...j.evidenceRefs,
                    ]
                      .filter(Boolean)
                      .join('\n')}
                  </pre>
                </details>
              </div>
            </Card>
          ))}
          <EvaluateTrial t={trial} check={check} zh={zh} />
          {check.canTrial && !pendingObservation && (
            <JudgmentForm view={view} trial={trial} path={base} />
          )}
        </>
      )}
    </div>
  )
}

function EvidenceInput({
  name,
  zh,
  content,
  onChange,
}: {
  name: string
  zh: boolean
  content: string
  onChange: (v: string) => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const generation = useRef(0)
  return (
    <div className="review-experiment__stack">
      <Field label={name} required>
        <TextArea
          rows={3}
          value={content}
          maxLength={250000}
          onChange={(v) => {
            generation.current++
            setFile(null)
            onChange(v)
          }}
        />
      </Field>
      <FileDropzone
        file={file}
        title={zh ? '附上文本材料' : 'Attach text evidence'}
        chooseLabel={zh ? '选择文件' : 'Choose file'}
        removeLabel={zh ? '移除' : 'Remove'}
        error={error}
        onFileChange={async (next) => {
          const id = ++generation.current
          setFile(next)
          setError('')
          onChange('')
          if (!next) return
          try {
            if (next.size > 250000) throw new Error()
            const value = new TextDecoder('utf-8', { fatal: true }).decode(await next.arrayBuffer())
            if (!value.trim() || value.includes('\0')) throw new Error()
            if (id === generation.current) onChange(value)
          } catch {
            if (id === generation.current)
              setError(
                zh ? '请选择不超过 250 KB 的 UTF-8 文本。' : 'Choose UTF-8 text up to 250 KB.',
              )
          }
        }}
      />
    </div>
  )
}
function ManualForm({
  view,
  method,
  path,
  closed,
  dirty,
  setDirty,
}: {
  closed: boolean
  dirty: boolean
  setDirty: (value: boolean) => void
  view: CheckView
  method: Extract<ReviewCheckContent['method'], { kind: 'manual' }>
  path: string
}) {
  const { zh, busy, send } = view
  const [actual, setActual] = useState('')
  const [result, setResult] = useState<ReviewTrialObservation['result']>('inconclusive')
  const [values, setValues] = useState<Record<string, string>>({})
  const evidence = checkEvidenceNames(method.requiredEvidence).map((name) => ({
    name,
    content: Object.hasOwn(values, name) ? values[name]! : '',
  }))
  const missing = evidence.filter((e) => !e.content.trim()).length
  if (closed)
    return dirty ? (
      <NoticeBanner tone="warning">
        {zh
          ? '观察已由他人提交或试用已结束。请核对已保存的观察，以下是你尚未提交的内容。'
          : 'This observation closed while you were editing. Compare your unsent notes with the saved result.'}
        <pre>
          {[actual, term(zh, result), ...evidence.map((e) => e.name + ' · ' + e.content)].join(
            '\n',
          )}
        </pre>
        <button type="button" className="btn btn--sm" onClick={() => setDirty(false)}>
          {zh ? '已核对，放弃本地观察' : 'Discard local observation'}
        </button>
      </NoticeBanner>
    ) : null
  return (
    <div className="review-experiment__stack" aria-busy={busy} inert={busy}>
      <Field label={zh ? '实测情况' : 'Actual behavior'} required>
        <TextArea
          rows={3}
          value={actual}
          onChange={(v) => {
            setActual(v)
            setDirty(true)
          }}
        />
      </Field>
      <Field label={zh ? '观察结果' : 'Observed result'} group>
        <Select
          ariaLabel={zh ? '观察结果' : 'Observed result'}
          value={result}
          options={(['inconclusive', 'passed', 'failed'] as const).map((v) => ({
            value: v,
            label: term(zh, v),
          }))}
          onChange={(v) => {
            setResult(v)
            setDirty(true)
          }}
        />
      </Field>
      <strong>
        {zh ? '必传材料' : 'Required evidence'} · {evidence.length - missing}/{evidence.length}
      </strong>
      {evidence.map((e) => (
        <EvidenceInput
          key={e.name}
          name={e.name}
          zh={zh}
          content={e.content}
          onChange={(v) => {
            setValues((prev) => ({ ...prev, [e.name]: v }))
            setDirty(true)
          }}
        />
      ))}
      <button
        type="button"
        className="btn btn--primary"
        disabled={busy || !!missing || !actual.trim()}
        onClick={async () => {
          if (await send(path + '/observations', { expectedSequence: 0, actual, result, evidence }))
            setDirty(false)
        }}
      >
        {zh ? '提交人工观察' : 'Submit manual observation'}
      </button>
    </div>
  )
}

const missingLabels: Record<string, [string, string]> = {
  'independent-target': ['独立任务', 'Independent task'],
  'observed-failure': ['失败实测', 'Observed failure'],
  'independent-expectation': ['独立预期', 'Independent expectation'],
  'original-evidence': ['原检查证据与引用', 'Original check evidence and reference'],
  'same-candidate': ['相同候选摘要', 'Same candidate digest'],
  observation: ['可判观察', 'Usable observation'],
  confirmation: ['负责人确认', 'Owner confirmation'],
}
function missingProof(zh: boolean, key: string) {
  return missingLabels[key]?.[zh ? 0 : 1] ?? key
}
function JudgmentForm({
  view,
  trial,
  path,
}: {
  view: CheckView
  trial: ReviewTrial
  path: string
}) {
  const { zh, send, busy, setDirty } = view
  const last = trial.judgments.at(-1)
  const initial = (): Omit<ReviewJudgmentInput, 'requestId'> => ({
    classification: last?.classification ?? 'unverified',
    explanation: '',
    observedFailure: last?.observedFailure ?? '',
    independentExpectation: last?.independentExpectation ?? '',
    originalCheckEvidence: last?.originalCheckEvidence ?? '',
    originalCandidate: last?.originalCandidate ?? '',
    evidenceRefs: last?.evidenceRefs ?? [],
    replacementReason: '',
    confirmed: false,
    expectedSequence: trial.judgments.length,
  })
  const [form, setForm] = useState(initial)
  const changed = trial.judgments.length !== form.expectedSequence
  const patch = (next: Partial<typeof form>) => {
    setForm({ ...form, ...next })
    setDirty(true)
  }
  const classification = form.classification
  const relation = trial.currentRelation ?? trial.relation
  const keys = [
    'new-finding',
    'already-covered',
    'no-issue',
    'false-positive',
    'not-applicable',
    'design-change',
    'unverified',
  ] as const
  const [edit, setEdit] = useState(!last)
  const constraint = view.check.revisions.find((v) => v.revision === trial.revision)?.content
  const gaps = reviewJudgmentGaps(relation, trial, form)
  const projected = gaps.length ? 'unverified' : classification
  const stats = view.check.stats,
    group = stats.groups.find((g) => g.trialIds.includes(trial.id))
  const impact = (key: string, count: number) =>
    group?.relation === 'independent'
      ? count - Number(group.classification === key) + Number(projected === key)
      : count
  const available = useQuery({
    queryKey: ['original-receipts', view.check.id, trial.id],
    enabled: edit && classification === 'new-finding',
    queryFn: ({ signal }) =>
      api.get<ReviewCheckDetail>(view.path, { originalFor: trial.id }, signal),
  })
  const receipts = available.data?.originalReceipts ?? []
  const chosen = form.evidenceRefs.find((s) => s.startsWith('review-trial:'))
  const attached = receipts.find((t) => t.ref === chosen)
  const external = useRef('')
  const failure = trial.observation
    ? trial.observation.result === 'failed'
    : trial.receipt.output?.checks.some((c) => !c.passed)
  return (
    <Card
      title={zh ? '业务判断' : 'Business judgment'}
      actions={
        last && !edit ? (
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => {
              setForm(initial())
              setEdit(true)
            }}
          >
            {zh ? '补证或改判' : 'Add evidence or revise'}
          </button>
        ) : null
      }
    >
      {edit ? (
        <div className="review-experiment__stack" inert={busy}>
          {changed && (
            <NoticeBanner tone="warning">
              {zh
                ? '已有更新的判断，请先核对最新记录。'
                : 'A newer judgment was saved. Check the latest record first.'}
              <p>{last?.explanation}</p>
              <div className="review-experiment__actions">
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    patch({
                      expectedSequence: trial.judgments.length,
                      confirmed: false,
                      replacementReason: '',
                    })
                  }
                >
                  {zh ? '保留输入，基于最新判断修改' : 'Keep input and revise latest'}
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => {
                    setForm(initial())
                    setEdit(false)
                    setDirty(false)
                  }}
                >
                  {zh ? '放弃输入，查看最新判断' : 'Discard input and view latest'}
                </button>
              </div>
            </NoticeBanner>
          )}
          <div className="review-experiment__split">
            <Field label={zh ? '分类' : 'Classification'} group>
              <Select
                ariaLabel={zh ? '分类' : 'Classification'}
                value={classification}
                options={keys.map((k) => ({ value: k, label: term(zh, k) }))}
                onChange={(v) => patch({ classification: v })}
              />
            </Field>
            <Field label={zh ? '判断理由' : 'Explanation'} required>
              <TextArea
                value={form.explanation}
                onChange={(explanation) => patch({ explanation })}
                rows={2}
              />
            </Field>
          </div>
          {classification === 'new-finding' && (
            <>
              <NoticeBanner tone={relation === 'independent' && failure ? 'info' : 'warning'}>
                <strong>{constraint?.constraint}</strong>
                <p>
                  {zh ? '适用条件' : 'Applies to'} · {constraint?.applies} ·{' '}
                  {zh ? '例外' : 'Exceptions'} · {constraint?.exceptions}
                </p>
                <p>
                  {zh ? '独立预期' : 'Independent expectation'} · {constraint?.expected} ·{' '}
                  {constraint?.expectationSource}
                </p>
                <details>
                  <summary>{zh ? '通知场景示例' : 'Delivery example'}</summary>
                  {zh
                    ? '只看到同键还不足以确认漏发。核对实发、应发和同一候选的原检查。'
                    : 'A key collision alone does not show missed delivery. Check expected and actual delivery against the same candidate.'}
                </details>
                {!failure && (
                  <p>
                    {missingProof(zh, 'observed-failure')} ·{' '}
                    {zh ? '此次没有失败观察' : 'No failed check recorded'}
                  </p>
                )}
                {relation !== 'independent' && (
                  <p>
                    {term(zh, relation)} · {zh ? '不计跨任务新增' : 'Excluded from new findings'}
                  </p>
                )}
              </NoticeBanner>
              <div className="review-experiment__split">
                <Field label={zh ? '实际失败表现' : 'Observed failure'}>
                  <TextArea
                    value={form.observedFailure}
                    onChange={(observedFailure) => patch({ observedFailure })}
                    placeholder={constraint?.observed}
                  />
                </Field>
                <Field label={zh ? '独立预期及出处' : 'Independent expectation and basis'}>
                  <TextArea
                    value={form.independentExpectation}
                    onChange={(independentExpectation) => patch({ independentExpectation })}
                  />
                </Field>
                <Field group label={zh ? '核对原检查回执' : 'Original check receipt'}>
                  <Select
                    ariaLabel={zh ? '核对原检查回执' : 'Original check receipt'}
                    value={chosen || 'external'}
                    options={[
                      { value: 'external', label: zh ? '手填外部依据' : 'External evidence' },
                      ...receipts.map((t) => ({
                        value: t.ref,
                        label: t.name + ' · v' + t.revision + ' · ' + readTime(t.at),
                        description:
                          shortDigest(t.candidate) +
                          ' · ' +
                          (t.candidate === trial.target.candidate
                            ? zh
                              ? '候选一致'
                              : 'Same candidate'
                            : zh
                              ? '候选不同'
                              : 'Candidate mismatch'),
                      })),
                    ]}
                    onChange={(value) => {
                      const t = receipts.find((v) => v.ref === value)
                      if (!chosen) external.current = form.originalCandidate
                      const refs = form.evidenceRefs.filter((v) => !v.startsWith('review-trial:'))
                      patch({
                        originalCandidate: t?.candidate ?? external.current,
                        evidenceRefs: t ? [...refs, t.ref] : refs,
                        confirmed: false,
                      })
                    }}
                  />
                  {available.error && (
                    <ErrorBanner error={available.error} onRetry={() => void available.refetch()} />
                  )}
                  {available.isLoading && <LoadingState size="compact" />}
                  {available.data && !receipts.length && (
                    <span>
                      {zh
                        ? '本任务没有更早的其他检查回执，可填写外部依据。'
                        : 'No earlier check receipts on this task. External evidence can be entered.'}
                    </span>
                  )}
                  {attached && (
                    <>
                      <pre>{attached.actual}</pre>
                      <strong>
                        {attached.candidate === trial.target.candidate
                          ? zh
                            ? '候选一致，请核对原检查实际覆盖范围'
                            : 'Same candidate. Verify original coverage.'
                          : zh
                            ? '候选不同，不能计为新增'
                            : 'Candidate mismatch. Excluded from new findings.'}
                      </strong>
                    </>
                  )}
                </Field>
                <Field label={zh ? '原检查未发现的证据' : 'Evidence the original check missed it'}>
                  <TextArea
                    value={form.originalCheckEvidence}
                    onChange={(originalCheckEvidence) => patch({ originalCheckEvidence })}
                  />
                </Field>
                <Field
                  label={zh ? '原检查对应的候选摘要' : 'Candidate digest from the original check'}
                  hint={trial.target.candidate}
                >
                  <TextInput
                    disabled={!!attached}
                    value={form.originalCandidate}
                    onChange={(originalCandidate) => patch({ originalCandidate })}
                  />
                </Field>
              </div>
            </>
          )}
          <Field label={zh ? '证据引用' : 'Evidence references'} group>
            <ChipsInput
              ariaLabel={zh ? '证据引用' : 'Evidence references'}
              value={form.evidenceRefs}
              onChange={(evidenceRefs) =>
                patch({
                  evidenceRefs,
                  confirmed: false,
                  ...(chosen && !evidenceRefs.includes(chosen)
                    ? { originalCandidate: external.current }
                    : {}),
                })
              }
            />
          </Field>
          {last && (
            <Field
              label={zh ? '改判理由' : 'Reason for change'}
              required
              hint={
                (zh
                  ? '将替代当前判断，原判断保留。原分类'
                  : 'Replaces the effective judgment and retains the original') +
                ' · ' +
                term(zh, last.effective)
              }
            >
              <TextInput
                value={form.replacementReason}
                onChange={(replacementReason) => patch({ replacementReason })}
              />
            </Field>
          )}
          <div className="review-experiment__row" aria-live="polite">
            <strong>
              {zh ? '预计分类' : 'Projected classification'} · {term(zh, projected)}
            </strong>
            {!!gaps.length && (
              <span>
                {zh ? '仍需' : 'Missing'} · {gaps.map((k) => missingProof(zh, k)).join(' · ')}
              </span>
            )}
            {classification === 'not-applicable' && (
              <span>
                {zh
                  ? '不计有效独立验证，请说明不适用条件。'
                  : 'Excluded from verified independent trials. Explain the exception.'}{' '}
                {constraint?.exceptions}
              </span>
            )}
            <span>
              {zh ? '独立新增' : 'Independent findings'} {stats.newFindings} →{' '}
              {impact('new-finding', stats.newFindings)} ·{' '}
              {zh ? '独立误报' : 'Independent false positives'} {stats.falsePositives} →{' '}
              {impact('false-positive', stats.falsePositives)}
            </span>
          </div>
          <Checkbox
            checked={form.confirmed}
            label={
              zh
                ? '我已核对观察、独立预期和所列证据'
                : 'I verified the observation, expectation and evidence'
            }
            onChange={(confirmed) => patch({ confirmed })}
          />
          <button
            className="btn btn--primary"
            type="button"
            disabled={
              busy ||
              changed ||
              !form.explanation.trim() ||
              (!!last && !form.replacementReason.trim())
            }
            onClick={async () => {
              if (await send(path + '/judgments', form)) {
                setDirty(false)
                setEdit(false)
              }
            }}
          >
            {last
              ? zh
                ? '保存新判断'
                : 'Save revised judgment'
              : zh
                ? '提交判断'
                : 'Submit judgment'}
          </button>
        </div>
      ) : (
        <span>{term(zh, currentJudgment(trial))}</span>
      )}
    </Card>
  )
}

const metricNames = {
  shown: ['展示', 'Shown'],
  selected: ['选用', 'Selected'],
  attempts: ['尝试', 'Attempts'],
  manual: ['人工', 'Manual'],
  automatic: ['自动', 'Automatic'],
  independent: ['独立目标', 'Independent'],
  verified: ['独立已核实', 'Verified independent'],
  newFindings: ['新增发现', 'New findings'],
  falsePositives: ['误报', 'False positives'],
  originals: ['原题复验', 'Original task'],
  regressions: ['同源复验', 'Related regression'],
  unjudged: ['待判目标', 'Unjudged'],
  unknownOrigins: ['来源不明', 'Origin unknown'],
  unavailable: ['未能执行', 'Unavailable'],
} as const
type Metric = keyof typeof metricNames
export function CheckEffects({ view }: { view: CheckView }) {
  const { check, zh } = view
  const [metric, setMetric] = useState<Metric>('attempts')
  const { stats, trials } = check
  const groups = stats.groups.filter((g) => {
    switch (metric) {
      case 'newFindings':
        return g.relation === 'independent' && g.classification === 'new-finding'
      case 'falsePositives':
        return g.relation === 'independent' && g.classification === 'false-positive'
      case 'originals':
        return g.relation === 'original'
      case 'regressions':
        return g.relation === 'regression'
      case 'unknownOrigins':
        return g.relation === 'unknown'
      case 'independent':
        return g.relation === 'independent'
      case 'verified':
        return (
          g.relation === 'independent' &&
          !['unverified', 'unjudged', 'design-change', 'not-applicable'].includes(g.classification)
        )
      case 'unjudged':
        return ['unverified', 'unjudged'].includes(g.classification)
      default:
        return true
    }
  })
  const visible = (t: ReviewTrial) =>
    metric === 'manual'
      ? !t.receipt.taskId
      : metric === 'automatic'
        ? !!t.receipt.taskId
        : metric === 'unavailable'
          ? ['failed', 'timeout', 'environment-missing', 'unverified', 'canceled'].includes(
              t.receipt.state,
            )
          : true
  return (
    <div className="review-experiment__stack">
      <NoticeBanner tone="info">
        {zh
          ? '展示和选择按事件计。新增发现按检查版本、来源族、输入与冻结候选去重，只计独立目标的当前判断。'
          : 'Views and selections count events. New findings count current judgments on independent targets, grouped by revision, family, input and candidate.'}
      </NoticeBanner>
      <div className="review-experiment__metrics">
        {(Object.keys(metricNames) as Metric[]).map((k) => (
          <button
            type="button"
            key={k}
            className="btn"
            aria-pressed={k === metric}
            onClick={() => setMetric(k)}
          >
            {metricNames[k][zh ? 0 : 1]}
            <strong>{stats[k]}</strong>
          </button>
        ))}
      </div>
      <strong>
        {metricNames[metric][zh ? 0 : 1]} · {stats[metric]}
      </strong>
      {!stats[metric] && (
        <EmptyState size="compact" title={zh ? '当前范围还没有记录' : 'No records in this scope'} />
      )}
      {metric === 'shown' || metric === 'selected'
        ? check.encounters
            .filter((e) => e.type === metric)
            .map((e, i) => (
              <div key={i}>
                v{e.revision} ·{' '}
                <Link to="/tasks/$id" params={{ id: e.targetTaskId }}>
                  {e.targetTaskId}
                </Link>{' '}
                · {readTime(e.at)}
              </div>
            ))
        : groups.map((g) => {
            const members = trials.filter((t) => g.trialIds.includes(t.id) && visible(t))
            const first = members[0]
            if (!first) return null
            return (
              <Card
                key={g.id}
                title={first.target.name + ' · v' + first.revision + ' · ' + term(zh, g.relation)}
              >
                <div className="review-experiment__stack">
                  <span>
                    {zh ? '首次有效' : 'First verified'} · {term(zh, g.first ?? 'unjudged')} →{' '}
                    {zh ? '当前' : 'Current'} · {term(zh, g.classification)}
                  </span>
                  {members.map((t) => (
                    <div className="review-experiment__bar" key={t.id}>
                      <button
                        className="btn"
                        key={t.id}
                        type="button"
                        onClick={() => view.pick(check.id, 'trial', t.id)}
                      >
                        {readTime(t.requestedAt)} ·{' '}
                        {term(zh, t.receipt.taskId ? 'workflow' : 'manual')} ·{' '}
                        {term(zh, t.receipt.state)} · {term(zh, currentJudgment(t))}
                      </button>
                      <EvaluateTrial t={t} zh={zh} check={check} />
                    </div>
                  ))}
                </div>
              </Card>
            )
          })}
    </div>
  )
}
