import { projectClarifyMindmap } from '@/lib/clarify/mindmap/projection'
import { describe, expect, it } from 'vitest'
import {
  fitMindmap,
  mindmapFitsViewport,
  mindmapScreenBox,
  mindmapViewInsets,
  readableMindmapCamera,
  moveMindmapGesture,
  preserveMindmapAnchor,
  resizeMindmapCamera,
  revealMindmapNode,
  screenToWorld,
  wheelZoomFactor,
  worldToScreen,
  zoomMindmapAt,
  MINDMAP_FIT_MARGINS,
  MINDMAP_MINIMAP_INSET,
  MINDMAP_VIEW_INSETS,
  MINDMAP_WHEEL_ZOOM_STEP,
  type MindmapCamera,
} from '@/lib/clarify/mindmap/geometry'
import {
  MINDMAP_CAMERA_MOTION_MS,
  animateMindmapCamera,
  interpolateMindmapCamera,
} from '@/lib/clarify/mindmap/motion'
import { indexMindmapLayout, layoutMindmap } from '@/lib/clarify/mindmap/layout'
import { drawMindmap, hitMindmap } from '@/lib/clarify/mindmap/draw'
import type { MindmapNodeSummary } from '@/lib/clarify/mindmap/projection'
describe('RFC-372 canvas geometry', () => {
  it('keeps every label on a small overview when neighboring labels fit without overlapping', () => {
    const nodes: MindmapNodeSummary[] = [
      'root',
      'category',
      'database',
      'languages',
      'consistency',
    ].map((id, i) => ({
      id,
      parentId: i === 0 ? null : i === 1 ? 'root' : i === 4 ? 'database' : 'category',
      order: i,
      title: `Question about ${id}`,
      kind: 'group',
      status: 'needs_detail',
      counts: { done: 0, needs_confirmation: 0, needs_detail: 1 },
    }))
    const labels: string[] = []
    const ctx = new Proxy(
      {},
      {
        get: (_target, name) =>
          name === 'measureText'
            ? (text: string) => ({ width: text.length * 6 })
            : name === 'fillText'
              ? (text: string) => labels.push(text)
              : () => {},
      },
    ) as CanvasRenderingContext2D
    const layout = layoutMindmap(nodes, 'root')
    const viewport = { width: 800, height: 600 }
    const drawing = drawMindmap({
      ctx,
      viewport,
      camera: fitMindmap(layout.bounds, viewport),
      layout,
      index: indexMindmapLayout(layout),
      positions: new Map(layout.nodes.map((n) => [n.id, n])),
      nodes: new Map(nodes.map((n) => [n.id, n])),
      selectedId: 'root',
      highlightPending: false,
      palette: {
        background: '',
        surface: '',
        text: '',
        muted: '',
        border: '',
        accent: '',
        status: { done: '', needs_confirmation: '', needs_detail: '' },
      },
    })
    for (const node of nodes)
      expect(labels.some((label) => label.startsWith(node.title))).toBe(true)
    expect(drawing.hits).toHaveLength(nodes.length)
    const camera = fitMindmap(layout.bounds, viewport)
    for (const item of layout.nodes) {
      const point = worldToScreen(item, camera)
      expect(hitMindmap(drawing.hits, point.x + (item.width * camera.zoom) / 2 - 1, point.y)).toBe(
        item.id,
      )
    }
  })
  it('zooms at the pointer without moving its world point, including the zoom limits', () => {
    const camera = { x: 120, y: -70, zoom: 0.4 },
      pointer = { x: 371, y: 289 }
    const world = screenToWorld(pointer, camera)
    for (const factor of [0.01, 0.8, 1.2, 100]) {
      const next = zoomMindmapAt(camera, pointer, factor, 0.02)
      expect(next.zoom).toBeGreaterThanOrEqual(0.02)
      expect(next.zoom).toBeLessThanOrEqual(2.5)
      expect(worldToScreen(world, next).x).toBeCloseTo(pointer.x)
      expect(worldToScreen(world, next).y).toBeCloseTo(pointer.y)
    }
  })
  // RFC-636 (design §4.2) replaced RFC-372's "centre what was located": a picked card is
  // brought into view by the smallest move, and one that is wholly in view is left alone.
  describe('RFC-636 bringing a card into view', () => {
    const viewport = { width: 800, height: 600 }
    const camera: MindmapCamera = { x: 400, y: 300, zoom: 1 }
    const insets = MINDMAP_VIEW_INSETS
    /** A 200 x 100 card whose screen box starts at (left, top) under `camera`. */
    const cardAt = (left: number, top: number) => ({
      x: left + 100 - camera.x,
      y: top + 50 - camera.y,
      width: 200,
      height: 100,
    })
    const box = (card: ReturnType<typeof cardAt>, at: MindmapCamera) => mindmapScreenBox(card, at)

    it('leaves the camera alone, and returns it as it is, when the card is wholly in view', () => {
      expect(insets).toEqual({ top: 32, right: 16, bottom: 64, left: 16 })
      for (const [left, top] of [
        [300, 250],
        // Flush with each inset.
        [insets.left, insets.top],
        [viewport.width - insets.right - 200, viewport.height - insets.bottom - 100],
      ] as const)
        expect(revealMindmapNode(camera, cardAt(left, top), viewport)).toBe(camera)
    })

    it('moves one axis by exactly what the card is short of, in each direction', () => {
      // Cut by the left edge: 40 px outside the inset.
      const left = cardAt(insets.left - 40, 250)
      expect(revealMindmapNode(camera, left, viewport)).toEqual({ ...camera, x: camera.x + 40 })
      // Under the right inset by 70.
      const right = cardAt(viewport.width - insets.right - 200 + 70, 250)
      expect(revealMindmapNode(camera, right, viewport)).toEqual({ ...camera, x: camera.x - 70 })
      // Above the top inset by 25.
      const top = cardAt(300, insets.top - 25)
      expect(revealMindmapNode(camera, top, viewport)).toEqual({ ...camera, y: camera.y + 25 })
      // Below the bottom inset by 90.
      const bottom = cardAt(300, viewport.height - insets.bottom - 100 + 90)
      expect(revealMindmapNode(camera, bottom, viewport)).toEqual({ ...camera, y: camera.y - 90 })
    })

    it('moves both axes at once for a card far away, and lands it against the insets', () => {
      const far = { x: 10000, y: -2000, width: 200, height: 100 }
      const next = revealMindmapNode(camera, far, viewport)
      expect(next.zoom).toBe(camera.zoom)
      const shown = box(far, next)
      // Not centred: the card comes in just as far as it has to.
      expect(shown.right).toBeCloseTo(viewport.width - insets.right, 6)
      expect(shown.top).toBeCloseTo(insets.top, 6)
    })

    it('shows the start of a card that is larger than the room', () => {
      const close: MindmapCamera = { x: 0, y: 0, zoom: 2.5 }
      const big = { x: 300, y: 200, width: 400, height: 300 }
      const shown = box(big, revealMindmapNode(close, big, viewport))
      expect(shown.right - shown.left).toBeGreaterThan(viewport.width - insets.left - insets.right)
      expect(shown.left).toBeCloseTo(insets.left, 6)
      expect(shown.top).toBeCloseTo(insets.top, 6)
    })

    it('does not count rounding as a card that is cut off', () => {
      const flush = cardAt(viewport.width - insets.right - 200 + 0.3, 250)
      expect(revealMindmapNode(camera, flush, viewport)).toBe(camera)
    })

    it('the default view shows the whole root card: picking it moves nothing', () => {
      // A map too tall to fit opens at the readable scale with the root at the top. Its
      // card is 236 x 64 at the world origin; the top inset must not reach it.
      const tall = { left: -400, top: -32, right: 400, bottom: 3000 }
      const view = readableMindmapCamera(tall, viewport)
      expect(view).toEqual({ zoom: 0.85, x: 400, y: 64 })
      const root = { x: 0, y: 0, width: 236, height: 64 }
      expect(mindmapScreenBox(root, view).top).toBeGreaterThanOrEqual(insets.top)
      expect(revealMindmapNode(view, root, viewport)).toBe(view)
    })

    it('keeps a card out from under the minimap while the minimap is showing', () => {
      expect(mindmapViewInsets(false)).toBe(MINDMAP_VIEW_INSETS)
      const beside = mindmapViewInsets(true)
      expect(beside).toEqual({ ...MINDMAP_VIEW_INSETS, bottom: MINDMAP_MINIMAP_INSET })
      // The minimap is 76 high, 12 above the edge: its band ends 88 px up.
      expect(MINDMAP_MINIMAP_INSET).toBeGreaterThanOrEqual(88)
      // Clear of the controls, inside that band.
      const low = cardAt(300, viewport.height - 80 - 100)
      expect(revealMindmapNode(camera, low, viewport)).toBe(camera)
      const moved = revealMindmapNode(camera, low, viewport, beside)
      expect(box(low, moved).bottom).toBeCloseTo(viewport.height - MINDMAP_MINIMAP_INSET, 6)
    })
  })

  describe('RFC-636 "fit" and the minimap', () => {
    it('fits the map into what the margins leave, centred there, never enlarged', () => {
      expect(MINDMAP_FIT_MARGINS).toEqual({ top: 48, right: 48, bottom: 72, left: 48 })
      const viewport = { width: 1000, height: 700 }
      // Taller than the room: the height decides.
      const tall = { left: -300, top: -32, right: 300, bottom: 1128 }
      const fit = fitMindmap(tall, viewport)
      expect(fit.zoom).toBeCloseTo((700 - 48 - 72) / 1160, 10)
      expect(tall.top * fit.zoom + fit.y).toBeCloseTo(48, 6)
      // The zoom controls keep their place under the map.
      expect(tall.bottom * fit.zoom + fit.y).toBeCloseTo(700 - 72, 6)
      expect(((tall.left + tall.right) / 2) * fit.zoom + fit.x).toBeCloseTo(500, 6)
      // Wider than the room: the width decides, and the map is centred between the margins.
      const wideMap = { left: -900, top: -32, right: 900, bottom: 200 }
      const across = fitMindmap(wideMap, viewport)
      expect(across.zoom).toBeCloseTo((1000 - 96) / 1800, 10)
      expect(wideMap.left * across.zoom + across.x).toBeCloseTo(48, 6)
      expect(((wideMap.top + wideMap.bottom) / 2) * across.zoom + across.y).toBeCloseTo(
        48 + (700 - 120) / 2,
        6,
      )
      // Small: shown at its own size.
      const small = { left: -100, top: -32, right: 100, bottom: 100 }
      expect(fitMindmap(small, viewport).zoom).toBe(1)
    })

    it('knows when the whole map is on the canvas, edge by edge', () => {
      const viewport = { width: 800, height: 600 }
      const bounds = { left: -200, top: -50, right: 200, bottom: 250 }
      const inside: MindmapCamera = { x: 400, y: 100, zoom: 1 }
      expect(mindmapFitsViewport(bounds, inside, viewport)).toBe(true)
      expect(mindmapFitsViewport(bounds, { ...inside, x: 150 }, viewport)).toBe(false)
      expect(mindmapFitsViewport(bounds, { ...inside, x: 650 }, viewport)).toBe(false)
      expect(mindmapFitsViewport(bounds, { ...inside, y: 20 }, viewport)).toBe(false)
      expect(mindmapFitsViewport(bounds, { ...inside, y: 400 }, viewport)).toBe(false)
      expect(mindmapFitsViewport(bounds, { ...inside, zoom: 2.5 }, viewport)).toBe(false)
      // "Fit" by definition shows all of it.
      const big = { left: -3000, top: -32, right: 3000, bottom: 4000 }
      expect(mindmapFitsViewport(big, fitMindmap(big, viewport), viewport)).toBe(true)
      expect(mindmapFitsViewport(big, readableMindmapCamera(big, viewport), viewport)).toBe(false)
    })
  })

  describe('RFC-636 moves the interface makes (design §4.3)', () => {
    const viewport = { width: 800, height: 600 }
    const from: MindmapCamera = { x: 400, y: 300, zoom: 1 }

    it('interpolates a pan in a straight line and ends exactly at the target', () => {
      const to: MindmapCamera = { x: 100, y: 500, zoom: 1 }
      expect(interpolateMindmapCamera(from, to, viewport, 0)).toBe(from)
      expect(interpolateMindmapCamera(from, to, viewport, 1)).toBe(to)
      expect(interpolateMindmapCamera(from, to, viewport, 2)).toBe(to)
      let previous = from.x
      for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
        const at = interpolateMindmapCamera(from, to, viewport, t)
        expect(at.zoom).toBe(1)
        // On the line between the two views …
        expect((at.x - from.x) / (to.x - from.x)).toBeCloseTo((at.y - from.y) / (to.y - from.y), 9)
        // … always forwards, faster at first (ease-out).
        expect(at.x).toBeLessThan(previous)
        previous = at.x
      }
      const half = interpolateMindmapCamera(from, to, viewport, 0.5)
      expect((half.x - from.x) / (to.x - from.x)).toBeGreaterThan(0.5)
    })

    it('keeps the centre of the canvas in place for a zoom about the centre', () => {
      const to = zoomMindmapAt(from, { x: 400, y: 300 }, 1.25 ** 3, 0.1)
      const centre = screenToWorld({ x: 400, y: 300 }, from)
      for (const t of [0.2, 0.5, 0.8]) {
        const at = interpolateMindmapCamera(from, to, viewport, t)
        expect(at.zoom).toBeGreaterThan(from.zoom)
        expect(at.zoom).toBeLessThan(to.zoom)
        expect(worldToScreen(centre, at).x).toBeCloseTo(400, 6)
        expect(worldToScreen(centre, at).y).toBeCloseTo(300, 6)
      }
      // The scale changes by equal ratios, so zooming in and zooming out look alike:
      // half of the (eased) way from 50% to 200% is 100%, not their average of 125%.
      const halfway = 1 - Math.cbrt(0.5)
      const wide: MindmapCamera = { x: 400, y: 300, zoom: 0.5 }
      const close: MindmapCamera = { x: 400, y: 300, zoom: 2 }
      expect(interpolateMindmapCamera(wide, close, viewport, halfway).zoom).toBeCloseTo(1, 9)
      expect(interpolateMindmapCamera(close, wide, viewport, halfway).zoom).toBeCloseTo(1, 9)
    })

    /** A clock and a frame queue the test steps by hand. */
    function stage() {
      let time = 0
      let next = 1
      const frames = new Map<number, () => void>()
      const written: MindmapCamera[] = []
      let done = 0
      return {
        written,
        get done() {
          return done
        },
        get waiting() {
          return frames.size
        },
        advance(ms: number) {
          time += ms
          const due = [...frames.values()]
          frames.clear()
          for (const frame of due) frame()
        },
        input: (to: MindmapCamera, duration?: number) => ({
          from,
          to,
          viewport,
          ...(duration === undefined ? {} : { duration }),
          now: () => time,
          requestFrame: (callback: () => void) => {
            frames.set(next, callback)
            return next++
          },
          cancelFrame: (handle: number) => void frames.delete(handle),
          apply: (camera: MindmapCamera) => void written.push(camera),
          done: () => void done++,
        }),
      }
    }
    const to: MindmapCamera = { x: 100, y: 300, zoom: 1 }

    it('steps frame by frame, writes the target last and reports the end once', () => {
      expect(MINDMAP_CAMERA_MOTION_MS).toBe(200)
      const s = stage()
      const motion = animateMindmapCamera(s.input(to))
      expect(motion.target).toBe(to)
      // The first frame does not repeat where the map already is.
      expect(s.written).toEqual([])
      s.advance(50)
      s.advance(50)
      s.advance(50)
      expect(s.written).toHaveLength(3)
      expect(s.written.map((camera) => camera.x)).toEqual(
        [...s.written.map((camera) => camera.x)].sort((a, b) => b - a),
      )
      expect(s.done).toBe(0)
      s.advance(50)
      expect(s.written.at(-1)).toBe(to)
      expect(s.done).toBe(1)
      expect(s.waiting).toBe(0)
      // Nothing more after the end, whatever is asked.
      motion.finish()
      motion.cancel()
      s.advance(50)
      expect(s.written).toHaveLength(4)
      expect(s.done).toBe(1)
    })

    it('stops where it is when cancelled and jumps to the target when finished', () => {
      const cancelled = stage()
      const first = animateMindmapCamera(cancelled.input(to))
      cancelled.advance(50)
      first.cancel()
      expect(cancelled.written).toHaveLength(1)
      expect(cancelled.written[0]).not.toBe(to)
      expect(cancelled.done).toBe(1)
      expect(cancelled.waiting).toBe(0)
      cancelled.advance(500)
      expect(cancelled.written).toHaveLength(1)

      const finished = stage()
      const second = animateMindmapCamera(finished.input(to))
      finished.advance(50)
      second.finish()
      expect(finished.written.at(-1)).toBe(to)
      expect(finished.done).toBe(1)
      expect(finished.waiting).toBe(0)
    })

    it('goes straight to the target without frames to step through, or without a duration', () => {
      // A scheduler that calls back at once: a test double, an environment without frames.
      const written: MindmapCamera[] = []
      let done = 0
      animateMindmapCamera({
        from,
        to,
        viewport,
        now: () => 0,
        requestFrame: (callback) => {
          callback()
          return 1
        },
        cancelFrame: () => {},
        apply: (camera) => void written.push(camera),
        done: () => void done++,
      })
      expect(written).toEqual([to])
      expect(done).toBe(1)

      const instant = stage()
      animateMindmapCamera(instant.input(to, 0))
      expect(instant.written).toEqual([to])
      expect(instant.done).toBe(1)
      expect(instant.waiting).toBe(0)
    })

    it('has nothing to write when the map is already there', () => {
      const s = stage()
      animateMindmapCamera(s.input({ ...from }))
      expect(s.written).toEqual([])
      expect(s.done).toBe(1)
      expect(s.waiting).toBe(0)
    })
  })
  // Regression lock for the 2026-12-03 hands-on review: with Ctrl/⌘ held, one notch of a
  // mouse wheel (deltaY 120) took the map from 85% to 222%, because the notch was fed to
  // the same exponent as the small steps of a trackpad pinch.
  it('limits one wheel event to a single zoom step and reads lines and pages as pixels', () => {
    expect(MINDMAP_WHEEL_ZOOM_STEP).toBe(1.25)
    // A mouse wheel notch, either way.
    expect(wheelZoomFactor(-120, 0, 600)).toBeCloseTo(1.25, 10)
    expect(wheelZoomFactor(120, 0, 600)).toBeCloseTo(0.8, 10)
    expect(wheelZoomFactor(-100000, 0, 600)).toBeCloseTo(1.25, 10)
    // A trackpad pinch arrives in small steps: they keep their rate.
    expect(wheelZoomFactor(-4, 0, 600)).toBeCloseTo(Math.exp(0.032), 10)
    expect(wheelZoomFactor(4, 0, 600)).toBeCloseTo(Math.exp(-0.032), 10)
    expect(wheelZoomFactor(-20, 0, 600)).toBeCloseTo(Math.exp(0.16), 10)
    // The same notch reported as 3 lines or as one page is the same step …
    expect(wheelZoomFactor(-3, 1, 600)).toBeCloseTo(1.25, 10)
    expect(wheelZoomFactor(1, 2, 600)).toBeCloseTo(0.8, 10)
    // … and one line is 16 px, not one.
    expect(wheelZoomFactor(1, 1, 600)).toBeCloseTo(Math.exp(-0.128), 10)
    // Nothing to do, or nothing usable: the scale stays.
    expect(wheelZoomFactor(0, 0, 600)).toBe(1)
    expect(wheelZoomFactor(Number.NaN, 0, 600)).toBe(1)
    expect(wheelZoomFactor(1, 2, Number.NaN)).toBe(1)
    // Applied at the pointer, the notch moves 85% to 106%, where it used to give 222%.
    const camera = { x: 417, y: 64, zoom: 0.85 }
    const next = zoomMindmapAt(camera, { x: 400, y: 300 }, wheelZoomFactor(-120, 0, 600), 0.1)
    expect(next.zoom).toBeCloseTo(1.0625, 10)
    expect(screenToWorld({ x: 400, y: 300 }, next).x).toBeCloseTo(
      screenToWorld({ x: 400, y: 300 }, camera).x,
      6,
    )
  })
  it('distinguishes click jitter from drag and never reverts a drag to a click', () => {
    const start = {
      pointerId: 1,
      origin: { x: 10, y: 10 },
      last: { x: 10, y: 10 },
      nodeId: null,
      dragged: false,
    }
    const jitter = moveMindmapGesture(start, { x: 12, y: 12 })
    expect(jitter.gesture.dragged).toBe(false)
    expect(jitter.delta).toEqual({ x: 0, y: 0 })
    const dragged = moveMindmapGesture(jitter.gesture, { x: 42, y: 40 })
    expect(dragged.gesture.dragged).toBe(true)
    expect(dragged.delta).toEqual({ x: 30, y: 28 })
    expect(moveMindmapGesture(dragged.gesture, { x: 10, y: 10 }).gesture.dragged).toBe(true)
    // RFC-636: a press on a card pans like a press anywhere else once it has moved past
    // the threshold; before that it moves nothing (and is still a click on that card).
    const onCard = { ...start, nodeId: 'node' }
    expect(moveMindmapGesture(onCard, { x: 13, y: 13 })).toEqual({
      gesture: { ...onCard, last: { x: 13, y: 13 }, dragged: false },
      delta: { x: 0, y: 0 },
    })
    expect(moveMindmapGesture(onCard, { x: 40, y: 40 })).toEqual({
      gesture: { ...onCard, last: { x: 40, y: 40 }, dragged: true },
      delta: { x: 30, y: 30 },
    })
  })
  it('preserves the visible world center on resize and the selected anchor on structural updates', () => {
    const camera = { x: 20, y: 30, zoom: 0.6 }
    const oldCenter = screenToWorld({ x: 400, y: 300 }, camera)
    const resized = resizeMindmapCamera(
      camera,
      { width: 800, height: 600 },
      { width: 400, height: 500 },
    )
    expect(screenToWorld({ x: 200, y: 250 }, resized)).toEqual(oldCenter)
    const anchored = preserveMindmapAnchor(camera, { x: 200, y: 300 }, { x: 800, y: 900 })
    expect(worldToScreen({ x: 800, y: 900 }, anchored)).toEqual(
      worldToScreen({ x: 200, y: 300 }, camera),
    )
  })
  it('lays out 5000 nodes and a depth-100 path without dropping nodes or recursive traversal', () => {
    const nodes = [{ id: 'root', parentId: null as string | null, order: 0 }]
    for (let index = 1; index < 5000; index++)
      nodes.push({
        id: `n${index}`,
        parentId: index <= 100 ? (index === 1 ? 'root' : `n${index - 1}`) : 'root',
        order: index,
      })
    const layout = layoutMindmap(nodes, 'root')
    expect(layout.nodes).toHaveLength(5000)
    expect(layout.nodes.find((item) => item.id === 'n100')?.depth).toBe(100)
    expect(layout.nodes.every((item) => Number.isFinite(item.x) && Number.isFinite(item.y))).toBe(
      true,
    )
    const index = indexMindmapLayout(layout)
    expect(index.query(layout.bounds)).toHaveLength(5000)
    const fitted = fitMindmap(layout.bounds, { width: 1000, height: 600 })
    expect(fitted.zoom).toBeGreaterThan(0)
    expect(
      readableMindmapCamera(layout.bounds, { width: 1000, height: 600 }).zoom,
    ).toBeGreaterThanOrEqual(0.8)
    expect(() =>
      layoutMindmap(
        [
          { id: 'root', parentId: null, order: 0 },
          { id: 'orphan', parentId: 'missing', order: 0 },
        ],
        'root',
      ),
    ).toThrow()
  })
  it('reserves actual card bounds through uneven, wide and deep subtrees', () => {
    const nodes = [
      { id: 'root', parentId: null as string | null, order: 0, kind: 'group' as const } as {
        id: string
        parentId: string | null
        order: number
        kind: 'group' | 'question'
      },
    ]
    for (let i = 0; i < 300; i++)
      nodes.push({
        id: `q${i}`,
        parentId: i > 10 && i < 110 ? `q${i - 1}` : 'root',
        order: i,
        kind: 'question',
      })
    const layout = layoutMindmap(nodes, 'root')
    const byId = new Map(layout.nodes.map((n) => [n.id, n]))
    for (const node of layout.nodes) {
      expect(node.x - node.width / 2).toBeGreaterThanOrEqual(layout.bounds.left)
      expect(node.y + node.height / 2).toBeLessThanOrEqual(layout.bounds.bottom)
      if (node.parentId) {
        const parent = byId.get(node.parentId)!
        expect(node.y - node.height / 2 - (parent.y + parent.height / 2)).toBeGreaterThanOrEqual(28)
      }
      for (const other of layout.nodes) {
        if (node.id >= other.id) continue
        const overlapX = Math.abs(node.x - other.x) < (node.width + other.width) / 2
        const overlapY = Math.abs(node.y - other.y) < (node.height + other.height) / 2
        expect(overlapX && overlapY).toBe(false)
      }
    }
  })
})

// RFC-490 (C2): one row for as long as the siblings fit the column budget — three
// here, which is also the default. More siblings than columns wrap into further rows;
// that case, and the budget itself, are covered in tests/rfc490-mindmap-layout.test.ts.
it('same-parent questions occupy one horizontal row while descendants use the next row', () => {
  const layout = layoutMindmap(
    [
      { id: 'root', parentId: null, order: 0, kind: 'group' },
      { id: 'a', parentId: 'root', order: 1, kind: 'question' },
      { id: 'b', parentId: 'root', order: 2, kind: 'question' },
      { id: 'c', parentId: 'root', order: 3, kind: 'question' },
      { id: 'deep', parentId: 'a', order: 4, kind: 'question' },
    ],
    'root',
  )
  const byId = new Map(layout.nodes.map((node) => [node.id, node]))
  expect(byId.get('a')!.y).toBe(byId.get('b')!.y)
  expect(byId.get('b')!.y).toBe(byId.get('c')!.y)
  expect(byId.get('a')!.x + byId.get('a')!.width).toBeLessThan(byId.get('b')!.x)
  expect(byId.get('b')!.x + byId.get('b')!.width).toBeLessThan(byId.get('c')!.x)
  expect(byId.get('deep')!.y).toBeGreaterThan(byId.get('a')!.y + byId.get('a')!.height)
})

it('overview never drops a sibling label at normal fit scales', () => {
  const nodes = projectClarifyMindmap(
    Array.from({ length: 3 }, (_, i) => ({
      id: `db-${i}`,
      title: `Database performance question ${i} with a long title`,
      kind: 'single' as const,
      options: [],
      recommended: false,
      mindmap: { categoryPath: ['Performance'] },
    })),
    {},
    new Set(),
    'Design',
  )
  const layout = layoutMindmap(nodes, 'root')
  for (const zoom of [0.73, 0.5]) {
    const text: string[] = []
    const ctx = new Proxy(
      {},
      {
        get: (_object, key) =>
          key === 'measureText'
            ? (value: string) => ({ width: value.length * 6 })
            : key === 'fillText'
              ? (value: string) => text.push(value)
              : () => {},
      },
    ) as CanvasRenderingContext2D
    const drawing = drawMindmap({
      ctx,
      viewport: { width: 1000, height: 700 },
      camera: { x: 500, y: 100, zoom },
      layout,
      index: indexMindmapLayout(layout),
      positions: new Map(layout.nodes.map((node) => [node.id, node])),
      nodes: new Map(nodes.map((node) => [node.id, node])),
      selectedId: 'root',
      highlightPending: false,
      palette: {
        background: '#fff',
        surface: '#fff',
        text: '#222',
        muted: '#777',
        border: '#ddd',
        accent: '#44f',
        status: { done: '#080', needs_detail: '#880', needs_confirmation: '#44f' },
      },
    })
    for (let i = 0; i < 3; i++)
      expect(drawing.hits.some((hit) => hit.id === `q:db-${i}` && hit.right - hit.left > 30)).toBe(
        true,
      )
    expect(text.filter((value) => value.startsWith('Database')).length).toBe(3)
  }
})
