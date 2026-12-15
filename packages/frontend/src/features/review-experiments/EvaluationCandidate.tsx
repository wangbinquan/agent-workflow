import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  AgentNameSchema,
  WorkflowNameSchema,
  ReviewMethodRefSchema,
  EvaluationDimensionSchema,
  type ReviewMethod,
  reviewWorkflowTemplate,
  isPinnedReviewModel,
  type Agent,
  type EvaluationCandidate,
  type EvaluationDetail,
  type EvaluationReport,
  type WorkflowDefinition,
  type WorkflowDetail,
} from '@agent-workflow/shared'
import { api, ApiError } from '@/api/client'
import { usePermission } from '@/hooks/useActor'
import { Dialog } from '@/components/Dialog'
import { Card } from '@/components/Card'
import { Select } from '@/components/Select'
import { Field, TextInput, TextArea } from '@/components/Form'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import { ErrorBanner } from '@/components/ErrorBanner'
import {
  shortDigest,
  term,
  useReviewCommand,
  useReviewExit,
  useReviewMethods,
} from './ReviewMaterial'
import { evaluationBase, label } from './evaluationModel'

function Created({ zh, value }: { zh: boolean; value: WorkflowDetail }) {
  return (
    <NoticeBanner tone="success" title={value.name}>
      <Link to="/workflows/$id" params={{ id: value.id }} target="_blank" className="btn btn--sm">
        {zh ? '打开工作流编辑器' : 'Open workflow editor'}
      </Link>
    </NoticeBanner>
  )
}
function useCreate() {
  const client = useQueryClient()
  const [saved, setSaved] = useState<WorkflowDetail>()
  const command = useReviewCommand()
  async function create(name: string, description: string, definition: WorkflowDefinition) {
    const result = await command.send<WorkflowDetail>(
      '/api/workflows',
      { name, definition, description },
      true,
    )
    if (result) {
      client.setQueryData(['workflows', result.id], result)
      void client.invalidateQueries({ queryKey: ['workflows'] })
      void client.invalidateQueries({ queryKey: ['review-runs', 'methods'] })
      setSaved(result)
    }
    return result
  }
  return { saved, command, create }
}
interface TemplateProps {
  zh: boolean
  forField?: string
  onSelect?: (method: ReviewMethod) => void
}
interface TemplateRuntime {
  name: string
  model: string | null
  protocol: string
  enabled: boolean
  extraArgs?: string[] | null
}
export function canUseTemplateRuntime(runtime: TemplateRuntime) {
  return (
    runtime.enabled &&
    runtime.protocol === 'opencode' &&
    isPinnedReviewModel(runtime.model) &&
    !runtime.extraArgs?.length
  )
}

function TemplateDialog({ zh, close, onSelect, forField }: TemplateProps & { close: () => void }) {
  const exit = useReviewExit(zh),
    { saved, command, create } = useCreate()
  const [name, setName] = useState(''),
    [agentId, setAgentId] = useState(''),
    [instructions, setInstructions] = useState('')
  const canAdd = usePermission('agents:create')
  const runtimeRead = usePermission('runtime:read')
  const settingsRead = usePermission('settings:read')
  // Select exactly what was saved, never a namesake or a later revision.
  const methods = useReviewMethods(!!saved && !!onSelect)
  const created =
    saved &&
    methods.data?.items.find((row) => row.id === saved.id && row.revision === saved.version)
  const selectable = created && !methods.isFetching && !methods.error && !created.limitations.length
  const [runtime, setRuntime] = useState(''),
    [agentName, setAgentName] = useState('')
  const client = useQueryClient()
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: ({ signal }) => api.get<Agent[]>('/api/agents', undefined, signal),
  })
  const runtimes = useQuery({
    queryKey: ['runtimes'],
    queryFn: ({ signal }) =>
      api.get<{ runtimes: TemplateRuntime[] }>('/api/runtimes', undefined, signal),
    enabled: runtimeRead,
  })
  const choices = (runtimes.data?.runtimes ?? []).filter(canUseTemplateRuntime)
  const validRuntime = choices.some((r) => r.name === runtime)
  const validName = AgentNameSchema.safeParse(agentName).success
  const usable =
    agents.data?.filter(
      (a) =>
        a.outputs.includes('reviewResult') &&
        a.runtime &&
        (!runtimeRead || !runtimes.data || choices.some((r) => r.name === a.runtime)) &&
        a.permission?.['*'] === 'deny' &&
        Object.values(a.permission).every((v) => v === 'deny') &&
        !a.skills.length &&
        !a.dependsOn.length &&
        !a.plugins.length &&
        !a.mcp.length &&
        !a.branchPorts?.length &&
        a.inputs?.some((i) => i.name === 'reviewSample'),
    ) ?? []
  const selected = usable.find((a) => a.id === agentId)
  const [createdAgent, setCreatedAgent] = useState('')
  const dismiss = () => exit.go(close)
  async function add() {
    const added = await command.send<Agent>(
      '/api/agents',
      {
        name: agentName,
        description: zh ? '隔离检视' : 'Isolated review',
        inputs: [{ name: 'reviewSample', kind: 'string' }],
        outputs: ['reviewResult'],
        runtime,
        permission: { '*': 'deny' },
        bodyMd: '',
      },
      true,
    )
    if (!added) return
    client.setQueryData<Agent[]>(['agents'], (rows) => [
      ...(rows ?? []).filter((r) => r.id !== added.id),
      added,
    ])
    void client.invalidateQueries({ queryKey: ['agents'] })
    setCreatedAgent(added.id)
    setAgentId(added.id)
  }
  return (
    <>
      <Dialog
        open
        title={zh ? '新建检视模板' : 'New review template'}
        size="lg"
        onClose={dismiss}
        dismissDisabled={command.busy}
        footer={
          <>
            <button type="button" className="btn" disabled={command.busy} onClick={dismiss}>
              {zh ? '关闭' : 'Close'}
            </button>
            {onSelect && created && selectable && (
              <button
                className="btn btn--primary"
                type="button"
                onClick={() => {
                  onSelect(created)
                  close()
                }}
              >
                {zh ? '选用此版本' : 'Use this revision'}
              </button>
            )}
            {!saved && (
              <button
                type="button"
                className="btn btn--primary"
                disabled={!selected || !WorkflowNameSchema.safeParse(name).success || command.busy}
                onClick={async () => {
                  if (
                    selected &&
                    (await create(
                      name,
                      zh ? '对照评测与同仓检查' : 'Paired evaluations and repository checks',
                      reviewWorkflowTemplate(selected, instructions),
                    ))
                  )
                    exit.setDirty(false)
                }}
              >
                {zh ? '保存为新工作流' : 'Save new workflow'}
              </button>
            )}
          </>
        }
      >
        <div className="review-experiment" inert={command.busy} aria-busy={command.busy}>
          {saved ? (
            <>
              <Created zh={zh} value={saved} />
              {onSelect &&
                (methods.isFetching ? (
                  <LoadingState size="compact" />
                ) : methods.error ? (
                  <ErrorBanner error={methods.error} onRetry={() => void methods.refetch()} />
                ) : selectable ? (
                  <p>
                    {forField} · {saved.name} · v{saved.version}
                  </p>
                ) : (
                  <ErrorBanner
                    error={null}
                    message={
                      created
                        ? created.limitations.map((reason) => term(zh, reason)).join(' · ')
                        : zh
                          ? '刚保存的版本暂不可用。可打开编辑器核对，或刷新检视工作流。'
                          : 'The saved revision is unavailable. Check it in the editor or refresh the review workflows.'
                    }
                    onRetry={() => void methods.refetch()}
                    retryLabel={zh ? '刷新检视工作流' : 'Refresh review workflows'}
                  />
                ))}
            </>
          ) : (
            <>
              <NoticeBanner tone="info">
                {zh
                  ? '模板接收 reviewSample，输出 reviewResult。检视 Agent 需固定模型、禁用工具，运行前会检查所有节点。'
                  : 'The template accepts reviewSample and returns reviewResult. Use a pinned model and disable tools. Every node is checked before launch.'}
              </NoticeBanner>
              <Field
                label={zh ? '工作流名称' : 'Workflow name'}
                required
                error={
                  name && !WorkflowNameSchema.safeParse(name).success
                    ? zh
                      ? '请使用有效的工作流名称'
                      : 'Use a valid workflow name'
                    : undefined
                }
              >
                <TextInput
                  placeholder="review-delivery"
                  value={name}
                  onChange={(v) => {
                    setName(v)
                    exit.setDirty(true)
                  }}
                />
              </Field>
              {agents.isLoading || (runtimes.isLoading && !canAdd) ? (
                <LoadingState size="compact" />
              ) : agents.error ? (
                <ErrorBanner error={agents.error} onRetry={() => void agents.refetch()} />
              ) : (
                !!usable.length && (
                  <Field label={zh ? '检视 Agent' : 'Review agent'} group>
                    <Select
                      value={agentId}
                      ariaLabel={zh ? '检视 Agent' : 'Review agent'}
                      options={usable.map((a) => ({
                        value: a.id,
                        label: a.name,
                        description: a.runtime,
                      }))}
                      onChange={(v) => {
                        setAgentId(v)
                        exit.setDirty(true)
                      }}
                    />
                  </Field>
                )
              )}
              {createdAgent && (
                <NoticeBanner tone="success">
                  {zh
                    ? '已创建独立 Agent。关闭后仍可在资源页找到。'
                    : 'Agent saved. It remains available even if you close this form.'}
                </NoticeBanner>
              )}
              {!createdAgent && canAdd && runtimeRead ? (
                <Card title={zh ? '创建无工具的检视 Agent' : 'Create a tool-free review agent'}>
                  <div className="review-experiment__stack">
                    {runtimes.isLoading ? (
                      <LoadingState size="compact" />
                    ) : runtimes.error ? (
                      <ErrorBanner error={runtimes.error} onRetry={() => void runtimes.refetch()} />
                    ) : !choices.length ? (
                      <NoticeBanner
                        tone="info"
                        title={zh ? '还没有可用的检视环境' : 'No eligible review runtime'}
                      >
                        {zh
                          ? '需要启用使用固定模型版本的 OpenCode 环境。配置后在这里刷新，已填内容会保留。'
                          : 'Enable an OpenCode runtime with a pinned model, then refresh here. Your inputs will be kept.'}
                        <div className="review-experiment__actions">
                          {settingsRead && (
                            <Link
                              to="/settings"
                              search={{ tab: 'runtime' }}
                              target="_blank"
                              className="btn btn--sm"
                            >
                              {zh ? '打开运行环境设置' : 'Open runtime settings'}
                            </Link>
                          )}
                          <button
                            className="btn btn--sm"
                            type="button"
                            disabled={runtimes.isFetching || agents.isFetching}
                            onClick={() => {
                              // Settings may have changed both the runtime and its agents in another tab.
                              void client.invalidateQueries({ queryKey: ['runtimes'] })
                              void client.invalidateQueries({ queryKey: ['agents'] })
                              void client.invalidateQueries({
                                queryKey: ['review-runs', 'methods'],
                              })
                            }}
                          >
                            {zh ? '刷新运行环境' : 'Refresh runtimes'}
                          </button>
                        </div>
                      </NoticeBanner>
                    ) : (
                      <>
                        <div className="review-experiment__fields">
                          <Field
                            label={zh ? 'Agent 名称' : 'Agent name'}
                            error={
                              agentName && !validName
                                ? zh
                                  ? '以小写字母或数字开头，可用短横线和下划线，最多 128 个字符。'
                                  : 'Start with a lowercase letter or digit. Use lowercase letters, digits, hyphens and underscores, up to 128 characters.'
                                : undefined
                            }
                          >
                            <TextInput
                              value={agentName}
                              placeholder="review-agent"
                              onChange={(v) => {
                                setAgentName(v)
                                exit.setDirty(true)
                              }}
                            />
                          </Field>
                          <Field
                            label={zh ? '固定模型的 OpenCode 环境' : 'Pinned OpenCode runtime'}
                            group
                          >
                            <Select
                              value={runtime}
                              ariaLabel={zh ? '运行环境' : 'Runtime'}
                              options={choices.map((r) => ({
                                value: r.name,
                                label: r.name + ' · ' + r.model,
                              }))}
                              onChange={(v) => {
                                setRuntime(v)
                                exit.setDirty(true)
                              }}
                            />
                          </Field>
                        </div>
                        <div>
                          <button
                            className="btn btn--sm"
                            type="button"
                            disabled={command.busy || !validName || !validRuntime}
                            onClick={() => void add()}
                          >
                            {zh ? '创建并选用这个 Agent' : 'Create and select agent'}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </Card>
              ) : (
                !usable.length &&
                !agents.isLoading &&
                !runtimes.isLoading && (
                  <NoticeBanner tone="warning">
                    {zh
                      ? '没有可选的检视 Agent。请联系资源维护者配置，已填内容可以继续编辑。'
                      : 'No review agent is available. Ask a resource owner to configure one. You can keep editing here.'}
                  </NoticeBanner>
                )
              )}
              <Field label={zh ? '通用检视提示' : 'General review instructions'}>
                <TextArea
                  rows={3}
                  value={instructions}
                  onChange={(v) => {
                    setInstructions(v)
                    exit.setDirty(true)
                  }}
                />
              </Field>
              {command.banner(() => void agents.refetch())}
            </>
          )}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}
export function ReviewTemplate(props: TemplateProps) {
  const [open, setOpen] = useState(false)
  const canCreate = usePermission('workflows:create')
  if (!canCreate) return null
  const title = props.zh ? '新建检视模板' : 'New review template'
  return (
    <>
      <button
        type="button"
        className="btn btn--sm"
        aria-label={props.forField && title + ' · ' + props.forField}
        onClick={() => setOpen(true)}
      >
        {title}
      </button>
      {open && <TemplateDialog {...props} close={() => setOpen(false)} />}
    </>
  )
}
export function EvaluationCandidateAction({
  zh,
  row,
  report,
}: {
  zh: boolean
  row: EvaluationDetail
  report: EvaluationReport
}) {
  const [candidate, show] = useState<EvaluationCandidate>()
  const trigger = useRef<HTMLButtonElement>(null)
  const canCreate = usePermission('workflows:create')
  const command = useReviewCommand()
  const v = row.preview.variants.find((item) => item.key === report.pair[1])!
  const source = row.spec.variants[0]!.method
  const left = row.preview.variants.find((item) => item.key === report.pair[0])!
  const pairedChanges = EvaluationDimensionSchema.options.filter(
    (key) => left.method.dimensions[key] !== v.method.dimensions[key],
  )
  const stale = command.error instanceof ApiError && command.error.status === 409
  const current =
    command.error instanceof ApiError && command.error.code === 'review-method-changed'
      ? ReviewMethodRefSchema.strip().safeParse(
          (command.error.details as { current?: unknown } | undefined)?.current,
        ).data
      : undefined
  const frozen = current && row.spec.variants.find((item) => item.method.id === current.id)
  const problem = command.error !== null && (
    <>
      {command.banner()}
      {frozen && current && (
        <div className="review-experiment__meta">
          {frozen.key} · {zh ? '冻结版本' : 'Frozen'} v{frozen.method.revision} ·{' '}
          {shortDigest(frozen.method.digest)}
          {' → '}
          {zh ? '当前版本' : 'Current'} v{current.revision} · {shortDigest(current.digest)}
        </div>
      )}
      {stale && (
        <Link to="/workflows/$id" params={{ id: current?.id ?? source.id }} target="_blank">
          {zh
            ? '打开当前工作流核对。返回报告后复制方案，重新选择版本并预览。'
            : 'Open the current workflow. Then copy the plan, select the updated revision and preview again.'}
        </Link>
      )}
    </>
  )
  const body = {
    expectedVersion: row.version,
    report: report.report.revision,
    variant: v.key,
    baselineDigest: source.digest,
  }
  const path = evaluationBase + '/' + row.id + '/candidate'
  async function compare() {
    const result = await command.send<EvaluationCandidate>(path, body)
    if (result) show(result)
  }
  if (!v.changes.length || !canCreate) return null
  return (
    <>
      <Card
        title={(zh ? '候选差异' : 'Candidate changes') + ' · ' + v.key}
        actions={
          <button
            className="btn btn--sm"
            ref={trigger}
            disabled={command.busy}
            type="button"
            onClick={() => void compare()}
          >
            {zh ? '另存候选' : 'Save as candidate'}
          </button>
        }
      >
        <div className="review-experiment__stack">
          <span>
            {left.key} → {v.key} · {pairedChanges.map((d) => label(zh, d)).join(' · ')}
          </span>
          {left.key !== 'A' && (
            <span className="review-experiment__meta">
              {zh ? '相对发布基线' : 'Compared with the published baseline'} A → {v.key} ·{' '}
              {v.changes.map((d) => label(zh, d)).join(' · ')}
            </span>
          )}
          <div className="review-experiment__meta">
            {zh
              ? '先核对当前资源版本，另存时不会修改原工作流。'
              : 'Current revisions will be checked. Saving a copy leaves the original workflow unchanged.'}
          </div>
          {!candidate && problem}
        </div>
      </Card>
      {candidate && (
        <SaveCandidate
          key={candidate.variant}
          zh={zh}
          value={candidate}
          method={v.method}
          close={() => show(undefined)}
          check={async () => !!(await command.send<EvaluationCandidate>(path, body))}
          stale={stale}
          error={problem}
          decision={label(zh, report.decision)}
        />
      )}
    </>
  )
}
function SaveCandidate({
  zh,
  value,
  method,
  close,
  check,
  stale,
  error,
  decision,
}: {
  zh: boolean
  value: EvaluationCandidate
  method: ReviewMethod
  close: () => void
  check: () => Promise<boolean>
  stale: boolean
  error: React.ReactNode
  decision: string
}) {
  const { saved, command, create } = useCreate(),
    exit = useReviewExit(zh)
  const [name, setName] = useState(''),
    [draft, setDraft] = useState(value.definition),
    [checking, setChecking] = useState(false)
  const busy = checking || command.busy
  const reference = 'evaluation/' + value.id + '/report/' + value.report + ' · ' + value.variant
  const dismiss = () => exit.go(close)
  async function save() {
    if (busy || stale) return
    setChecking(true)
    try {
      if (value.variant === 'A') return
      const evaluationSource: WorkflowDefinition['evaluationSource'] = {
        id: value.id,
        report: value.report,
        variant: value.variant,
      }
      if ((await check()) && (await create(name, reference, { ...draft, evaluationSource })))
        exit.setDirty(false)
    } finally {
      setChecking(false)
    }
  }
  return (
    <>
      <Dialog
        open
        size="lg"
        dismissDisabled={busy}
        title={zh ? '另存为独立候选' : 'Save a separate candidate'}
        onClose={dismiss}
        footer={
          <>
            <button className="btn" type="button" disabled={busy} onClick={dismiss}>
              {zh ? '关闭' : 'Close'}
            </button>
            {!saved && (
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || stale || !WorkflowNameSchema.safeParse(name).success}
                onClick={() => void save()}
              >
                {zh ? '确认另存为新工作流' : 'Confirm new workflow'}
              </button>
            )}
          </>
        }
      >
        <div className="review-experiment" inert={busy} aria-busy={busy}>
          {saved ? (
            <Created zh={zh} value={saved} />
          ) : (
            <>
              <NoticeBanner tone="info" title={decision}>
                {reference} ·{' '}
                {zh
                  ? '确认后将创建独立副本。可在工作流编辑器中继续调整和发布。'
                  : 'Confirm to create a separate copy. Edit and publish it from the workflow editor.'}
              </NoticeBanner>
              <Field label={zh ? '新工作流名称' : 'New workflow name'} required>
                <TextInput
                  value={name}
                  onChange={(n) => {
                    setName(n)
                    exit.setDirty(true)
                  }}
                  placeholder="review-candidate"
                />
              </Field>
              {value.differences.includes('model') && (
                <div className="review-experiment__actions">
                  {zh
                    ? '模型设置来自候选 Agent 的运行环境'
                    : 'Model settings come from the candidate agents’ runtimes'}
                  {method.agents.map(({ id, name, model }, i) => (
                    <Link key={i} to="/agents/$id" params={{ id }} target="_blank">
                      {name} · {model}
                    </Link>
                  ))}
                </div>
              )}
              {draft.nodes.map(
                (n) =>
                  n.kind === 'agent-single' && (
                    <Field key={n.id} label={n.id + ' · ' + (zh ? '提示词' : 'Prompt')}>
                      <TextArea
                        value={String(n.promptTemplate ?? '')}
                        rows={6}
                        onChange={(promptTemplate) => {
                          exit.setDirty(true)
                          setDraft({
                            ...draft,
                            nodes: draft.nodes.map((a) =>
                              a.id === n.id ? { ...a, promptTemplate } : a,
                            ),
                          })
                        }}
                      />
                    </Field>
                  ),
              )}
              {error}
              {command.banner()}
            </>
          )}
        </div>
      </Dialog>
      {exit.guard}
    </>
  )
}
