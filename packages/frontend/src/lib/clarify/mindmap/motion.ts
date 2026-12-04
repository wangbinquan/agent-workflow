import type { MindmapCamera, MindmapViewport } from './geometry'

/** RFC-636: how long the map takes to get where the interface sends it. */
export const MINDMAP_CAMERA_MOTION_MS = 200

const easeOut = (t: number) => 1 - (1 - t) ** 3
const sameCamera = (a: MindmapCamera, b: MindmapCamera) =>
  a.x === b.x && a.y === b.y && a.zoom === b.zoom

/**
 * The camera `t` of the way from one view to another (0..1, eased). The scale changes by
 * equal ratios and the world point at the centre of the canvas moves in a straight line:
 * a plain pan is a straight line, and a zoom about the centre keeps its centre.
 */
export function interpolateMindmapCamera(
  from: MindmapCamera,
  to: MindmapCamera,
  viewport: MindmapViewport,
  t: number,
): MindmapCamera {
  if (!(t > 0)) return from
  if (t >= 1) return to
  const eased = easeOut(t)
  const centre = (camera: MindmapCamera) => ({
    x: (viewport.width / 2 - camera.x) / camera.zoom,
    y: (viewport.height / 2 - camera.y) / camera.zoom,
  })
  const a = centre(from)
  const b = centre(to)
  const zoom = from.zoom * (to.zoom / from.zoom) ** eased
  return {
    zoom,
    x: viewport.width / 2 - (a.x + (b.x - a.x) * eased) * zoom,
    y: viewport.height / 2 - (a.y + (b.y - a.y) * eased) * zoom,
  }
}

export interface MindmapMotion {
  /** Where the map will be when the move is over. */
  readonly target: MindmapCamera
  /** Stops where the map is now. */
  cancel(): void
  /** Ends the move at its target at once. */
  finish(): void
}

/**
 * Moves the camera from one view to another over `duration`. The clock and the frame
 * scheduler are the caller's. The first frame does not repeat the starting view, the
 * last write is exactly `to`, and `done` is called once however the move ends. A
 * scheduler that calls back at once (a test double, no real frames) ends the move at its
 * target instead of spinning.
 */
export function animateMindmapCamera(input: {
  from: MindmapCamera
  to: MindmapCamera
  viewport: MindmapViewport
  duration?: number
  now(): number
  requestFrame(callback: () => void): number
  cancelFrame(handle: number): void
  apply(camera: MindmapCamera): void
  done?(): void
}): MindmapMotion {
  const { from, to, viewport, now, requestFrame, cancelFrame, apply } = input
  const duration = input.duration ?? MINDMAP_CAMERA_MOTION_MS
  let ended = false
  let handle: number | null = null
  const end = (write: boolean) => {
    if (ended) return
    ended = true
    if (handle !== null) cancelFrame(handle)
    handle = null
    if (write) apply(to)
    input.done?.()
  }
  const started = now()
  const schedule = () => {
    let synchronous = true
    const scheduled = requestFrame(() => {
      if (ended) return
      handle = null
      if (synchronous) return end(true)
      const t = (now() - started) / duration
      if (!(t < 1)) return end(true)
      apply(interpolateMindmapCamera(from, to, viewport, t))
      schedule()
    })
    synchronous = false
    if (!ended) handle = scheduled
  }
  if (sameCamera(from, to)) end(false)
  else if (!(duration > 0)) end(true)
  else schedule()
  return { target: to, cancel: () => end(false), finish: () => end(true) }
}
