// Shared inspector content. Wide/medium workspaces place it in a rail;
// compact/phone workspaces place the same content in a Dialog. It opens when
// the canvas reports a selected node and closes when the selection clears.
// Two tabs: Edit (form) and Preview (live prompt assembly).
//
// RFC-146 T3: the 1100-line per-kind `EditForm` switch became the
// `KIND_INSPECTORS` registry — one Edit component per kind under
// `./inspector/` (wrapper-git and wrapper-loop share one component, matching
// their historical shared case). `satisfies Record<NodeKind, …>` makes
// adding a NodeKind without an inspector a compile error — the same shape as
// the canvas `NODE_TYPES` renderer registry.
//
// The drawer mutates the workflow definition in place; the parent route
// owns the dirty/save bookkeeping.

import type { Agent, NodeKind, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import {
  buildNodeAgentLookup,
  renderCallWorkgroupGoalTemplate,
  renderUserPrompt,
  sampleWebhookTriggerContext,
} from '@agent-workflow/shared'
import { useEffect, useMemo, useState } from 'react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { TabBar, tabDomIds, type TabDef } from '@/components/TabBar'
import { NoticeBanner } from '@/components/NoticeBanner'
import { Switch } from '@/components/Form'
import { FeedbackStack } from '@/components/FeedbackStack'
import { computePorts } from './WorkflowCanvas'
import { nodeTitle } from './nodeTitle'
import { PromptPreview } from './PromptPreview'
import { useWorkflowRefResolver } from './useWorkflowRefResolver'
import { useEventTriggerContracts } from './useEventTriggerContracts'
import { AgentSingleEdit } from './inspector/AgentSingleEdit'
import { CallWorkflowEdit } from './inspector/CallWorkflowEdit'
import { CallWorkgroupEdit } from './inspector/CallWorkgroupEdit'
import { ClarifyEdit } from './inspector/ClarifyEdit'
import { CrossClarifyEdit } from './inspector/CrossClarifyEdit'
import { InputEdit } from './inspector/InputEdit'
import { OutputEdit } from './inspector/OutputEdit'
import { ReviewEdit } from './inspector/ReviewEdit'
import { ScriptEdit } from './inspector/ScriptEdit'
import { CodeHostCallEdit } from './inspector/CodeHostCallEdit'
import { CodeRoundEdit } from './inspector/CodeRoundEdit'
import { WrapperFanoutEdit } from './inspector/WrapperFanoutEdit'
import { WrapperGitLoopEdit } from './inspector/WrapperGitLoopEdit'
import type { InspectorChangeMeta } from './inspector/historyMeta'
import type { EditProps } from './inspector/types'
import { copyText } from '@/lib/clipboard'
import { createWorkflowSemanticContext } from '@/lib/workflow-connection-plan'
import {
  focusWorkflowInspectorAnchor,
  workflowInspectorHeadingId,
} from '@/lib/workflow-inspector-target'
import {
  applyWorkflowTransition,
  type WorkflowTransition,
  type WorkflowTransitionResult,
} from '@/lib/workflow-transition'

export type { InspectorChangeMeta } from './inspector/historyMeta'

// Re-exported for unit tests + historical import path compatibility (the
// helper moved to ./inspector/promptRefs with the agent Edit component).
export { extractMissingRefs } from './inspector/promptRefs'

export interface NodeInspectorProps {
  definition: WorkflowDefinition
  selectedNodeId: string | null
  agents: Agent[]
  /** RFC-243: identity of the workflow being edited — threaded to
   *  CallWorkflowEdit so the reference selector excludes self. Optional. */
  workflowId?: string
  focusRequest?: { requestId: number; focusId: string } | null
  onChange: (next: WorkflowDefinition, meta: InspectorChangeMeta) => void
  onClose: () => void
  /** Compact/phone equivalent of the selected-node canvas toolbar action. */
  onConnect?: (nodeId: string, trigger: HTMLElement) => void
  chrome?: 'rail' | 'content'
}

type Tab = 'edit' | 'preview'

const NODE_INSPECTOR_TAB_PREFIX = 'workflow-node-inspector'

/**
 * Per-kind Edit form registry — same shape as the canvas NODE_TYPES
 * renderer registry. A new NodeKind fails to compile here until it
 * declares its inspector.
 */
const KIND_INSPECTORS = {
  'agent-single': AgentSingleEdit,
  input: InputEdit,
  output: OutputEdit,
  'wrapper-git': WrapperGitLoopEdit,
  'wrapper-loop': WrapperGitLoopEdit,
  'wrapper-fanout': WrapperFanoutEdit,
  review: ReviewEdit,
  clarify: ClarifyEdit,
  'clarify-cross-agent': CrossClarifyEdit,
  // RFC-243 — call-workflow: child-workflow selector + port preview + limits.
  'call-workflow': CallWorkflowEdit,
  // RFC-243 PR-4 — call-workgroup: workgroup selector + goalTemplate + limits.
  'call-workgroup': CallWorkgroupEdit,
  // RFC-253 — script node: language + inline body + runtime knobs.
  script: ScriptEdit,
  'code-host-call': CodeHostCallEdit,
  // RFC-304 — synthesized round node: nothing is editable here (see the panel).
  'code-round': CodeRoundEdit,
} as const satisfies Record<NodeKind, FC<EditProps>>

export function NodeInspector({
  definition,
  selectedNodeId,
  agents,
  workflowId,
  focusRequest,
  onChange,
  onClose,
  onConnect,
  chrome = 'rail',
}: NodeInspectorProps) {
  const { t, i18n } = useTranslation()
  const [tab, setTab] = useState<Tab>('edit')
  const [transitionNotice, setTransitionNotice] = useState<string | null>(null)
  const agentLookup = useMemo(() => buildNodeAgentLookup(agents, (agent) => agent), [agents])
  // RFC-243: child-workflow resolver so a selected call-workflow node's port
  // summary counts its child-mirrored ports (provider-tolerant hook — several
  // inspector suites render without a QueryClientProvider).
  const { workflowByRef } = useWorkflowRefResolver()
  const semanticContext = useMemo(
    () => createWorkflowSemanticContext(agents, workflowByRef),
    [agents, workflowByRef],
  )
  const triggerContracts = useEventTriggerContracts(i18n.resolvedLanguage ?? i18n.language)

  // Reset to edit tab whenever the selection changes.
  useEffect(() => {
    setTab('edit')
    setTransitionNotice(null)
  }, [selectedNodeId])

  useEffect(() => {
    if (focusRequest === null || focusRequest === undefined || selectedNodeId === null) return
    setTab('edit')
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        focusWorkflowInspectorAnchor(focusRequest.focusId)
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      window.cancelAnimationFrame(secondFrame)
    }
  }, [focusRequest, selectedNodeId])

  if (selectedNodeId === null) return null
  const node = definition.nodes.find((n) => n.id === selectedNodeId)
  if (node === undefined) return null
  const headingId = workflowInspectorHeadingId(node.id)
  const ports = computePorts(node, agentLookup, definition, workflowByRef)
  const displayTitle = nodeTitle(node, agentLookup)

  // PreviewPane only renders prompt-template assembly for agent kinds; other
  // kinds previously got a disabled tab + "preview only available for agents"
  // muted message. Hiding the tab entirely (per user feedback) drops the
  // dead surface and avoids the implicit "this is greyed out for a reason"
  // confusion. Force the active tab back to edit when previewing isn't
  // available so a stale `tab === 'preview'` from a prior agent selection
  // doesn't render an empty pane.
  const hasPreview =
    node.kind === 'agent-single' || node.kind === 'call-workgroup' || node.kind === 'review'
  const activeTab: Tab = !hasPreview ? 'edit' : tab
  const inspectorTabs: Array<TabDef<Tab>> = [
    { key: 'edit', label: t('inspector.tabEdit') },
    ...(hasPreview ? [{ key: 'preview', label: t('inspector.tabPreview') } as TabDef<Tab>] : []),
  ]

  function patch(next: WorkflowNode, meta: InspectorChangeMeta) {
    const nodes = definition.nodes.map((n) => (n.id === next.id ? next : n))
    commitDefinition({ ...definition, nodes }, meta)
  }

  function commitDefinition(next: WorkflowDefinition, meta: InspectorChangeMeta) {
    const result = applyWorkflowTransition(
      definition,
      { kind: 'replace-definition', next },
      semanticContext,
    )
    publishTransition(result, meta)
  }

  function commitTransition(transition: WorkflowTransition, meta: InspectorChangeMeta) {
    const result = applyWorkflowTransition(definition, transition, semanticContext)
    publishTransition(result, meta)
  }

  function publishTransition(result: WorkflowTransitionResult, meta: InspectorChangeMeta) {
    const blocked =
      result.next === definition &&
      result.warnings.some(
        (warning) =>
          ('action' in warning && warning.action === 'abort') ||
          warning.code === 'connection-plan-context-stale' ||
          warning.code === 'connection-plan-graph-stale',
      )
    setTransitionNotice(
      blocked
        ? t('canvas.referenceChangeBlocked')
        : result.warnings.length > 0
          ? t('canvas.referencesPruned', { n: result.warnings.length })
          : null,
    )
    if (!blocked) onChange(result.next, meta)
  }

  function closeHistoryMerge(meta: InspectorChangeMeta) {
    onChange(definition, meta)
  }

  return (
    <div
      className={chrome === 'rail' ? 'inspector' : 'inspector-content'}
      data-inspector-content="node"
    >
      {chrome === 'rail' ? (
        <header className="inspector__header">
          <div>
            <div id={headingId} className="inspector__title" tabIndex={-1}>
              {displayTitle}
            </div>
            <div className="inspector__summary">
              {t('inspector.nodePortSummary', {
                inputs: ports.inputs.length,
                outputs: ports.outputs.length,
              })}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inspector__close"
            aria-label={t('inspector.closeAria')}
          >
            ×
          </button>
        </header>
      ) : (
        <div id={headingId} className="sr-only" tabIndex={-1}>
          {displayTitle}
        </div>
      )}
      {chrome === 'content' && onConnect !== undefined && ports.outputs.length > 0 ? (
        <div className="inspector__primary-actions">
          <button
            type="button"
            className="btn btn--primary"
            data-testid="inspector-connect-next"
            onClick={(event) => onConnect(node.id, event.currentTarget)}
          >
            {t('editor.nodeActions.connectNext')}
          </button>
        </div>
      ) : null}
      <details className="inspector__technical inspector__technical--node">
        <summary>{t('agentForm.technicalDetailsSummary')}</summary>
        <dl>
          <dt>{t('inspector.technicalKind')}</dt>
          <dd>
            <code>{node.kind}</code>
          </dd>
          <dt>{t('inspector.technicalId')}</dt>
          <dd className="inspector__technical-id">
            <code>{node.id}</code>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => void copyText(node.id)}
            >
              {t('editor.nodeActions.copy')}
            </button>
          </dd>
        </dl>
      </details>
      <FeedbackStack variant="section">
        {transitionNotice !== null && (
          <NoticeBanner tone="warning" size="compact">
            {transitionNotice}
          </NoticeBanner>
        )}
      </FeedbackStack>
      <TabBar<Tab>
        variant="inspector"
        tabs={inspectorTabs}
        active={activeTab}
        onSelect={setTab}
        ariaLabelledBy={headingId}
        idPrefix={NODE_INSPECTOR_TAB_PREFIX}
      />
      <div className="inspector__body">
        {inspectorTabs.map(({ key }) => {
          const ids = tabDomIds(NODE_INSPECTOR_TAB_PREFIX, key)
          const active = key === activeTab
          return (
            <div
              key={key}
              role="tabpanel"
              id={ids.panelId}
              aria-labelledby={ids.tabId}
              hidden={!active}
            >
              {active && key === 'edit' && (
                <EditForm
                  // Inspector branches own transient UI (for example the
                  // script full-screen Dialog). A same-kind selection change
                  // would otherwise reuse that state while every callback now
                  // points at the newly selected node, silently retargeting an
                  // already-open editor. Node identity is the session boundary.
                  key={node.id}
                  node={node}
                  agents={agents}
                  definition={definition}
                  workflowId={workflowId}
                  triggerContracts={triggerContracts}
                  onPatch={patch}
                  onCommitDef={commitDefinition}
                  onTransition={commitTransition}
                  onHistoryBoundary={closeHistoryMerge}
                />
              )}
              {active && key === 'preview' && (
                <PreviewPane node={node} agents={agents} definition={definition} />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Edit tab — registry dispatch
// ---------------------------------------------------------------------------

function EditForm(props: EditProps) {
  const KindEdit = (KIND_INSPECTORS as Record<string, FC<EditProps>>)[props.node.kind] as
    | FC<EditProps>
    | undefined
  // Unknown kind (stale/corrupt snapshot): the historical switch fell
  // through and rendered nothing — keep that explicit.
  if (KindEdit === undefined) return null
  return <KindEdit {...props} />
}

// ---------------------------------------------------------------------------
// Preview tab
// ---------------------------------------------------------------------------

interface PreviewProps {
  node: WorkflowNode
  agents: Agent[]
  definition: WorkflowDefinition
}

function PreviewPane({ node, agents, definition }: PreviewProps) {
  if (node.kind === 'call-workgroup') {
    return <CallWorkgroupGoalPreview node={node} definition={definition} />
  }
  if (node.kind === 'review') return <ReviewCommentTemplatePreview node={node} />
  if (node.kind !== 'agent-single') return null
  // RFC-223 (PR-3a impl-gate H3): resolve for preview id-first and FAIL CLOSED —
  // every persisted node resolves ONLY by its agentId (no mutable-name
  // fallback that an ABA rename+recreate could mis-bind).
  const rec = node as Record<string, unknown>
  const agentId =
    typeof rec.agentId === 'string' && rec.agentId.length > 0 ? rec.agentId : undefined
  const agent = agentId !== undefined ? agents.find((a) => a.id === agentId) : undefined
  const template = (node as Record<string, unknown>).promptTemplate as string | undefined
  const ports = computePorts(
    node,
    buildNodeAgentLookup(agents, (a) => a),
    definition,
  )
  return (
    <PromptPreview
      template={template ?? ''}
      inputPorts={ports.inputs}
      outputs={agent?.outputs ?? []}
      outputKinds={agent?.outputKinds}
      branchPorts={agent?.branchPorts}
    />
  )
}

function CallWorkgroupGoalPreview({
  node,
  definition,
}: {
  node: WorkflowNode
  definition: WorkflowDefinition
}) {
  const { t } = useTranslation()
  const [withWebhookContext, setWithWebhookContext] = useState(true)
  const template = (node as Record<string, unknown>).goalTemplate
  const inputPorts = [
    ...new Set(
      definition.edges
        .filter((edge) => edge.target.nodeId === node.id)
        .map((edge) => edge.target.portName),
    ),
  ]
  const inputs = Object.fromEntries(inputPorts.map((port) => [port, `<sample ${port}>`]))
  const result = renderCallWorkgroupGoalTemplate({
    template: typeof template === 'string' ? template : '',
    inputs,
    builtins: {
      __repo_path__: '<child.worktreePath>',
      __base_branch__: '<child.baseBranch>',
      __task_id__: '<parent.taskId>',
      __node_id__: node.id,
      __iteration__: '0',
      __shard_key__: '',
      __repo_count__: '1',
      __repo_names__: '(root)',
      __repos__: '- (root): <child.worktreePath>',
    },
    triggerContext: withWebhookContext ? sampleWebhookTriggerContext() : null,
  })
  return (
    <div className="prompt-preview">
      <Switch
        checked={withWebhookContext}
        onChange={setWithWebhookContext}
        label={t('promptPreview.webhookSample')}
        data-testid="goal-preview-webhook-context"
      />
      <p className="muted">{t('promptPreview.webhookSampleHint')}</p>
      <pre
        className="prompt-preview__pre"
        data-testid={result.ok ? 'goal-preview-rendered' : 'goal-preview-error'}
      >
        {result.ok ? result.value : result.code}
      </pre>
    </div>
  )
}

function ReviewCommentTemplatePreview({ node }: { node: WorkflowNode }) {
  const { t } = useTranslation()
  const [withWebhookContext, setWithWebhookContext] = useState(true)
  const template = (node as Record<string, unknown>).commentInjectTemplate
  let value: string
  let ok = true
  try {
    value = renderUserPrompt({
      promptTemplate: '{{__review_comments__}}',
      inputs: {},
      triggerContext: withWebhookContext ? sampleWebhookTriggerContext() : null,
      meta: {
        repoPath: '<task.worktreePath>',
        baseBranch: '<task.baseBranch>',
        taskId: '<task.id>',
        nodeId: node.id,
      },
      reviewContext: {
        comments: '<sample review comments>',
        ...(typeof template === 'string' && template.trim().length > 0
          ? { commentInjectTemplate: template }
          : {}),
      },
      agentOutputs: [],
      envelopeNonce: 'PREVIEW',
    })
  } catch (error) {
    ok = false
    value = error instanceof Error ? error.message : String(error)
  }
  return (
    <div className="prompt-preview">
      <Switch
        checked={withWebhookContext}
        onChange={setWithWebhookContext}
        label={t('promptPreview.webhookSample')}
        data-testid="review-preview-webhook-context"
      />
      <p className="muted">{t('promptPreview.webhookSampleHint')}</p>
      <pre
        className="prompt-preview__pre"
        data-testid={ok ? 'review-preview-rendered' : 'review-preview-error'}
      >
        {value}
      </pre>
    </div>
  )
}
