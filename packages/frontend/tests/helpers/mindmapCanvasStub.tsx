import type { ReactElement, ReactNode } from 'react'
import { render as rtlRender, type RenderOptions } from '@testing-library/react'
import {
  MindmapCanvasOverrideContext,
  type MindmapCanvasProps,
} from '@/components/clarify/mindmap/MindmapCanvas'

/**
 * RFC-704 T2c: Renders a component tree with a test-only `MindmapCanvas` override provided via
 * `MindmapCanvasOverrideContext` instead of `vi.mock`, keeping the test file eligible for
 * `dom-shared` (`isolate: false`). The wrapper remains mounted across `rerender(...)`.
 */
export function createMindmapCanvasRender(
  stub: (props: MindmapCanvasProps) => ReactNode,
): (ui: ReactElement, options?: RenderOptions) => ReturnType<typeof rtlRender> {
  return (ui, options) => {
    const OuterWrapper = options?.wrapper
    return rtlRender(ui, {
      ...options,
      wrapper: ({ children }) => (
        <MindmapCanvasOverrideContext.Provider value={stub}>
          {OuterWrapper ? <OuterWrapper>{children}</OuterWrapper> : children}
        </MindmapCanvasOverrideContext.Provider>
      ),
    })
  }
}
