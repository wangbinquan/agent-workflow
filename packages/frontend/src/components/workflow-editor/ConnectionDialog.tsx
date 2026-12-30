import {
  REVIEW_INPUT_PORT_NAME,
  inputPortPolicyOf,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
  CROSS_CLARIFY_OUT_TO_DESIGNER_PORT,
} from '@agent-workflow/shared'
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../Dialog'
import { Field, TextInput } from '../Form'
import { useManagedLiveRegion } from '../ManagedLiveRegion'
import { Select, type SelectOption } from '../Select'
import { isStrayClarifyChannelDrop } from '@/lib/canvas/crossClarifyDragHelper'
import { existingInputPorts, nextFreeInputPort } from '../canvas/dropTarget'
import {
  inputPortChoices,
  planWorkflowConnection,
  portsInContext,
  preferredClosedPort,
  workflowConnectionDefinitionRevision,
  type ConnectionPlan,
  type ConnectionRequest,
  type InputPortChoices,
  type WorkflowSemanticContext,
} from '../../lib/workflow-connection-plan'

type SuccessfulConnectionPlan = Extract<ConnectionPlan, { ok: true }>

export interface ConnectionDialogProps {
  open: boolean
  definition: WorkflowDefinition
  semanticContext: WorkflowSemanticContext
  /** Why the current user may not wire into this node kind; null when they may. */
  targetDisabledReason: (kind: string) => string | null
  sourceNodeId: string
  /**
   * With `replaceEdgeId`: this and the two targets below are the ends that edge has now, and
   * undefined once the edge is gone.
   */
  sourcePortName?: string
  /** Existing generic edge replaced atomically by this connection plan. */
  replaceEdgeId?: string
  initialTargetNodeId?: string
  initialTargetPortName?: string
  onApply: (plan: SuccessfulConnectionPlan, targetNodeId: string) => boolean
  onClose: () => void
  triggerRef?: RefObject<HTMLElement | null>
  restoreFocusFallbackRef?: RefObject<HTMLElement | null>
}

type TargetMode = 'new' | 'reuse'
type FanoutRole = 'shard' | 'broadcast'
interface NewNameChoice {
  /** null: given up for the default name. */
  typed: string | null
  chosenOn: string
  /** The target the user has picked since; a typed name goes along to it. */
  carriedTo: string | null
  /** Typed while another endpoint fed the wrapper parameter of this name: the preview said so. */
  replacesParameter: boolean
}
/** The definition and, in a reconnect, the ends its edge has there. */
type ConnectionGraph = Pick<
  ConnectionDialogProps,
  'definition' | 'sourcePortName' | 'initialTargetNodeId' | 'initialTargetPortName'
>

interface EdgeEnds {
  sourcePortName: string
  targetNodeId: string
  targetPortName: string
}

interface FanoutBoundarySelection {
  direction: 'input' | 'output'
  wrapperNodeId: string
}

function nodeLabel(node: WorkflowNode): string {
  const raw = node as unknown as Record<string, unknown>
  const candidate = raw.label ?? raw.name ?? raw.agentName
  return typeof candidate === 'string' && candidate.trim() !== ''
    ? `${candidate} (${node.id})`
    : `${node.id} · ${node.kind}`
}

function portNames(
  definition: WorkflowDefinition,
  node: WorkflowNode | undefined,
  context: WorkflowSemanticContext,
): string[] {
  if (node === undefined) return []
  const declared = portsInContext(node, definition, context)
  const names = [...declared.dataOutputs, ...declared.systemOutputs].map((port) => port.name)
  for (const edge of definition.edges) {
    if (edge.source.nodeId === node.id && !names.includes(edge.source.portName)) {
      names.push(edge.source.portName)
    }
  }
  return names
}

function directWrapperParent(
  definition: WorkflowDefinition,
  nodeId: string,
): WorkflowNode | undefined {
  return definition.nodes.find((node) => {
    if (
      node.kind !== 'wrapper-git' &&
      node.kind !== 'wrapper-loop' &&
      node.kind !== 'wrapper-fanout'
    ) {
      return false
    }
    const nodeIds = (node as Record<string, unknown>).nodeIds
    return Array.isArray(nodeIds) && nodeIds.includes(nodeId)
  })
}

function fanoutBoundarySelection(
  definition: WorkflowDefinition,
  sourceNode: WorkflowNode | undefined,
  targetNode: WorkflowNode | undefined,
): FanoutBoundarySelection | null {
  if (sourceNode === undefined || targetNode === undefined) return null
  const sourceParent = directWrapperParent(definition, sourceNode.id)
  const targetParent = directWrapperParent(definition, targetNode.id)
  if (targetParent?.kind === 'wrapper-fanout' && sourceParent?.id !== targetParent.id) {
    return { direction: 'input', wrapperNodeId: targetParent.id }
  }
  if (sourceParent?.kind === 'wrapper-fanout' && targetParent?.id !== sourceParent.id) {
    return { direction: 'output', wrapperNodeId: sourceParent.id }
  }
  return null
}

function requestForSelection(fields: {
  definition: WorkflowDefinition
  sourceNode: WorkflowNode | undefined
  sourcePortName: string
  targetNode: WorkflowNode | undefined
  targetPortName: string
  mode: TargetMode
  fanoutKind: string
  fanoutRole: FanoutRole
  edgeId?: string
}): ConnectionRequest | null {
  const { sourceNode, targetNode } = fields
  if (sourceNode === undefined || targetNode === undefined) return null

  const boundary = fanoutBoundarySelection(fields.definition, sourceNode, targetNode)
  if (boundary?.direction === 'input') {
    return {
      kind: 'fanout-boundary-input',
      wrapperNodeId: boundary.wrapperNodeId,
      outerEndpoint: { nodeId: sourceNode.id, portName: fields.sourcePortName },
      innerEndpoint: { nodeId: targetNode.id, portName: fields.targetPortName },
      port: {
        portName: fields.targetPortName,
        kind: fields.fanoutKind,
        role: fields.fanoutRole,
      },
    }
  }
  if (boundary?.direction === 'output') {
    return {
      kind: 'fanout-boundary-output',
      wrapperNodeId: boundary.wrapperNodeId,
      innerEndpoint: { nodeId: sourceNode.id, portName: fields.sourcePortName },
      outerEndpoint: { nodeId: targetNode.id, portName: fields.targetPortName },
      port: { portName: fields.sourcePortName, kind: fields.fanoutKind },
    }
  }

  if (
    (sourceNode.kind === 'agent-single' && targetNode.kind === 'clarify') ||
    (sourceNode.kind === 'clarify' && targetNode.kind === 'agent-single')
  ) {
    return {
      kind: 'clarify-questioner',
      questionerNodeId: sourceNode.kind === 'agent-single' ? sourceNode.id : targetNode.id,
      clarifyNodeId: sourceNode.kind === 'clarify' ? sourceNode.id : targetNode.id,
    }
  }

  if (
    (sourceNode.kind === 'agent-single' && targetNode.kind === 'clarify-cross-agent') ||
    (sourceNode.kind === 'clarify-cross-agent' && targetNode.kind === 'agent-single')
  ) {
    // RFC-317 T59（NK-03）—— 端口名改 import 共享常量。
    if (
      sourceNode.kind === 'clarify-cross-agent' &&
      fields.sourcePortName === CROSS_CLARIFY_OUT_TO_DESIGNER_PORT
    ) {
      return {
        kind: 'cross-designer',
        crossClarifyNodeId: sourceNode.id,
        designerNodeId: targetNode.id,
      }
    }
    return {
      kind: 'cross-questioner',
      questionerNodeId: sourceNode.kind === 'agent-single' ? sourceNode.id : targetNode.id,
      crossClarifyNodeId: sourceNode.kind === 'clarify-cross-agent' ? sourceNode.id : targetNode.id,
    }
  }

  return {
    kind: 'generic',
    source: { nodeId: sourceNode.id, portName: fields.sourcePortName },
    targetNodeId: targetNode.id,
    target: { mode: fields.mode, portName: fields.targetPortName },
    ...(fields.edgeId !== undefined ? { edgeId: fields.edgeId } : {}),
  }
}

function compatibilityTone(plan: ConnectionPlan | null): string {
  if (plan === null || !plan.ok) return 'danger'
  return plan.compatibility === 'compatible'
    ? 'success'
    : plan.compatibility === 'unknown'
      ? 'attention'
      : 'danger'
}

function endsOfReplacedEdge(
  { sourcePortName, initialTargetNodeId, initialTargetPortName }: ConnectionGraph,
  replaceEdgeId: string | undefined,
): EdgeEnds | null {
  return replaceEdgeId === undefined ||
    sourcePortName === undefined ||
    initialTargetNodeId === undefined ||
    initialTargetPortName === undefined
    ? null
    : {
        sourcePortName,
        targetNodeId: initialTargetNodeId,
        targetPortName: initialTargetPortName,
      }
}

/** The planner refuses these names on an ordinary edge, whatever the target. */
function isChannelInputName(portName: string): boolean {
  return isStrayClarifyChannelDrop({ sourceHandle: null, targetHandle: portName })
}

/** Not to a node that is shown only because the picked one has been deleted. */
const appliesTo = (choice: NewNameChoice, nodeId: string): boolean =>
  choice.chosenOn === nodeId || choice.carriedTo === nodeId

const defaultNameOn = (nodeId: string): NewNameChoice => ({
  typed: null,
  chosenOn: nodeId,
  carriedTo: null,
  replacesParameter: false,
})

function defaultInputName(takenNames: readonly string[], desired: string): string {
  return nextFreeInputPort(
    isChannelInputName(desired) ? [...takenNames, desired] : takenNames,
    desired,
  )
}

const sameEnds = (left: WorkflowEdge, right: WorkflowEdge): boolean =>
  left.source.nodeId === right.source.nodeId &&
  left.source.portName === right.source.portName &&
  left.target.nodeId === right.target.nodeId &&
  left.target.portName === right.target.portName

export function ConnectionDialog(props: ConnectionDialogProps) {
  const { t } = useTranslation()
  const managedLiveRegion = useManagedLiveRegion()
  // Another tab may delete the edge that is being reconnected, or a node at one of its ends. The
  // dialog then keeps showing the graph that had the edge last, so no end jumps, and only says why it
  // cannot be submitted.
  const edgeGone =
    props.replaceEdgeId !== undefined &&
    !props.definition.edges.some((edge) => edge.id === props.replaceEdgeId)
  const [lastGraph, setLastGraph] = useState<ConnectionGraph>(props)
  const shownGraph = edgeGone ? lastGraph : props
  const { definition } = shownGraph
  const planningDefinition = useMemo(
    () =>
      props.replaceEdgeId === undefined
        ? definition
        : {
            ...definition,
            edges: definition.edges.filter((edge) => edge.id !== props.replaceEdgeId),
          },
    [definition, props.replaceEdgeId],
  )
  const replacedEdge = useMemo(
    () => definition.edges.find((edge) => edge.id === props.replaceEdgeId),
    [definition.edges, props.replaceEdgeId],
  )
  const sourceNode = useMemo(
    () => planningDefinition.nodes.find((node) => node.id === props.sourceNodeId),
    [planningDefinition.nodes, props.sourceNodeId],
  )
  const targetNodes = useMemo(
    () => planningDefinition.nodes.filter((node) => node.id !== props.sourceNodeId),
    [planningDefinition.nodes, props.sourceNodeId],
  )

  // Only what the user picked or typed in this opening is state (null: nothing yet); the rest is
  // derived, so a refreshed definition or inventory recomputes defaults and never overwrites a
  // choice. A choice on the target side also picks the target node it was made on: another tab may
  // move the edge, and mode or input name mean something else on another node.
  const [pickedSourcePort, setPickedSourcePort] = useState<string | null>(null)
  const [pickedTargetNodeId, setPickedTargetNodeId] = useState<string | null>(null)
  const [chosenMode, setChosenMode] = useState<TargetMode>('new')
  // null: untouched, a reconnected edge keeps its name.
  const [newName, setNewName] = useState<NewNameChoice | null>(null)
  const [pickedPortName, setPickedPortName] = useState<string | null>(null)
  const [typedFanoutKind, setTypedFanoutKind] = useState<{ port: string; kind: string } | null>(
    null,
  )
  const [fanoutRole, setFanoutRole] = useState<FanoutRole>('shard')

  // Not a choice: the target shown last, where the next new connection opens.
  const [shownTargetNodeId, setShownTargetNodeId] = useState<string | null>(null)

  // The dialog stays mounted between uses, so every opening starts over; the target node and the
  // fan-out role alone carry over. Closing is recorded too, or reopening the same node would look
  // like the same opening. Compared during render: no frame shows the previous choices.
  const openingKey = props.open
    ? JSON.stringify([props.sourceNodeId, props.replaceEdgeId ?? null])
    : null
  const [lastOpeningKey, setLastOpeningKey] = useState(openingKey)
  if (openingKey !== lastOpeningKey) {
    setLastOpeningKey(openingKey)
    if (openingKey !== null) {
      setPickedSourcePort(null)
      setPickedTargetNodeId(null)
      setChosenMode('new')
      setNewName(null)
      setPickedPortName(null)
      setTypedFanoutKind(null)
      setLastGraph(props)
    }
  } else if (!edgeGone && props.definition !== lastGraph.definition) {
    setLastGraph(props)
  }
  const ends = endsOfReplacedEdge(shownGraph, props.replaceEdgeId)

  const targetNodeId =
    [pickedTargetNodeId, ends?.targetNodeId ?? props.initialTargetNodeId, shownTargetNodeId].find(
      (id) => id != null && targetNodes.some((node) => node.id === id),
    ) ??
    targetNodes[0]?.id ??
    ''
  // The render that starts an opening still holds the choices of the one before.
  if (props.open && openingKey === lastOpeningKey && targetNodeId !== shownTargetNodeId) {
    setShownTargetNodeId(targetNodeId)
  }
  const pinTargetNode = () => setPickedTargetNodeId(targetNodeId)
  // Once the picked node is deleted another one is shown, and mode and input were not chosen there.
  const madeOnShownTarget = pickedTargetNodeId === targetNodeId

  // From the full definition: the edge being reconnected is still there, so its source port is
  // listed even when the node no longer declares it.
  const sourcePorts = useMemo(
    () => portNames(definition, sourceNode, props.semanticContext),
    [definition, props.semanticContext, sourceNode],
  )
  const sourceSelectRef = useRef<HTMLButtonElement | null>(null)

  const targetNode = useMemo(
    () => targetNodes.find((node) => node.id === targetNodeId),
    [targetNodeId, targetNodes],
  )
  const reusablePorts = useMemo(
    () => (targetNode === undefined ? [] : existingInputPorts(planningDefinition, targetNode)),
    [planningDefinition, targetNode],
  )
  const boundary = useMemo(
    () => fanoutBoundarySelection(planningDefinition, sourceNode, targetNode),
    [planningDefinition, sourceNode, targetNode],
  )

  // Kinds without inputs keep the free text field; the planner is what rejects them.
  const choices = useMemo<InputPortChoices>(
    () =>
      targetNode === undefined || inputPortPolicyOf(targetNode.kind) === 'none'
        ? 'open'
        : inputPortChoices(targetNode, planningDefinition, props.semanticContext),
    [planningDefinition, props.semanticContext, targetNode],
  )

  const sourcePortName =
    [pickedSourcePort, ends?.sourcePortName ?? props.sourcePortName].find(
      (name) => name != null && sourcePorts.includes(name),
    ) ??
    sourcePorts[0] ??
    ''
  const desired = sourcePortName === '' ? 'input' : sourcePortName
  // "Reuse" replaces what feeds its input, so it holds for the input it was chosen on and for no
  // other: while that one is missing, the dialog shows what it would show untouched.
  const reuseChosen = madeOnShownTarget && chosenMode === 'reuse'
  const mode: TargetMode =
    choices !== 'open' ||
    (reuseChosen && pickedPortName !== null && reusablePorts.includes(pickedPortName))
      ? 'reuse'
      : 'new'

  // Going into a fan-out wrapper the input name is also the wrapper's parameter name, and connecting
  // removes every edge that lands on the wrapper under it, a member's promoted output included: no
  // name the user did not choose may be one that another endpoint lands on.
  const othersParameters = useMemo(
    () =>
      boundary?.direction === 'input'
        ? planningDefinition.edges
            .filter(
              (edge) =>
                edge.target.nodeId === boundary.wrapperNodeId &&
                (edge.source.nodeId !== props.sourceNodeId ||
                  edge.source.portName !== sourcePortName),
            )
            .map((edge) => edge.target.portName)
        : [],
    [boundary, planningDefinition.edges, props.sourceNodeId, sourcePortName],
  )
  const takenNames = [...reusablePorts, ...othersParameters]
  const defaultNewName = defaultInputName(takenNames, desired)

  // Across a fan-out boundary the planner puts the edge in the place of others: on the way out,
  // whatever feeds the outside input (a declared one keeps them, see `plan`); on the way in, what
  // lands on the parameter, and another parameter handed to the same input.
  const landingReplacesOthers = (portName: string): boolean =>
    boundary?.direction === 'output'
      ? choices === 'open' && reusablePorts.includes(portName)
      : boundary?.direction === 'input' &&
        (othersParameters.includes(portName) ||
          planningDefinition.edges.some(
            (edge) =>
              edge.boundary === 'wrapper-input' &&
              edge.target.nodeId === targetNodeId &&
              edge.target.portName === portName &&
              edge.source.portName !== portName,
          ))
  // The input the reconnected edge lands on, while its own target is selected. Other edges landing
  // there feed the same input next to it: the name is not taken, and the edge stays put, except
  // where staying would push those edges out.
  const ownInput = ends !== null && ends.targetNodeId === targetNodeId ? ends.targetPortName : null
  const ownPortName = ownInput !== null && !landingReplacesOthers(ownInput) ? ownInput : null

  // On another target the edge's name comes along only from where any name is legal: a review's or a
  // child workflow's port name means nothing elsewhere.
  function carriedPortName(): string | null {
    if (ends === null || ownInput !== null) return null
    const { targetPortName } = ends
    const ownTarget = definition.nodes.find((node) => node.id === ends.targetNodeId)
    return ownTarget !== undefined &&
      inputPortPolicyOf(ownTarget.kind) === 'edge-named' &&
      !takenNames.includes(targetPortName) &&
      !isChannelInputName(targetPortName)
      ? targetPortName
      : null
  }

  function currentTargetPort(): string {
    const picked = madeOnShownTarget ? pickedPortName : null
    if (choices === 'unresolved') return picked ?? ownInput ?? desired
    if (choices !== 'open') {
      // Across a fan-out boundary the planner takes every name.
      const accepted =
        boundary === null ? choices.filter((name) => !isChannelInputName(name)) : choices
      return (
        (picked !== null && choices.includes(picked) ? picked : undefined) ??
        (ownPortName !== null && choices.includes(ownPortName) ? ownPortName : undefined) ??
        preferredClosedPort(accepted, takenNames, sourcePortName) ??
        preferredClosedPort(choices, takenNames, sourcePortName) ??
        defaultNewName
      )
    }
    if (mode === 'reuse') return picked ?? ''
    if (newName !== null && !reuseChosen && appliesTo(newName, targetNodeId)) {
      return newName.typed ?? defaultNewName
    }
    return ownPortName ?? carriedPortName() ?? defaultNewName
  }
  const targetPortName = currentTargetPort()

  const declaredFanoutKind = useMemo(
    () =>
      sourceNode === undefined
        ? undefined
        : portsInContext(sourceNode, planningDefinition, props.semanticContext).dataOutputs.find(
            (port) => port.name === sourcePortName,
          )?.kind,
    [planningDefinition, props.semanticContext, sourceNode, sourcePortName],
  )
  const fanoutKind =
    typedFanoutKind?.port === sourcePortName
      ? typedFanoutKind.kind
      : (declaredFanoutKind ?? 'string')

  // A typed name that is empty or meanwhile taken on the target gives way to the default. Never on
  // typing: reacting to the typed name itself would refill the field while it is edited.
  useEffect(() => {
    setNewName((current) => {
      if (current === null || current.typed === null || !appliesTo(current, targetNodeId)) {
        return current
      }
      const { typed } = current
      const knowinglyReplaced = current.replacesParameter && current.chosenOn === targetNodeId
      const taken =
        typed !== ownPortName &&
        (reusablePorts.includes(typed) || (othersParameters.includes(typed) && !knowinglyReplaced))
      return typed === '' || taken ? defaultNameOn(targetNodeId) : current
    })
  }, [othersParameters, ownPortName, reusablePorts, sourcePortName, targetNodeId])

  const request = useMemo(
    () =>
      requestForSelection({
        definition: planningDefinition,
        sourceNode,
        sourcePortName,
        targetNode,
        targetPortName,
        mode,
        fanoutKind,
        fanoutRole,
        edgeId: props.replaceEdgeId,
      }),
    [
      fanoutKind,
      fanoutRole,
      mode,
      planningDefinition,
      props.replaceEdgeId,
      sourceNode,
      sourcePortName,
      targetNode,
      targetPortName,
    ],
  )
  // A closed target is always wired as "reuse", which replaces. On the input the edge already lands
  // on that would remove edges nobody touched: a declared input may be fed by several (a review may
  // not).
  const staysOnDeclaredInput =
    targetNode !== undefined &&
    inputPortPolicyOf(targetNode.kind) === 'declared' &&
    targetPortName === ownInput
  const plan = useMemo(() => {
    if (request === null || edgeGone) return null
    const candidate = planWorkflowConnection(planningDefinition, request, props.semanticContext)
    const replaceEdgeId = props.replaceEdgeId
    if (candidate.ok !== true || replaceEdgeId === undefined) return candidate
    // An edge the plan adds again with the same two ends has to go, or it would be there twice.
    const besideOwn = new Set(
      staysOnDeclaredInput
        ? planningDefinition.edges
            .filter(
              (edge) =>
                edge.target.nodeId === targetNodeId &&
                edge.target.portName === targetPortName &&
                !candidate.addEdges.some((added) => sameEnds(added, edge)),
            )
            .map((edge) => edge.id)
        : [],
    )
    const replaced = (edgeIds: readonly string[]) => [
      ...new Set([...edgeIds.filter((id) => !besideOwn.has(id)), replaceEdgeId]),
    ]
    return {
      ...candidate,
      definitionRevision: workflowConnectionDefinitionRevision(definition),
      removeEdgeIds: replaced(candidate.removeEdgeIds),
      preview: {
        ...candidate.preview,
        replacedEdgeIds: replaced(candidate.preview.replacedEdgeIds),
      },
    }
  }, [
    definition,
    edgeGone,
    planningDefinition,
    props.replaceEdgeId,
    props.semanticContext,
    request,
    staysOnDeclaredInput,
    targetNodeId,
    targetPortName,
  ])

  const sourceOptions: SelectOption<string>[] = sourcePorts.map((portName) => ({
    value: portName,
    label: portName,
  }))
  const targetOptions: SelectOption<string>[] = targetNodes.map((node) => ({
    value: node.id,
    label: nodeLabel(node),
  }))
  const reusableNames =
    choices === 'open' ? reusablePorts : choices === 'unresolved' ? [targetPortName] : choices
  const reuseOptions: SelectOption<string>[] = reusableNames.map((portName) => ({
    value: portName,
    label: portName,
  }))
  const isDomainChannel =
    targetNode?.kind === 'clarify' ||
    targetNode?.kind === 'clarify-cross-agent' ||
    sourceNode?.kind === 'clarify' ||
    sourceNode?.kind === 'clarify-cross-agent'

  // 'none' and the clarify kinds have no names to list either, but the planner explains those.
  const declaredPortsHint =
    targetNode === undefined || inputPortPolicyOf(targetNode.kind) !== 'declared'
      ? undefined
      : choices === 'unresolved'
        ? t('editor.connectionDialog.declaredPortsUnresolved')
        : choices.length === 0
          ? t('editor.connectionDialog.declaredPortsEmpty')
          : undefined
  // Reconnecting also takes the inbound edge away from its present target.
  const replacedTarget = definition.nodes.find((node) => node.id === replacedEdge?.target.nodeId)
  const reasonFor = (node: WorkflowNode | undefined) =>
    node === undefined ? null : props.targetDisabledReason(node.kind)
  const blockReason = edgeGone
    ? t('editor.connectionDialog.replacedEdgeGone')
    : (reasonFor(targetNode) ?? reasonFor(replacedTarget) ?? declaredPortsHint ?? null)
  // The plan can be compatible while something else blocks: button, text and tone all follow
  // blockReason, so a refusal is never shown as a success.
  const canSubmit = blockReason === null && plan?.ok === true && plan.compatibility === 'compatible'

  const compatibilityLabel =
    plan === null
      ? t('editor.connectionDialog.incomplete')
      : !plan.ok
        ? plan.reason.message
        : t(`editor.connectionDialog.compatibility.${plan.compatibility}`)
  const compatibilityText = blockReason ?? compatibilityLabel
  const tone = blockReason !== null ? 'attention' : compatibilityTone(plan)
  const previewTargetPort = isDomainChannel
    ? t('editor.connectionDialog.domainChannel')
    : targetPortName

  useEffect(() => {
    if (props.open && managedLiveRegion !== null) {
      managedLiveRegion.announce(compatibilityText)
    }
  }, [compatibilityText, managedLiveRegion, props.open])

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title={t('editor.connectionDialog.title')}
      size="md"
      initialFocusRef={sourceSelectRef}
      triggerRef={props.triggerRef}
      restoreFocusFallbackRef={props.restoreFocusFallbackRef}
      panelClassName="connection-dialog"
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            data-testid="connection-submit"
            disabled={!canSubmit}
            onClick={() => {
              if (!canSubmit) return
              if (props.onApply(plan, targetNodeId)) props.onClose()
            }}
          >
            {t('editor.connectionDialog.apply')}
          </button>
        </>
      }
    >
      <div className="connection-dialog__form">
        <Field label={t('editor.connectionDialog.sourcePort')}>
          <Select
            value={sourcePortName}
            options={sourceOptions}
            onChange={setPickedSourcePort}
            triggerRef={sourceSelectRef}
            data-testid="connection-source-port"
            ariaLabel={t('editor.connectionDialog.sourcePort')}
          />
        </Field>

        <Field label={t('editor.connectionDialog.targetNode')}>
          <Select
            value={targetNodeId}
            options={targetOptions}
            onChange={(value) => {
              // The list also reports the node that is already selected.
              if (value === targetNodeId) return
              setPickedTargetNodeId(value)
              setPickedPortName(null)
              setChosenMode('new')
              setNewName((current) =>
                current === null || current.typed === null
                  ? null
                  : { ...current, carriedTo: value },
              )
            }}
            searchable
            data-testid="connection-target-node"
            ariaLabel={t('editor.connectionDialog.targetNode')}
          />
        </Field>

        {boundary !== null && (
          <div className="connection-dialog__boundary" data-testid="connection-fanout-boundary">
            <strong>
              {boundary.direction === 'input'
                ? t('editor.connectionDialog.fanoutInput')
                : t('editor.connectionDialog.fanoutOutput')}
            </strong>
            <span>
              {t('editor.connectionDialog.fanoutEndpoint', {
                wrapper: boundary.wrapperNodeId,
                inner:
                  boundary.direction === 'input' ? (targetNode?.id ?? '…') : props.sourceNodeId,
                outer:
                  boundary.direction === 'input' ? props.sourceNodeId : (targetNode?.id ?? '…'),
              })}
            </span>
          </div>
        )}

        {!isDomainChannel && (
          <Field label={t('editor.connectionDialog.inputMode')} group>
            <div className="connection-dialog__mode" role="group">
              <button
                type="button"
                className={mode === 'new' ? 'is-active' : undefined}
                data-testid="connection-mode-new"
                disabled={choices !== 'open'}
                aria-pressed={mode === 'new'}
                onClick={() => {
                  pinTargetNode()
                  setChosenMode('new')
                  setNewName(defaultNameOn(targetNodeId))
                }}
              >
                {t('editor.connectionDialog.newInput')}
              </button>
              <button
                type="button"
                className={mode === 'reuse' ? 'is-active' : undefined}
                data-testid="connection-mode-reuse"
                disabled={reuseOptions.length === 0}
                aria-pressed={mode === 'reuse'}
                onClick={() => {
                  // A closed target has no other mode, so this button is already the pressed one
                  // there: clicking it chooses nothing.
                  if (choices !== 'open') return
                  pinTargetNode()
                  setChosenMode('reuse')
                  setPickedPortName(reusablePorts[0] ?? null)
                }}
              >
                {t('editor.connectionDialog.reuseInput')}
              </button>
            </div>
          </Field>
        )}

        <Field label={t('editor.connectionDialog.targetPort')} hint={declaredPortsHint}>
          <div data-testid="connection-target-port">
            {targetNode?.kind === 'review' ? (
              <code>{REVIEW_INPUT_PORT_NAME}</code>
            ) : isDomainChannel ? (
              <span className="muted">{t('editor.connectionDialog.domainChannel')}</span>
            ) : mode === 'reuse' ? (
              <Select
                value={targetPortName}
                options={reuseOptions}
                onChange={(portName) => {
                  pinTargetNode()
                  setPickedPortName(portName)
                }}
                disabled={choices === 'unresolved' || reuseOptions.length === 0}
                ariaLabel={t('editor.connectionDialog.targetPort')}
              />
            ) : (
              <TextInput
                value={targetPortName}
                onChange={(typed) => {
                  pinTargetNode()
                  // "Reuse" may still be stored, from a node or an input that is gone.
                  setChosenMode('new')
                  setNewName({
                    typed,
                    chosenOn: targetNodeId,
                    carriedTo: null,
                    replacesParameter: othersParameters.includes(typed),
                  })
                }}
              />
            )}
          </div>
        </Field>

        {boundary !== null && (
          <Field label={t('editor.connectionDialog.fanoutKind')}>
            <TextInput
              value={fanoutKind}
              onChange={(kind) => setTypedFanoutKind({ port: sourcePortName, kind })}
              data-testid="connection-fanout-kind"
            />
          </Field>
        )}

        {boundary?.direction === 'input' && (
          <Field label={t('editor.connectionDialog.fanoutRole')} group>
            <div className="connection-dialog__mode" role="group">
              <button
                type="button"
                className={fanoutRole === 'shard' ? 'is-active' : undefined}
                aria-pressed={fanoutRole === 'shard'}
                data-testid="connection-fanout-role-shard"
                onClick={() => setFanoutRole('shard')}
              >
                {t('editor.connectionDialog.fanoutShard')}
              </button>
              <button
                type="button"
                className={fanoutRole === 'broadcast' ? 'is-active' : undefined}
                aria-pressed={fanoutRole === 'broadcast'}
                data-testid="connection-fanout-role-broadcast"
                onClick={() => setFanoutRole('broadcast')}
              >
                {t('editor.connectionDialog.fanoutBroadcast')}
              </button>
            </div>
          </Field>
        )}

        <div className="connection-dialog__preview" data-testid="connection-preview">
          <span>{t('editor.connectionDialog.preview')}</span>
          <code>
            {props.sourceNodeId}.{sourcePortName || '…'} → {targetNodeId || '…'}.
            {previewTargetPort || '…'}
          </code>
        </div>

        <div
          className="connection-dialog__compatibility"
          data-tone={tone}
          data-testid="connection-compatibility"
          role={managedLiveRegion === null ? 'status' : undefined}
          aria-live={managedLiveRegion === null ? 'polite' : undefined}
        >
          {compatibilityText}
        </div>

        {plan?.ok === true && plan.preview.replacedEdgeIds.length > 0 && (
          <div className="connection-dialog__replacement" data-testid="connection-replacement">
            {t('editor.connectionDialog.replaces', {
              edges: plan.preview.replacedEdgeIds.join(', '),
            })}
          </div>
        )}
        {plan?.ok === true && plan.preview.fanoutShardDemotions.length > 0 && (
          <div className="connection-dialog__replacement" data-testid="connection-fanout-demotions">
            {t('editor.connectionDialog.fanoutDemotes', {
              ports: plan.preview.fanoutShardDemotions.join(', '),
            })}
          </div>
        )}
        {plan?.ok === true && plan.warnings.length > 0 && (
          <ul className="connection-dialog__warnings">
            {plan.warnings.map((warning) => (
              <li key={warning.code}>{warning.message}</li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  )
}
