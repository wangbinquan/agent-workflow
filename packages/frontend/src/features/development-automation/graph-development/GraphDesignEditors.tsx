import { factNames } from './graphCheckModel'
import { GraphArrangementEditor } from './GraphArrangements'
import { useRef, useState, useEffect } from 'react'
import { GraphDraftGuard } from './GraphDecisionReview'
import {
  GraphDesignDocumentSchema,
  type GraphDesignDocument,
  type GraphObligation,
} from '@agent-workflow/shared'
import { Dialog } from '@/components/Dialog'
import { Field, TextArea, TextInput } from '@/components/Form'
import { Select } from '@/components/Select'
import { NoticeBanner } from '@/components/NoticeBanner'
import { ErrorBanner } from '@/components/ErrorBanner'
import { ApiError } from '@/api/client'
import {
  graphChangeLabel,
  graphDocumentChanges,
  rebaseGraphDraft,
  type GraphVerificationProfile,
} from './graphDesignModel'

function ChangeSummary({ value, zh, check }: { value: string; zh: boolean; check: boolean }) {
  if (!check || value === '—') return <pre>{value}</pre>
  const item = JSON.parse(value) as GraphObligation
  const v = item.verification
  const timing =
    v.kind === 'mr'
      ? zh
        ? 'MR 后观察，保留交付记录'
        : 'MR follow-up · retain delivery'
      : zh
        ? '交付前必验，未通过会阻塞交付'
        : 'Before delivery · must pass'
  const method =
    v.kind === 'manual'
      ? [v.owner || (zh ? '人工验收' : 'Manual review'), v.instructions]
      : v.kind === 'mr'
        ? [
            v.method === 'care'
              ? zh
                ? '自动看护'
                : 'Care history'
              : zh
                ? '人工观察'
                : 'Manual observation',
            factNames[v.fact][zh ? 0 : 1],
            v.instructions,
            v.requiredEvidence,
          ]
        : v.kind === 'execution'
          ? [v.profileRef.id + ' v' + v.profileRef.revision, ...v.testRefs]
          : [zh ? '待分配' : 'Unassigned']
  return (
    <div className="graph-design__stack">
      <strong>{item.statement}</strong>
      <span>{timing}</span>
      <p>
        {zh ? '预期' : 'Expected'} · {item.expectation?.expected || '—'}
      </p>
      <p>{method.filter(Boolean).join(' · ')}</p>
      <details>
        <summary>{zh ? '技术明细' : 'Technical details'}</summary>
        <pre>{value}</pre>
      </details>
    </div>
  )
}
export function GraphDesignEditDialog({
  document,
  targetId,
  selectedIds,
  profiles,
  onSave,
  onClose,
  busy,
  zh,
  saveError,
  onReload,
}: {
  document: GraphDesignDocument
  targetId?: string | null
  selectedIds: string[]
  profiles: GraphVerificationProfile[]
  onSave(value: GraphDesignDocument): Promise<boolean>
  onClose(): void
  busy: boolean
  zh: boolean
  saveError?: unknown
  onReload(): Promise<GraphDesignDocument>
}) {
  // The snapshot stays intact when live updates arrive or saving reports a conflict.
  const [draft, setDraft] = useState(() => structuredClone(document))
  const [editBase, setEditBase] = useState(() => structuredClone(document))
  const [mergeState, setMergeState] = useState<{
    latest: GraphDesignDocument
    local: GraphDesignDocument
  } | null>(null)
  const [resolutions, setResolutions] = useState<Record<string, 'local' | 'remote'>>({})
  const [reloading, setReloading] = useState(false)
  const [preview, setPreview] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [source, setSource] = useState(JSON.stringify(document, null, 2))
  const [error, setError] = useState<unknown>(null)
  const changes = graphDocumentChanges(editBase, draft)
  const outdated =
    document.revision !== editBase.revision ||
    (saveError instanceof ApiError && saveError.code === 'graph-design-revision-conflict')
  const merged = mergeState
    ? rebaseGraphDraft(editBase, mergeState.local, mergeState.latest, resolutions)
    : null
  const update = (change: (value: GraphDesignDocument) => void) =>
    setDraft((previous) => {
      const next = structuredClone(previous)
      change(next)
      return next
    })
  const target = useRef<HTMLElement>(null)
  const [added, setAdded] = useState<string | null>(null)
  const addedRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (added) addedRef.current?.focus()
  }, [added])
  function addCheck(requirementId: string) {
    const id = 'candidate-' + crypto.randomUUID()
    update((doc) => {
      const requirement = doc.elements.find((e) => e.id === requirementId)
      if (requirement?.kind !== 'requirement') return
      doc.obligations.push({
        stage: 'candidate',
        id,
        revision: 1,
        elementIds: [requirement.id],
        concernIds: [],
        statement: requirement.description.trim() || requirement.label,
        expectation: {
          sourceIds: [...requirement.sourceIds],
          expected: '',
          pending: '',
          inference: '',
        },
        verification: { kind: 'unassigned', reason: '' },
      })
      requirement.obligationIds.push(id)
    })
    setAdded(id)
  }
  const dirty = changes.length > 0 || (advanced && source !== JSON.stringify(editBase, null, 2))
  return (
    <GraphDraftGuard dirty={dirty} zh={zh} close={onClose}>
      {(requestClose) => (
        <Dialog
          open
          initialFocusRef={target}
          onClose={requestClose}
          title={zh ? '修改设计并预览影响' : 'Edit design and preview changes'}
          size="lg"
          dismissDisabled={busy}
          footer={
            <>
              <button type="button" className="btn" disabled={busy} onClick={requestClose}>
                {zh ? '取消' : 'Cancel'}
              </button>
              {!mergeState &&
                (preview ? (
                  <>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || reloading}
                      onClick={() => setPreview(false)}
                    >
                      {zh ? '继续编辑' : 'Edit'}
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={
                        busy || reloading || outdated || mergeState !== null || !changes.length
                      }
                      onClick={() =>
                        void onSave(draft).then((saved) => {
                          if (saved) onClose()
                        })
                      }
                    >
                      {zh ? '保存这些修改' : 'Save these changes'}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={busy || reloading}
                    onClick={() => {
                      try {
                        if (advanced) setDraft(GraphDesignDocumentSchema.parse(JSON.parse(source)))
                        setError(null)
                        setPreview(true)
                      } catch (error) {
                        setError(error)
                      }
                    }}
                  >
                    {zh ? '预览修改' : 'Preview changes'}
                  </button>
                ))}
            </>
          }
        >
          <div className="graph-design graph-design__stack">
            <NoticeBanner tone="info">
              {zh
                ? `草稿基于版本 ${editBase.revision}，当前版本 ${document.revision}。保存会重新检查版本；冲突时输入保留。人工原话只能从原问题追加澄清。`
                : `Draft based on revision ${editBase.revision}; current revision ${document.revision}. Input is preserved on conflicts. Human answers are changed through their original questions.`}
            </NoticeBanner>
            {error != null && <ErrorBanner error={error} />}
            {saveError != null && <ErrorBanner error={saveError} />}
            {outdated && !mergeState && (
              <NoticeBanner
                tone="warning"
                action={
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={busy || reloading}
                    onClick={() => {
                      setReloading(true)
                      void onReload()
                        .then((latest) => {
                          const local =
                            advanced && !preview
                              ? GraphDesignDocumentSchema.parse(JSON.parse(source))
                              : draft
                          setMergeState({ latest, local })
                          setResolutions({})
                          setError(null)
                        })
                        .catch(setError)
                        .finally(() => setReloading(false))
                    }}
                  >
                    {zh ? '读取最新版本并比较' : 'Load latest revision and compare'}
                  </button>
                }
              >
                {zh
                  ? '其他修改已保存。请比较并合并到最新版本，再提交这份草稿。'
                  : 'Other changes were saved. Compare and merge with the latest revision before saving this draft.'}
              </NoticeBanner>
            )}
            {mergeState && merged && (
              <section className="graph-design__stack" aria-label={zh ? '合并草稿' : 'Merge draft'}>
                <p>
                  {zh
                    ? `与版本 ${mergeState.latest.revision} 比较：不冲突的修改会完整保留。`
                    : `Comparing with revision ${mergeState.latest.revision}: nonconflicting changes are preserved.`}
                </p>
                {rebaseGraphDraft(editBase, mergeState.local, mergeState.latest).conflicts.map(
                  (conflict) => (
                    <section key={conflict.path} className="graph-design__stack">
                      <strong>{conflict.path}</strong>
                      <div className="graph-design__diff">
                        <div>
                          <p>{zh ? '我的草稿' : 'My draft'}</p>
                          <pre>
                            {JSON.stringify(conflict.local, null, 2) ?? (zh ? '已删除' : 'Deleted')}
                          </pre>
                        </div>
                        <div>
                          <p>{zh ? '最新版本' : 'Latest revision'}</p>
                          <pre>
                            {JSON.stringify(conflict.remote, null, 2) ??
                              (zh ? '已删除' : 'Deleted')}
                          </pre>
                        </div>
                      </div>
                      <Field
                        label={
                          zh ? `保留哪个值：${conflict.path}` : `Value to keep: ${conflict.path}`
                        }
                      >
                        <Select
                          ariaLabel={
                            zh ? `保留哪个值：${conflict.path}` : `Value to keep: ${conflict.path}`
                          }
                          value={resolutions[conflict.path] ?? ''}
                          onChange={(value) => {
                            if (value === 'local' || value === 'remote')
                              setResolutions((previous) => ({
                                ...previous,
                                [conflict.path]: value,
                              }))
                          }}
                          options={[
                            { value: '', label: zh ? '请选择' : 'Choose a value' },
                            { value: 'local', label: zh ? '保留我的草稿' : 'Keep my draft' },
                            {
                              value: 'remote',
                              label: zh ? '保留最新版本' : 'Keep latest revision',
                            },
                          ]}
                        />
                      </Field>
                    </section>
                  ),
                )}
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={busy || merged.conflicts.length > 0}
                  onClick={() => {
                    setEditBase(structuredClone(mergeState.latest))
                    setDraft(merged.document)
                    setSource(JSON.stringify(merged.document, null, 2))
                    setMergeState(null)
                    setAdvanced(false)
                    setPreview(true)
                  }}
                >
                  {zh ? '采用合并结果并重新预览' : 'Use merged draft and preview again'}
                </button>
              </section>
            )}
            {!mergeState &&
              (preview ? (
                <>
                  <p>
                    {zh
                      ? `${changes.length} 项内容变更，相关图和证据将重新判定有效性。`
                      : `${changes.length} changes; affected views and evidence will be re-evaluated.`}
                  </p>
                  {changes.map((change) => (
                    <section key={change.id}>
                      <strong>{graphChangeLabel(change, zh)}</strong>
                      <div className="graph-design__diff">
                        <div>
                          <p>{zh ? '修改前' : 'Before'}</p>
                          <ChangeSummary
                            value={change.before}
                            zh={zh}
                            check={change.field === 'obligations'}
                          />
                        </div>
                        <div>
                          <p>{zh ? '修改后' : 'After'}</p>
                          <ChangeSummary
                            value={change.after}
                            zh={zh}
                            check={change.field === 'obligations'}
                          />
                        </div>
                      </div>
                    </section>
                  ))}
                </>
              ) : (
                <>
                  {!advanced && (
                    <>
                      <Field label={zh ? '设计标题' : 'Design title'}>
                        <TextInput
                          value={draft.title}
                          onChange={(title) =>
                            update((value) => {
                              value.title = title
                            })
                          }
                        />
                      </Field>
                      <Field label={zh ? '目标（每行一项）' : 'Goals (one per line)'}>
                        <TextArea
                          value={draft.goals.join('\n')}
                          onChange={(goals) =>
                            update((value) => {
                              value.goals = goals.split('\n')
                            })
                          }
                        />
                      </Field>
                      {draft.elements
                        .filter(
                          (element) => !selectedIds.length || selectedIds.includes(element.id),
                        )
                        .map((element) => (
                          <section key={element.id} className="graph-design__stack">
                            <Field label={zh ? `元素：${element.id}` : `Element: ${element.id}`}>
                              <TextInput
                                value={element.label}
                                onChange={(label) =>
                                  update((value) => {
                                    value.elements.find((e) => e.id === element.id)!.label = label
                                  })
                                }
                              />
                            </Field>
                            <Field label={zh ? '说明' : 'Description'}>
                              <TextArea
                                value={element.description}
                                onChange={(description) =>
                                  update((value) => {
                                    value.elements.find((e) => e.id === element.id)!.description =
                                      description
                                  })
                                }
                              />
                            </Field>
                            {draft.schemaVersion === 2 && element.kind === 'requirement' && (
                              <div className="graph-design__actions">
                                <button
                                  type="button"
                                  className="btn btn--sm"
                                  onClick={() => addCheck(element.id)}
                                >
                                  {zh ? '添加候选检查' : 'Add candidate check'} · {element.label}
                                </button>
                              </div>
                            )}
                            {element.kind === 'assumption' && (
                              <>
                                <Field label={zh ? '成立条件' : 'Conditions'}>
                                  <TextArea
                                    value={element.condition}
                                    onChange={(condition) =>
                                      update((value) => {
                                        const item = value.elements.find((e) => e.id === element.id)
                                        if (item?.kind === 'assumption') item.condition = condition
                                      })
                                    }
                                  />
                                </Field>
                                <Field label={zh ? '仍未知的内容' : 'Unknowns'}>
                                  <TextArea
                                    value={element.unknowns}
                                    onChange={(unknowns) =>
                                      update((value) => {
                                        const item = value.elements.find((e) => e.id === element.id)
                                        if (item?.kind === 'assumption') item.unknowns = unknowns
                                      })
                                    }
                                  />
                                </Field>
                              </>
                            )}
                          </section>
                        ))}
                      {draft.concerns.map((concern) => (
                        <section key={concern.id} className="graph-design__stack">
                          <strong>{concern.statement}</strong>
                          <Field label={zh ? '重要程度' : 'Priority'}>
                            <Select
                              value={concern.priority}
                              onChange={(priority) =>
                                update((value) => {
                                  value.concerns.find((c) => c.id === concern.id)!.priority =
                                    priority
                                })
                              }
                              options={[
                                { value: 'required', label: zh ? '必须覆盖' : 'Required' },
                                { value: 'important', label: zh ? '重要' : 'Important' },
                                { value: 'optional', label: zh ? '可选' : 'Optional' },
                              ]}
                            />
                          </Field>
                          <Field label={zh ? '处理状态' : 'Disposition'}>
                            <Select
                              value={concern.disposition}
                              onChange={(disposition) =>
                                update((value) => {
                                  value.concerns.find((c) => c.id === concern.id)!.disposition =
                                    disposition
                                })
                              }
                              options={[
                                { value: 'open', label: zh ? '待解决' : 'Open' },
                                { value: 'addressed', label: zh ? '已解决' : 'Addressed' },
                                { value: 'deferred', label: zh ? '暂缓' : 'Deferred' },
                                { value: 'out-of-scope', label: zh ? '不在范围' : 'Out of scope' },
                              ]}
                            />
                          </Field>
                          <Field label={zh ? '处理理由' : 'Reason'}>
                            <TextArea
                              value={concern.dispositionReason ?? ''}
                              onChange={(reason) =>
                                update((value) => {
                                  value.concerns.find(
                                    (c) => c.id === concern.id,
                                  )!.dispositionReason = reason
                                })
                              }
                            />
                          </Field>
                        </section>
                      ))}
                      {draft.obligations.map((obligation) => {
                        const verification = obligation.verification
                        const setVerification = (next: GraphObligation['verification']) =>
                          update((value) => {
                            value.obligations.find((o) => o.id === obligation.id)!.verification =
                              next
                          })
                        return (
                          <section
                            key={obligation.id}
                            className="graph-design__stack"
                            ref={
                              added === obligation.id
                                ? addedRef
                                : targetId === obligation.id
                                  ? target
                                  : undefined
                            }
                            tabIndex={
                              added === obligation.id || targetId === obligation.id ? -1 : undefined
                            }
                            aria-label={obligation.statement}
                          >
                            <strong>{obligation.statement}</strong>
                            {obligation.stage && (
                              <GraphArrangementEditor
                                zh={zh}
                                draft={draft}
                                item={obligation}
                                update={update}
                              />
                            )}
                            {verification.kind !== 'mr' && (
                              <Field label={zh ? '验证方式' : 'Verification'} group>
                                <Select
                                  ariaLabel={zh ? '验证方式' : 'Verification'}
                                  value={
                                    verification.kind === 'execution'
                                      ? verification.profileRef.id
                                      : verification.kind
                                  }
                                  onChange={(key) => {
                                    const profile = profiles.find((p) => p.id === key)
                                    setVerification(
                                      profile
                                        ? {
                                            kind: 'execution',
                                            profileRef: {
                                              id: profile.id,
                                              revision: profile.revision,
                                              digest: profile.digest,
                                            },
                                            testRefs: [],
                                          }
                                        : key === 'manual'
                                          ? {
                                              kind: 'manual',
                                              instructions: obligation.statement,
                                              owner: null,
                                              when: null,
                                            }
                                          : { kind: 'unassigned', reason: '' },
                                    )
                                  }}
                                  options={[
                                    { value: 'unassigned', label: zh ? '尚未安排' : 'Unassigned' },
                                    {
                                      value: 'manual',
                                      label: zh ? '人工验收' : 'Human acceptance',
                                    },
                                    ...profiles.map((profile) => ({
                                      value: profile.id,
                                      label: `${profile.name} · v${profile.revision}`,
                                    })),
                                  ]}
                                />
                              </Field>
                            )}
                            {verification.kind === 'execution' && (
                              <Field
                                label={
                                  zh ? '测试引用（每行一项）' : 'Test references (one per line)'
                                }
                              >
                                <TextArea
                                  value={verification.testRefs.join('\n')}
                                  onChange={(value) =>
                                    setVerification({
                                      ...verification,
                                      testRefs: value.split('\n').filter(Boolean),
                                    })
                                  }
                                />
                              </Field>
                            )}
                            {verification.kind === 'manual' && (
                              <>
                                <Field label={zh ? '验收步骤' : 'Acceptance steps'}>
                                  <TextArea
                                    value={verification.instructions}
                                    onChange={(instructions) =>
                                      setVerification({ ...verification, instructions })
                                    }
                                  />
                                </Field>
                                <Field
                                  label={
                                    zh ? '负责人（未知可留空）' : 'Owner (leave empty if unknown)'
                                  }
                                >
                                  <TextInput
                                    value={verification.owner ?? ''}
                                    onChange={(owner) =>
                                      setVerification({ ...verification, owner: owner || null })
                                    }
                                  />
                                </Field>
                                <Field
                                  label={
                                    zh
                                      ? '复核时间（未知可留空）'
                                      : 'Review date (leave empty if unknown)'
                                  }
                                >
                                  <TextInput
                                    value={verification.when ?? ''}
                                    onChange={(when) =>
                                      setVerification({ ...verification, when: when || null })
                                    }
                                  />
                                </Field>
                              </>
                            )}
                          </section>
                        )
                      })}
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => {
                      try {
                        if (advanced) setDraft(GraphDesignDocumentSchema.parse(JSON.parse(source)))
                        else setSource(JSON.stringify(draft, null, 2))
                        setAdvanced((value) => !value)
                        setError(null)
                      } catch (error) {
                        setError(error)
                      }
                    }}
                  >
                    {advanced
                      ? zh
                        ? '返回表单编辑'
                        : 'Return to form editing'
                      : zh
                        ? '编辑完整语义模型'
                        : 'Edit the full semantic model'}
                  </button>
                  {advanced && (
                    <Field
                      label={
                        zh
                          ? '语义模型（含关系和子模型）'
                          : 'Semantic model (including relations and submodels)'
                      }
                    >
                      <TextArea value={source} onChange={setSource} monospace rows={20} />
                    </Field>
                  )}
                </>
              ))}
          </div>
        </Dialog>
      )}
    </GraphDraftGuard>
  )
}
