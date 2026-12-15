import { GraphDraftGuard } from './GraphDecisionReview'
import { useState } from 'react'
import {
  graphTimingHint,
  graphMrNeedsPipeline,
  graphTimingConflict,
  type GraphObligationV2,
  type GraphDesignDocument,
  type GraphMrFact,
} from '@agent-workflow/shared'
import { Checkbox, Field, TextArea } from '@/components/Form'
import { Select } from '@/components/Select'
import { NoticeBanner } from '@/components/NoticeBanner'
import { Dialog } from '@/components/Dialog'
import {
  createMrCheck,
  factNames,
  observationScope,
  sourceName,
  splitGraphCheck,
  type CandidateCheck,
  type MrCheck,
} from './graphCheckModel'

type Props = {
  zh: boolean
  draft: GraphDesignDocument
  update(change: (doc: GraphDesignDocument) => void): void
}
const facts = Object.keys(factNames) as GraphMrFact[]

function FactFields({
  item,
  zh,
  onChange,
}: {
  item: MrCheck
  zh: boolean
  onChange(item: MrCheck): void
}) {
  const v = item.verification
  const change = (patch: Partial<typeof v>) =>
    onChange({ ...item, verification: { ...v, ...patch } })
  return (
    <>
      <div className="graph-design__diff">
        <Field group label={zh ? '观察事实' : 'Observation'}>
          <Select
            ariaLabel={zh ? '观察事实' : 'Observation'}
            value={v.fact}
            options={facts.map((fact) => ({ value: fact, label: factNames[fact][zh ? 0 : 1] }))}
            onChange={(fact) => change({ fact, scope: observationScope(fact) })}
          />
        </Field>
        <Field group label={zh ? '取证方式' : 'Evidence source'}>
          <Select
            ariaLabel={zh ? '取证方式' : 'Evidence source'}
            value={v.method}
            options={[
              { value: 'care', label: zh ? '自动读取看护记录' : 'Care history' },
              { value: 'manual', label: zh ? '人工提交材料' : 'Manual evidence' },
            ]}
            onChange={(method) => change({ method })}
          />
        </Field>
      </div>
      <span className="muted">
        {v.scope === 'head'
          ? zh
            ? '仅对当前提交和目标基线有效'
            : 'Bound to current head and target'
          : v.scope === 'delivery'
            ? zh
              ? '覆盖整个交付历史'
              : 'Covers delivery history'
            : zh
              ? '保留事件发生时的提交'
              : 'Bound to the original event'}
      </span>
      {v.method === 'manual' && (
        <>
          <Field label={zh ? '观察步骤' : 'Steps to observe'}>
            <TextArea
              rows={2}
              value={v.instructions}
              onChange={(instructions) => change({ instructions })}
            />
          </Field>
          <Field label={zh ? '需提供的证据' : 'Evidence required'}>
            <TextArea
              rows={2}
              value={v.requiredEvidence}
              onChange={(requiredEvidence) => change({ requiredEvidence })}
            />
          </Field>
        </>
      )}
    </>
  )
}

function SplitChecks({
  item,
  zh,
  update,
  onClose,
}: { item: CandidateCheck; onClose(): void } & Pick<Props, 'zh' | 'update'>) {
  const parts = item.statement
    .split(/[。；;\n]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  const newRow = (index: number): MrCheck => ({
    ...createMrCheck(item, facts[(index + 1) % facts.length]!),
    id: 'mr-' + crypto.randomUUID(),
    revision: 1,
    statement: '',
    expectation: { ...item.expectation, expected: '' },
  })
  const [rows, setRows] = useState(() => [newRow(0)])
  const [candidate, setCandidate] = useState('')
  const [mapping, setMapping] = useState<Record<number, string>>({})
  const [covered, setCovered] = useState(false)
  const unassigned = parts.filter(
    (_, i) => !mapping[i] || !(mapping[i] === item.id || rows.some((row) => row.id === mapping[i])),
  )
  const excerpts = (id: string, map = mapping) => parts.filter((_, n) => map[n] === id)
  function assign(i: number, key: string) {
    const next = { ...mapping, [i]: key }
    const reconcile = (id: string, text: string) => {
      if (id !== key && id !== mapping[i]) return text
      if (id === mapping[i] && key !== id) {
        const lines = text.split('\n'),
          index = lines.findIndex((line) => line.trim() === parts[i])
        if (index >= 0) {
          lines.splice(index, 1)
          return lines.join('\n')
        }
      }
      // Only replace generated text. A handwritten target requires an explicit append.
      return text === excerpts(id).join('\n') || !text.trim() ? excerpts(id, next).join('\n') : text
    }
    setCandidate(reconcile(item.id, candidate))
    setRows(
      rows.map((r) => {
        const statement = reconcile(r.id, r.statement)
        return statement === r.statement
          ? r
          : { ...r, statement, expectation: { ...r.expectation, expected: statement } }
      }),
    )
    setMapping(next)
    setCovered(false)
  }
  const missing = (id: string, text: string) => {
    const remaining = text.split('\n').map((s) => s.trim())
    return excerpts(id).filter((part) => {
      const at = remaining.indexOf(part)
      if (at < 0) return true
      remaining.splice(at, 1)
      return false
    })
  }
  function coverage(id: string, text: string, row?: MrCheck) {
    const gaps = missing(id, text)
    const name = row
      ? factNames[row.verification.fact][zh ? 0 : 1]
      : zh
        ? '交付前'
        : 'Before delivery'
    const method = row?.verification ?? item.verification
    const who =
      method.kind === 'unassigned'
        ? zh
          ? '待分配'
          : 'Unassigned'
        : method.kind === 'execution' && !method.testRefs.length
          ? zh
            ? '待配置测试'
            : 'Tests required'
          : method.kind === 'manual'
            ? method.owner || (zh ? '人工验收' : 'Manual review')
            : method.kind === 'mr' && method.method === 'manual'
              ? zh
                ? '人工观察'
                : 'Manual observation'
              : zh
                ? '自动验证'
                : 'Automatic verification'
    return (
      <>
        <span className="muted">
          {name} · {who} · {excerpts(id).join(' / ')}
        </span>
        {!!gaps.length && (
          <NoticeBanner tone="warning">
            {zh ? '正文缺少原文片段' : 'Missing from the check'} · {gaps.join(' / ')}
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => {
                const statement = [text, ...gaps].filter(Boolean).join('\n')
                if (row)
                  edit({
                    ...row,
                    statement,
                    expectation: { ...row.expectation, expected: statement },
                  })
                else setCandidate(statement)
                setCovered(false)
              }}
            >
              {zh ? '追加缺少的片段' : 'Append missing excerpts'}
            </button>
            <p>
              {zh
                ? '也可新增一项检查后重新分配片段。'
                : 'You can also add a check and reassign the excerpts.'}
            </p>
          </NoticeBanner>
        )}
      </>
    )
  }
  const invalid =
    !!missing(item.id, candidate).length ||
    rows.some((r) => missing(r.id, r.statement).length > 0) ||
    !candidate.trim() ||
    !rows.length ||
    rows.some(
      (r) =>
        !r.statement.trim() ||
        (r.verification.method === 'manual' &&
          (!r.verification.instructions.trim() || !r.verification.requiredEvidence.trim())),
    )
  function edit(next: MrCheck) {
    setCovered(false)
    setRows(rows.map((r) => (r.id === next.id ? next : r)))
  }
  return (
    <GraphDraftGuard
      dirty={
        !!candidate ||
        !!Object.keys(mapping).length ||
        rows.length !== 1 ||
        !!rows[0]?.statement ||
        covered ||
        rows.some(
          (r) =>
            r.verification.instructions ||
            r.verification.requiredEvidence ||
            r.verification.method !== 'care' ||
            r.verification.fact !== facts[1],
        )
      }
      zh={zh}
      close={onClose}
    >
      {(cancel) => (
        <Dialog
          open
          size="lg"
          title={zh ? '拆开检查' : 'Split checks'}
          onClose={cancel}
          footer={
            <>
              <button className="btn" type="button" onClick={cancel}>
                {zh ? '取消拆分' : 'Cancel split'}
              </button>
              <button
                className="btn btn--primary"
                type="button"
                disabled={!covered || invalid || !!unassigned.length}
                onClick={() => {
                  update((doc) => splitGraphCheck(doc, item, candidate, rows))
                  onClose()
                }}
              >
                {zh ? '将拆分应用到草稿' : 'Apply split to draft'}
              </button>
            </>
          }
        >
          <div className="graph-design graph-design__stack">
            <blockquote>{item.statement}</blockquote>
            <p>
              {zh
                ? '逐段分配原文。若同一句有多个条件，可取消后用分号或换行分段。'
                : 'Assign each excerpt. To split combined conditions, cancel and add semicolons or line breaks.'}
            </p>
            {parts.map((part, i) => (
              <Field group label={part} key={i}>
                <Select
                  ariaLabel={part}
                  value={mapping[i] ?? ''}
                  options={[
                    { value: '', label: zh ? '待分配' : 'Unassigned' },
                    { value: item.id, label: zh ? '候选必验' : 'Candidate check' },
                    ...rows.map((row, i) => ({
                      value: row.id,
                      label: 'MR ' + (i + 1) + ' · ' + factNames[row.verification.fact][zh ? 0 : 1],
                    })),
                  ]}
                  onChange={(key) => assign(i, key)}
                />
              </Field>
            ))}
            <div className="graph-design__diff">
              <section className="graph-design__stack">
                <strong>{zh ? '候选必验 · 保留原编号' : 'Candidate · original ID'}</strong>
                {coverage(item.id, candidate)}
                <Field label={zh ? '交付前检查的内容' : 'Check before delivery'}>
                  <TextArea
                    value={candidate}
                    onChange={(v) => {
                      setCandidate(v)
                      setCovered(false)
                    }}
                  />
                </Field>
                <p className="muted">
                  {zh
                    ? '影响候选交付。下一步可细化操作步骤与来源。'
                    : 'Blocks delivery. Refine steps and sources in the draft.'}
                </p>
              </section>
              <section className="graph-design__stack">
                <strong>{zh ? '创建 MR 后跟踪' : 'Track after creating the MR'}</strong>
                {rows.map((row, index) => (
                  <div key={row.id} className="graph-design__stack graph-design__selected">
                    {coverage(row.id, row.statement, row)}
                    <Field label={'MR ' + (index + 1)}>
                      <TextArea
                        rows={2}
                        value={row.statement}
                        onChange={(statement) =>
                          edit({
                            ...row,
                            statement,
                            expectation: { ...row.expectation, expected: statement },
                          })
                        }
                      />
                    </Field>
                    <FactFields zh={zh} item={row} onChange={edit} />
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => {
                        setRows(rows.filter((r) => r.id !== row.id))
                        setCovered(false)
                        setMapping(
                          Object.fromEntries(
                            Object.entries(mapping).filter(([, v]) => v !== row.id),
                          ),
                        )
                      }}
                    >
                      {zh ? '移除此行' : 'Remove row'}
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setRows([...rows, newRow(rows.length)])
                    setCovered(false)
                  }}
                >
                  {zh ? '增加 MR 检查' : 'Add MR check'}
                </button>
              </section>
            </div>
            {!!unassigned.length && (
              <NoticeBanner tone="warning">
                {zh ? '待分配原文' : 'Unassigned excerpts'} · {unassigned.join(' / ')}
              </NoticeBanner>
            )}
            <Checkbox
              checked={covered}
              disabled={invalid || !!unassigned.length}
              label={
                zh
                  ? '已核对原文，所有要求都有对应检查'
                  : 'I checked that every condition is covered'
              }
              onChange={setCovered}
            />
          </div>
        </Dialog>
      )}
    </GraphDraftGuard>
  )
}

export function GraphArrangementEditor({
  item,
  draft,
  zh,
  update,
}: { item: GraphObligationV2 } & Props) {
  const [splitting, setSplitting] = useState(false)
  const change = (next: GraphObligationV2) =>
    update((doc) => {
      doc.obligations = doc.obligations.map((o) => (o.id === item.id ? next : o))
    })
  const e = item.expectation
  // Use the draft only to choose the initial disclosure. Typing the first
  // character of an expectation must not collapse the field being edited.
  const [showExpectation, setShowExpectation] = useState(
    () => !e.expected.trim() || !!e.pending.trim(),
  )
  const setExpectation = (patch: Partial<typeof e>) =>
    change({ ...item, expectation: { ...e, ...patch } })
  return (
    <>
      {graphTimingHint(item) && (
        <NoticeBanner tone="warning">
          {zh
            ? '这项检查提到 MR 或流水线。若需要创建后才能取得的结果，请拆开检查或调整时点。'
            : 'This check mentions MR or CI. Split out results that are only available after publication.'}
        </NoticeBanner>
      )}
      {item.splitFrom && (
        <details>
          <summary>
            {zh ? '拆分前原文' : 'Before split'} · v{item.splitFrom.revision}
          </summary>
          {item.splitFrom.statement}
        </details>
      )}
      <div className="graph-design__actions">
        <Field group label={zh ? '检查时点' : 'Check timing'}>
          <Select
            ariaLabel={zh ? '检查时点' : 'Check timing'}
            value={item.stage}
            options={[
              { value: 'candidate', label: zh ? '候选必验' : 'Candidate required' },
              { value: 'mergeRequest', label: zh ? 'MR 后跟踪' : 'Observe after MR' },
            ]}
            onChange={(stage) => {
              if (stage !== item.stage)
                change(
                  stage === 'candidate'
                    ? { ...item, stage, verification: { kind: 'unassigned', reason: '' } }
                    : createMrCheck(item, 'current-pipeline'),
                )
            }}
          />
        </Field>
        {item.stage === 'candidate' && (
          <button type="button" className="btn btn--sm" onClick={() => setSplitting(true)}>
            {zh ? '拆开检查' : 'Split checks'}
          </button>
        )}
      </div>
      <Field label={zh ? '场景与要求' : 'Scenario and requirement'}>
        <TextArea
          rows={2}
          value={item.statement}
          onChange={(statement) => change({ ...item, statement })}
        />
      </Field>
      {item.stage === 'mergeRequest' && <FactFields item={item} zh={zh} onChange={change} />}
      <details
        open={showExpectation}
        onToggle={(event) => setShowExpectation(event.currentTarget.open)}
      >
        <summary>{zh ? '原话、预期和待确认点' : 'Source, expectation and open questions'}</summary>
        <div className="graph-design__stack">
          {draft.sources.map((s) => (
            <Checkbox
              key={s.id}
              label={sourceName(s, zh)}
              checked={e.sourceIds.includes(s.id)}
              onChange={(yes) =>
                setExpectation({
                  sourceIds: yes ? [...e.sourceIds, s.id] : e.sourceIds.filter((i) => i !== s.id),
                })
              }
            />
          ))}
          <Field label={zh ? '已确认的预期' : 'Confirmed expectation'}>
            <TextArea
              value={e.expected}
              onChange={(expected) => setExpectation({ expected })}
              rows={2}
            />
          </Field>
          <Field label={zh ? '仍待确认' : 'Still open'}>
            <TextArea
              value={e.pending}
              onChange={(pending) => setExpectation({ pending })}
              rows={2}
            />
          </Field>
          <Field label={zh ? '模型推断（单独保留）' : 'Model inference (recorded separately)'}>
            <TextArea
              value={e.inference}
              onChange={(inference) => setExpectation({ inference })}
              rows={2}
            />
          </Field>
        </div>
      </details>
      {splitting && item.stage === 'candidate' && (
        <SplitChecks item={item} zh={zh} update={update} onClose={() => setSplitting(false)} />
      )}
    </>
  )
}

export function ArrangementSummary({
  items,
  zh,
  pipeline,
  mergeRequest,
  confirmed,
  onChange,
  onEdit,
}: {
  items: GraphObligationV2[]
  zh: boolean
  pipeline: boolean
  mergeRequest: boolean
  confirmed: string[]
  onChange?(ids: string[]): void
  onEdit?(id: string): void
}) {
  return (
    <div className="graph-design__stack">
      {(['candidate', 'mergeRequest'] as const).map((stage) => (
        <section key={stage} className="graph-design__stack">
          <strong>
            {stage === 'candidate'
              ? zh
                ? '交付前必验'
                : 'Required before delivery'
              : zh
                ? '创建 MR 后观察'
                : 'Observe after MR creation'}{' '}
            · {items.filter((o) => o.stage === stage).length}
          </strong>
          {items
            .filter((o) => o.stage === stage)
            .map((o) => {
              const v = o.verification
              const problem = graphTimingConflict(o)
                ? zh
                  ? '复核时间晚于候选交付'
                  : 'Review timing is after delivery'
                : v.kind === 'unassigned' || (v.kind === 'execution' && !v.testRefs.length)
                  ? zh
                    ? '需要验证方式和测试引用'
                    : 'Set a method and test references'
                  : v.kind === 'mr' && !mergeRequest
                    ? zh
                      ? '当前岗位未启用 MR'
                      : 'This job has no MR delivery'
                    : v.kind === 'mr' && !pipeline && graphMrNeedsPipeline(v)
                      ? v.fact === 'current-pipeline'
                        ? zh
                          ? '缺少流水线连接，需重新配置或改为人工取证'
                          : 'Configure a pipeline or use manual evidence'
                        : zh
                          ? '这项观察需要关联首次流水线运行。请先为岗位配置流水线，或调整观察事项。'
                          : 'This observation needs the first pipeline run. Configure a pipeline for this job or edit the check.'
                      : v.kind === 'mr' &&
                          v.method === 'manual' &&
                          (!v.instructions.trim() || !v.requiredEvidence.trim())
                        ? zh
                          ? '缺少人工操作步骤或证据说明'
                          : 'Missing steps or evidence requirements'
                        : null
              return (
                <div key={o.id} className="graph-design__stack graph-design__selected">
                  <span>{o.statement}</span>
                  <span className="muted">
                    {v.kind === 'mr'
                      ? factNames[v.fact][zh ? 0 : 1] +
                        ' · ' +
                        (v.method === 'care'
                          ? zh
                            ? '看护记录'
                            : 'Care history'
                          : v.instructions + ' · ' + v.requiredEvidence)
                      : v.kind === 'manual'
                        ? v.instructions
                        : v.kind === 'execution'
                          ? v.profileRef.id +
                            ' · v' +
                            v.profileRef.revision +
                            ' · ' +
                            v.testRefs.join(', ')
                          : v.reason}
                  </span>
                  <span>
                    {o.expectation.expected} · {o.expectation.sourceIds.join(' · ')}{' '}
                    {o.expectation.pending}
                  </span>
                  {graphTimingHint(o) && !graphTimingConflict(o) && (
                    <NoticeBanner tone="warning">
                      {zh
                        ? '正文或步骤提到了 MR 或流水线。若需发布后核对，请先调整检查并拆分。'
                        : 'This check mentions an MR or pipeline. Split any post-publication conditions before confirming.'}
                    </NoticeBanner>
                  )}
                  {problem && <NoticeBanner tone="warning">{problem}</NoticeBanner>}
                  {onChange && !o.confirmation && (
                    <Checkbox
                      disabled={!!problem}
                      label={
                        (zh ? '确认时点和取证方式' : 'Confirm timing and evidence') + ' · ' + o.id
                      }
                      checked={confirmed.includes(o.id)}
                      onChange={(yes) =>
                        onChange(yes ? [...confirmed, o.id] : confirmed.filter((id) => id !== o.id))
                      }
                    />
                  )}
                  {o.confirmation && (
                    <span className="muted">
                      {zh ? '已确认' : 'Confirmed'} · {o.confirmation.actor}
                    </span>
                  )}
                  {onEdit && (
                    <button type="button" className="btn btn--sm" onClick={() => onEdit(o.id)}>
                      {zh ? '调整这项检查' : 'Edit this check'}
                    </button>
                  )}
                </div>
              )
            })}
        </section>
      ))}
    </div>
  )
}
