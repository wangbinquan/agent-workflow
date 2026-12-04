import { useState, type ComponentProps } from 'react'
import type { MindmapCamera } from '@/lib/clarify/mindmap/geometry'
import { MindmapCanvas } from './MindmapCanvas'

/**
 * RFC-636: the canvas together with its camera. The camera changes on every frame of a
 * drag and of every move the interface makes. Held here, those changes re-render the
 * canvas and nothing else: the outline and the question panel do not follow the camera.
 */
export function MindmapMap(
  props: Omit<ComponentProps<typeof MindmapCanvas>, 'camera' | 'onCameraChange'>,
) {
  const [camera, setCamera] = useState<MindmapCamera | null>(null)
  return <MindmapCanvas {...props} camera={camera} onCameraChange={setCamera} />
}
