// RFC-372: exercise actual canvas handlers; a double click never zooms and pinch can continue as pan.
//
// RFC-490 (design §4.2, §5.1, §5.5) adds the wiring this file's second half covers:
// the canvas takes its column count from the workspace and hands it to the layout
// worker; it keeps its place when the question panel opens beside it and narrows it
// (the pure rule is in rfc490-mindmap-layout.test.ts, here it is the resize callback
// that applies it); and it exposes what it laid out as read-only attributes.
//
// RFC-636 (design §4) changed what several of these cases first locked, and the cases
// with them: a press on a card pans like a press anywhere; a picked card that is not
// wholly in view is brought into view by the smallest move (RFC-490: "a selection never
// moves the camera"); opening the panel for a node always shows the node; the moves the
// interface makes take a moment and can be interrupted; the minimap is there only when
// part of the map is out of view; one layout worker serves the canvas for its lifetime.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useLayoutEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MindmapNodeSummary } from '../src/lib/clarify/mindmap/projection'
import { MindmapCanvas } from '../src/components/clarify/mindmap/MindmapCanvas'
import {
  MINDMAP_CARD_WIDTH,
  MINDMAP_COLUMN_GAP,
  MINDMAP_GROUP_HEIGHT,
  MINDMAP_LEVEL_GAP,
  MINDMAP_QUESTION_HEIGHT,
  layoutMindmap,
  type MindmapTopologyNode,
} from '../src/lib/clarify/mindmap/layout'
import {
  MINDMAP_MINIMAP_INSET,
  MINDMAP_MINIMAP_MIN_WIDTH,
  MINDMAP_PANEL_MARGIN,
  MINDMAP_VIEW_INSETS,
  fitMindmap,
  worldToScreen,
  type MindmapCamera,
} from '../src/lib/clarify/mindmap/geometry'
import { MINDMAP_CAMERA_MOTION_MS } from '../src/lib/clarify/mindmap/motion'
import { drawMindmap } from '../src/lib/clarify/mindmap/draw'
import type * as MindmapDrawing from '../src/lib/clarify/mindmap/draw'

vi.mock('../src/lib/clarify/mindmap/draw', async (original) => ({
  ...(await original<typeof MindmapDrawing>()),
  drawMindmap: vi.fn(() => ({
    hits: [{ id: 'child', left: 40, right: 80, top: 40, bottom: 80 }],
    visible: 2,
  })),
}))
const counts = {
  done: 0,
  needs_detail: 1,
  needs_confirmation: 0,
}
const nodes: MindmapNodeSummary[] = ['root', 'child'].map((id, index) => ({
  id,
  parentId: index ? 'root' : null,
  order: index,
  kind: 'group',
  title: id,
  status: 'needs_detail',
  counts,
}))
// RFC-490: a root with three question cards, which fit one row at three columns.
const cards: MindmapNodeSummary[] = [
  nodes[0]!,
  ...['left', 'middle', 'right'].map(
    (id, index): MindmapNodeSummary => ({
      id,
      parentId: 'root',
      order: index + 1,
      kind: 'question',
      title: id,
      status: 'needs_detail',
      counts,
    }),
  ),
]
const topology = (items: readonly MindmapNodeSummary[]): MindmapTopologyNode[] =>
  items.map(({ id, parentId, order, kind }) => ({ id, parentId, order, kind }))
interface LayoutRequest {
  revision: string | number
  rootId: string
  nodes: MindmapTopologyNode[]
  columns?: number
}
const changed = vi.fn(),
  selected = vi.fn()
/** Everything the canvas asked the layout worker for, in order. */
const posted: LayoutRequest[] = []
/** How many layout workers were created. */
let workers = 0
/** While set, worker replies wait here until a case delivers them, in any order. */
let holdReplies = false
const heldReplies: Array<() => void> = []
/** Reports a new canvas size, as the browser's ResizeObserver would. */
let resizeCanvas: (width: number, height: number) => void = () => {}
interface HarnessProps {
  columns?: number
  panelOpen?: boolean
  selectedId?: string
  /** Goes up with every pick, as the workspace counts them (RFC-636). */
  selectionRevision?: number
  /** What the workspace derives from the nodes the canvas is given. */
  topologyRevision?: string | number
  items?: MindmapNodeSummary[]
  /** Only read on mount: the camera is the harness's own state afterwards. */
  initial?: MindmapCamera
  /** Reports this canvas size inside the commit that first carries it, before the
   *  canvas's own effects run: the browser may deliver a resize ahead of them. */
  resizeInCommit?: readonly [number, number]
}
function Harness({
  columns = 3,
  panelOpen,
  selectedId = 'root',
  selectionRevision = 0,
  topologyRevision = 1,
  items = nodes,
  initial = { x: 400, y: 300, zoom: 0.8 },
  resizeInCommit,
}: HarnessProps) {
  const [camera, setCamera] = useState<MindmapCamera>(initial)
  const size = resizeInCommit?.join('x')
  // A parent's layout effect runs after the commit and before any passive effect.
  useLayoutEffect(() => {
    if (resizeInCommit) resizeCanvas(resizeInCommit[0], resizeInCommit[1])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size])
  return (
    <MindmapCanvas
      rootId="root"
      topologyRevision={topologyRevision}
      columns={columns}
      panelOpen={panelOpen}
      nodes={items}
      selectedId={selectedId}
      selectionRevision={selectionRevision}
      camera={camera}
      onCameraChange={(value) => {
        changed(value)
        setCamera(value)
      }}
      onSelect={selected}
      onFocusView={() => {}}
      highlightPending={false}
    />
  )
}
beforeEach(() => {
  changed.mockClear()
  selected.mockClear()
  vi.mocked(drawMindmap).mockClear()
  posted.length = 0
  workers = 0
  holdReplies = false
  heldReplies.length = 0
  resizeCanvas = () => {}
  vi.stubGlobal(
    'Worker',
    class {
      onmessage: ((event: { data: unknown }) => void) | null = null
      constructor() {
        workers++
      }
      postMessage(value: LayoutRequest) {
        posted.push(value)
        const reply = () =>
          this.onmessage?.({
            data: {
              revision: value.revision,
              // Like the real worker: the column count comes with the request.
              layout: layoutMindmap(value.nodes, value.rootId, value.columns),
            },
          })
        if (holdReplies) heldReplies.push(reply)
        else queueMicrotask(reply)
      }
      terminate() {}
    },
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        private callback: (
          entries: Array<{ contentRect: { width: number; height: number } }>,
        ) => void,
      ) {}
      observe() {
        resizeCanvas = (width, height) => this.callback([{ contentRect: { width, height } }])
        resizeCanvas(800, 600)
      }
      disconnect() {}
    },
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const context = new Proxy({}, { get: () => () => {} }) as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
/** Mounts the canvas and waits until its first layout is on screen. */
async function mount(props: HarnessProps = {}) {
  const view = render(<Harness {...props} />)
  await waitFor(() => expect(screen.getByRole('button', { name: /Fit all|适应全图/ })).toBeTruthy())
  const surface = screen.getByRole('img') as HTMLCanvasElement
  Object.defineProperties(surface, {
    setPointerCapture: { value: vi.fn() },
    hasPointerCapture: { value: () => true },
    releasePointerCapture: { value: vi.fn() },
  })
  // Worker delivery and drawing complete before the event sequence starts.
  await waitFor(() => expect(screen.queryByText(/Loading|加载中/)).toBeNull())
  const root = view.container.querySelector<HTMLElement>('.mindmap-canvas')!
  await waitFor(() => expect(root.hasAttribute('data-world-width')).toBe(true))
  changed.mockClear()
  return { view, surface, root }
}
const canvas = async () => (await mount()).surface

describe('RFC-372 canvas event behavior', () => {
  // RFC-372 review follow-up O7: touch devices see touch instructions and a narrow
  // canvas keeps its nodes visible instead of covering them with the minimap.
  it('renders pointer and touch help variants; CSS shows one per input type', async () => {
    await canvas()
    const help = document.getElementById('mindmap-canvas-help')!
    const pointer = help.querySelector('.mindmap-canvas__help-pointer')
    const touch = help.querySelector('.mindmap-canvas__help-touch')
    expect(pointer?.textContent).toMatch(/Ctrl\/⌘/)
    expect(touch?.textContent).toMatch(/Pinch|双指/)
    const css = readFileSync(
      resolve(import.meta.dirname, '..', 'src/components/clarify/mindmap/mindmap.css'),
      'utf8',
    ).replace(/\s+/g, ' ')
    expect(css).toContain('.mindmap-canvas__help-touch { display: none; }')
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{ \.mindmap-canvas__help-pointer \{ display: none; \} \.mindmap-canvas__help-touch \{ display: inline; \} \}/,
    )
    // RFC-636: whether the minimap shows is the canvas's own decision (see below), so no
    // container rule hides it or moves it any more.
    expect(css).not.toMatch(/@container mindmap-stage/)
  })
  it('selects on a click without changing the camera; double click has no zoom behavior', async () => {
    const surface = await canvas()
    fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: 60, clientY: 60 })
    fireEvent.pointerUp(surface, { pointerId: 1, button: 0, clientX: 60, clientY: 60 })
    fireEvent.doubleClick(surface, { clientX: 60, clientY: 60 })
    expect(selected).toHaveBeenCalledWith('child')
    expect(changed).not.toHaveBeenCalled()
  })
  // Regression lock for the 2026-12-03 hands-on review (the pure rule is in
  // mindmap-interaction.test.ts): the canvas feeds the wheel through that rule.
  it('zooms one step per mouse wheel notch with Ctrl/⌘ and pans without it', async () => {
    const surface = await canvas()
    // happy-dom's WheelEvent carries the deltas but none of the mouse fields, so the
    // modifier and the pointer position are put on the event by hand.
    const wheel = (
      deltas: { deltaX?: number; deltaY: number },
      mouse: { ctrlKey?: boolean; metaKey?: boolean } = {},
    ) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...deltas })
      for (const [name, value] of Object.entries({
        ctrlKey: false,
        metaKey: false,
        clientX: 400,
        clientY: 300,
        ...mouse,
      }))
        Object.defineProperty(event, name, { value })
      fireEvent(surface, event)
      return event
    }
    const notch = wheel({ deltaY: -120 }, { ctrlKey: true })
    // The canvas owns the wheel: the page behind it does not scroll or zoom.
    expect(notch.defaultPrevented).toBe(true)
    const zoomed = changed.mock.lastCall?.[0] as MindmapCamera
    // From 80%: one step is 100%, where one notch used to give 209%.
    expect(zoomed.zoom).toBeCloseTo(1, 10)
    wheel({ deltaY: 120 }, { metaKey: true })
    const back = changed.mock.lastCall?.[0] as MindmapCamera
    expect(back.zoom).toBeCloseTo(0.8, 10)
    // Without the modifier the wheel pans, as far as it says and no further.
    wheel({ deltaX: 30, deltaY: 120 })
    expect(changed.mock.lastCall?.[0]).toEqual({ x: back.x - 30, y: back.y - 120, zoom: back.zoom })
  })
  // RFC-636 D1: cards cover most of the canvas, and a press on one used to move nothing.
  // The mocked drawing puts the node "child" under the pointer at (60, 60).
  it('a drag that starts on a node pans the map and selects nothing', async () => {
    const surface = await canvas()
    // The pointer is over the card first, as it is before any press.
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 60, clientY: 60 })
    expect(surface.style.cursor).toBe('pointer')
    fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: 60, clientY: 60 })
    // Within the threshold nothing moves: it could still be a click.
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 62, clientY: 62 })
    expect(changed).not.toHaveBeenCalled()
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 100, clientY: 90 })
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 130, clientY: 130 })
    // From the last point before the threshold was crossed: (130, 130) - (62, 62).
    expect(changed.mock.lastCall?.[0]).toEqual({ x: 400 + 68, y: 300 + 68, zoom: 0.8 })
    expect(surface.className).toContain('is-dragging')
    // The hover cursor (an inline style) does not outlive the start of the drag: it
    // would win over the drag cursor, which comes from the class.
    expect(surface.style.cursor).toBe('')
    fireEvent.pointerUp(surface, { pointerId: 1, button: 0, clientX: 130, clientY: 130 })
    expect(selected).not.toHaveBeenCalled()
    expect(surface.className).not.toContain('is-dragging')
  })
  it('a press on a node that is let go where it was is still a click on that node', async () => {
    const surface = await canvas()
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 60, clientY: 60 })
    expect(surface.style.cursor).toBe('pointer')
    fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: 60, clientY: 60 })
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 63, clientY: 61 })
    fireEvent.pointerUp(surface, { pointerId: 1, button: 0, clientX: 63, clientY: 61 })
    expect(selected).toHaveBeenCalledWith('child')
    expect(changed).not.toHaveBeenCalled()
  })
  it('continues panning with the remaining finger after a pinch without selecting anything', async () => {
    const surface = await canvas()
    fireEvent.pointerDown(surface, {
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: 100,
      clientY: 100,
    })
    fireEvent.pointerDown(surface, {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 200,
      clientY: 100,
    })
    fireEvent.pointerMove(surface, {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 300,
      clientY: 100,
    })
    const pinched = changed.mock.lastCall?.[0] as MindmapCamera
    expect(pinched.zoom).toBeGreaterThan(0.8)
    fireEvent.pointerUp(surface, {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 300,
      clientY: 100,
    })
    fireEvent.lostPointerCapture(surface, { pointerId: 2 })
    fireEvent.pointerMove(surface, {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 120,
      clientY: 130,
    })
    const panned = changed.mock.lastCall?.[0] as MindmapCamera
    expect(panned).toEqual({ x: pinched.x + 20, y: pinched.y + 30, zoom: pinched.zoom })
    fireEvent.pointerUp(surface, {
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: 120,
      clientY: 130,
    })
    expect(selected).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------
// RFC-636. The fixture below is the three-card map at the readable scale in an 800 x 600
// canvas: at VIEW the cards span 71.9..272.5 (left), 299.7..500.3 (middle) and
// 527.5..728.1 (right) across and 111..226.6 down; the root card is 299.7..500.3 across
// and 32.8..87.2 down. All four are wholly inside the view insets.
// ---------------------------------------------------------------------------------
const VIEW: MindmapCamera = { x: 400, y: 60, zoom: 0.85 }
const CANVAS = { width: 800, height: 600 }
const card = (id: string, items: readonly MindmapNodeSummary[] = cards) =>
  layoutMindmap(topology(items), 'root', 3).nodes.find((node) => node.id === id)!
/** Where a card is on the canvas under a camera. */
const boxOf = (id: string, camera: MindmapCamera, items: readonly MindmapNodeSummary[] = cards) => {
  const node = card(id, items)
  return {
    left: (node.x - node.width / 2) * camera.zoom + camera.x,
    right: (node.x + node.width / 2) * camera.zoom + camera.x,
    top: (node.y - node.height / 2) * camera.zoom + camera.y,
    bottom: (node.y + node.height / 2) * camera.zoom + camera.y,
  }
}
const lastCamera = () => changed.mock.lastCall![0] as MindmapCamera
/** Real frames to step through, instead of the suite's "every frame runs at once". */
function frames() {
  let now = 5000
  let next = 1
  const queue = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queue.set(next, callback)
    return next++
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => void queue.delete(handle))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  return {
    step(ms: number) {
      now += ms
      const due = [...queue.values()]
      queue.clear()
      act(() => {
        for (const callback of due) callback(now)
      })
    },
  }
}

describe('RFC-490 canvas columns and observable layout (design §5.1, §5.5)', () => {
  it('hands the column count to the layout worker and asks again only when it changes', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'middle', initial: VIEW })
    // RFC-636: the request is marked with everything the layout depends on, so that an
    // answer for an earlier column count cannot be taken for the current one.
    expect(posted).toEqual([
      { revision: 'root:1:3', rootId: 'root', nodes: topology(cards), columns: 3 },
    ])
    // Answering and confirming change what a card says, never where it is (RFC-372 L14).
    const answered = cards.map((node) => ({ ...node, status: 'done' as const }))
    view.rerender(<Harness items={answered} selectedId="middle" />)
    expect(posted).toHaveLength(1)
    expect(changed).not.toHaveBeenCalled()
    // A narrower stage means fewer columns: one more request, for the same topology.
    view.rerender(<Harness items={answered} selectedId="middle" columns={1} />)
    expect(posted).toHaveLength(2)
    expect(posted[1]).toEqual({
      revision: 'root:1:1',
      rootId: 'root',
      nodes: topology(cards),
      columns: 1,
    })
    // One worker did both.
    expect(workers).toBe(1)
    expect(root.getAttribute('data-columns')).toBe('1')
    const before = layoutMindmap(topology(cards), 'root', 3)
    const after = layoutMindmap(topology(cards), 'root', 1)
    const width = (layout: typeof after) => Math.round(layout.bounds.right - layout.bounds.left)
    expect(width(after)).toBeLessThan(width(before))
    await waitFor(() => expect(root.getAttribute('data-world-width')).toBe(String(width(after))))
    // The map rearranged around the selected card: it is where it was on screen.
    expect(changed).toHaveBeenCalledTimes(1)
    const moved = changed.mock.lastCall![0] as MindmapCamera
    const was = worldToScreen(before.nodes.find((node) => node.id === 'middle')!, VIEW)
    const now = worldToScreen(after.nodes.find((node) => node.id === 'middle')!, moved)
    expect(now.x).toBeCloseTo(was.x, 6)
    expect(now.y).toBeCloseTo(was.y, 6)
    expect(moved.zoom).toBe(VIEW.zoom)
  })

  it('the layout worker lays the map out with the column count it was sent', async () => {
    // The worker module talks to `self`; a stand-in receives what it posts.
    const worker = {
      onmessage: null as ((event: { data: LayoutRequest }) => void) | null,
      postMessage: vi.fn(),
    }
    vi.stubGlobal('self', worker)
    await import('../src/lib/clarify/mindmap/layout.worker')
    expect(worker.onmessage).toBeTypeOf('function')
    const request = { revision: 7, rootId: 'root', nodes: topology(cards) }
    for (const columns of [3, 1]) {
      worker.onmessage!({ data: { ...request, columns } })
      expect(worker.postMessage).toHaveBeenLastCalledWith({
        revision: 7,
        layout: layoutMindmap(topology(cards), 'root', columns),
      })
    }
    // One column wraps the three cards into three rows; three columns need no rail.
    const [wide, narrow] = worker.postMessage.mock.calls.map(
      (call) => (call[0] as { layout: ReturnType<typeof layoutMindmap> }).layout,
    )
    expect(wide!.blocks).toEqual([])
    expect(narrow!.blocks[0]!.rows).toHaveLength(3)
    // A request from before the column count existed lays out with the default.
    worker.onmessage!({ data: request })
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      revision: 7,
      layout: layoutMindmap(topology(cards), 'root'),
    })
    // A topology that cannot be laid out is reported, not thrown.
    worker.onmessage!({ data: { ...request, revision: 8, rootId: 'missing', columns: 3 } })
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      revision: 8,
      error: 'mindmap-topology-invalid',
    })
  })

  it('exposes its columns, the laid-out size and the camera as read-only attributes', async () => {
    const view = render(
      <Harness
        items={cards}
        selectedId="middle"
        initial={{ x: 303.66, y: 59.94, zoom: 0.84961 }}
      />,
    )
    const root = view.container.querySelector<HTMLElement>('.mindmap-canvas')!
    expect(root.getAttribute('data-columns')).toBe('3')
    // One decimal for the offsets, three for the zoom.
    expect(root.getAttribute('data-camera')).toBe('303.7,59.9,0.85')
    // Nothing is laid out yet, so there is no size to report.
    expect(root.hasAttribute('data-world-width')).toBe(false)
    expect(root.hasAttribute('data-world-height')).toBe(false)
    await waitFor(() => expect(root.hasAttribute('data-world-width')).toBe(true))
    // Three cards in one row under the root.
    expect(root.getAttribute('data-world-width')).toBe(
      String(3 * MINDMAP_CARD_WIDTH + 2 * MINDMAP_COLUMN_GAP),
    )
    expect(root.getAttribute('data-world-height')).toBe(
      String(MINDMAP_GROUP_HEIGHT + MINDMAP_LEVEL_GAP + MINDMAP_QUESTION_HEIGHT),
    )
    // RFC-636: where the whole map is on the canvas, as "left,top,right,bottom".
    const { bounds } = layoutMindmap(topology(cards), 'root', 3)
    const mapBox = (camera: MindmapCamera) => {
      const start = worldToScreen({ x: bounds.left, y: bounds.top }, camera)
      const end = worldToScreen({ x: bounds.right, y: bounds.bottom }, camera)
      return [start.x, start.y, end.x, end.y].map(Math.round).join(',')
    }
    const initial = { x: 303.66, y: 59.94, zoom: 0.84961 }
    expect(root.getAttribute('data-map-box')).toBe(mapBox(initial))
    // The root card is the top of the map, and the map is as wide as its three cards.
    const [left, top, right] = root.getAttribute('data-map-box')!.split(',').map(Number)
    expect(top).toBe(Math.round(initial.y - (MINDMAP_GROUP_HEIGHT / 2) * initial.zoom))
    expect(right! - left!).toBe(
      Math.round((3 * MINDMAP_CARD_WIDTH + 2 * MINDMAP_COLUMN_GAP) * initial.zoom),
    )
    // The camera attribute follows the camera, and the boxes with it.
    fireEvent.keyDown(screen.getByRole('img'), { key: 'ArrowLeft' })
    expect(root.getAttribute('data-camera')).toBe('363.7,59.9,0.85')
    expect(root.getAttribute('data-map-box')).toBe(mapBox({ ...initial, x: initial.x + 60 }))
  })

  it('draws with the labels for skipped answers and for categories without questions', async () => {
    await mount({ items: cards, initial: VIEW })
    await waitFor(() => expect(drawMindmap).toHaveBeenCalled())
    const labels = vi.mocked(drawMindmap).mock.lastCall![0].labels!
    expect(labels.decision).toEqual({
      decided: 'Decided',
      provisional: 'Provisional',
      deferred: 'Decide later',
      'not-applicable': 'Not applicable',
      unmarked: 'Unmarked',
    })
    expect(labels.empty).toBe('No questions yet')
  })

  it('names a category without questions as such on hover, not as confirmed', async () => {
    // The mocked drawing reports "child" under the pointer at (60, 60).
    const empty = nodes.map((node) =>
      node.id === 'child'
        ? { ...node, status: 'done' as const, counts: { ...counts, needs_detail: 0 }, empty: true }
        : node,
    )
    const { surface } = await mount({ items: empty })
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 60, clientY: 60 })
    expect(surface.title).toMatch(/^child · (No questions yet|尚无问题)$/)
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 300, clientY: 300 })
    expect(surface.title).toBe('')
  })
})

describe('RFC-636 a picked card is brought into view (design §4.2)', () => {
  it('a pick that is wholly in view leaves the camera alone and lays nothing out again', async () => {
    const { view } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    expect(boxOf('root', VIEW).top).toBeGreaterThanOrEqual(MINDMAP_VIEW_INSETS.top)
    let revision = 0
    for (const id of ['right', 'root', 'middle']) {
      view.rerender(<Harness items={cards} selectedId={id} selectionRevision={++revision} />)
      expect(changed).not.toHaveBeenCalled()
    }
    expect(posted).toHaveLength(1)
  })

  it('a pick that is partly out of view is brought in by the smallest move, at the same scale', async () => {
    // 120 px to the right of VIEW: the right card ends at 848.1, beyond the 784 the
    // inset allows.
    const shifted = { ...VIEW, x: 520 }
    const { view, root } = await mount({ items: cards, selectedId: 'left', initial: shifted })
    expect(boxOf('right', shifted).right).toBeGreaterThan(CANVAS.width - MINDMAP_VIEW_INSETS.right)
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    expect(changed).toHaveBeenCalledTimes(1)
    const moved = lastCamera()
    expect(moved.zoom).toBe(shifted.zoom)
    expect(moved.y).toBe(shifted.y)
    expect(boxOf('right', moved).right).toBeCloseTo(CANVAS.width - MINDMAP_VIEW_INSETS.right, 6)
    // Where the picked card now is can be read off the canvas.
    expect(root.getAttribute('data-selected-box')).toBe('583,111,784,227')
    // Up and down work the same way.
    const raised = { ...VIEW, y: -80 }
    cleanup()
    changed.mockClear()
    const again = await mount({ items: cards, selectedId: 'root', initial: raised })
    again.view.rerender(<Harness items={cards} selectedId="middle" selectionRevision={1} />)
    expect(lastCamera().x).toBe(raised.x)
    expect(boxOf('middle', lastCamera()).top).toBeCloseTo(MINDMAP_VIEW_INSETS.top, 6)
  })

  it('picking the same card again brings it back; nothing follows without a pick', async () => {
    const { view, surface } = await mount({ items: cards, selectedId: 'middle', initial: VIEW })
    // The reader pans the map away themselves.
    for (let press = 0; press < 8; press++) fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    const away = lastCamera()
    expect(boxOf('middle', away).right).toBeGreaterThan(CANVAS.width)
    changed.mockClear()
    // A render that is not a pick moves nothing.
    view.rerender(<Harness items={cards} selectedId="middle" />)
    expect(changed).not.toHaveBeenCalled()
    // "Next pending" with one question left, the same search result again: a pick.
    view.rerender(<Harness items={cards} selectedId="middle" selectionRevision={1} />)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(boxOf('middle', lastCamera()).right).toBeCloseTo(
      CANVAS.width - MINDMAP_VIEW_INSETS.right,
      6,
    )
  })

  // Implementation gate (2026-12-03): on a narrow canvas (358 px beside the panel in a
  // 1366 px window) the help text takes two lines and ends at 49 px; a card brought in
  // from above stopped at 32, under the second line.
  it('a card brought in from above stops under the help text, however many lines that takes', async () => {
    const raised = { ...VIEW, y: -80 }
    const { view } = await mount({ items: cards, selectedId: 'root', initial: raised })
    const help = document.getElementById('mindmap-canvas-help')!
    // One line, as the suite's DOM (which lays nothing out) has it: the ordinary inset.
    view.rerender(<Harness items={cards} selectedId="middle" selectionRevision={1} />)
    expect(boxOf('middle', lastCamera()).top).toBeCloseTo(MINDMAP_VIEW_INSETS.top, 6)
    // Two lines: it starts 10 px down and is 39 px high.
    Object.defineProperties(help, {
      offsetTop: { configurable: true, value: 10 },
      offsetHeight: { configurable: true, value: 39 },
    })
    view.rerender(<Harness items={cards} selectedId="root" selectionRevision={2} />)
    expect(boxOf('root', lastCamera()).top).toBeCloseTo(49, 6)
    // A card that is already below the text is not moved for it.
    const settled = lastCamera()
    changed.mockClear()
    view.rerender(<Harness items={cards} selectedId="left" selectionRevision={3} />)
    expect(boxOf('left', settled).top).toBeGreaterThan(49)
    expect(changed).not.toHaveBeenCalled()
    // The panel's rule uses the same room. Opened for the card that is already selected
    // (no pick, so only that rule runs): at VIEW the root card starts at 32.8, which is
    // in view under one line of help and under the second line of two.
    cleanup()
    changed.mockClear()
    const again = await mount({ items: cards, selectedId: 'root', initial: VIEW })
    Object.defineProperties(document.getElementById('mindmap-canvas-help')!, {
      offsetTop: { configurable: true, value: 10 },
      offsetHeight: { configurable: true, value: 39 },
    })
    again.view.rerender(<Harness items={cards} selectedId="root" panelOpen />)
    act(() => resizeCanvas(420, 600))
    expect(boxOf('root', lastCamera()).top).toBeCloseTo(49, 6)
  })

  it('a card the layout has yet to place is followed once it is placed', async () => {
    // High above the canvas: the new card will be placed out of view.
    const high = { ...VIEW, y: -200 }
    const { view } = await mount({ items: cards, selectedId: 'left', initial: high })
    holdReplies = true
    const grown: MindmapNodeSummary[] = [
      ...cards,
      { ...cards[1]!, id: 'far', parentId: 'right', order: 9, title: 'far' },
    ]
    view.rerender(
      <Harness items={grown} selectedId="far" selectionRevision={1} topologyRevision={2} />,
    )
    // Not on the map yet: there is nowhere to go.
    expect(changed).not.toHaveBeenCalled()
    expect(heldReplies).toHaveLength(1)
    await act(async () => heldReplies.shift()!())
    expect(boxOf('far', lastCamera(), grown).top).toBeCloseTo(MINDMAP_VIEW_INSETS.top, 6)
    expect(lastCamera().zoom).toBe(high.zoom)
  })
})

describe('RFC-636 the question panel beside the canvas (design §4.4)', () => {
  // The panel leaves the canvas 420 of its 800.
  const NARROW = 420
  const besidePanel = NARROW - MINDMAP_PANEL_MARGIN

  it('leaves the map alone while the picked card fits beside the panel, and brings the next pick beside it', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    expect(boxOf('left', VIEW).right).toBeLessThan(besidePanel)
    view.rerender(<Harness items={cards} selectedId="left" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    expect(changed).not.toHaveBeenCalled()
    // RFC-490 left a card picked now where it was, under the panel.
    expect(boxOf('right', VIEW).left).toBeGreaterThan(NARROW)
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} panelOpen />)
    expect(changed).toHaveBeenCalledTimes(1)
    const beside = lastCamera()
    expect(boxOf('right', beside).right).toBeCloseTo(besidePanel, 6)
    expect([beside.y, beside.zoom]).toEqual([VIEW.y, VIEW.zoom])
    // Closing gives the width back. The reader moved nothing, so the map is put back
    // where it was, and the picked card is in view there.
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    act(() => resizeCanvas(800, 600))
    expect(lastCamera()).toEqual(VIEW)
    expect(root.getAttribute('data-camera')).toBe('400,60,0.85')
  })

  it('moves just far enough when the panel would cover the picked card, and takes it back on close', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'middle', initial: VIEW })
    expect(boxOf('middle', VIEW).right).toBeGreaterThan(besidePanel)
    view.rerender(<Harness items={cards} selectedId="middle" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    expect(changed).toHaveBeenCalledTimes(1)
    const nudged = lastCamera()
    // A horizontal move only, and no further than the margin beside the panel.
    expect(nudged.zoom).toBe(VIEW.zoom)
    expect(nudged.y).toBe(VIEW.y)
    expect(nudged.x).toBeLessThan(VIEW.x)
    expect(boxOf('middle', nudged).right).toBeCloseTo(besidePanel, 6)
    // Closing puts the map back exactly where it was.
    view.rerender(<Harness items={cards} selectedId="middle" />)
    act(() => resizeCanvas(800, 600))
    expect(changed).toHaveBeenCalledTimes(2)
    expect(lastCamera()).toEqual(VIEW)
    expect(root.getAttribute('data-camera')).toBe('400,60,0.85')
  })

  it('opening the panel for a node that is out of view shows the node', async () => {
    // RFC-490 moved the map on opening only for a card that was in view before.
    const far: MindmapCamera = { x: -900, y: 60, zoom: 0.85 }
    const { view } = await mount({ items: cards, selectedId: 'left', initial: far })
    expect(boxOf('left', far).right).toBeLessThan(0)
    view.rerender(<Harness items={cards} selectedId="left" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    expect(boxOf('left', lastCamera()).left).toBeCloseTo(MINDMAP_PANEL_MARGIN, 6)
  })

  it('a node picked in the same turn the panel opens ends up beside the panel, not under it', async () => {
    // "Next pending" from the toolbar picks a node and opens the panel at once.
    const far: MindmapCamera = { x: -900, y: 60, zoom: 0.85 }
    const { view } = await mount({ items: cards, selectedId: 'left', initial: far })
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} panelOpen />)
    // The canvas has not been resized yet: the card is not moved for the old width.
    expect(changed).not.toHaveBeenCalled()
    act(() => resizeCanvas(NARROW, 600))
    const settled = boxOf('right', lastCamera())
    expect(settled.left).toBeGreaterThanOrEqual(MINDMAP_PANEL_MARGIN - 1e-6)
    expect(settled.right).toBeLessThanOrEqual(besidePanel + 1e-6)
  })

  // Implementation gate (2026-12-03): whichever is noticed first, the pick or the new
  // size, the map ends in the same place. Following first used to place the card for the
  // full width, where the minimap was still showing and kept 32 px more free below.
  it('a pick and the panel opening in one turn end in the same place in either order', async () => {
    const starts: MindmapCamera[] = [
      VIEW,
      // Out of view to the left; low on the canvas, with the minimap showing; high above.
      { x: -900, y: 60, zoom: 0.85 },
      { x: 200, y: 420, zoom: 0.85 },
      { x: 520, y: -260, zoom: 0.85 },
    ]
    for (const start of starts) {
      for (const target of ['left', 'middle', 'right']) {
        const ends: MindmapCamera[] = []
        for (const resizeFirst of [false, true]) {
          cleanup()
          const { view } = await mount({ items: cards, selectedId: 'root', initial: start })
          view.rerender(
            <Harness
              items={cards}
              selectedId={target}
              selectionRevision={1}
              panelOpen
              resizeInCommit={resizeFirst ? [NARROW, 600] : undefined}
            />,
          )
          if (!resizeFirst) act(() => resizeCanvas(NARROW, 600))
          ends.push(changed.mock.calls.length ? lastCamera() : start)
        }
        const label = `${JSON.stringify(start)} → ${target}`
        expect(ends[1], label).toEqual(ends[0])
        // … and that place shows the card beside the panel, clear of the controls.
        const shown = boxOf(target, ends[0]!)
        expect(shown.left, label).toBeGreaterThanOrEqual(MINDMAP_PANEL_MARGIN - 1e-6)
        expect(shown.right, label).toBeLessThanOrEqual(besidePanel + 1e-6)
        expect(shown.top, label).toBeGreaterThanOrEqual(MINDMAP_VIEW_INSETS.top - 1e-6)
        expect(shown.bottom, label).toBeLessThanOrEqual(600 - MINDMAP_VIEW_INSETS.bottom + 1e-6)
      }
    }
    // The case that used to differ: from low on the canvas the card comes up no further
    // than the ordinary bottom inset asks, since the narrow canvas has no minimap.
    cleanup()
    const low = starts[2]!
    const { view } = await mount({ items: cards, selectedId: 'root', initial: low })
    expect(screen.queryByRole('button', { name: /Map navigation|全图导航/ })).not.toBeNull()
    view.rerender(<Harness items={cards} selectedId="left" selectionRevision={1} panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    expect(boxOf('left', lastCamera()).bottom).toBeCloseTo(600 - MINDMAP_VIEW_INSETS.bottom, 6)
  })

  it('closing the panel and picking in the same turn still shows the picked card', async () => {
    const { view, surface } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    view.rerender(<Harness items={cards} selectedId="left" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    // The reader moves the map themselves (840 px), so closing will not put it back.
    for (let press = 0; press < 14; press++) fireEvent.keyDown(surface, { key: 'ArrowRight' })
    const away = lastCamera()
    expect(boxOf('right', away).right).toBeLessThan(0)
    changed.mockClear()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    // Waiting for the canvas to get its width back.
    expect(changed).not.toHaveBeenCalled()
    act(() => resizeCanvas(800, 600))
    const shown = boxOf('right', lastCamera())
    expect(shown.left).toBeGreaterThanOrEqual(MINDMAP_VIEW_INSETS.left - 1e-6)
    expect(shown.right).toBeLessThanOrEqual(CANVAS.width - MINDMAP_VIEW_INSETS.right + 1e-6)
  })

  // "Open in focused answers" from the side panel: the canvas is hidden and no panel is
  // beside it any more, but it has not been resized to say so.
  it('a pick in the focused view, entered from the side panel, is applied at once and not replayed on return', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    view.rerender(<Harness items={cards} selectedId="left" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    view.rerender(<Harness items={cards} selectedId="left" />)
    act(() => resizeCanvas(0, 0))
    changed.mockClear()
    frames()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    // For the size the canvas last had, right away: nobody is watching it.
    expect(changed).toHaveBeenCalledTimes(1)
    expect(root.hasAttribute('data-moving')).toBe(false)
    expect(boxOf('right', lastCamera()).right).toBeCloseTo(besidePanel, 6)
    // Back on the map at its full width: the panel's closing rule puts the earlier view
    // back, where the picked card is in view. One write, nothing to watch.
    changed.mockClear()
    act(() => resizeCanvas(800, 600))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(lastCamera()).toEqual(VIEW)
    expect(root.hasAttribute('data-moving')).toBe(false)
  })

  it('keeps the position the reader chose while the panel was open', async () => {
    const { view, surface } = await mount({ items: cards, selectedId: 'middle', initial: VIEW })
    view.rerender(<Harness items={cards} selectedId="middle" panelOpen />)
    act(() => resizeCanvas(NARROW, 600))
    const nudged = lastCamera()
    // They pan the map themselves; that position is theirs to keep.
    fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(lastCamera()).toEqual({ ...nudged, y: nudged.y - 60 })
    changed.mockClear()
    view.rerender(<Harness items={cards} selectedId="middle" />)
    act(() => resizeCanvas(800, 600))
    expect(changed).not.toHaveBeenCalled()
  })

  it('keeps the visible centre on every other resize; only the panel opening is about the picked card', async () => {
    const { view } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    // The window (or the outline) resized the canvas: the RFC-372 rule.
    act(() => resizeCanvas(600, 500))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(lastCamera()).toEqual({ x: 300, y: 10, zoom: VIEW.zoom })
    // The panel opening does not recentre. It shows the picked card, which the earlier
    // resize had left 28 px short of the canvas's left edge.
    expect(boxOf('left', lastCamera()).left).toBeLessThan(0)
    view.rerender(<Harness items={cards} selectedId="left" panelOpen />)
    act(() => resizeCanvas(360, 500))
    expect(changed).toHaveBeenCalledTimes(2)
    expect(boxOf('left', lastCamera()).left).toBeCloseTo(MINDMAP_PANEL_MARGIN, 6)
    expect(lastCamera().y).toBe(10)
    // Once it is open, later resizes recentre again.
    const opened = lastCamera()
    act(() => resizeCanvas(400, 520))
    expect(changed).toHaveBeenCalledTimes(3)
    expect(lastCamera()).toEqual({ x: opened.x + 20, y: 20, zoom: VIEW.zoom })
  })
})

describe('RFC-636 moves take a moment and can be interrupted (design §4.3)', () => {
  const shifted = { ...VIEW, x: 520 }
  const inView = CANVAS.width - MINDMAP_VIEW_INSETS.right

  it('the move to a picked card is marked while it lasts and ends exactly at its target', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'left', initial: shifted })
    const clock = frames()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    // Under way, and nothing written yet: the first frame does not repeat the start.
    expect(changed).not.toHaveBeenCalled()
    expect(root.getAttribute('data-moving')).toBe('true')
    clock.step(MINDMAP_CAMERA_MOTION_MS / 2)
    const halfway = lastCamera()
    expect(halfway.x).toBeLessThan(shifted.x)
    expect(boxOf('right', halfway).right).toBeGreaterThan(inView)
    expect(root.getAttribute('data-moving')).toBe('true')
    clock.step(MINDMAP_CAMERA_MOTION_MS / 2)
    expect(boxOf('right', lastCamera()).right).toBeCloseTo(inView, 6)
    expect([lastCamera().y, lastCamera().zoom]).toEqual([shifted.y, shifted.zoom])
    expect(root.hasAttribute('data-moving')).toBe(false)
    const writes = changed.mock.calls.length
    clock.step(500)
    expect(changed).toHaveBeenCalledTimes(writes)
  })

  it('a drag takes over at once and the move does not go on', async () => {
    const { view, root, surface } = await mount({
      items: cards,
      selectedId: 'left',
      initial: shifted,
    })
    const clock = frames()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    clock.step(50)
    const during = lastCamera()
    expect(boxOf('right', during).right).toBeGreaterThan(inView)
    fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: 300, clientY: 300 })
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 330, clientY: 300 })
    expect(lastCamera()).toEqual({ ...during, x: during.x + 30 })
    expect(root.hasAttribute('data-moving')).toBe(false)
    const writes = changed.mock.calls.length
    clock.step(500)
    // Only what the hand does from here on.
    expect(changed).toHaveBeenCalledTimes(writes)
    fireEvent.pointerUp(surface, { pointerId: 1, button: 0, clientX: 330, clientY: 300 })
    expect(selected).not.toHaveBeenCalled()
  })

  it('three quick zoom steps are three steps, about the centre of the canvas', async () => {
    await mount()
    const clock = frames()
    const zoomIn = screen.getByRole('button', { name: /Zoom in|放大/ })
    fireEvent.click(zoomIn)
    clock.step(40)
    fireEvent.click(zoomIn)
    fireEvent.click(zoomIn)
    clock.step(MINDMAP_CAMERA_MOTION_MS)
    // Each step builds on where the map was heading, not on where it happened to be.
    expect(lastCamera().zoom).toBeCloseTo(0.8 * 1.25 ** 3, 10)
    // The harness starts with the world origin… at (400, 300), the centre: it stays.
    expect(lastCamera().x).toBeCloseTo(400, 6)
    expect(lastCamera().y).toBeCloseTo(300, 6)
  })

  it('"fit" travels to the same place it used to jump to', async () => {
    const { root } = await mount()
    const clock = frames()
    fireEvent.click(screen.getByRole('button', { name: /Fit all|适应全图/ }))
    expect(changed).not.toHaveBeenCalled()
    expect(root.getAttribute('data-moving')).toBe('true')
    clock.step(MINDMAP_CAMERA_MOTION_MS)
    expect(lastCamera()).toEqual(
      fitMindmap(layoutMindmap(topology(nodes), 'root', 3).bounds, CANVAS),
    )
    expect(root.hasAttribute('data-moving')).toBe(false)
  })

  it('the keys and the minimap travel like the buttons do', async () => {
    const { root, surface } = await mount({ items: cards, initial: VIEW })
    const clock = frames()
    const arrives = () => {
      expect(root.getAttribute('data-moving')).toBe('true')
      clock.step(MINDMAP_CAMERA_MOTION_MS)
      expect(root.hasAttribute('data-moving')).toBe(false)
      return lastCamera()
    }
    fireEvent.keyDown(surface, { key: '+' })
    // Nothing written at once: it is on its way.
    expect(changed).not.toHaveBeenCalled()
    expect(arrives().zoom).toBeCloseTo(VIEW.zoom * 1.25, 10)
    fireEvent.keyDown(surface, { key: '-' })
    expect(arrives().zoom).toBeCloseTo(VIEW.zoom, 10)
    fireEvent.keyDown(surface, { key: '0' })
    expect(arrives()).toEqual(fitMindmap(layoutMindmap(topology(cards), 'root', 3).bounds, CANVAS))
    // Part of the map out of view, so the minimap is there to be clicked.
    for (let press = 0; press < 3; press++) fireEvent.keyDown(surface, { key: 'ArrowRight' })
    const away = lastCamera()
    changed.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Map navigation|全图导航/ }))
    expect(changed).not.toHaveBeenCalled()
    const back = arrives()
    expect(back.zoom).toBe(away.zoom)
    expect(back.x).not.toBe(away.x)
    // The arrow keys are the hand on the map: no travelling.
    changed.mockClear()
    fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(root.hasAttribute('data-moving')).toBe(false)
  })

  it('with reduced motion the map is simply there', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'left', initial: shifted })
    frames()
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) => ({ matches: query.includes('prefers-reduced-motion') }) as MediaQueryList,
    )
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(boxOf('right', lastCamera()).right).toBeCloseTo(inView, 6)
    expect(root.hasAttribute('data-moving')).toBe(false)
  })

  it('a canvas that is not on screen is not animated, and a move in flight ends at its target', async () => {
    const { view, root, surface } = await mount({
      items: cards,
      selectedId: 'left',
      initial: shifted,
    })
    frames()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    expect(root.getAttribute('data-moving')).toBe('true')
    // The focused view, another tab on a phone: the canvas reports no size.
    act(() => resizeCanvas(0, 0))
    expect(boxOf('right', lastCamera()).right).toBeCloseTo(inView, 6)
    expect(root.hasAttribute('data-moving')).toBe(false)
    // While it is away, a pick is applied at once, for the size it last had.
    for (let press = 0; press < 5; press++) fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(boxOf('right', lastCamera()).left).toBeGreaterThan(CANVAS.width)
    changed.mockClear()
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={2} />)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(boxOf('right', lastCamera()).right).toBeCloseTo(inView, 6)
    expect(root.hasAttribute('data-moving')).toBe(false)
  })
})

describe('RFC-636 the minimap (design §4.5)', () => {
  const minimap = () => screen.queryByRole('button', { name: /Map navigation|全图导航/ })

  it('is there only when part of the map is out of view and the canvas has the room', async () => {
    const { surface } = await mount({ items: cards, initial: VIEW })
    // The whole map is on the canvas: nowhere to navigate to.
    expect(minimap()).toBeNull()
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(boxOf('left', lastCamera()).left).toBeLessThan(0)
    expect(minimap()).not.toBeNull()
    // No wider than the limit: the controls need the room.
    act(() => resizeCanvas(MINDMAP_MINIMAP_MIN_WIDTH, 600))
    expect(boxOf('left', lastCamera()).left).toBeLessThan(0)
    expect(minimap()).toBeNull()
    act(() => resizeCanvas(MINDMAP_MINIMAP_MIN_WIDTH + 1, 600))
    expect(minimap()).not.toBeNull()
  })

  it('a click on it takes the map there', async () => {
    const { surface } = await mount({ items: cards, initial: VIEW })
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    // From the keyboard (no pointer position): the middle of the map, which is 82
    // world units below the root's centre.
    fireEvent.click(minimap()!)
    expect(lastCamera().x).toBeCloseTo(400, 6)
    expect(lastCamera().y).toBeCloseTo(300 - 82 * 0.85, 6)
    expect(lastCamera().zoom).toBe(0.85)
  })

  it('while it shows, a picked card is kept clear of it', async () => {
    // The map is partly off to the left and low on the canvas.
    const low: MindmapCamera = { x: 200, y: 400, zoom: 0.85 }
    const { view } = await mount({ items: cards, selectedId: 'root', initial: low })
    expect(minimap()).not.toBeNull()
    // The card ends at 566.6: under the minimap's band, which starts at 504.
    expect(boxOf('right', low).bottom).toBeGreaterThan(CANVAS.height - MINDMAP_MINIMAP_INSET)
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    expect(boxOf('right', lastCamera()).bottom).toBeCloseTo(
      CANVAS.height - MINDMAP_MINIMAP_INSET,
      6,
    )
    expect(lastCamera().x).toBe(low.x)
  })
})

describe('RFC-636 the canvas does no more than it has to (design §4.6)', () => {
  it('one worker serves every layout, and an answer for an earlier column count is not taken', async () => {
    const { view, root } = await mount({ items: cards, selectedId: 'middle', initial: VIEW })
    expect(workers).toBe(1)
    const threeColumns = root.getAttribute('data-world-width')
    holdReplies = true
    view.rerender(<Harness items={cards} selectedId="middle" columns={1} />)
    view.rerender(<Harness items={cards} selectedId="middle" columns={3} />)
    expect(posted.map((request) => request.revision)).toEqual(['root:1:3', 'root:1:1', 'root:1:3'])
    expect(workers).toBe(1)
    changed.mockClear()
    // The answer for one column arrives now that the canvas wants three again.
    await act(async () => heldReplies.shift()!())
    expect(root.getAttribute('data-world-width')).toBe(threeColumns)
    expect(changed).not.toHaveBeenCalled()
    await act(async () => heldReplies.shift()!())
    expect(root.getAttribute('data-world-width')).toBe(threeColumns)
    expect(root.getAttribute('data-columns')).toBe('3')
  })

  it('a pick asks for no layout; a new structure does', async () => {
    const { view } = await mount({ items: cards, selectedId: 'left', initial: VIEW })
    view.rerender(<Harness items={cards} selectedId="right" selectionRevision={1} />)
    view.rerender(<Harness items={cards} selectedId="middle" selectionRevision={2} />)
    expect(posted).toHaveLength(1)
    view.rerender(
      <Harness items={cards} selectedId="middle" selectionRevision={2} topologyRevision={2} />,
    )
    expect(posted).toHaveLength(2)
    expect(posted[1]!.revision).toBe('root:2:3')
    expect(workers).toBe(1)
  })

  it('gives the drawing surface a size only when the size changes', async () => {
    const { surface } = await mount({ items: cards, initial: VIEW })
    let width = surface.width
    const assigned = vi.fn((value: number) => {
      width = value
    })
    Object.defineProperty(surface, 'width', {
      configurable: true,
      get: () => width,
      set: assigned,
    })
    // Redrawing for a camera change reuses the surface …
    fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    await waitFor(() => expect(drawMindmap).toHaveBeenCalled())
    expect(assigned).not.toHaveBeenCalled()
    // … and a new size is assigned once.
    act(() => resizeCanvas(700, 600))
    expect(assigned).toHaveBeenCalledTimes(1)
    expect(assigned).toHaveBeenLastCalledWith(700 * (window.devicePixelRatio || 1))
  })

  it('at a fractional pixel ratio the minimap gets whole pixels, once', async () => {
    // 150 x 1.25 is 187.5: a canvas keeps 187, which never compared equal to it.
    vi.stubGlobal('devicePixelRatio', 1.25)
    const { surface } = await mount({ items: cards, initial: VIEW })
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    fireEvent.keyDown(surface, { key: 'ArrowRight' })
    const mini = screen
      .getByRole('button', { name: /Map navigation|全图导航/ })
      .querySelector('canvas')!
    await waitFor(() => expect(mini.width).toBe(188))
    expect(mini.height).toBe(115)
    let width = mini.width
    const assigned = vi.fn((value: number) => {
      width = value
    })
    Object.defineProperty(mini, 'width', { configurable: true, get: () => width, set: assigned })
    vi.mocked(drawMindmap).mockClear()
    fireEvent.keyDown(surface, { key: 'ArrowUp' })
    await waitFor(() => expect(drawMindmap).toHaveBeenCalled())
    expect(assigned).not.toHaveBeenCalled()
  })
})
