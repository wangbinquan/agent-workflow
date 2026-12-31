import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import type { WrapperDataPort } from '../../application/ports/wrapperData'
import type { WrapperScopeDriverPort } from '../../application/ports/wrapperScopeDriver'
import type {
  WrapperWorkspacePort,
  WrapperWorkspaceScene,
} from '../../application/ports/wrapperWorkspace'
import type { NodeStepOutcome } from '../../domain/nodeExecution'
import type { TaskScopeOutcome } from '../../domain/taskEngine'
import { progressOf, type WrapperProgress } from '../../domain/wrapperProgress'
import type {
  OpenWrapperGeneration,
  WrapperExecutionRequest,
  WrapperNodeKind,
  WrapperSettlement,
} from '../../domain/wrapperExecution'

export interface WrapperOutputBinding {
  readonly name: string
  readonly bind: { readonly nodeId: string; readonly portName: string }
}

/**
 * RFC-354 (schema v6) — a wrapper's RETURN VALUES are its `wrapper-output`
 * boundary edges: `body port → (wrapper, return port)`. One binding per edge,
 * in edge order (a return port bound twice keeps its first edge, the validator
 * rejects the duplicate).
 */
export function wrapperOutputBindings(
  definition: WorkflowDefinition,
  wrapperId: string,
): readonly WrapperOutputBinding[] {
  const bindings: WrapperOutputBinding[] = []
  for (const edge of definition.edges) {
    if (edge.boundary !== 'wrapper-output' || edge.target.nodeId !== wrapperId) continue
    if (bindings.some((binding) => binding.name === edge.target.portName)) continue
    bindings.push({
      name: edge.target.portName,
      bind: { nodeId: edge.source.nodeId, portName: edge.source.portName },
    })
  }
  return bindings
}

export function wrapperSettlement(
  rowStatus: Exclude<WrapperSettlement['rowStatus'], 'interrupted'>,
  outcome: NodeStepOutcome,
  errorMessage?: string,
): WrapperSettlement {
  return {
    rowStatus,
    outcome,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  }
}

/**
 * An open wrapper could not bring back what it has, or could not open its folder. It is tried again when the task goes on;
 * its folder is as it was. The wrappers around it stay open as well: what they have done so far lies in their folders only.
 */
export function wrapperBrokeOff({
  summary,
  message,
}: Pick<NodeStepOutcome, 'summary' | 'message'>): WrapperSettlement {
  return {
    rowStatus: 'interrupted',
    outcome: { kind: 'failed', summary, message, brokeOff: true },
    errorMessage: summary,
  }
}

/** How a wrapper ends when its body has failed. */
export function wrapperBodyFailed(
  node: WorkflowNode,
  { detail, brokeOff }: TaskScopeOutcome,
): WrapperSettlement {
  const message = detail?.message ?? 'inner failed'
  const summary = detail?.summary ?? `${node.kind} ${node.id} inner failed`
  return brokeOff === true
    ? wrapperBrokeOff({ summary, message })
    : wrapperSettlement('failed', { kind: 'failed', summary, message }, message)
}

/** Merges what a wrapper has in its folder; null when that is done, else how the wrapper ends. */
export async function mergeWrapper(
  workspace: Pick<WrapperWorkspacePort, 'merge'>,
  input: Parameters<WrapperWorkspacePort['merge']>[0],
): Promise<WrapperSettlement | null> {
  if (input.scene.passthrough) return null
  const label = input.node.kind === 'wrapper-loop' ? 'loop' : 'wrapper'
  const merge = await workspace.merge(input)
  switch (merge.kind) {
    case 'merged':
      return null
    case 'interrupted':
      return wrapperSettlement('canceled', {
        kind: 'canceled',
        summary: `${label} canceled`,
        message: 'merge interrupted',
      })
    case 'conflict-human':
      return wrapperSettlement('awaiting_human', {
        kind: 'awaiting_human',
        summary: `${label} merge conflict: ${merge.detail}`,
        message: 'merge-conflict',
      })
    case 'merge-failed':
      return wrapperSettlement(
        'failed',
        {
          kind: 'failed',
          summary: `${label} merge-back failed: ${merge.message}`,
          message: 'wrapper-merge-failed',
        },
        `wrapper-merge-failed:${merge.message}`,
      )
  }
}

/** What a git or loop run keeps in its progress beside what its strategy writes there. */
export function keptProgress({
  previous,
  body,
}: OpenWrapperGeneration): Pick<WrapperProgress, 'structure' | 'handedOver'> {
  const handedOver = previous === null ? undefined : progressOf(previous)?.handedOver
  return { structure: body.structure, ...(handedOver === undefined ? {} : { handedOver }) }
}

/** The run waits for what runs before it, and goes on afterwards. */
export const STEPS_ASIDE: WrapperSettlement = {
  rowStatus: 'pending',
  outcome: { kind: 'ok', summary: 'brought back what it has', message: '' },
}

/** The part of a wrapper's work that ends when it brings back what it has, as its strategy sees it. */
interface WrapperStretch<S extends { readonly scene: WrapperWorkspaceScene }> {
  /** The round that the body is in. */
  readonly iteration: number
  open(): Promise<S>
  /**
   * Writes down what the wrapper brings back (`WrapperProgress.merging`), before it is merged. `upTo`: the newest run of
   * the task (`seq`). `opened` is null when it has been merged already, because a person was at its last merge.
   */
  end(upTo: number, opened: S | null): Promise<void>
}

/**
 * Brings back what an open wrapper has in its folder, because something before it is about to run. The merges of its body
 * are ended first, and the open wrappers in it bring back what they have, into this folder. Then it is merged as at the
 * end, by the merge agent and a person where that is needed. The run goes on later, in a new folder.
 */
export async function handOverWrapper<
  K extends WrapperNodeKind,
  S extends { readonly scene: WrapperWorkspaceScene },
>(
  ports: {
    readonly data: Pick<WrapperDataPort, 'newestRunSeq'>
    readonly scopeDriver: WrapperScopeDriverPort
    readonly workspace: WrapperWorkspacePort
  },
  request: WrapperExecutionRequest<K>,
  generation: OpenWrapperGeneration<K>,
  stretch: WrapperStretch<S>,
): Promise<WrapperSettlement> {
  if (generation.previous?.mergeState === 'merged') {
    await stretch.end(await ports.data.newestRunSeq(), null)
    return STEPS_ASIDE
  }
  const opened = await stretch.open()
  const body = await ports.scopeDriver.drive({
    scope: request.scope,
    containerRunId: generation.body.runId,
    iteration: stretch.iteration,
    workspace: opened.scene,
    handOver: true,
  })
  switch (body.kind) {
    case 'ok':
      break
    case 'handoff':
      return { rowStatus: 'interrupted', outcome: { kind: 'handoff' } }
    case 'failed':
      return wrapperBodyFailed(request.node, { ...body, brokeOff: true })
    default:
      return wrapperSettlement(body.kind, {
        kind: body.kind,
        summary: body.detail?.summary ?? '',
        message: body.detail?.message ?? '',
      })
  }
  await stretch.end(await ports.data.newestRunSeq(), opened)
  const unmerged = await mergeWrapper(ports.workspace, {
    scene: opened.scene,
    runId: generation.runId,
    node: request.node,
    iteration: stretch.iteration,
  })
  if (unmerged?.outcome.kind === 'failed') return wrapperBrokeOff(unmerged.outcome)
  return unmerged ?? STEPS_ASIDE
}
