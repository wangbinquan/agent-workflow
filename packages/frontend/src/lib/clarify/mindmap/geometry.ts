/** RFC-372: camera operations never change selection or design facts. */
export interface MindmapPoint {
  x: number
  y: number
}
export interface MindmapViewport {
  width: number
  height: number
}
export interface MindmapCamera extends MindmapPoint {
  zoom: number
}
export interface MindmapBounds {
  left: number
  top: number
  right: number
  bottom: number
}
/** Room kept clear along the edges of the canvas, in screen pixels. */
export interface MindmapInsets {
  top: number
  right: number
  bottom: number
  left: number
}
/** A card: its centre in world units and its size. */
export interface MindmapBox extends MindmapPoint {
  width: number
  height: number
}
export const MINDMAP_MAX_ZOOM = 2.5
export const MINDMAP_DRAG_THRESHOLD = 5
export const MINDMAP_PANEL_MARGIN = 16
/**
 * RFC-636: where a card has to be to count as in view. The top clears the help line and
 * the bottom the zoom controls. The top is no larger than this because the default view
 * puts the root card's upper edge at 36.8 px (`readableMindmapCamera`): the default view
 * must not count as "the root is cut off".
 */
export const MINDMAP_VIEW_INSETS: MindmapInsets = {
  top: 32,
  right: MINDMAP_PANEL_MARGIN,
  bottom: 64,
  left: MINDMAP_PANEL_MARGIN,
}
/** The bottom inset while the minimap is showing: it reaches 88 px up from the edge. */
export const MINDMAP_MINIMAP_INSET = 96
/** A canvas no wider than this has no room for the minimap beside its controls. */
export const MINDMAP_MINIMAP_MIN_WIDTH = 680
/** RFC-636: "fit" leaves the zoom controls their place under the map. */
export const MINDMAP_FIT_MARGINS: MindmapInsets = { top: 48, right: 48, bottom: 72, left: 48 }

export function mindmapViewInsets(minimap: boolean): MindmapInsets {
  return minimap ? { ...MINDMAP_VIEW_INSETS, bottom: MINDMAP_MINIMAP_INSET } : MINDMAP_VIEW_INSETS
}
export function worldToScreen(point: MindmapPoint, camera: MindmapCamera): MindmapPoint {
  return { x: point.x * camera.zoom + camera.x, y: point.y * camera.zoom + camera.y }
}
export function screenToWorld(point: MindmapPoint, camera: MindmapCamera): MindmapPoint {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom }
}
/** A card's box on the canvas. */
export function mindmapScreenBox(node: MindmapBox, camera: MindmapCamera): MindmapBounds {
  return {
    left: (node.x - node.width / 2) * camera.zoom + camera.x,
    top: (node.y - node.height / 2) * camera.zoom + camera.y,
    right: (node.x + node.width / 2) * camera.zoom + camera.x,
    bottom: (node.y + node.height / 2) * camera.zoom + camera.y,
  }
}
/** The whole map, never enlarged, centred in what the margins leave of the canvas. */
export function fitMindmap(bounds: MindmapBounds, viewport: MindmapViewport): MindmapCamera {
  const margins = MINDMAP_FIT_MARGINS
  const width = Math.max(1, viewport.width - margins.left - margins.right)
  const height = Math.max(1, viewport.height - margins.top - margins.bottom)
  const zoom = Math.min(
    1,
    width / Math.max(1, bounds.right - bounds.left),
    height / Math.max(1, bounds.bottom - bounds.top),
  )
  return {
    zoom,
    x: margins.left + width / 2 - ((bounds.left + bounds.right) * zoom) / 2,
    y: margins.top + height / 2 - ((bounds.top + bounds.bottom) * zoom) / 2,
  }
}
/** A whole graph can be arbitrarily wide/deep. Initial reading never shrinks text
 * below the readable card scale; the explicit overview control still fits all. */
export function readableMindmapCamera(
  bounds: MindmapBounds,
  viewport: MindmapViewport,
): MindmapCamera {
  const fit = fitMindmap(bounds, viewport)
  return fit.zoom >= 0.8 ? fit : { zoom: 0.85, x: viewport.width / 2, y: 64 }
}
/** RFC-636: every edge of the map is on the canvas, so there is nowhere to navigate to. */
export function mindmapFitsViewport(
  bounds: MindmapBounds,
  camera: MindmapCamera,
  viewport: MindmapViewport,
): boolean {
  const slack = 0.5
  return (
    bounds.left * camera.zoom + camera.x >= -slack &&
    bounds.top * camera.zoom + camera.y >= -slack &&
    bounds.right * camera.zoom + camera.x <= viewport.width + slack &&
    bounds.bottom * camera.zoom + camera.y <= viewport.height + slack
  )
}
export function zoomMindmapAt(
  camera: MindmapCamera,
  anchor: MindmapPoint,
  factor: number,
  minimum: number,
): MindmapCamera {
  if (!Number.isFinite(factor) || factor <= 0) return camera
  const world = screenToWorld(anchor, camera)
  const zoom = Math.min(MINDMAP_MAX_ZOOM, Math.max(minimum, camera.zoom * factor))
  return { zoom, x: anchor.x - world.x * zoom, y: anchor.y - world.y * zoom }
}
/** The most one wheel event may change the scale by, in either direction. */
export const MINDMAP_WHEEL_ZOOM_STEP = 1.25
const WHEEL_ZOOM_RATE = 0.008
/**
 * The zoom factor for one Ctrl/⌘ + wheel event. A trackpad pinch arrives as many small
 * steps and keeps its rate. A mouse wheel reports a whole notch at once (about 100 px in
 * one browser, 3 lines in another): unlimited, one notch more than doubled the scale in
 * the first and barely moved it in the second. Lines and pages are turned into pixels,
 * and a single event is limited to one button step.
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number, pageSize: number): number {
  if (!Number.isFinite(deltaY)) return 1
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? pageSize : 1)
  if (!Number.isFinite(pixels)) return 1
  const limit = Math.log(MINDMAP_WHEEL_ZOOM_STEP) / WHEEL_ZOOM_RATE
  return Math.exp(-Math.max(-limit, Math.min(limit, pixels)) * WHEEL_ZOOM_RATE)
}
/** How far one axis has to move for [start, end] to lie inside [low, high]. */
function axisShift(start: number, end: number, low: number, high: number): number {
  const shift = end - start > high - low || start < low ? low - start : end > high ? high - end : 0
  // Less than half a pixel is rounding, not a card that is cut off.
  return Math.abs(shift) < 0.5 ? 0 : shift
}
/**
 * RFC-636: the smallest move that brings a whole card inside the insets, at the same
 * scale. A card larger than the room shows its start (left, top). When nothing has to
 * move, the camera that was passed in is returned, so "no move" is an identity check.
 */
export function revealMindmapNode(
  camera: MindmapCamera,
  node: MindmapBox,
  viewport: MindmapViewport,
  insets: MindmapInsets = MINDMAP_VIEW_INSETS,
): MindmapCamera {
  const box = mindmapScreenBox(node, camera)
  const x = axisShift(box.left, box.right, insets.left, viewport.width - insets.right)
  const y = axisShift(box.top, box.bottom, insets.top, viewport.height - insets.bottom)
  return x || y ? { ...camera, x: camera.x + x, y: camera.y + y } : camera
}
export function resizeMindmapCamera(
  camera: MindmapCamera,
  previous: MindmapViewport,
  next: MindmapViewport,
): MindmapCamera {
  return {
    ...camera,
    x: camera.x + (next.width - previous.width) / 2,
    y: camera.y + (next.height - previous.height) / 2,
  }
}
/** RFC-490: the question panel opens beside the canvas and narrows it. This is what the
 *  canvas remembers while the panel is open, so closing can put the map back. */
export interface MindmapPanelSession {
  /** Where the map was (or was heading) when the panel opened. */
  before: MindmapCamera
  /** The reader panned or zoomed the map themselves since. */
  manual: boolean
}
/**
 * RFC-636: opening the panel for a node brings that node's card into view in the canvas
 * that is left. Closing puts the map back where it was when the panel opened, and moves
 * on from there only as far as the selected card needs; a reader who moved the map
 * themselves in between keeps their place.
 */
export function panelResizeCamera(input: {
  /** The camera the map is at, or is heading for. */
  camera: MindmapCamera
  next: MindmapViewport
  opening: boolean
  /** The selected card, when it has a position. */
  node?: MindmapBox
  insets?: MindmapInsets
  session: MindmapPanelSession | null
}): { camera: MindmapCamera; session: MindmapPanelSession | null } {
  const { camera, next, node, session, insets = MINDMAP_VIEW_INSETS } = input
  if (input.opening)
    return {
      camera: node ? revealMindmapNode(camera, node, next, insets) : camera,
      session: { before: camera, manual: false },
    }
  if (!session || session.manual) return { camera, session: null }
  return {
    camera: node ? revealMindmapNode(session.before, node, next, insets) : session.before,
    session: null,
  }
}
export function preserveMindmapAnchor(
  camera: MindmapCamera,
  before: MindmapPoint | undefined,
  after: MindmapPoint | undefined,
): MindmapCamera {
  return before && after
    ? {
        ...camera,
        x: camera.x + (before.x - after.x) * camera.zoom,
        y: camera.y + (before.y - after.y) * camera.zoom,
      }
    : camera
}

/** RFC-636: a press anywhere pans once it has moved past the threshold. Before that it
 *  is still a click: on a card, a selection. */
export interface MindmapPointerGesture {
  pointerId: number
  origin: MindmapPoint
  last: MindmapPoint
  nodeId: string | null
  dragged: boolean
}
export function moveMindmapGesture(
  gesture: MindmapPointerGesture,
  point: MindmapPoint,
): {
  gesture: MindmapPointerGesture
  delta: MindmapPoint
} {
  const dragged =
    gesture.dragged ||
    Math.hypot(point.x - gesture.origin.x, point.y - gesture.origin.y) >= MINDMAP_DRAG_THRESHOLD
  return {
    gesture: { ...gesture, last: point, dragged },
    delta: dragged ? { x: point.x - gesture.last.x, y: point.y - gesture.last.y } : { x: 0, y: 0 },
  }
}
