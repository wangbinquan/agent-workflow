// RFC-016: wrapper-git / wrapper-loop are now rendered as a single
// GroupWrapperNode component — a real container rectangle sized by
// wrapper.size (or computeFitBounds when absent) with inner nodes projected
// onto it via xyflow's parentId/extent='parent' contract. The previous
// 240px placeholder cards are gone; visibility of "what belongs to what"
// comes from physical containment, not a labeled chip.
//
// Loop wrappers keep the RFC-003 catch-all inbound handle as a tolerant
// drop target; the legacy named left input ports are removed — they had no
// runtime semantics in scheduler.ts and only misled users.
//
// wrapper-git's single `git_diff` output renders along the BOTTOM edge,
// centered. Right-side rendering (the shared `<PortHandles side="right">`
// path used by agent nodes) doesn't fit wrappers — the wrapper's `padding: 0`
// (required so the visible rect matches the bbox xyflow uses for child
// clipping) means the default right-handle offset of -14px pushes the dot
// outside the wrapper.
//
// RFC-354 (schema v6): a wrapper-loop's RETURN VALUES are its `wrapper-output`
// edges (body member port → loop return port), exactly like a fan-out's
// promoted outlets — so loops render the same right-side boundary rows fan-out
// does (inner target dot → label → outer source dot), plus a right-side
// catch-all (`__return__`) a member's output can be dropped on to declare a
// NEW return.

import { Handle, Position, type NodeProps } from '@xyflow/react'
import { NODE_GLYPHS } from '../nodePalette'
import { useTranslation } from 'react-i18next'
import { FANOUT_DONE_PORT_NAME } from '@agent-workflow/shared'
import { WRAPPER_KIND_LABELS } from '@/lib/node-names'
import { PortHandles } from './PortHandles'
import { INBOUND_HANDLE_ID, RETURN_HANDLE_ID, type CanvasNodeData } from './types'
import { NodeValidationBadge } from './NodeValidationBadge'
import { NodeConfigurationSummary } from './NodeConfigurationSummary'
import type { WrapperDragPreview } from '../wrapperDragPreview'

/** Extra fields the canvas injects beyond the shared CanvasNodeData. */
export interface WrapperNodeData extends CanvasNodeData {
  /** Number of direct inner nodes (for the header pill summary). */
  innerCount?: number
  /** Loop only — kept on the node data so future header/inspector affordances
   * can surface the iteration parameters; the pill itself no longer reads
   * them (it carries a kind label only, parallel to git/fanout). */
  maxIterations?: number
  exitConditionKind?: 'port-empty' | 'port-not-empty' | 'port-equals' | 'port-count-lt' | string
  /** Fanout only — name of the shard-source input port (singleton); used to
   * tag the corresponding port row with shard-source chrome. */
  shardSourcePort?: string
  /** Local-only drag target feedback. Never persisted into a workflow. */
  wrapperDragPreview?: WrapperDragPreview
}

interface Props extends NodeProps {
  data: WrapperNodeData
}

/** Header pill — a short kind badge that mirrors the wrapper type
 *  ("snapshot" / "loop" / "fanout"). Parameters like maxIterations + exit
 *  condition show in the Inspector, not the canvas chip — keeping all three
 *  wrapper pills parallel keeps the canvas legible at a glance and avoids
 *  the cryptic "× 3 · port-empty" dump the loop pill used to surface. */
function WrapperHeaderPill({ kind }: { kind: 'git' | 'loop' | 'fanout' }) {
  const { t } = useTranslation()
  const labelKey =
    kind === 'git'
      ? 'wrapperNode.pillGit'
      : kind === 'loop'
        ? 'wrapperNode.pillLoop'
        : 'wrapperNode.pillFanout'
  return <span className={`wrapper-header-pill wrapper-header-pill--${kind}`}>{t(labelKey)}</span>
}

/** Unified group container component for wrapper-git / wrapper-loop /
 *  wrapper-fanout (RFC-060). Branches on data.kind to pick label + icon +
 *  whether to render the loop-only catch-all left handle. */
export function GroupWrapperNode({ data, selected }: Props) {
  const { t } = useTranslation()
  const dragPreview = data.wrapperDragPreview
  const kind: 'git' | 'loop' | 'fanout' =
    data.kind === 'wrapper-loop' ? 'loop' : data.kind === 'wrapper-fanout' ? 'fanout' : 'git'
  const label = t(WRAPPER_KIND_LABELS[`wrapper-${kind}` as const])
  // The task page prints the title that a wrapper has: the question board calls it by that. `title` is the id where it
  // has none, and only the editor shows that.
  const title =
    data.surface === 'editor' || (data.surface === 'task' && data.title !== data.nodeId)
      ? data.title
      : null
  const icon =
    kind === 'loop'
      ? NODE_GLYPHS['wrapper-loop']
      : kind === 'fanout'
        ? NODE_GLYPHS['wrapper-fanout']
        : NODE_GLYPHS['wrapper-git']
  return (
    <div
      className={[
        'canvas-node',
        'canvas-node--wrapper-group',
        `canvas-node--wrapper-group--${kind}`,
        selected ? 'canvas-node--selected' : '',
        dragPreview?.state === 'accept' ? 'canvas-node--wrapper-group--drop-hover' : '',
        dragPreview?.state === 'leave' ? 'canvas-node--wrapper-group--leave-hint' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-status={data.status ?? 'default'}
      data-loop-body={data.loopBody ? 'true' : undefined}
      data-surface={data.surface}
      data-wrapper-drop-preview={dragPreview?.state}
    >
      <NodeValidationBadge data={data} />
      {/* RFC-616 §11.3 — metric heat goes on the header strip only: the frame
       *  itself holds other nodes, so filling it would bury their own heat.
       *  Absent ⇒ no attribute and no extra element. */}
      <div className="canvas-node__header" data-heat={data.heat?.level}>
        <span className="canvas-node__heading-copy">
          <span className="canvas-node__kind">
            {icon} {label}
          </span>
          {title === null ? null : (
            <span className="canvas-node__title" title={title}>
              {title}
            </span>
          )}
        </span>
        <WrapperHeaderPill kind={kind} />
        {data.heat === undefined ? null : (
          <span className="canvas-node__heat" title={data.heat.label}>
            {data.heat.label}
          </span>
        )}
      </div>
      <NodeConfigurationSummary data={data} />
      {data.onAddInsideWrapper !== undefined ? (
        <button
          type="button"
          className="canvas-node__add-inside nodrag nowheel"
          data-testid={`wrapper-add-inside-${data.nodeId}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            data.onAddInsideWrapper?.(data.nodeId, event.currentTarget)
          }}
        >
          + {t('editor.nodeActions.addInside')}
        </button>
      ) : null}
      {data.innerCount === 0 ? (
        <div className="canvas-node__wrapper-empty-hint">{t('wrapperNode.dropHere')}</div>
      ) : null}
      {kind === 'loop' ? (
        <PortHandles side="left" ports={[]} catchAll={{ id: INBOUND_HANDLE_ID }} />
      ) : null}
      {/* RFC-060 — wrapper-fanout declares `inputs[]` (shardSource +
       *  optional broadcast inputs). Without these target Handles, the
       *  fanout wrapper has no canvas affordance for drag-connect of
       *  upstream edges. The catch-all lets the first drop land on the
       *  shardSource (typical case); precise per-port drops still hit
       *  named handles via z-index priority.
       *
       *  Inline (not PortHandles) because we need to tag the shard-source
       *  row with its own modifier class — PortHandles doesn't support
       *  per-port customization and adding it just for this would
       *  complicate the shared component. */}
      {kind === 'fanout' ? (
        <>
          <div className="canvas-node__inbound-catchall">
            <Handle
              type="target"
              position={Position.Left}
              id={INBOUND_HANDLE_ID}
              className="canvas-node__handle canvas-node__handle--catchall"
              aria-hidden="true"
            />
          </div>
          {data.inputPorts.length > 0 ? (
            <div className="canvas-node__port-rows canvas-node__port-rows--left canvas-node__port-rows--wrapper-fanout">
              {data.inputPorts.map((p) => {
                const isShardSource = p === data.shardSourcePort
                return (
                  /* RFC-060 §3 — boundary port row. Layout straddles the
                   * wrapper's left border so authors can wire BOTH directions
                   * from the same row:
                   *
                   *   [outer dot] [label (+ optional shard tag)] [inner dot]
                   *        ↑                ↑                          ↑
                   *   outside wrapper   centered on edge         inside wrapper
                   *      (target)                                 (source →
                   *      external edges                            boundary-input
                   *      land here)                                edges into inner
                   *                                                nodes start here)
                   *
                   * CSS in styles.css (.canvas-node__port-row--boundary)
                   * centers each row on the wrapper's left edge via
                   * `transform: translateX(-50%)`. The two Handles flow
                   * inline (position: relative) instead of xyflow's default
                   * absolute placement so the row visually reads as one
                   * coherent pill with dots on each end. */
                  <div
                    key={p}
                    className={`canvas-node__port-row canvas-node__port-row--left canvas-node__port-row--boundary${isShardSource ? ' canvas-node__port-row--shard-source' : ''}`}
                    data-shard-source={isShardSource ? 'true' : undefined}
                  >
                    <Handle
                      type="target"
                      position={Position.Left}
                      id={p}
                      className="canvas-node__handle canvas-node__handle--boundary-outer"
                    />
                    <span className="canvas-node__port-label" title={p}>
                      {p}
                    </span>
                    {isShardSource ? (
                      <span
                        className="canvas-node__port-tag canvas-node__port-tag--shard"
                        title={t('wrapperNode.shardSourceTag')}
                      >
                        {t('wrapperNode.shardSourceTagShort')}
                      </span>
                    ) : null}
                    {/* Inner-source Handle — drag from here to wire boundary-
                     * input edges into inner nodes. `position={Position.Right}`
                     * makes xyflow draw the edge tangent pointing INWARD
                     * (rightward, into the wrapper interior). */}
                    <Handle
                      type="source"
                      position={Position.Right}
                      id={p}
                      className="canvas-node__handle canvas-node__handle--boundary-inner"
                    />
                  </div>
                )
              })}
            </div>
          ) : null}
        </>
      ) : null}
      {/* RFC-354 — loop returns are declared by dropping a member's output on
       *  this right-side catch-all: WorkflowCanvas.translateReturnConnection
       *  names the new return after the source port and the planner tags the
       *  edge `wrapper-output`. */}
      {kind === 'loop' ? (
        <div className="canvas-node__return-catchall">
          <Handle
            type="target"
            position={Position.Right}
            id={RETURN_HANDLE_ID}
            className="canvas-node__handle canvas-node__handle--catchall canvas-node__handle--return-catchall"
            aria-hidden="true"
          />
        </div>
      ) : null}
      {/* Fanout outputs (and RFC-354 loop returns) render on the RIGHT
       *  (mirrors the agent-node layout so the wrapper reads as an
       *  agent-shaped block at a glance): inputs on the left, outputs on the
       *  right. Each output handle still keeps the signal-port chrome for
       *  `__done__` via the same className branch as the bottom-port
       *  renderer. */}
      {(kind === 'fanout' || kind === 'loop') && data.outputPorts.length > 0 ? (
        <div className="canvas-node__port-rows canvas-node__port-rows--right canvas-node__port-rows--wrapper-fanout">
          {data.outputPorts.map((p) => {
            const isSignal = p === FANOUT_DONE_PORT_NAME
            return (
              /* RFC-060 §3 — symmetric boundary row on the right edge.
               * Layout straddles the wrapper's right border:
               *
               *   [inner dot] [label] [outer dot]
               *        ↑          ↑         ↑
               *   inside wrapper  edge   outside wrapper
               *      (target →           (source →
               *      boundary-output      downstream edges
               *      edges from inner     to consumer nodes
               *      aggregator land      start here)
               *      here)
               *
               * The inner target Handle is what makes the boundary-output
               * drag-author UX work: dragging from an inner aggregator's
               * output port onto this Handle mints an inner-to-wrapper
               * edge tagged `boundary: 'wrapper-output'`. Without it, the
               * only authoring route is hand-edited YAML. */
              <div
                key={p}
                className={`canvas-node__port-row canvas-node__port-row--right canvas-node__port-row--boundary${isSignal ? ' canvas-node__port-row--signal' : ''}`}
                data-signal={isSignal ? 'true' : undefined}
              >
                {/* Inner-target Handle — drag-drop landing pad for
                 * boundary-output edges from the inner aggregator agent.
                 * `position={Position.Left}` so the tangent points OUTWARD
                 * from the inner node toward this dot. */}
                <Handle
                  type="target"
                  position={Position.Left}
                  id={p}
                  className={`canvas-node__handle canvas-node__handle--boundary-inner${isSignal ? ' canvas-node__handle--signal' : ''}`}
                />
                <span className="canvas-node__port-label" title={p}>
                  {p}
                </span>
                <Handle
                  type="source"
                  position={Position.Right}
                  id={p}
                  className={`canvas-node__handle canvas-node__handle--boundary-outer${isSignal ? ' canvas-node__handle--signal' : ''}`}
                />
              </div>
            )
          })}
        </div>
      ) : null}
      {/* git keeps its bottom-centered `git_diff` output (RFC-016 §3.2): the
       *  wrapper is typically wider than tall, so the single declared outlet
       *  reads better at the bottom than in a side row. */}
      {kind === 'git' && data.outputPorts.length > 0 ? (
        <div className="canvas-node__bottom-ports">
          {data.outputPorts.map((p) => {
            const isSignal = p === FANOUT_DONE_PORT_NAME
            return (
              <div
                key={p}
                className={`canvas-node__bottom-port${isSignal ? ' canvas-node__bottom-port--signal' : ''}`}
                data-signal={isSignal ? 'true' : undefined}
              >
                <span className="canvas-node__port-label" title={p}>
                  {p}
                </span>
                <Handle
                  type="source"
                  position={Position.Bottom}
                  id={p}
                  className={`canvas-node__handle${isSignal ? ' canvas-node__handle--signal' : ''}`}
                />
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

// Backward-compat exports — WorkflowCanvas may still import GitWrapperNode /
// LoopWrapperNode by name. Both point to the same GroupWrapperNode; the
// nodeTypes registration in WorkflowCanvas.tsx uses GroupWrapperNode
// directly after the integration patch (T6), so these re-exports are kept
// only to avoid a one-line ripple during T5 and will be deleted in T6.
export const GitWrapperNode = GroupWrapperNode
export const LoopWrapperNode = GroupWrapperNode
