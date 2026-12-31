import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ReactFlowProvider } from '@xyflow/react'
import { render } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import {
  __testToFlowEdges as toFlowEdges,
  __testToFlowNodes as toFlowNodes,
} from '../src/components/canvas/WorkflowCanvas'
import { AgentNode } from '../src/components/canvas/nodes/AgentNode'
import { GroupWrapperNode } from '../src/components/canvas/nodes/WrapperNodes'
import type { CanvasNodeData } from '../src/components/canvas/nodes/types'
import i18n, { setLanguage } from '../src/i18n'
import { nodeNameInASentence } from '../src/lib/node-names'

function renderAgent(data: CanvasNodeData, selected = false) {
  return render(
    <ReactFlowProvider>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <AgentNode {...({ id: data.nodeId, type: data.kind, data, selected } as any)} />
    </ReactFlowProvider>,
  )
}

function data(surface: CanvasNodeData['surface']): CanvasNodeData {
  return {
    surface,
    nodeId: 'agent-technical-id',
    kind: 'agent-single',
    title: 'Build API',
    inputPorts: ['request'],
    outputPorts: ['result'],
    validation: { errors: 2, warnings: 1 },
  }
}

describe('WorkflowCanvas surface isolation', () => {
  test('editor card shows business/configuration state while task keeps its legacy technical id', () => {
    const editor = renderAgent(data('editor'), true)
    const editorCard = editor.container.querySelector('.canvas-node')
    expect(editorCard?.getAttribute('data-surface')).toBe('editor')
    expect(editorCard?.classList.contains('canvas-node--selected')).toBe(true)
    expect(editor.container.querySelector('.canvas-node__title')?.textContent).toBe('Build API')
    expect(editor.container.querySelector('.canvas-node__configuration')?.textContent).toMatch(
      /1.*1/,
    )
    expect(editor.container.querySelector('.canvas-node__id')).toBeNull()
    expect(editor.container.querySelector('.canvas-node__validation')?.textContent).toMatch(/2.*1/)
    editor.unmount()

    const task = renderAgent(data('task'))
    expect(task.container.querySelector('.canvas-node')?.getAttribute('data-surface')).toBe('task')
    expect(task.container.querySelector('.canvas-node__id')?.textContent).toBe('agent-technical-id')
    expect(task.container.querySelector('.canvas-node__configuration')).toBeNull()
    expect(task.container.querySelector('.canvas-node__validation')).toBeNull()
  })

  test('production call sites are explicit and editor-only sizing/hit-area CSS is scoped', () => {
    const root = resolve(import.meta.dirname, '..', 'src')
    expect(readFileSync(resolve(root, 'routes/workflows.edit.tsx'), 'utf8')).toContain(
      'surface="editor"',
    )
    expect(readFileSync(resolve(root, 'routes/tasks.detail.tsx'), 'utf8')).toContain(
      'surface="task"',
    )
    expect(
      readFileSync(resolve(root, 'components/workgroup/DynamicWorkflowPanel.tsx'), 'utf8'),
    ).toContain('surface="workgroup-preview"')

    const css = readFileSync(resolve(root, 'styles.css'), 'utf8')
    expect(css).toMatch(
      /\.canvas-node\[data-surface='editor'\]:not\(\.canvas-node--wrapper-group\)[^{]*\{[^}]*width: 240px/s,
    )
    expect(css).toMatch(
      /\.canvas-node\[data-surface='editor'\]\s+\.canvas-node__handle:not\(\.canvas-node__handle--catchall\)::after\s*\{[^}]*inset: -8px/s,
    )
  })

  // Regression: the task page drew every wrapper as "Git Wrapper" or "Loop Wrapper". The question board names the wrapper
  // that goes on by its title, which nobody could find on that canvas.
  test('the task page prints the title that a wrapper has, at any depth, and nothing for one without', () => {
    const wrappers = [
      { id: 'outer', kind: 'wrapper-loop', title: 'Fix rounds', nodeIds: ['middle'] },
      { id: 'middle', kind: 'wrapper-git', title: 'Code and check', nodeIds: ['wrapper-loop_9'] },
      { id: 'wrapper-loop_9', kind: 'wrapper-loop', title: '', nodeIds: ['wrapper-git_7'] },
      { id: 'wrapper-git_7', kind: 'wrapper-git', nodeIds: ['wrapper-fanout_3'] },
      { id: 'wrapper-fanout_3', kind: 'wrapper-fanout', nodeIds: [] },
    ]
    const printed = (surface: CanvasNodeData['surface']) =>
      toFlowNodes(
        wrappers as never,
        [],
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        surface,
      ).map((node) => {
        const drawn = render(
          <ReactFlowProvider>
            {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
            <GroupWrapperNode {...({ id: node.id, type: node.type, data: node.data } as any)} />
          </ReactFlowProvider>,
        )
        const kind = drawn.container.querySelector('.canvas-node__kind')?.textContent ?? ''
        const title = drawn.container.querySelector('.canvas-node__title')
        const row = {
          // Behind its icon.
          kind: kind.slice(kind.indexOf(' ') + 1),
          title: title?.textContent ?? null,
          tooltip: title?.getAttribute('title') ?? null,
        }
        drawn.unmount()
        return row
      })

    setLanguage('en-US')
    expect(printed('task')).toEqual([
      { kind: 'Loop Wrapper', title: 'Fix rounds', tooltip: 'Fix rounds' },
      { kind: 'Git Wrapper', title: 'Code and check', tooltip: 'Code and check' },
      { kind: 'Loop Wrapper', title: null, tooltip: null },
      { kind: 'Git Wrapper', title: null, tooltip: null },
      { kind: 'Fanout Wrapper', title: null, tooltip: null },
    ])
    // What a sentence calls each of them stands on it, in either language.
    for (const language of ['zh-CN', 'en-US'] as const) {
      setLanguage(language)
      expect(
        wrappers.map(({ id }) =>
          nodeNameInASentence({ nodes: wrappers }, id, (key) => i18n.t(key)),
        ),
      ).toEqual(printed('task').map((row) => row.title ?? row.kind))
    }
    // The editor goes on printing the id where there is no title, and a preview prints neither.
    expect(printed('editor').map((row) => row.title)).toEqual([
      'Fix rounds',
      'Code and check',
      'wrapper-loop_9',
      'wrapper-git_7',
      'wrapper-fanout_3',
    ])
    expect(printed('workgroup-preview').map((row) => row.title)).toEqual(wrappers.map(() => null))
    expect(printed('intent-preview').map((row) => row.title)).toEqual(wrappers.map(() => null))
  })

  // Regression: task execution reused the editor edge projection and therefore
  // exposed a midpoint "+" even though the runtime canvas cannot persist edits.
  test('edge insertion affordance is editor-only', () => {
    const edge = {
      id: 'source-target',
      source: { nodeId: 'source', portName: 'result' },
      target: { nodeId: 'target', portName: 'input' },
    }
    const onInsertNode = () => undefined
    const project = (
      surface: CanvasNodeData['surface'],
      readOnly: boolean | undefined,
      hasChangeHandler: boolean,
    ) =>
      toFlowEdges([edge], undefined, new Set([edge.id]), {
        surface,
        readOnly,
        hasChangeHandler,
        onInsertNode,
      })[0]

    expect(project('task', undefined, false)?.data).toBeUndefined()
    expect(project('task', undefined, true)?.data).toBeUndefined()
    expect(project('workgroup-preview', undefined, true)?.data).toBeUndefined()
    expect(project('editor', true, true)?.data).toBeUndefined()
    expect(project('editor', false, false)?.data).toBeUndefined()
    expect(project('editor', false, true)?.data).toMatchObject({ onInsertNode })
    expect(
      toFlowEdges([edge], undefined, new Set([edge.id]), {
        surface: 'editor',
        readOnly: false,
        hasChangeHandler: true,
        onInsertNode,
        showInlineActions: false,
      })[0]?.data,
    ).toBeUndefined()
  })
})
