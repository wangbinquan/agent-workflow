import { projectClarifyMindmap } from '@/lib/clarify/mindmap/projection'
import { describe, expect, it } from 'vitest'
import {
  fitMindmap,
  readableMindmapCamera,
  moveMindmapGesture,
  preserveMindmapAnchor,
  resizeMindmapCamera,
  revealMindmapPoint,
  screenToWorld,
  wheelZoomFactor,
  worldToScreen,
  zoomMindmapAt,
  MINDMAP_WHEEL_ZOOM_STEP,
} from '@/lib/clarify/mindmap/geometry'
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
  it('reveals offscreen search results by panning only and leaves visible results alone', () => {
    const camera = { x: 300, y: 200, zoom: 0.7 },
      viewport = { width: 800, height: 600 }
    expect(revealMindmapPoint(camera, { x: 0, y: 0 }, viewport)).toBe(camera)
    const next = revealMindmapPoint(camera, { x: 10000, y: -2000 }, viewport)
    expect(next.zoom).toBe(camera.zoom)
    expect(worldToScreen({ x: 10000, y: -2000 }, next)).toEqual({ x: 400, y: 300 })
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
      pan: true,
      dragged: false,
    }
    const jitter = moveMindmapGesture(start, { x: 12, y: 12 })
    expect(jitter.gesture.dragged).toBe(false)
    expect(jitter.delta).toEqual({ x: 0, y: 0 })
    const dragged = moveMindmapGesture(jitter.gesture, { x: 42, y: 40 })
    expect(dragged.gesture.dragged).toBe(true)
    expect(dragged.delta).toEqual({ x: 30, y: 28 })
    expect(moveMindmapGesture(dragged.gesture, { x: 10, y: 10 }).gesture.dragged).toBe(true)
    expect(
      moveMindmapGesture({ ...start, nodeId: 'node', pan: false }, { x: 40, y: 40 }).delta,
    ).toEqual({ x: 0, y: 0 })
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
