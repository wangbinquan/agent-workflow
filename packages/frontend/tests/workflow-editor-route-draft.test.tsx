// RFC-199 B2/T4 route integration lock. This renders the real
// WorkflowEditorLoaded + useWorkflowEditorDraft controller under a real
// QueryClient/router while replacing only xyflow chrome and the physical WS.
// It protects the seams that source-string tests cannot prove:
//   - canvas + rename coalesce into one captured full-snapshot PUT;
//   - an own WS echo arriving before HTTP does not create a false conflict;
//   - dirty foreign query data enters conflict without writing the old base
//     back over React Query's newer row;
//   - terminal "return to workflows" is an explicit leave decision and does
//     not self-block on the unsaved guard.

import { createContext, useContext } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  Agent,
  CreateWorkflow,
  SaveWorkflowReceipt,
  UpdateWorkflow,
  WorkflowDefinition,
  WorkflowDetail,
  WorkflowSnapshotHash,
  WorkflowValidationReceipt,
} from '@agent-workflow/shared'
import { ApiError, api } from '@/api/client'
import type { WorkflowSyncFrame, WorkflowSyncOptions } from '@/hooks/useWorkflowSync'
import { setBaseUrl, setToken } from '@/stores/auth'
import { WorkflowEditorLoaded } from '@/routes/workflows.edit'
import { fullAccessActorPayload, seedFullAccessActor } from './unexpectedNetwork'
import { askAccountAgain } from './helpers/accountAnswer'

const syncHarness = vi.hoisted(
  (): {
    options: WorkflowSyncOptions | null
    state: { connected: boolean; connectionEpoch: number }
  } => ({
    options: null,
    state: { connected: false, connectionEpoch: 0 },
  }),
)

const canvasHistoryHarness = vi.hoisted(() => ({
  clearSelection: vi.fn(),
  restoreSelection: vi.fn(),
  openNodePicker: vi.fn(),
  openConnection: vi.fn(),
  closeModalSurface: vi.fn(),
}))

vi.mock('@/hooks/useWorkflowSync', () => ({
  useWorkflowSync: (options: WorkflowSyncOptions) => {
    syncHarness.options = options
    return syncHarness.state
  },
}))

vi.mock('@/components/AclPanel', () => ({ AclPanel: () => null }))
vi.mock('@/components/ConfirmButton', () => ({
  ConfirmButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
}))
vi.mock('@/components/canvas/EditorSidebar', () => ({
  EditorSidebar: () => null,
  EditorPaletteContent: () => null,
}))
vi.mock('@/components/canvas/EdgeInspector', () => ({ EdgeInspector: () => null }))
vi.mock('@/components/workflow-editor/WorkflowStarterDialog', () => ({
  WorkflowStarterDialog: ({
    open,
    onApply,
    onUseBlank,
  }: {
    open: boolean
    onApply: (definition: WorkflowDefinition) => void
    onUseBlank: () => void
  }) =>
    open ? (
      <>
        <button
          type="button"
          data-testid="mock-starter-apply"
          onClick={() =>
            onApply({
              $schema_version: 4,
              inputs: [{ kind: 'text', key: 'starter', label: 'Starter' }],
              nodes: [{ id: 'starter_input', kind: 'input', inputKey: 'starter' }],
              edges: [],
            })
          }
        >
          apply starter
        </button>
        <button type="button" data-testid="mock-starter-blank" onClick={onUseBlank}>
          use blank
        </button>
      </>
    ) : null,
}))
vi.mock('@/components/canvas/NodeInspector', () => ({
  NodeInspector: ({
    definition,
    selectedNodeId,
    onChange,
    onConnect,
  }: {
    definition: WorkflowDefinition
    selectedNodeId: string | null
    onChange: (definition: WorkflowDefinition, meta: Record<string, unknown>) => void
    onConnect?: (nodeId: string, trigger: HTMLElement) => void
  }) => (
    <>
      <button
        type="button"
        data-testid="inspector-change"
        onClick={() =>
          onChange(
            {
              ...definition,
              inputs: [
                ...definition.inputs,
                { kind: 'text', key: 'inspector', label: 'Inspector' },
              ],
            },
            {
              source: 'inspector',
              label: 'Edit inspector',
              mergeKey: 'node:a:title',
              transaction: 'update',
            },
          )
        }
      >
        change inspector
      </button>
      {onConnect !== undefined && selectedNodeId !== null ? (
        <button
          type="button"
          data-testid="inspector-connect-next"
          onClick={(event) => onConnect(selectedNodeId, event.currentTarget)}
        >
          connect next
        </button>
      ) : null}
    </>
  ),
}))
vi.mock('@/components/canvas/WorkflowCanvas', async () => {
  const React = await import('react')
  return {
    WorkflowCanvas: React.forwardRef<
      unknown,
      {
        definition: WorkflowDefinition
        authoritativeLoadEpoch?: number
        onChange: (definition: WorkflowDefinition) => void
        onSelect?: (selection: { kind: 'node' | 'edge'; id: string } | null) => void
        onStartFromTemplate?: (trigger: HTMLElement) => void
      }
    >(function MockWorkflowCanvas(
      { definition, authoritativeLoadEpoch, onChange, onSelect, onStartFromTemplate },
      ref,
    ) {
      React.useImperativeHandle(ref, () => ({
        addPaletteItemAtViewportCenter: () => undefined,
        openNodePicker: canvasHistoryHarness.openNodePicker,
        openConnection: canvasHistoryHarness.openConnection,
        closeModalSurface: canvasHistoryHarness.closeModalSurface,
        clearSelection: canvasHistoryHarness.clearSelection,
        restoreSelection: canvasHistoryHarness.restoreSelection,
      }))
      return (
        <>
          <output data-testid="canvas-input-count">{definition.inputs.length}</output>
          <output data-testid="canvas-authoritative-load-epoch">
            {authoritativeLoadEpoch ?? 0}
          </output>
          {onStartFromTemplate !== undefined ? (
            <button
              type="button"
              data-testid="workflow-empty-start-template"
              onClick={(event) => onStartFromTemplate(event.currentTarget)}
            >
              start from template
            </button>
          ) : null}
          {definition.nodes[0] !== undefined ? (
            <button
              type="button"
              data-testid="canvas-select-node"
              onClick={() => onSelect?.({ kind: 'node', id: definition.nodes[0]!.id })}
            >
              select node
            </button>
          ) : null}
          <button
            type="button"
            data-testid="canvas-change"
            onClick={() =>
              onChange({
                ...definition,
                inputs: [...definition.inputs, { kind: 'text', key: 'prompt', label: 'Prompt' }],
              })
            }
          >
            change canvas
          </button>
        </>
      )
    }),
  }
})

function hash(char: string): WorkflowSnapshotHash {
  return char.repeat(64) as WorkflowSnapshotHash
}

function detail(
  version = 1,
  name = 'workflow',
  description = 'base',
  snapshotHash = hash('a'),
): WorkflowDetail {
  return {
    id: 'wf-1',
    name,
    description,
    definition: { $schema_version: 4, inputs: [], nodes: [], edges: [] },
    version,
    schemaVersion: 4,
    createdAt: 1,
    updatedAt: version * 100,
    snapshotHash,
  }
}

function validationReceipt(
  version = 1,
  snapshotHash: WorkflowSnapshotHash = hash('a'),
  issues: WorkflowValidationReceipt['issues'] = [],
): WorkflowValidationReceipt {
  return {
    revision: {
      workflowId: 'wf-1',
      version,
      snapshotHash,
      updatedAt: version * 100,
    },
    validationContextHash: hash('c'),
    validatedAt: 10_000,
    ok: !issues.some((issue) => (issue.severity ?? 'error') === 'error'),
    issues,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface Observation {
  detail: WorkflowDetail
  error: unknown
}

const ObservationContext = createContext<Observation | null>(null)

function renderEditor(initial: WorkflowDetail) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seedFullAccessActor(qc, 'token')
  qc.setQueryData(['workflows', initial.id], initial)
  const root = createRootRoute({ component: Outlet })
  const editor = createRoute({
    getParentRoute: () => root,
    path: '/editor',
    component: function EditorHarness() {
      const observation = useContext(ObservationContext)
      if (observation === null) throw new Error('missing observation')
      return (
        <WorkflowEditorLoaded
          workflowId={initial.id}
          initial={initial}
          observedDetail={observation.detail}
          queryError={observation.error}
          onRefetch={() => {}}
        />
      )
    },
  })
  const list = createRoute({
    getParentRoute: () => root,
    path: '/workflows',
    component: () => <div data-testid="workflow-list">workflow list</div>,
  })
  const created = createRoute({
    getParentRoute: () => root,
    path: '/workflows/$id',
    component: () => <div data-testid="created-workflow">created workflow</div>,
  })
  const launch = createRoute({
    getParentRoute: () => root,
    path: '/workflows/$id/launch',
    component: () => <div data-testid="workflow-launch">workflow launch</div>,
  })
  const router = createRouter({
    routeTree: root.addChildren([editor, list, created, launch]),
    history: createMemoryHistory({ initialEntries: ['/editor'] }),
  })
  const tree = (observation: Observation) => (
    <ObservationContext.Provider value={observation}>
      <QueryClientProvider client={qc}>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <RouterProvider router={router as any} />
      </QueryClientProvider>
    </ObservationContext.Provider>
  )
  const view = render(tree({ detail: initial, error: null }))
  return {
    container: view.container,
    qc,
    router,
    rerender: (observation: Observation) => view.rerender(tree(observation)),
  }
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  })
}

function renameLocal(name: string, description: string): void {
  fireEvent.click(screen.getByTestId('workflow-more-actions'))
  fireEvent.click(screen.getByTestId('workflow-rename-button'))
  fireEvent.change(screen.getByTestId('workflow-rename-name'), { target: { value: name } })
  fireEvent.change(screen.getByTestId('workflow-rename-description'), {
    target: { value: description },
  })
  fireEvent.click(screen.getByTestId('workflow-rename-confirm'))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1536 })
  setBaseUrl('http://daemon.test')
  setToken('token')
  syncHarness.options = null
  syncHarness.state = { connected: false, connectionEpoch: 0 }
  vi.spyOn(api, 'get').mockImplementation(async (path) =>
    path === '/api/auth/me' ? (fullAccessActorPayload() as never) : ([] as never),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('WorkflowEditorLoaded RFC-199 draft integration', () => {
  test('starter replacement is one composite history transaction and one Undo restores the prior graph', async () => {
    renderEditor(detail())
    await flushEffects()

    // The starter entry lives only on the empty canvas now — the header
    // duplicate was removed (user decision, 2026-07-21).
    expect(screen.queryByTestId('workflow-start-template')).toBeNull()
    fireEvent.click(screen.getByTestId('workflow-empty-start-template'))
    fireEvent.click(screen.getByTestId('mock-starter-apply'))
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')
    expect(screen.getByTestId('workflow-undo').textContent).toContain('Apply workflow starter')

    fireEvent.click(screen.getByTestId('workflow-undo'))
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('0')
  })

  test('visible Undo/Redo restores the composite draft and a new edit clears redo', async () => {
    renderEditor(detail())
    await flushEffects()

    const undo = screen.getByTestId('workflow-undo') as HTMLButtonElement
    const redo = screen.getByTestId('workflow-redo') as HTMLButtonElement
    expect(undo.disabled).toBe(true)
    expect(redo.disabled).toBe(true)

    fireEvent.click(screen.getByTestId('canvas-change'))
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')
    expect(undo.disabled).toBe(false)
    expect(undo.textContent).toContain('Undo:')
    expect(undo.title).toContain('Undo:')

    fireEvent.click(undo)
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('0')
    expect(redo.disabled).toBe(false)
    expect(redo.textContent).toContain('Redo:')

    fireEvent.click(redo)
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')

    fireEvent.click(undo)
    fireEvent.click(screen.getByTestId('canvas-change'))
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')
    expect(redo.disabled).toBe(true)
  })

  test('ordinary inspector input does not publish a selection restore; Undo does', async () => {
    const initial = detail()
    initial.definition = {
      ...initial.definition,
      nodes: [{ id: 'node-a', kind: 'agent-single', agentName: 'coder' }],
    }
    renderEditor(initial)
    await flushEffects()
    fireEvent.click(screen.getByTestId('canvas-select-node'))
    const initialRestoreCalls = canvasHistoryHarness.restoreSelection.mock.calls.length

    fireEvent.click(screen.getByTestId('inspector-change'))
    expect(canvasHistoryHarness.restoreSelection).toHaveBeenCalledTimes(initialRestoreCalls)

    fireEvent.click(screen.getByTestId('workflow-undo'))
    expect(canvasHistoryHarness.restoreSelection).toHaveBeenCalledTimes(initialRestoreCalls + 1)
  })

  // The e2e nightly dragged a node into a container and the definition did not have it: the canvas change arrived
  // while the account was being asked for again, and the page threw it away.
  test('a canvas change made while the account is asked for again is kept', async () => {
    const { qc } = renderEditor(detail())
    await flushEffects()
    const asked = await askAccountAgain(qc)
    fireEvent.click(screen.getByTestId('canvas-change'))
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')
    await asked.answer(fullAccessActorPayload())
    expect(screen.getByTestId('canvas-input-count').textContent).toBe('1')
  })

  test('compact selection uses one inspector dialog and resize hands the same selection to a rail', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1179 })
    const initial = detail()
    initial.definition = {
      ...initial.definition,
      nodes: [{ id: 'node-a', kind: 'agent-single', agentName: 'coder' }],
    }
    const { container } = renderEditor(initial)
    await flushEffects()

    expect(container.querySelector('[data-workspace-mode="compact"]')).not.toBeNull()
    fireEvent.click(screen.getByTestId('canvas-select-node'))
    expect(container.querySelector('.editor-layout--with-inspector')).toBeNull()
    expect(screen.getByTestId('workflow-editor-inspector-surface')).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByTestId('inspector-change')).toBeTruthy()
    fireEvent.click(screen.getByTestId('inspector-connect-next'))
    expect(canvasHistoryHarness.openConnection).toHaveBeenCalledWith(
      'node-a',
      expect.any(HTMLElement),
    )
    expect(screen.queryByTestId('workflow-editor-inspector-surface')).toBeNull()

    fireEvent.click(screen.getByTestId('canvas-select-node'))
    expect(screen.getByTestId('workflow-editor-inspector-surface')).toBeTruthy()

    act(() => {
      window.innerWidth = 1180
      window.dispatchEvent(new Event('resize'))
    })
    await flushEffects()

    expect(container.querySelector('[data-workspace-mode="medium"]')).not.toBeNull()
    expect(screen.queryByTestId('workflow-editor-inspector-surface')).toBeNull()
    expect(container.querySelector('.editor-layout--with-inspector')).not.toBeNull()
    expect(screen.getByTestId('inspector-change')).toBeTruthy()

    act(() => {
      window.innerWidth = 1179
      window.dispatchEvent(new Event('resize'))
    })
    await flushEffects()
    expect(screen.getByTestId('workflow-editor-inspector-surface')).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  test('header keeps plain-text Launch as its only primary action, exposes secondary Validate, and More opens Rename', async () => {
    const { container } = renderEditor(detail())
    await flushEffects()
    const header = container.querySelector('.page__header')
    const launchButton = header?.querySelector('.btn--primary')
    const meta = header?.querySelector('.page__meta')

    expect(header?.querySelectorAll('.btn--primary')).toHaveLength(1)
    expect(header?.querySelector('[data-testid="workflow-add-step"]')).toBeNull()
    expect(launchButton?.textContent).toMatch(/^(启动任务|Launch task)$/)
    expect(launchButton?.textContent).not.toContain('→')
    expect(screen.getByRole('button', { name: /^校验$|^Validate$/ }).className).toBe('btn')
    expect(screen.getByTestId('workflow-more-actions').classList.contains('btn--sm')).toBe(false)
    // RFC-703 puts versioned comparisons in the existing secondary actions surface.
    expect(screen.queryByTestId('evaluation-entry')).toBeNull()
    expect(screen.queryByRole('button', { name: /导出 YAML|Export YAML/ })).toBeNull()
    expect(screen.queryByTestId('workflow-rename-button')).toBeNull()
    expect(screen.queryByTestId('export-package-workflow')).toBeNull()
    expect(meta?.querySelector('[data-testid="workflow-draft-phase"]')).not.toBeNull()
    expect(meta?.querySelector('[data-testid="workflow-draft-transport"]')).not.toBeNull()
    expect(screen.queryByTestId('workflow-draft-status-focus')).toBeNull()

    fireEvent.click(screen.getByTestId('workflow-more-actions'))
    expect(screen.getByTestId('workflow-actions-dialog')).toBeTruthy()
    expect(screen.getByTestId('evaluation-entry').closest('.resource-action-list')).not.toBeNull()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    // RFC-271 C1：「导出 YAML」已下线。这条断言的意图是「More 打开的是动作对话框
    // 且里面有东西」，不是「必须有导出」。
    expect(screen.queryByRole('button', { name: /导出 YAML|Export YAML/ })).toBeNull()
    expect(screen.getByTestId('workflow-copy-action')).toBeTruthy()
    const exportAction = screen.getByTestId('export-package-workflow')
    expect(exportAction.closest('.resource-action-list')).not.toBeNull()

    fireEvent.click(screen.getByTestId('workflow-rename-button'))
    expect(screen.queryByTestId('workflow-actions-dialog')).toBeNull()
    expect(screen.getByTestId('workflow-rename-dialog')).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  test('More → Copy sends only the exact saved revision and navigates to the private copy', async () => {
    const created: WorkflowDetail = {
      ...detail(),
      id: 'wf-copy',
      name: 'workflow-copy',
      ownerUserId: 'u-copy',
      visibility: 'private',
    }
    const post = vi.spyOn(api, 'post').mockResolvedValue(created)
    const rendered = renderEditor(detail())
    await flushEffects()

    fireEvent.click(screen.getByTestId('workflow-more-actions'))
    fireEvent.click(screen.getByTestId('workflow-copy-action'))
    await flushEffects()

    expect(post).toHaveBeenCalledWith(
      '/api/workflows/wf-1/copy',
      {
        expectedVersion: 1,
        expectedSnapshotHash: hash('a'),
      },
      expect.any(AbortSignal),
    )
    expect(rendered.router.state.location.pathname).toBe('/workflows/wf-copy')
    expect(screen.getByTestId('created-workflow')).toBeTruthy()
  })

  test('dirty Copy saves the composite draft before copying that exact new revision', async () => {
    const put = vi.spyOn(api, 'put').mockImplementation((_path, body) => {
      const input = body as UpdateWorkflow
      return Promise.resolve({
        clientMutationId: input.clientMutationId,
        requestedBaseVersion: input.expectedVersion,
        revision: {
          workflowId: 'wf-1',
          version: 2,
          snapshotHash: hash('b'),
          updatedAt: 200,
        },
        snapshot: input.snapshot,
        outcome: 'committed',
      } satisfies SaveWorkflowReceipt) as never
    })
    const created: WorkflowDetail = {
      ...detail(),
      id: 'wf-copy',
      name: 'saved-before-copy-copy',
      ownerUserId: 'u-copy',
      visibility: 'private',
    }
    const post = vi.spyOn(api, 'post').mockResolvedValue(created)
    const rendered = renderEditor(detail())
    await flushEffects()
    renameLocal('saved-before-copy', 'exact copy sequence')

    fireEvent.click(screen.getByTestId('workflow-more-actions'))
    fireEvent.click(screen.getByTestId('workflow-copy-action'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299)
    })
    await flushEffects()
    expect(put).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await vi.waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1)
      expect(put.mock.calls[0]?.[1]).toMatchObject({
        expectedVersion: 1,
        snapshot: {
          name: 'saved-before-copy',
          description: 'exact copy sequence',
        },
      })
      expect(post).toHaveBeenCalledWith(
        '/api/workflows/wf-1/copy',
        {
          expectedVersion: 2,
          expectedSnapshotHash: hash('b'),
        },
        expect.any(AbortSignal),
      )
    })
    expect(put.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]!)
    expect(rendered.router.state.location.pathname).toBe('/workflows/wf-copy')
  })

  test('Copy failure stays visible inside the More actions dialog', async () => {
    vi.spyOn(api, 'post').mockRejectedValue(
      new ApiError(409, 'resource-operation-stale', 'workflow changed; reload before copying'),
    )
    renderEditor(detail())
    await flushEffects()

    fireEvent.click(screen.getByTestId('workflow-more-actions'))
    fireEvent.click(screen.getByTestId('workflow-copy-action'))
    await flushEffects()

    expect(screen.getByTestId('workflow-actions-dialog')).toBeTruthy()
    expect(screen.getByText('workflow changed; reload before copying')).toBeTruthy()
  })

  test('clean remote follow prunes a deleted inspector selection without history focus restore', async () => {
    const initial = detail()
    initial.definition = {
      ...initial.definition,
      nodes: [{ id: 'node-a', kind: 'agent-single', agentName: 'coder' }],
    }
    const { container, rerender } = renderEditor(initial)
    await flushEffects()
    fireEvent.click(screen.getByTestId('canvas-select-node'))
    expect(container.querySelector('.editor-layout--with-inspector')).not.toBeNull()
    const restoreCalls = canvasHistoryHarness.restoreSelection.mock.calls.length

    rerender({ detail: detail(2, 'workflow', 'base', hash('b')), error: null })
    await flushEffects()

    expect(container.querySelector('.editor-layout--with-inspector')).toBeNull()
    expect(canvasHistoryHarness.restoreSelection).toHaveBeenCalledTimes(restoreCalls)
    expect(canvasHistoryHarness.clearSelection).toHaveBeenCalled()
  })

  test('canvas + rename share one full-snapshot save and own WS before HTTP stays non-conflicting', async () => {
    const pending = deferred<SaveWorkflowReceipt>()
    let request: UpdateWorkflow | null = null
    vi.spyOn(api, 'put').mockImplementation((_path, body) => {
      request = body as UpdateWorkflow
      return pending.promise as never
    })
    const { qc } = renderEditor(detail())
    await flushEffects()

    fireEvent.click(screen.getByTestId('canvas-change'))
    renameLocal('workflow-renamed', 'local description')
    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(
      /有未保存修改|Unsaved changes/,
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    // hashWorkflowDraftSnapshot crosses the native WebCrypto queue. A fixed
    // number of Promise.resolve() turns can still finish before digest() on a
    // loaded CI worker, so wait for the observable save seam instead.
    await vi.waitFor(() => expect(request).not.toBeNull())
    const captured = request as unknown as UpdateWorkflow
    expect(captured.expectedVersion).toBe(1)
    expect(captured.snapshot).toEqual({
      name: 'workflow-renamed',
      description: 'local description',
      definition: {
        $schema_version: 4,
        inputs: [{ kind: 'text', key: 'prompt', label: 'Prompt' }],
        nodes: [],
        edges: [],
      },
    })
    expect(syncHarness.options?.inFlightMutationId).toBe(captured.clientMutationId)

    act(() => {
      syncHarness.options?.onFrame?.({
        type: 'workflow.updated',
        workflowId: 'wf-1',
        version: 2,
        snapshotHash: hash('b'),
        updatedAt: 200,
        clientMutationId: captured.clientMutationId,
      } satisfies WorkflowSyncFrame)
    })
    expect(screen.getByTestId('workflow-draft-phase').textContent).not.toMatch(
      /版本冲突|Version conflict/,
    )

    pending.resolve({
      clientMutationId: captured.clientMutationId,
      requestedBaseVersion: 1,
      revision: {
        workflowId: 'wf-1',
        version: 2,
        snapshotHash: hash('b'),
        updatedAt: 200,
      },
      snapshot: captured.snapshot,
      outcome: 'committed',
    })
    await flushEffects()
    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(/已保存|Saved/)
    expect(qc.getQueryData<WorkflowDetail>(['workflows', 'wf-1'])?.version).toBe(2)
  })

  test('dirty foreign query enters conflict, preserves newer cache row, and copy POSTs local snapshot', async () => {
    let createBody: CreateWorkflow | null = null
    const createPending = deferred<WorkflowDetail>()
    vi.spyOn(api, 'post').mockImplementation((_path, body) => {
      createBody = body as CreateWorkflow
      return createPending.promise as never
    })
    const initial = detail()
    const rendered = renderEditor(initial)
    await flushEffects()
    renameLocal('workflow-local', 'local description')

    const foreign = detail(2, 'workflow-remote', 'remote description', hash('f'))
    rendered.qc.setQueryData(['workflows', initial.id], foreign)
    rendered.rerender({ detail: foreign, error: null })
    await flushEffects()
    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(
      /版本冲突|Version conflict/,
    )
    expect(rendered.qc.getQueryData<WorkflowDetail>(['workflows', initial.id])).toMatchObject({
      version: 2,
      snapshotHash: hash('f'),
      name: 'workflow-remote',
    })

    fireEvent.click(
      screen.getByRole('button', { name: /另存为副本（推荐）|Save as copy \(recommended\)/ }),
    )
    await flushEffects()
    expect(canvasHistoryHarness.closeModalSurface).toHaveBeenCalled()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect((screen.getByTestId('workflow-copy-create-name') as HTMLInputElement).value).toBe(
      'workflow-local-copy',
    )
    fireEvent.click(screen.getByTestId('workflow-copy-create-confirm'))
    await flushEffects()
    expect(createBody).toEqual({
      name: 'workflow-local-copy',
      description: 'local description',
      definition: initial.definition,
    })
  })

  test('same-id camera owner advances once after explicit remote load, never for ambient remote adoption or local edits', async () => {
    const initial = detail()
    const foreign = detail(2, 'workflow-remote', 'remote description', hash('f'))
    const laterAmbient = detail(3, 'workflow-later', 'later description', hash('e'))
    vi.mocked(api.get).mockImplementation(async (path) =>
      path === '/api/workflows/wf-1' ? (foreign as never) : ([] as never),
    )
    const rendered = renderEditor(initial)
    await flushEffects()
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('0')

    renameLocal('workflow-local', 'local description')
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('0')
    rendered.rerender({ detail: foreign, error: null })
    await flushEffects()
    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(
      /版本冲突|Version conflict/,
    )
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('0')

    fireEvent.click(screen.getByRole('button', { name: /^加载远端$|^Load remote$/ }))
    fireEvent.click(
      screen.getByRole('button', {
        name: /加载远端并丢弃本地修改|Load remote and discard local changes/,
      }),
    )
    await flushEffects()
    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(/已保存|Saved/)
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('1')

    rendered.rerender({ detail: laterAmbient, error: null })
    await flushEffects()
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('1')
    renameLocal('workflow-locally-edited-again', 'camera stays user-owned')
    expect(screen.getByTestId('canvas-authoritative-load-epoch').textContent).toBe('1')
  })

  test('background 404 retains local draft as inaccessible and explicit return does not self-block', async () => {
    const initial = detail()
    const rendered = renderEditor(initial)
    await flushEffects()
    renameLocal('workflow-local', 'local description')
    rendered.rerender({
      detail: initial,
      error: new ApiError(404, 'not-found', 'not found'),
    })
    await flushEffects()

    expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(/无法访问|Inaccessible/)
    expect(screen.getByRole('heading', { name: 'workflow-local' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /返回工作流列表|Return to workflows/ }))
    await flushEffects()
    expect(rendered.router.state.location.pathname).toBe('/workflows')
    expect(screen.queryByTestId('unsaved-guard-dialog')).toBeNull()
  })

  test('header Validate is secondary, focuses its fresh result, and Launch validates again', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue(validationReceipt() as never)
    const rendered = renderEditor(detail())
    await flushEffects()

    const validate = screen.getByRole('button', { name: /^校验$|^Validate$/ })
    const launch = screen.getByRole('button', { name: /启动任务|Launch task/ })
    expect(validate.classList.contains('btn--primary')).toBe(false)
    expect(launch.classList.contains('btn--primary')).toBe(true)
    expect(validate.compareDocumentPosition(launch) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    fireEvent.click(validate)
    fireEvent.click(validate)
    await flushEffects()

    expect(post).toHaveBeenCalledTimes(1)
    expect(rendered.router.state.location.pathname).toBe('/editor')
    expect(screen.getByTestId('workflow-validation-overlay')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByTestId('workflow-validation-heading'))

    fireEvent.click(launch)
    fireEvent.click(launch)
    await flushEffects()

    // The validation safety fence stays inside Launch while the synchronous
    // ref collapses two clicks into one preparing-launch operation.
    expect(post).toHaveBeenCalledTimes(2)
    expect(post).toHaveBeenLastCalledWith(
      '/api/workflows/wf-1/validate',
      {
        expectedVersion: 1,
        expectedSnapshotHash: hash('a'),
      },
      expect.any(AbortSignal),
    )
    expect(rendered.router.state.location.pathname).toBe('/workflows/wf-1/launch')
    expect(rendered.router.state.location.search).toMatchObject({ version: 1 })
  })

  test('dirty header Validate saves the exact composite revision before validating it', async () => {
    const put = vi.spyOn(api, 'put').mockImplementation((_path, body) => {
      const input = body as UpdateWorkflow
      return Promise.resolve({
        clientMutationId: input.clientMutationId,
        requestedBaseVersion: input.expectedVersion,
        revision: {
          workflowId: 'wf-1',
          version: 2,
          snapshotHash: hash('b'),
          updatedAt: 200,
        },
        snapshot: input.snapshot,
        outcome: 'committed',
      } satisfies SaveWorkflowReceipt) as never
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue(validationReceipt(2, hash('b')) as never)
    const rendered = renderEditor(detail())
    await flushEffects()
    renameLocal('saved-before-validate', 'exact validate sequence')

    fireEvent.click(screen.getByTestId('workflow-validate'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299)
    })
    await flushEffects()
    expect(put).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await vi.waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1)
      expect(post).toHaveBeenCalledWith(
        '/api/workflows/wf-1/validate',
        {
          expectedVersion: 2,
          expectedSnapshotHash: hash('b'),
        },
        expect.any(AbortSignal),
      )
    })

    expect(put.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]!)
    expect(rendered.router.state.location.pathname).toBe('/editor')
    expect(document.activeElement).toBe(screen.getByTestId('workflow-validation-heading'))
  })

  test('compact header Validate focuses the Dialog heading and close restores its result trigger', async () => {
    const priorMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 720px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    vi.spyOn(api, 'post').mockResolvedValue(validationReceipt() as never)

    try {
      renderEditor(detail())
      await flushEffects()
      fireEvent.click(screen.getByTestId('workflow-validate'))
      await flushEffects()
      await act(async () => {
        await vi.runOnlyPendingTimersAsync()
      })

      const dialog = screen.getByTestId('workflow-validation-dialog')
      const heading = screen.getByRole('heading', { name: /工作流校验|Workflow validation/ })
      expect(dialog).toBeTruthy()
      expect(document.activeElement).toBe(heading)

      fireEvent.click(dialog.querySelector('.dialog__close') as HTMLButtonElement)
      expect(screen.queryByTestId('workflow-validation-dialog')).toBeNull()
      expect(document.activeElement).toBe(screen.getByTestId('workflow-validation-summary'))
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: priorMatchMedia,
      })
    }
  })

  test('dirty Launch flushes the composite snapshot before validating the saved exact revision', async () => {
    const put = vi.spyOn(api, 'put').mockImplementation((_path, body) => {
      const input = body as UpdateWorkflow
      return Promise.resolve({
        clientMutationId: input.clientMutationId,
        requestedBaseVersion: input.expectedVersion,
        revision: {
          workflowId: 'wf-1',
          version: 2,
          snapshotHash: hash('b'),
          updatedAt: 200,
        },
        snapshot: input.snapshot,
        outcome: 'committed',
      } satisfies SaveWorkflowReceipt) as never
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue(validationReceipt(2, hash('b')) as never)
    renderEditor(detail())
    await flushEffects()
    renameLocal('saved-before-launch', 'exact sequence')

    fireEvent.click(screen.getByRole('button', { name: /启动任务|Launch task/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299)
    })
    await flushEffects()
    expect(put).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await vi.waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1)
      expect(post).toHaveBeenCalledWith(
        '/api/workflows/wf-1/validate',
        {
          expectedVersion: 2,
          expectedSnapshotHash: hash('b'),
        },
        expect.any(AbortSignal),
      )
    })
    expect(put.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]!)
  })

  test('Launch fails closed when the local revision changes before exact validation returns', async () => {
    const pending = deferred<WorkflowValidationReceipt>()
    vi.spyOn(api, 'post').mockReturnValue(pending.promise as never)
    const rendered = renderEditor(detail())
    await flushEffects()

    fireEvent.click(screen.getByRole('button', { name: /启动任务|Launch task/ }))
    await flushEffects()
    renameLocal('changed-during-validation', 'must not launch')
    pending.resolve(validationReceipt())
    await flushEffects()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })

    expect(rendered.router.state.location.pathname).toBe('/editor')
    expect(screen.getByTestId('workflow-validation-summary').textContent).toMatch(
      /需要重新校验|revalidation required/i,
    )
    fireEvent.click(screen.getByTestId('workflow-validation-summary'))
    expect(screen.getByTestId('workflow-validation-overlay').textContent).toMatch(
      /草稿已变化|draft has changed/i,
    )
    expect(document.activeElement).toBe(screen.getByTestId('workflow-action-error-focus'))
  })

  test('the failure-details Revalidate path stays available beside the header action', async () => {
    const pending = deferred<WorkflowValidationReceipt>()
    vi.spyOn(api, 'post')
      .mockResolvedValueOnce(
        validationReceipt(1, hash('a'), [
          { code: 'agent-not-found', message: 'missing agent', pointer: 'node-a' },
        ]) as never,
      )
      .mockReturnValueOnce(pending.promise as never)
    const rendered = renderEditor(detail())
    await flushEffects()

    fireEvent.click(screen.getByRole('button', { name: /启动任务|Launch task/ }))
    await flushEffects()
    act(() => {
      rendered.qc.setQueryData<Agent[]>(
        ['agents'],
        [
          {
            id: 'agent-new',
            name: 'new-validator-input',
            updatedAt: 20_000,
          } as Agent,
        ],
      )
    })
    fireEvent.click(screen.getByTestId('workflow-validation-summary'))
    fireEvent.click(screen.getByRole('button', { name: /重新校验|Revalidate/ }))
    await flushEffects()
    act(() => {
      rendered.qc.setQueryData<Agent[]>(
        ['agents'],
        [
          {
            id: 'agent-newer',
            name: 'newer-validator-input',
            updatedAt: 30_000,
          } as Agent,
        ],
      )
    })
    pending.resolve(validationReceipt())
    await flushEffects()

    expect(screen.getByTestId('workflow-validation-summary').textContent).toMatch(
      /需要重新校验|revalidation required/i,
    )
    expect(screen.getByTestId('workflow-validation-overlay').textContent).toMatch(
      /校验所依赖的资源可能已变化|validation resources may have changed/i,
    )
    expect(document.querySelector('.validation-panel--ok')).toBeNull()
  })

  test('cancelling Launch during the save barrier unlocks actions and leaves autosave responsible', async () => {
    const put = vi.spyOn(api, 'put').mockImplementation((_path, body) => {
      const input = body as UpdateWorkflow
      return Promise.resolve({
        clientMutationId: input.clientMutationId,
        requestedBaseVersion: input.expectedVersion,
        revision: {
          workflowId: 'wf-1',
          version: 2,
          snapshotHash: hash('b'),
          updatedAt: 200,
        },
        snapshot: input.snapshot,
        outcome: 'committed',
      } satisfies SaveWorkflowReceipt) as never
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue(validationReceipt(2, hash('b')) as never)
    renderEditor(detail())
    await flushEffects()
    renameLocal('cancelled-launch', 'autosave must continue')

    fireEvent.click(screen.getByRole('button', { name: /启动任务|Launch task/ }))
    await flushEffects()
    fireEvent.click(screen.getByTestId('workflow-launch-cancel'))
    await flushEffects()

    expect(post).not.toHaveBeenCalled()
    expect(
      (screen.getByRole('button', { name: /启动任务|Launch task/ }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(screen.queryByTestId('workflow-action-error-focus')).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    await vi.waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('workflow-draft-phase').textContent).toMatch(/已保存|Saved/)
    })
  })

  test('offline ensureSaved failure unlocks Launch and focuses the durable save Notice', async () => {
    vi.spyOn(api, 'put').mockRejectedValue(new TypeError('offline before PUT'))
    vi.mocked(api.get).mockImplementation((path) =>
      path === '/api/workflows/wf-1'
        ? (Promise.reject(new TypeError('offline GET')) as never)
        : (Promise.resolve([]) as never),
    )
    renderEditor(detail())
    await flushEffects()
    renameLocal('offline-launch', 'retained locally')

    fireEvent.click(screen.getByRole('button', { name: /启动任务|Launch task/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    await vi.waitFor(() => {
      expect(screen.getByTestId('workflow-draft-transport').textContent).toMatch(/离线|Offline/)
      expect(
        (screen.getByRole('button', { name: /启动任务|Launch task/ }) as HTMLButtonElement)
          .disabled,
      ).toBe(false)
      expect(document.activeElement).toBe(screen.getByTestId('workflow-draft-status-focus'))
    })
    expect(screen.queryByTestId('workflow-action-error-focus')).toBeNull()
  })

  // RFC-271 C1 显式改判：编辑页的「导出 YAML」菜单项与它背后的
  // `GET /api/workflows/:id/export` 已下线。原断言锁的是「exact-revision fence 通过
  // 之后才下载」——那条契约本身没有作废，只是搬到了配置包导出上（见
  // `rfc271-export-package.test.ts`）。这里留一条**不复辟**断言。
  test('导出 YAML 菜单项已随 C1 下线（不复辟）', async () => {
    renderEditor(detail())
    await flushEffects()
    fireEvent.click(screen.getByTestId('workflow-more-actions'))
    expect(screen.queryByRole('button', { name: /导出 YAML|Export YAML/ })).toBeNull()
  })
})
