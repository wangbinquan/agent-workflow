import { useState, useRef } from 'react'
import { Link } from '@tanstack/react-router'
import { AttributionChip } from '@/components/AttributionChip'
import { useUserLookup } from '@/hooks/useUserLookup'
import { useQuery } from '@tanstack/react-query'
import type {
  GraphDecisionSource,
  GraphAcceptanceReview,
  GraphWatchChange,
  GraphDesignDocument,
} from '@agent-workflow/shared'
import { ReviewCheckEntry } from '@/features/review-experiments/ReviewCheckEntry'
import { api } from '@/api/client'
import { Dialog } from '@/components/Dialog'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { TextArea, Field, TextInput, Checkbox } from '@/components/Form'
import { Select } from '@/components/Select'
import { UnsavedChangesGuard } from '@/components/split/UnsavedChangesGuard'
import { graphStateLabel } from './graphDesignModel'

export function GraphDraftGuard({
  dirty,
  zh,
  children,
  close,
}: {
  dirty: boolean
  zh: boolean
  children: (requestClose: () => void) => React.ReactNode
  close: () => void
}) {
  const dirtyRef = useRef<string | null>(null)
  dirtyRef.current = dirty ? 'graph-draft' : null
  const [discard, setDiscard] = useState(false)
  return (
    <>
      {dirty && <UnsavedChangesGuard dirtyRef={dirtyRef} />}
      {children(() => (dirty ? setDiscard(true) : close()))}
      <Dialog
        open={discard}
        onClose={() => setDiscard(false)}
        title={zh ? '放弃未保存的内容？' : 'Discard unsaved changes?'}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setDiscard(false)}>
              {zh ? '继续编辑' : 'Keep editing'}
            </button>
            <button type="button" className="btn btn--danger" onClick={close}>
              {zh ? '放弃修改' : 'Discard changes'}
            </button>
          </>
        }
      >
        {zh ? '已保存的版本和记录会保留。' : 'Saved revisions and receipts will be kept.'}
      </Dialog>
    </>
  )
}

export interface ReviewControls {
  zh: boolean
  busy: boolean
  canEdit: boolean
  canRecord: boolean
  canClarify?: boolean
  error: unknown
  base: string
  document: GraphDesignDocument
  target: GraphAcceptanceReview['target']
  submit: (
    path: string,
    input: Record<string, unknown>,
    onSaved?: (result: unknown) => void,
  ) => Promise<boolean>
  clarify: (id: string, text: string, judgmentId?: string) => void
  onLocate?: (id: string) => void
  openChecked?: (id: string, button: HTMLButtonElement) => void
  showProposal?: (id: string) => void
}
const judgments = ['maintain', 'needs-evidence', 'reconsider'] as const
const display = (value: string, zh: boolean) => graphStateLabel(value, zh)
type EditWatch =
  | { action: 'link'; revision: number; requirementId: string }
  | { action: 'unlink' | 'judge'; revision: number; change: GraphWatchChange }
export function EditDecision({
  suggestion,
  form,
  controls,
  changes,
  close,
}: {
  suggestion?: { premise: string; body: string; condition: string; marker: string }
  form: EditWatch
  controls: ReviewControls
  changes: GraphWatchChange[]
  close: () => void
}) {
  const { zh, busy, error, document, target, submit } = controls
  const [input, setInput] = useState('')
  const [search, setSearch] = useState<{ id: string; revision?: number } | null>(null)
  const [name, setName] = useState('')
  const [term, find] = useState<string>()
  const matches = useQuery({
    queryKey: ['graph-design-names', document.id, term],
    enabled: term !== undefined,
    queryFn: ({ signal }) =>
      api.get<Array<{ id: string; title: string; revision: number }>>(
        controls.base + '/decision-sources',
        { title: term },
        signal,
      ),
  })
  const [anchor, setAnchor] = useState('')
  const [premise, setPremise] = useState(suggestion?.premise ?? '')
  const [alternatives, setAlternatives] = useState(suggestion?.body ?? '')
  const [revisitWhen, setRevisitWhen] = useState(suggestion?.condition ?? '')
  const [dependencyIds, setDependencies] = useState<string[]>(
    form.action === 'link' ? [form.requirementId] : [],
  )
  const [paths, setPaths] = useState<string[]>([])
  const [result, setResult] = useState<(typeof judgments)[number]>('needs-evidence')
  const [reason, setReason] = useState('')
  const source = useQuery<GraphDecisionSource>({
    queryKey: ['graph-decision-source', document.id, search],
    enabled: !!search,
    queryFn: ({ signal }) =>
      api.get(
        controls.base + '/decision-sources',
        { sourceId: search!.id, ...(search!.revision ? { revision: search!.revision } : {}) },
        signal,
      ),
  })
  const data = source.data
  const previous = data?.decisions.find((d) => d.id === anchor)
  const changed =
    form.revision !== target.revision ||
    form.revision !== document.revision ||
    (form.action !== 'link' &&
      !changes.some(
        (c) =>
          c.watch.id === form.change.watch.id &&
          c.dependencyDigest === form.change.dependencyDigest,
      ))
  function load(id: string, revision?: number) {
    setSearch({ id, ...(revision ? { revision } : {}) })
    setAnchor('')
    setPaths([])
    if (!suggestion) setRevisitWhen('')
  }
  async function save() {
    const command = { action: form.action, expectedRevision: form.revision }
    const payload =
      form.action === 'link'
        ? {
            ...command,
            sourceId: data!.id,
            sourceRevision: data!.revision,
            anchor,
            requirementId: form.requirementId,
            premise,
            revisitWhen,
            alternatives: suggestion
              ? alternatives.trimEnd() + '\n' + suggestion.marker
              : alternatives,
            dependencyIds,
            paths,
          }
        : form.action === 'unlink'
          ? { ...command, watchId: form.change.watch.id }
          : {
              ...command,
              watchId: form.change.watch.id,
              dependencyDigest: form.change.dependencyDigest,
              result,
              reason,
            }
    let judgmentId: string | undefined
    if (
      await submit('decision-watches', payload, (receipt) => {
        judgmentId = (receipt as { requestId?: string })?.requestId
      })
    ) {
      close()
      if (form.action === 'judge' && result === 'reconsider' && controls.canClarify !== false)
        controls.clarify(
          form.change.watch.requirementId,
          [form.change.watch.decision.label, form.change.watch.revisitWhen, reason].join('\n'),
          judgmentId,
        )
    }
  }
  const invalid =
    form.action === 'link'
      ? !data ||
        !previous ||
        !premise.trim() ||
        !alternatives.trim() ||
        !revisitWhen.trim() ||
        (!dependencyIds.length && !paths.length)
      : form.action === 'judge' && !reason.trim()
  return (
    <GraphDraftGuard
      dirty={!!(premise || reason || alternatives || revisitWhen)}
      zh={zh}
      close={close}
    >
      {(requestClose) => (
        <Dialog
          open
          size="lg"
          title={
            form.action === 'link'
              ? zh
                ? '关联同仓决定'
                : 'Link a decision from this repository'
              : form.change.watch.decision.label
          }
          onClose={requestClose}
          dismissDisabled={busy}
          footer={
            <>
              <button type="button" className="btn" disabled={busy} onClick={requestClose}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={
                  !(form.action === 'judge' ? controls.canRecord : controls.canEdit) ||
                  busy ||
                  invalid ||
                  changed
                }
                onClick={() => void save()}
              >
                {form.action === 'unlink'
                  ? zh
                    ? '在新版本解除关联'
                    : 'Unlink in a new revision'
                  : form.action === 'link'
                    ? zh
                      ? '保存关联'
                      : 'Save link'
                    : result === 'reconsider' && controls.canClarify !== false
                      ? !controls.canEdit
                        ? zh
                          ? '记录并起草后续工作'
                          : 'Record and draft follow-on work'
                        : zh
                          ? '记录并起草澄清'
                          : 'Record and draft clarification'
                      : zh
                        ? '保存判断'
                        : 'Save assessment'}
              </button>
            </>
          }
        >
          <div className="graph-design graph-design__stack" inert={busy} aria-busy={busy}>
            {error != null && <ErrorBanner error={error} />}
            {suggestion && (
              <NoticeBanner tone="info">
                {suggestion.marker} ·{' '}
                {zh
                  ? '确认后在新设计版本记录关联，原验收判断保留。'
                  : 'Confirm to link in a new design revision. Earlier acceptance judgments remain intact.'}
              </NoticeBanner>
            )}
            {changed && (
              <NoticeBanner tone="warning">
                {zh
                  ? '版本或依赖已变化，请重读后重新判断。'
                  : 'The revision or dependencies changed. Reload before assessing.'}
              </NoticeBanner>
            )}
            {form.action === 'link' ? (
              <>
                <Field label={zh ? '同仓设计名称' : 'Design name in this repository'}>
                  <TextInput
                    value={name}
                    onChange={(v) => {
                      setName(v)
                      find(undefined)
                    }}
                  />
                </Field>
                <button type="button" className="btn" onClick={() => find(name.trim())}>
                  {zh ? '按名称查找' : 'Find by name'}
                </button>
                {matches.isLoading && <LoadingState />}
                {matches.error && (
                  <ErrorBanner error={matches.error} onRetry={() => void matches.refetch()} />
                )}
                {matches.data && !matches.data.length && (
                  <p>{zh ? '没有匹配的同仓设计' : 'No matching designs in this repository'}</p>
                )}
                {matches.data?.map((m) => (
                  <button
                    type="button"
                    className="btn btn--sm"
                    key={m.id}
                    onClick={() => {
                      setInput(m.id)
                      load(m.id, m.revision)
                    }}
                  >
                    {m.title} · v{m.revision} · {m.id.slice(-7)}
                  </button>
                ))}
                <Field label={zh ? '来源设计或 Case 编号' : 'Source design or case ID'}>
                  <TextInput
                    value={input}
                    onChange={(v) => {
                      setInput(v)
                      setSearch(null)
                    }}
                  />
                </Field>
                <div className="graph-design__actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={!input.trim()}
                    onClick={() => load(input.trim())}
                  >
                    {zh ? '查找设计' : 'Find design'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={document.revision < 2}
                    onClick={() => {
                      setInput(document.id)
                      load(document.id, document.revision - 1)
                    }}
                  >
                    {zh ? '使用本设计旧版' : 'Use earlier revision'}
                  </button>
                </div>
                {source.isLoading && <LoadingState />}
                {source.error && (
                  <ErrorBanner error={source.error} onRetry={() => void source.refetch()} />
                )}
                {data && (
                  <>
                    <Field group label={data.title}>
                      <Select
                        ariaLabel={data.title}
                        value={String(data.revision)}
                        options={data.revisions.map((r) => ({ value: String(r), label: 'v' + r }))}
                        onChange={(v) => load(data.id, Number(v))}
                      />
                    </Field>
                    {data.decisions.length ? (
                      <Field group label={zh ? '决定锚点' : 'Decision anchor'}>
                        <Select
                          ariaLabel={zh ? '决定锚点' : 'Decision anchor'}
                          value={anchor}
                          onChange={(key) => {
                            setAnchor(key)
                            if (!suggestion)
                              setRevisitWhen(
                                data.decisions.find((d) => d.id === key)?.decision?.revisitWhen ??
                                  '',
                              )
                          }}
                          options={[
                            { value: '', label: zh ? '选择决定' : 'Choose a decision' },
                            ...data.decisions.map((d) => ({ value: d.id, label: d.label })),
                          ]}
                        />
                      </Field>
                    ) : (
                      <NoticeBanner tone="warning">
                        {zh
                          ? '此版本没有可定位的决定，换一个版本查看。'
                          : 'No decision anchor here. Try another revision.'}
                      </NoticeBanner>
                    )}
                    {previous && (
                      <>
                        <blockquote>
                          {previous.description}
                          <br />
                          {previous.decision?.rationale}
                          <br />
                          {previous.decision?.tradeoff}
                        </blockquote>
                        <Field label={zh ? '原判断成立的前提' : 'Original premise'}>
                          <TextArea rows={2} value={premise} onChange={setPremise} />
                        </Field>
                        <Field label={zh ? '替代方案及代价' : 'Alternatives and tradeoffs'}>
                          <TextArea rows={2} value={alternatives} onChange={setAlternatives} />
                        </Field>
                        <Field label={zh ? '何时需要重议' : 'When to reconsider'}>
                          <TextArea rows={2} value={revisitWhen} onChange={setRevisitWhen} />
                        </Field>
                        <strong>{zh ? '当前依赖的设计元素' : 'Current design dependencies'}</strong>
                        {document.elements.map((e) => (
                          <Checkbox
                            key={e.id}
                            label={e.label}
                            checked={dependencyIds.includes(e.id)}
                            onChange={(yes) =>
                              setDependencies(
                                yes
                                  ? [...dependencyIds, e.id]
                                  : dependencyIds.filter((id) => id !== e.id),
                              )
                            }
                          />
                        ))}
                        <strong>
                          {zh ? '已核对的原代码路径' : 'Checked paths in the original candidate'}
                        </strong>
                        {!data.paths.length && (
                          <span className="muted">
                            {zh
                              ? '没有可核对的路径，可按元素监测。'
                              : 'No checked paths. Use element dependencies.'}
                          </span>
                        )}
                        {data.paths.map((path) => (
                          <Checkbox
                            key={path}
                            label={path}
                            checked={paths.includes(path)}
                            onChange={(yes) =>
                              setPaths(yes ? [...paths, path] : paths.filter((p) => p !== path))
                            }
                          />
                        ))}
                      </>
                    )}
                  </>
                )}
              </>
            ) : form.action === 'unlink' ? (
              <p>
                {zh
                  ? '仅新版本解除关联，历史审核保留。请重新预览受影响的实现依据。'
                  : 'Historical reviews are preserved. Preview the affected basis again.'}{' '}
                v{form.revision} → v{form.revision + 1}
              </p>
            ) : (
              <>
                <p>
                  {form.change.watch.premise} · {form.change.watch.revisitWhen}
                </p>
                {form.change.dependencies?.map((d) => (
                  <p key={d.id}>
                    {d.before ?? '—'} → {d.after ?? display('missing', zh)}
                  </p>
                ))}
                {form.change.paths?.map((p) => (
                  <p key={p.path}>
                    {p.path} · {p.before.slice(0, 10)} →{' '}
                    {p.current?.blobOid.slice(0, 10) ?? display('unverified-path', zh)}
                  </p>
                ))}
                <p>{form.change.reasons.map((r) => display(r.split(':')[0]!, zh)).join(' · ')}</p>
                {!controls.canEdit && (
                  <NoticeBanner tone="info">
                    {zh
                      ? '判断将追加到复核记录中，原设计保持冻结。选择重议后，需另行确认才能启动后续工作。'
                      : 'The assessment is added to the frozen design’s history. Starting follow-on work requires a separate confirmation.'}
                  </NoticeBanner>
                )}
                <Field group label={zh ? '复核判断' : 'Assessment'}>
                  <Select
                    ariaLabel={zh ? '复核判断' : 'Assessment'}
                    value={result}
                    onChange={setResult}
                    options={judgments.map((j) => ({ value: j, label: display(j, zh) }))}
                  />
                </Field>
                <Field label={zh ? '理由和依据' : 'Rationale and evidence'}>
                  <TextArea value={reason} onChange={setReason} />
                </Field>
              </>
            )}
          </div>
        </Dialog>
      )}
    </GraphDraftGuard>
  )
}

export function WatchSource({ value, repository }: { value: string; repository: string }) {
  const match = /\[review-check\/([^/]+)\/(\d+)\/[^/\]]+\]$/.exec(value)
  return match ? (
    <ReviewCheckEntry
      taskId=""
      pinned={{ repoId: repository, id: match[1]!, revision: Number(match[2]), trialId: '' }}
    />
  ) : null
}

export function GraphDecisionReview({
  controls,
  changes,
  requirementId,
}: {
  controls: ReviewControls
  changes: GraphWatchChange[]
  requirementId: string
}) {
  const { zh, busy, canEdit, canRecord, target } = controls
  const [form, setForm] = useState<EditWatch | null>(null)
  const authors = useUserLookup(changes.flatMap((c) => c.judgments.map((j) => j.actor)))
  return (
    <section className="graph-design__stack">
      <div className="graph-design__actions">
        <strong>{zh ? '架构决定' : 'Architecture decisions'}</strong>
        {canEdit && (
          <button
            className="btn btn--sm"
            type="button"
            disabled={busy}
            onClick={() => setForm({ action: 'link', revision: target.revision, requirementId })}
          >
            {zh ? '关联同仓决定' : 'Link repository decision'}
          </button>
        )}
      </div>
      {changes
        .filter((c) => c.watch.requirementId === requirementId)
        .map((change) => {
          const w = change.watch
          return (
            <article key={w.id} className="graph-design__selected graph-design__stack">
              <strong>
                {w.decision.label} · {display(change.state, zh)}
              </strong>
              <span className="muted">
                {w.sourceTitle ?? w.source.id} · v{w.source.revision} · {w.anchor}
              </span>
              <div className="graph-design__diff">
                <section>
                  <details>
                    <summary>
                      {zh ? '查看原决定' : 'View original decision'} · v{w.source.revision}
                    </summary>
                    <strong>{zh ? '原决定和代价' : 'Original decision and costs'}</strong>
                    <p>{w.decision.description}</p>
                    <p>{w.decision.rationale}</p>
                    <p>{w.decision.tradeoff}</p>
                  </details>
                  {w.sourceCaseId && (
                    <Link
                      to="/tasks/employee-cases/$caseId"
                      params={{ caseId: w.sourceCaseId }}
                      search={{
                        tab: 'design',
                        designRevision: w.source.revision,
                        designSelection: [w.anchor],
                      }}
                      target="_blank"
                    >
                      {zh ? '定位原决定' : 'Locate original decision'} · v{w.source.revision}
                    </Link>
                  )}
                  <p>{w.premise}</p>
                  <p>{w.alternatives}</p>
                  <WatchSource value={w.alternatives} repository={controls.document.repositoryId} />
                </section>
                <section>
                  <strong>
                    {zh ? '重议条件与候选变化' : 'Revisit conditions and candidate changes'}
                  </strong>
                  <p>{w.revisitWhen}</p>
                  {change.dependencies?.map((d) => (
                    <div className="graph-design__stack" key={d.id}>
                      <span>
                        {zh ? '关联时' : 'At link'} ·{' '}
                        {d.before ?? (zh ? '旧版未记录原值' : 'Earlier value unavailable')}
                      </span>
                      <span>
                        {zh ? '当前' : 'Current'} · {d.after ?? display('missing', zh)}
                      </span>
                      {d.after && controls.onLocate && (
                        <button
                          className="btn btn--sm"
                          type="button"
                          onClick={() => controls.onLocate?.(d.id)}
                        >
                          {zh ? '定位依赖' : 'Locate dependency'} · {d.after.split(' · ')[0]}
                        </button>
                      )}
                    </div>
                  ))}
                  {change.paths?.map((p) => (
                    <div key={p.path}>
                      <strong>{p.path}</strong>
                      <p>
                        {p.before.slice(0, 10)} →{' '}
                        {p.current?.blobOid.slice(0, 10) ?? display('unverified-path', zh)}
                      </p>
                      {p.current && (
                        <>
                          <p>
                            {p.current.blobOid === p.before
                              ? zh
                                ? '已核对同一内容'
                                : 'Same checked content'
                              : display('check-path', zh)}{' '}
                            ·{' '}
                            {p.current.status === 'coverage-reviewed'
                              ? zh
                                ? '已人工复核覆盖'
                                : 'Coverage reviewed'
                              : zh
                                ? '仅路径命中，待复核影响'
                                : 'Path match only. Review the impact.'}
                          </p>
                          <button
                            type="button"
                            className="btn btn--sm"
                            onClick={(e) => controls.openChecked?.(p.current!.id, e.currentTarget)}
                          >
                            {zh ? '查看相关代码' : 'Inspect related code'} · {p.path}
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                  {!change.dependencies &&
                    change.reasons.map((r) => <p key={r}>{display(r, zh)}</p>)}
                </section>
              </div>
              {change.needsFollowUp && (
                <NoticeBanner tone="warning">
                  {!canRecord
                    ? zh
                      ? '架构问题待负责人复核。'
                      : 'Pending assessment by the owner.'
                    : zh
                      ? '上次提出的架构问题仍未解决，请按当前依据复核。'
                      : 'An earlier architecture question is still open. Review it against the current evidence.'}
                </NoticeBanner>
              )}
              {change.judgments.map((j) => (
                <p key={j.requestId}>
                  {display(j.result, zh)} · {j.reason} ·{' '}
                  <AttributionChip userId={j.actor} user={authors.get(j.actor)} /> ·{' '}
                  {new Date(j.at).toLocaleString()}{' '}
                  {j.dependencyDigest !== change.dependencyDigest &&
                    (zh ? '旧依据' : 'Prior dependencies')}
                  {j.proposalIds?.map((id) => (
                    <button
                      type="button"
                      key={id}
                      className="btn btn--sm"
                      onClick={() => controls.showProposal?.(id)}
                    >
                      {zh ? '打开重议提案' : 'Open change proposal'} · {id.slice(-7)}
                    </button>
                  ))}
                  {j.followOnCaseIds?.map((caseId) => (
                    <Link
                      key={caseId}
                      to="/tasks/employee-cases/$caseId"
                      params={{ caseId }}
                      search={{ tab: 'design' }}
                    >
                      {zh ? '打开后续工作' : 'Open follow-on case'} · {caseId.slice(-7)}
                    </Link>
                  ))}
                  {canRecord &&
                    (canEdit ||
                      (j === change.judgments[0] &&
                        j.dependencyDigest === change.dependencyDigest)) &&
                    j.result === 'reconsider' &&
                    !j.proposalIds?.length &&
                    !j.followOnCaseIds?.length && (
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={busy || controls.canClarify === false}
                        onClick={() =>
                          controls.clarify(
                            change.watch.requirementId,
                            [change.watch.decision.label, change.watch.revisitWhen, j.reason].join(
                              '\n',
                            ),
                            j.requestId,
                          )
                        }
                      >
                        {canEdit
                          ? zh
                            ? '查看重议草稿'
                            : 'Open reconsideration draft'
                          : zh
                            ? '起草后续工作'
                            : 'Draft follow-on work'}
                      </button>
                    )}
                </p>
              ))}
              {(canEdit || canRecord) && (
                <div className="graph-design__actions">
                  {canRecord && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() =>
                        setForm({ action: 'judge', revision: target.revision, change })
                      }
                    >
                      {zh ? '记录判断' : 'Assess'}
                    </button>
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() =>
                        setForm({ action: 'unlink', revision: target.revision, change })
                      }
                    >
                      {zh ? '解除关联' : 'Unlink'}
                    </button>
                  )}
                </div>
              )}
            </article>
          )
        })}
      {form && (
        <EditDecision
          controls={controls}
          changes={changes}
          form={form}
          close={() => setForm(null)}
        />
      )}
    </section>
  )
}
