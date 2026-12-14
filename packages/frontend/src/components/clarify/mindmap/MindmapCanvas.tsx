import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { MindmapNodeSummary } from '@/lib/clarify/mindmap/projection'
import { NoticeBanner } from '@/components/NoticeBanner'
import { LoadingState } from '@/components/LoadingState'
import {
  MINDMAP_MINIMAP_MIN_WIDTH,
  fitMindmap,
  mindmapFitsViewport,
  mindmapScreenBox,
  mindmapViewInsets,
  readableMindmapCamera,
  moveMindmapGesture,
  panelResizeCamera,
  preserveMindmapAnchor,
  resizeMindmapCamera,
  revealMindmapNode,
  screenToWorld,
  wheelZoomFactor,
  zoomMindmapAt,
  type MindmapBounds,
  type MindmapCamera,
  type MindmapInsets,
  type MindmapPanelSession,
  type MindmapPointerGesture,
  type MindmapViewport,
} from '@/lib/clarify/mindmap/geometry'
import { animateMindmapCamera, type MindmapMotion } from '@/lib/clarify/mindmap/motion'
import { indexMindmapLayout, type MindmapLayout } from '@/lib/clarify/mindmap/layout'
import {
  drawMindmap,
  hitMindmap,
  type MindmapHit,
  type MindmapPalette,
} from '@/lib/clarify/mindmap/draw'

export interface MindmapCanvasProps {
  rootId: string
  topologyRevision: string | number
  nodes: readonly MindmapNodeSummary[]
  selectedId: string | null
  /** RFC-636: goes up every time a node is picked, the same one again included. The
   *  canvas brings the selected card into view when this or `selectedId` changes. */
  selectionRevision?: number
  camera: MindmapCamera | null
  onCameraChange: (camera: MindmapCamera) => void
  onSelect: (id: string) => void
  onFocusView: () => void
  highlightPending: boolean
  /** RFC-490: cards per row at the readable scale; a change lays the map out again. */
  columns: number
  /** RFC-490: the question panel is open beside the canvas (design §4.2). */
  panelOpen?: boolean
}

/**
 * Test-only override context (defaults to `null` — zero runtime impact in production).
 * Allows shared-DOM tests to inject lightweight canvas stubs without `vi.mock`.
 */
export const MindmapCanvasOverrideContext = createContext<
  ((props: MindmapCanvasProps) => ReactNode) | null
>(null)

const sameCamera = (a: MindmapCamera, b: MindmapCamera) =>
  a.x === b.x && a.y === b.y && a.zoom === b.zoom
const reducedMotion = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function MindmapCanvas(props: MindmapCanvasProps) {
  const override = useContext(MindmapCanvasOverrideContext)
  if (override !== null) return override(props)
  return <MindmapCanvasImpl {...props} />
}

function MindmapCanvasImpl(props: MindmapCanvasProps) {
  const { t } = useTranslation()
  const surface = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const minimap = useRef<HTMLCanvasElement>(null)
  const help = useRef<HTMLParagraphElement>(null)
  const latest = useRef(props)
  latest.current = props
  const [layout, setLayout] = useState<MindmapLayout | null>(null)
  const [layoutError, setLayoutError] = useState(false)
  const [viewport, setViewport] = useState<MindmapViewport>({ width: 0, height: 0 })
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport
  const hits = useRef<MindmapHit[]>([])
  const gesture = useRef<MindmapPointerGesture | null>(null)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const space = useRef(false)
  const cameraRef = useRef(props.camera)
  cameraRef.current = props.camera
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const panelAtResize = useRef(props.panelOpen === true)
  const panelSession = useRef<MindmapPanelSession | null>(null)
  /** The move the interface is making, if any (RFC-636 design §4.3). */
  const motion = useRef<MindmapMotion | null>(null)
  /** The canvas last reported no size: the focused view, another tab on a phone. */
  const hidden = useRef(false)
  const followed = useRef({ id: props.selectedId, revision: props.selectionRevision ?? 0 })
  const worker = useRef<Worker | null>(null)
  const palette = useRef<{ version: number; value: MindmapPalette } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [moving, setMoving] = useState(false)
  const [themeVersion, setThemeVersion] = useState(0)
  // What the layout depends on. A reply is taken only for the key the canvas now has.
  const topologyKey = `${props.rootId}:${props.topologyRevision}:${props.columns}`
  const requested = useRef(topologyKey)
  const nodes = useMemo(() => new Map(props.nodes.map((node) => [node.id, node])), [props.nodes])
  const positions = useMemo(
    () => new Map(layout?.nodes.map((node) => [node.id, node]) ?? []),
    [layout],
  )
  const positionsRef = useRef(positions)
  positionsRef.current = positions
  const spatial = useMemo(() => (layout ? indexMindmapLayout(layout) : null), [layout])

  /** The minimap is there when there is somewhere to go and room to show it. */
  const minimapShown = (camera: MindmapCamera | null, size: MindmapViewport) =>
    !!layoutRef.current &&
    !!camera &&
    size.width > MINDMAP_MINIMAP_MIN_WIDTH &&
    !mindmapFitsViewport(layoutRef.current.bounds, camera, size)
  /** Room kept clear along the edges of the canvas as it is now. The help text takes a
   *  second line on a narrow canvas: the top inset follows where it really ends. */
  const insetsFor = (camera: MindmapCamera | null, size: MindmapViewport): MindmapInsets => {
    const base = mindmapViewInsets(minimapShown(camera, size))
    const text = help.current
    const lowerEdge = text ? Math.ceil(text.offsetTop + text.offsetHeight) : 0
    return lowerEdge > base.top ? { ...base, top: lowerEdge } : base
  }
  /** Where the map is, or is heading while the interface is moving it. */
  const settled = () => motion.current?.target ?? cameraRef.current
  const write = (value: MindmapCamera) => {
    cameraRef.current = value
    latest.current.onCameraChange(value)
  }
  const stopMotion = (atTarget: boolean) => {
    const current = motion.current
    if (!current) return
    motion.current = null
    if (atTarget) current.finish()
    else current.cancel()
  }
  /** Takes the map to `target`, over a moment when the way there can be seen. */
  const travel = (target: MindmapCamera) => {
    stopMotion(false)
    const from = cameraRef.current
    if (!from || hidden.current || reducedMotion()) {
      if (!from || !sameCamera(from, target)) write(target)
      return
    }
    if (sameCamera(from, target)) return
    // A scheduler without real frames ends the move before this call returns: `started`
    // is not assigned yet when `done` runs then.
    let ended = false
    let started: MindmapMotion | null = null
    started = animateMindmapCamera({
      from,
      to: target,
      viewport: viewportRef.current,
      now: () => performance.now(),
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (handle) => cancelAnimationFrame(handle),
      apply: write,
      done: () => {
        ended = true
        if (started && motion.current === started) motion.current = null
        setMoving(false)
      },
    })
    if (ended) return
    motion.current = started
    setMoving(true)
  }
  /** Direct manipulation: a drag, the wheel, a pinch, the arrow keys. */
  const setCamera = (value: MindmapCamera) => {
    stopMotion(false)
    if (panelSession.current) panelSession.current.manual = true
    write(value)
  }
  /** A jump the reader asked for: a zoom step, fit, the minimap. It builds on where the
   *  map is heading, so three quick zoom steps are three steps. */
  const jump = (to: (base: MindmapCamera) => MindmapCamera) => {
    const base = settled()
    if (!base) return
    if (panelSession.current) panelSession.current.manual = true
    travel(to(base))
  }

  useEffect(
    () => () => {
      motion.current?.cancel()
      motion.current = null
      worker.current?.terminate()
      worker.current = null
    },
    [],
  )
  useEffect(() => {
    setLayoutError(false)
    requested.current = topologyKey
    try {
      if (!worker.current) {
        const created = new Worker(
          new URL('../../../lib/clarify/mindmap/layout.worker.ts', import.meta.url),
          { type: 'module' },
        )
        created.onmessage = (
          event: MessageEvent<{
            revision: string | number
            layout?: MindmapLayout
            error?: string
          }>,
        ) => {
          // One worker serves every request, so an answer to an earlier one can still
          // arrive: only the answer for the current topology and column count counts.
          if (worker.current !== created || event.data.revision !== requested.current) return
          if (!event.data.layout || event.data.error) {
            setLayoutError(true)
            return
          }
          const next = event.data.layout
          const id = latest.current.selectedId
          const previous = layoutRef.current
          // A map that changes shape first ends the move it was making.
          stopMotion(true)
          if (cameraRef.current && previous) {
            write(
              preserveMindmapAnchor(
                cameraRef.current,
                previous.nodes.find((node) => node.id === id),
                next.nodes.find((node) => node.id === id),
              ),
            )
          }
          setLayout(next)
        }
        created.onerror = () => {
          if (worker.current !== created) return
          created.terminate()
          worker.current = null
          setLayoutError(true)
        }
        worker.current = created
      }
      worker.current.postMessage({
        revision: topologyKey,
        rootId: props.rootId,
        nodes: props.nodes.map(({ id, parentId, order, kind }) => ({ id, parentId, order, kind })),
        columns: props.columns,
      })
    } catch {
      setLayoutError(true)
    }
    // Content/status changes must not run layout or reset the viewport.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topologyKey])

  useEffect(() => {
    const element = surface.current
    if (!element) return
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect || !rect.width || !rect.height) {
        // Not on screen. The last size stands, and a move nobody can watch ends.
        if (!hidden.current) {
          hidden.current = true
          stopMotion(true)
        }
        return
      }
      const next = { width: rect.width, height: rect.height }
      const previous = viewportRef.current
      const shown = hidden.current
      hidden.current = false
      const panel = latest.current.panelOpen === true
      const camera = settled()
      if (camera && previous.width) {
        if (panel !== panelAtResize.current && next.width !== previous.width) {
          // The panel took (or gave back) room on the right.
          const id = latest.current.selectedId
          const result = panelResizeCamera({
            camera,
            next,
            opening: panel,
            node: id ? positionsRef.current.get(id) : undefined,
            insets: insetsFor(camera, next),
            session: panelSession.current,
          })
          panelSession.current = result.session
          if (shown) {
            // Coming back into view is not a move to watch.
            stopMotion(false)
            if (!cameraRef.current || !sameCamera(cameraRef.current, result.camera))
              write(result.camera)
          } else travel(result.camera)
        } else if (next.width !== previous.width || next.height !== previous.height) {
          stopMotion(true)
          write(resizeMindmapCamera(cameraRef.current!, previous, next))
        }
      }
      panelAtResize.current = panel
      viewportRef.current = next
      setViewport(next)
    })
    observer.observe(element)
    const theme = new MutationObserver(() => setThemeVersion((version) => version + 1))
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    })
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => setThemeVersion((version) => version + 1)
    media.addEventListener('change', update)
    return () => {
      observer.disconnect()
      theme.disconnect()
      media.removeEventListener('change', update)
    }
    // The observer reads everything it needs through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (layout && viewport.width && !cameraRef.current)
      write(readableMindmapCamera(layout.bounds, viewport))
  }, [layout, viewport])
  // RFC-636: a picked card that is not wholly in view is brought into view by the
  // smallest move. A card the new layout has yet to place is followed once it is placed.
  const cameraKnown = props.camera !== null
  useEffect(() => {
    const id = props.selectedId
    const revision = props.selectionRevision ?? 0
    if (followed.current.id === id && followed.current.revision === revision) return
    const node = id ? positions.get(id) : undefined
    const camera = settled()
    const size = viewportRef.current
    if (id && (!node || !camera || !size.width)) return
    // The panel is opening or closing in this same turn and has yet to resize the canvas.
    // The card is brought into view in the canvas as it will be: the resize does that
    // (opening always shows the selected card), and this runs again once it has, so the
    // result does not depend on which of the two is noticed first.
    if (!hidden.current && (props.panelOpen === true) !== panelAtResize.current) return
    followed.current = { id, revision }
    if (!node || !camera) return
    const target = revealMindmapNode(camera, node, size, insetsFor(camera, size))
    if (target !== camera) travel(target)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.selectedId, props.selectionRevision, positions, viewport, cameraKnown])

  const minimumZoom = () =>
    layoutRef.current ? fitMindmap(layoutRef.current.bounds, viewportRef.current).zoom / 4 : 0.01
  const zoom = (factor: number) =>
    jump((base) =>
      zoomMindmapAt(
        base,
        { x: viewportRef.current.width / 2, y: viewportRef.current.height / 2 },
        factor,
        minimumZoom(),
      ),
    )
  const fit = () => {
    if (layout) jump(() => fitMindmap(layout.bounds, viewportRef.current))
  }

  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      if (!cameraRef.current) return
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      if (event.ctrlKey || event.metaKey) {
        setCamera(
          zoomMindmapAt(
            cameraRef.current,
            { x: event.clientX - rect.left, y: event.clientY - rect.top },
            wheelZoomFactor(event.deltaY, event.deltaMode, rect.height),
            minimumZoom(),
          ),
        )
      } else {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
        setCamera({
          ...cameraRef.current,
          x: cameraRef.current.x - event.deltaX * unit,
          y: cameraRef.current.y - event.deltaY * unit,
        })
      }
    }
    // Wheel ownership is confined to the actual canvas, never the page/editor.
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
    // Camera and viewport are read through refs to avoid listener churn while dragging.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const showMinimap = minimapShown(props.camera, viewport)
  useEffect(() => {
    if (!layout || !spatial || !props.camera || !canvas.current || !viewport.width) return
    const frame = requestAnimationFrame(() => {
      const element = canvas.current!
      const ctx = element.getContext('2d')
      if (!ctx) {
        setLayoutError(true)
        return
      }
      const dpr = window.devicePixelRatio || 1
      // Assigning a size reallocates the backing store: only when the size changed.
      const width = Math.round(viewport.width * dpr)
      const height = Math.round(viewport.height * dpr)
      if (element.width !== width) element.width = width
      if (element.height !== height) element.height = height
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (palette.current?.version !== themeVersion) {
        const style = getComputedStyle(surface.current!)
        const token = (name: string, fallback: string) =>
          style.getPropertyValue(name).trim() || fallback
        palette.current = {
          version: themeVersion,
          value: {
            background: token('--bg', '#fafbfc'),
            surface: token('--panel', '#fff'),
            text: token('--text', '#172033'),
            muted: token('--muted', '#64748b'),
            border: token('--border', '#dce2ea'),
            accent: token('--accent', '#3b82f6'),
            status: {
              done: token('--success', '#21875e'),
              needs_detail: token('--warn-fg', '#bb7b10'),
              needs_confirmation: token('--accent', '#3b82f6'),
            },
          },
        }
      }
      const colors = palette.current.value
      hits.current = drawMindmap({
        ctx,
        viewport,
        camera: props.camera!,
        layout,
        index: spatial,
        positions,
        nodes,
        selectedId: props.selectedId,
        highlightPending: props.highlightPending,
        palette: colors,
        labels: {
          status: {
            done: t('mindmap.status.done'),
            needs_detail: t('mindmap.status.needs_detail'),
            needs_confirmation: t('mindmap.status.needs_confirmation'),
          },
          pending: (count) => t('mindmap.pendingChildren', { count }),
          confirmed: t('mindmap.confirmed'),
          decision: {
            decided: t('mindmap.decision.decided'),
            provisional: t('mindmap.decision.provisional'),
            deferred: t('mindmap.decision.deferred'),
            'not-applicable': t('mindmap.decision.not-applicable'),
            unmarked: t('mindmap.decision.unmarked'),
          },
          empty: t('mindmap.emptyCategory'),
        },
      }).hits
      const mini = minimap.current
      if (!mini) return
      const miniCtx = mini.getContext('2d')
      if (!miniCtx) return
      // Whole pixels: a fractional ratio would never compare equal to what was assigned.
      const miniWidth = Math.round(150 * dpr)
      const miniHeight = Math.round(92 * dpr)
      if (mini.width !== miniWidth) mini.width = miniWidth
      if (mini.height !== miniHeight) mini.height = miniHeight
      miniCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      miniCtx.clearRect(0, 0, 150, 92)
      const { left, right, top, bottom } = layout.bounds
      const scale = Math.min(134 / (right - left), 76 / (bottom - top))
      const x = 75 - ((left + right) * scale) / 2,
        y = 46 - ((top + bottom) * scale) / 2
      for (const point of layout.nodes) {
        const summary = nodes.get(point.id)
        miniCtx.fillStyle = summary?.empty
          ? colors.muted
          : colors.status[summary?.status ?? 'needs_detail']
        miniCtx.fillRect(x + point.x * scale, y + point.y * scale, 2, 2)
      }
      const a = screenToWorld({ x: 0, y: 0 }, props.camera!)
      miniCtx.strokeStyle = colors.accent
      miniCtx.lineWidth = 1.5
      miniCtx.strokeRect(
        x + a.x * scale,
        y + a.y * scale,
        (viewport.width / props.camera!.zoom) * scale,
        (viewport.height / props.camera!.zoom) * scale,
      )
    })
    return () => cancelAnimationFrame(frame)
  }, [
    layout,
    spatial,
    positions,
    props.camera,
    nodes,
    viewport,
    props.selectedId,
    props.highlightPending,
    themeVersion,
    showMinimap,
    t,
  ])

  const pointOf = (event: PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  const rounded = (value: number, digits: number) => Math.round(value * digits) / digits
  const selectedPosition = props.selectedId ? positions.get(props.selectedId) : undefined
  const selectedBox =
    selectedPosition && props.camera ? mindmapScreenBox(selectedPosition, props.camera) : null
  /** "left,top,right,bottom" on the canvas, in whole pixels. */
  const boxText = (box: MindmapBounds) =>
    [box.left, box.top, box.right, box.bottom].map(Math.round).join(',')
  return (
    // The data attributes are read-only observations for in-browser checks (RFC-490
    // design §5.5; RFC-636 adds where the whole map and the selected card are on the
    // canvas, and whether the map is moving).
    <div
      className="mindmap-canvas"
      ref={surface}
      data-columns={props.columns}
      data-world-width={layout ? Math.round(layout.bounds.right - layout.bounds.left) : undefined}
      data-world-height={layout ? Math.round(layout.bounds.bottom - layout.bounds.top) : undefined}
      data-camera={
        props.camera
          ? `${rounded(props.camera.x, 10)},${rounded(props.camera.y, 10)},${rounded(props.camera.zoom, 1000)}`
          : undefined
      }
      data-map-box={
        layout && props.camera
          ? boxText({
              left: layout.bounds.left * props.camera.zoom + props.camera.x,
              top: layout.bounds.top * props.camera.zoom + props.camera.y,
              right: layout.bounds.right * props.camera.zoom + props.camera.x,
              bottom: layout.bounds.bottom * props.camera.zoom + props.camera.y,
            })
          : undefined
      }
      data-selected-box={selectedBox ? boxText(selectedBox) : undefined}
      data-moving={moving ? 'true' : undefined}
    >
      {layoutError && (
        <div className="mindmap-canvas__notice">
          <NoticeBanner tone="warning">
            {t('mindmap.layoutError')}{' '}
            <button type="button" className="btn btn--sm" onClick={props.onFocusView}>
              {t('mindmap.focus')}
            </button>
          </NoticeBanner>
        </div>
      )}
      {!layout && !layoutError && (
        <div className="mindmap-canvas__notice">
          <LoadingState />
        </div>
      )}
      <canvas
        ref={canvas}
        className={dragging ? 'mindmap-canvas__surface is-dragging' : 'mindmap-canvas__surface'}
        tabIndex={0}
        role="img"
        aria-label={t('mindmap.canvasLabel')}
        aria-describedby="mindmap-canvas-help"
        onDoubleClick={(event) => event.preventDefault()}
        onContextMenu={(event) => {
          if (dragging) event.preventDefault()
        }}
        onBlur={() => {
          space.current = false
        }}
        onKeyDown={(event) => {
          if (event.key === ' ') {
            space.current = true
            event.preventDefault()
          } else if (event.key === '+' || event.key === '=') {
            event.preventDefault()
            zoom(1.25)
          } else if (event.key === '-') {
            event.preventDefault()
            zoom(0.8)
          } else if (event.key === '0') {
            event.preventDefault()
            fit()
          } else if (event.key.startsWith('Arrow') && cameraRef.current) {
            event.preventDefault()
            const x = event.key === 'ArrowLeft' ? 60 : event.key === 'ArrowRight' ? -60 : 0
            const y = event.key === 'ArrowUp' ? 60 : event.key === 'ArrowDown' ? -60 : 0
            setCamera({
              ...cameraRef.current,
              x: cameraRef.current.x + x,
              y: cameraRef.current.y + y,
            })
          }
        }}
        onKeyUp={(event) => {
          if (event.key === ' ') space.current = false
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 && event.button !== 1) return
          event.currentTarget.focus({ preventScroll: true })
          event.currentTarget.setPointerCapture(event.pointerId)
          const point = pointOf(event)
          pointers.current.set(event.pointerId, point)
          gesture.current = {
            pointerId: event.pointerId,
            origin: point,
            last: point,
            nodeId: hitMindmap(hits.current, point.x, point.y),
            dragged: pointers.current.size > 1,
          }
        }}
        onPointerMove={(event) => {
          if (!pointers.current.size) {
            const point = pointOf(event)
            const id = hitMindmap(hits.current, point.x, point.y)
            const hovered = id ? nodes.get(id) : undefined
            event.currentTarget.title = hovered
              ? `${hovered.title} · ${
                  hovered.empty ? t('mindmap.emptyCategory') : t(`mindmap.status.${hovered.status}`)
                }`
              : ''
            event.currentTarget.style.cursor = id ? 'pointer' : 'grab'
          }
          if (!pointers.current.has(event.pointerId) || !cameraRef.current) return
          const point = pointOf(event)
          if (pointers.current.size === 2) {
            const before = [...pointers.current.values()]
            pointers.current.set(event.pointerId, point)
            const after = [...pointers.current.values()]
            const center = {
              x: (before[0]!.x + before[1]!.x) / 2,
              y: (before[0]!.y + before[1]!.y) / 2,
            }
            const nextCenter = {
              x: (after[0]!.x + after[1]!.x) / 2,
              y: (after[0]!.y + after[1]!.y) / 2,
            }
            const distance = Math.hypot(before[0]!.x - before[1]!.x, before[0]!.y - before[1]!.y)
            const nextDistance = Math.hypot(after[0]!.x - after[1]!.x, after[0]!.y - after[1]!.y)
            const next = zoomMindmapAt(
              cameraRef.current,
              center,
              nextDistance / Math.max(1, distance),
              minimumZoom(),
            )
            setCamera({
              ...next,
              x: next.x + nextCenter.x - center.x,
              y: next.y + nextCenter.y - center.y,
            })
            if (gesture.current) gesture.current.dragged = true
            setDragging(true)
            return
          }
          pointers.current.set(event.pointerId, point)
          if (!gesture.current || gesture.current.pointerId !== event.pointerId) return
          const next = moveMindmapGesture(gesture.current, point)
          gesture.current = next.gesture
          if (next.gesture.dragged) {
            // The hover cursor is an inline style; the drag cursor comes from the class.
            event.currentTarget.style.cursor = ''
            setDragging(true)
          }
          if (next.delta.x || next.delta.y)
            setCamera({
              ...cameraRef.current,
              x: cameraRef.current.x + next.delta.x,
              y: cameraRef.current.y + next.delta.y,
            })
        }}
        onPointerUp={(event) => {
          const current = gesture.current
          pointers.current.delete(event.pointerId)
          if (
            current?.pointerId === event.pointerId &&
            !current.dragged &&
            current.nodeId &&
            event.button === 0 &&
            !space.current
          )
            props.onSelect(current.nodeId)
          const remaining = [...pointers.current.entries()][0]
          gesture.current = remaining
            ? {
                pointerId: remaining[0],
                origin: remaining[1],
                last: remaining[1],
                nodeId: null,
                dragged: true,
              }
            : null
          setDragging(!!remaining)
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId)
        }}
        onPointerCancel={(event) => {
          pointers.current.delete(event.pointerId)
          gesture.current = null
          setDragging(false)
        }}
        onLostPointerCapture={(event) => {
          pointers.current.delete(event.pointerId)
          if (gesture.current?.pointerId === event.pointerId) gesture.current = null
          if (!pointers.current.size) setDragging(false)
        }}
      />
      <div className="mindmap-canvas__controls">
        <button
          type="button"
          className="btn btn--sm"
          aria-label={t('mindmap.zoomOut')}
          onClick={() => zoom(0.8)}
        >
          −
        </button>
        <output aria-label={t('mindmap.zoom')}>
          {props.camera ? `${Math.round(props.camera.zoom * 1000) / 10}%` : '—'}
        </output>
        <button
          type="button"
          className="btn btn--sm"
          aria-label={t('mindmap.zoomIn')}
          onClick={() => zoom(1.25)}
        >
          +
        </button>
        <button type="button" className="btn btn--sm" onClick={fit}>
          {t('mindmap.fit')}
        </button>
        <button
          type="button"
          className="btn btn--sm"
          onClick={() => {
            if (layout) jump(() => readableMindmapCamera(layout.bounds, viewportRef.current))
          }}
        >
          {t('mindmap.readable')}
        </button>
      </div>
      {/* RFC-636: only when part of the map is out of view and the canvas has the room. */}
      {showMinimap && (
        <button
          type="button"
          className="mindmap-canvas__minimap"
          aria-label={t('mindmap.minimap')}
          onClick={(event) => {
            if (!layout) return
            const rect = event.currentTarget.getBoundingClientRect()
            const { left, right, top, bottom } = layout.bounds
            const scale = Math.min(134 / (right - left), 76 / (bottom - top))
            const x =
              event.detail === 0
                ? (left + right) / 2
                : (((event.clientX - rect.left) * 150) / rect.width - 75) / scale +
                  (left + right) / 2
            const y =
              event.detail === 0
                ? (top + bottom) / 2
                : (((event.clientY - rect.top) * 92) / rect.height - 46) / scale +
                  (top + bottom) / 2
            jump((base) => ({
              ...base,
              x: viewportRef.current.width / 2 - x * base.zoom,
              y: viewportRef.current.height / 2 - y * base.zoom,
            }))
          }}
        >
          <canvas ref={minimap} aria-hidden="true" />
        </button>
      )}
      {/* One variant is shown per input type; a hidden variant is not announced. */}
      <p id="mindmap-canvas-help" className="mindmap-canvas__help" ref={help}>
        <span className="mindmap-canvas__help-pointer">{t('mindmap.canvasHelp')}</span>
        <span className="mindmap-canvas__help-touch">{t('mindmap.canvasHelpTouch')}</span>
      </p>
    </div>
  )
}
