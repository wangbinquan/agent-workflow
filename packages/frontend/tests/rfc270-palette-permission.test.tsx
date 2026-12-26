// RFC-270 AC-9 / AC-10 — palette 里的「脚本」「集成」条目按权限置灰。
//
// 用户实报「普通用户可以创建脚本和代码平台调用节点」。判据与权限点都早就存在
// （`scripts:author` / `code-host-calls:author`，门在后端两个持久化原语上），
// 缺的是前台：`buildPalette` 没有 permission 形参，`WorkflowNodePickerCatalog`
// 虽然一直接受 `disabledReason`，却**没有任何调用方传过它**。
//
// ⚠ **两条创建路径都要测**。`aria-disabled` 只挡 click / Enter；侧边栏的抓手是
// `draggable` 的，是完全独立的第二条路。只测点击的话，置灰就只是视觉效果，用户
// 照样能把节点拖上画布、然后在保存时吃 403 —— 正是本 RFC 要消灭的那种体验。
//
// RFC-740 F2（design/RFC-740-closed-set-exhaustiveness-and-editor-fixes §1.8）追加：按种类
// 取原因与面板是同一条判据；在边上插入步骤时，旧边的目标接不了，全部候选都置灰并写明原因。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRef } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Agent, Workflow, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { NODE_KIND, isSynthesizedOnlyNodeKind } from '@agent-workflow/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api } from '../src/api/client'
import { privilegedNodeAccessOf } from '../src/hooks/usePrivilegedNodes'
import { WorkflowNodePickerCatalog } from '../src/components/workflow-editor/WorkflowNodePicker'
import type { PaletteItem } from '../src/components/canvas/nodePalette'
import {
  WorkflowCanvas,
  edgeInsertionTargetDisabledReason,
  type WorkflowCanvasHandle,
} from '../src/components/canvas/WorkflowCanvas'
import { WORKFLOWS_QUERY_KEY } from '../src/components/canvas/useWorkflowRefResolver'
import i18n from '../src/i18n'
import { createWorkflowSemanticContext } from '../src/lib/workflow-connection-plan'

afterEach(() => {
  cleanup()
  // 目录会把点过的条目写进 localStorage 的「最近使用」，于是同一个 testid 会在
  // 「最近」与本分区里各出现一次。不清的话，用例之间会互相污染出多元素错误。
  window.localStorage.clear()
})

/** 只回显 key + 参数，避免断言绑死在真实文案上。 */
const t = (key: string, options?: Record<string, unknown>): string =>
  options?.permission === undefined ? key : `${key}:${String(options.permission)}`

const NO_GRANTS = { canAuthorScripts: false, canAuthorCodeHost: false }
const ALL_GRANTS = { canAuthorScripts: true, canAuthorCodeHost: true }

function itemOf(kind: string): PaletteItem {
  return { kind } as PaletteItem
}

describe('RFC-270 · privilegedNodeAccessOf（纯判定）', () => {
  test('无权限：两类特权节点都给出带权限点名字的理由', () => {
    const access = privilegedNodeAccessOf(NO_GRANTS, t)
    expect(access.paletteDisabledReason(itemOf('script'))).toBe(
      'editor.nodePicker.requiresPermission:scripts:author',
    )
    expect(access.paletteDisabledReason(itemOf('code-host-call'))).toBe(
      'editor.nodePicker.requiresPermission:code-host-calls:author',
    )
  })

  test('两个点各管各的：只缺 scripts:author 时集成节点不受影响', () => {
    const access = privilegedNodeAccessOf({ canAuthorScripts: false, canAuthorCodeHost: true }, t)
    expect(access.paletteDisabledReason(itemOf('script'))).not.toBeNull()
    expect(access.paletteDisabledReason(itemOf('code-host-call'))).toBeNull()
  })

  test('有权限：一律 null，与权限来自哪个预设或附加授权无关', () => {
    const access = privilegedNodeAccessOf(ALL_GRANTS, t)
    expect(access.paletteDisabledReason(itemOf('script'))).toBeNull()
    expect(access.paletteDisabledReason(itemOf('code-host-call'))).toBeNull()
  })

  test('非特权节点从不被置灰（收紧不许溢出到普通节点）', () => {
    const access = privilegedNodeAccessOf(NO_GRANTS, t)
    for (const kind of ['input', 'output', 'review', 'wrapper-loop', 'call-workflow']) {
      expect(access.paletteDisabledReason(itemOf(kind))).toBeNull()
    }
  })

  test('protectedNodeIds 只圈出无权限的那几类', () => {
    const definition = {
      $schema_version: 4,
      inputs: [],
      nodes: [
        { id: 'a1', kind: 'agent-single' },
        { id: 's1', kind: 'script' },
        { id: 'c1', kind: 'code-host-call' },
      ],
      edges: [],
    } as never
    expect([...privilegedNodeAccessOf(NO_GRANTS, t).protectedNodeIds(definition)].sort()).toEqual([
      'c1',
      's1',
    ])
    expect([...privilegedNodeAccessOf(ALL_GRANTS, t).protectedNodeIds(definition)]).toEqual([])
    expect([
      ...privilegedNodeAccessOf(
        { canAuthorScripts: true, canAuthorCodeHost: false },
        t,
      ).protectedNodeIds(definition),
    ]).toEqual(['c1'])
  })
})

describe('RFC-270 AC-9 / AC-10 · 目录里的两条创建路径都被挡住', () => {
  function renderCatalog(grants: typeof NO_GRANTS) {
    const picked: PaletteItem[] = []
    const access = privilegedNodeAccessOf(grants, t)
    render(
      <WorkflowNodePickerCatalog
        agents={[]}
        onPick={(item) => picked.push(item)}
        showDragGrip
        disabledReason={access.paletteDisabledReason}
      />,
    )
    return picked
  }

  // 同一条目可能同时出现在「推荐 / 最近」与它自己的分区里 —— 断言取全部实例，
  // 免得「有一处没置灰」被首个元素掩盖。
  const rowsOf = (kind: string): HTMLElement[] =>
    screen.getAllByTestId(`workflow-node-picker-item-kind-${kind}`)
  const scriptRow = (): HTMLElement => rowsOf('script')[0] as HTMLElement
  const callRow = (): HTMLElement => rowsOf('code-host-call')[0] as HTMLElement

  test('分区仍然存在（用户拍板「显示但置灰」，不是隐藏）', () => {
    renderCatalog(NO_GRANTS)
    expect(scriptRow()).toBeTruthy()
    expect(callRow()).toBeTruthy()
  })

  test('无权限：两行 aria-disabled 且点击不产出节点', () => {
    const picked = renderCatalog(NO_GRANTS)
    for (const row of [...rowsOf('script'), ...rowsOf('code-host-call')]) {
      expect(row.getAttribute('aria-disabled')).toBe('true')
    }
    fireEvent.click(scriptRow())
    fireEvent.click(callRow())
    expect(picked).toEqual([])
  })

  test('无权限：抓手不可拖，且 dragstart 被阻止（第二条创建路径）', () => {
    renderCatalog(NO_GRANTS)
    const grip = scriptRow().querySelector('.workflow-node-picker__drag-grip')
    expect(grip).toBeTruthy()
    expect((grip as HTMLElement).getAttribute('draggable')).toBe('false')

    // 即便有人绕过 draggable 属性直接派发 dragstart，也不许写进 dataTransfer。
    const setData = vi.fn()
    const event = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        setData,
        get effectAllowed() {
          return 'none'
        },
        set effectAllowed(_v: string) {},
      },
    })
    fireEvent(grip as HTMLElement, event)
    expect(setData).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  test('有权限：可点击产出节点、抓手可拖', () => {
    const picked = renderCatalog(ALL_GRANTS)
    expect(scriptRow().getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(scriptRow())
    expect(picked).toEqual([{ kind: 'script' }])
    const grip = scriptRow().querySelector('.workflow-node-picker__drag-grip')
    expect((grip as HTMLElement).getAttribute('draggable')).toBe('true')
  })

  test('无权限时普通节点照常可用（收紧没有溢出）', () => {
    const picked = renderCatalog(NO_GRANTS)
    fireEvent.click(rowsOf('input')[0] as HTMLElement)
    expect(picked).toEqual([{ kind: 'input' }])
  })
})

describe('RFC-740 · 按种类取原因', () => {
  test.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    '两个取原因的函数对每个种类一致（脚本 %s，集成 %s）',
    (canAuthorScripts, canAuthorCodeHost) => {
      const access = privilegedNodeAccessOf({ canAuthorScripts, canAuthorCodeHost }, t)
      for (const kind of NODE_KIND) {
        expect(access.protectedKindReason(kind), kind).toBe(
          access.paletteDisabledReason(itemOf(kind)),
        )
      }
      expect(access.protectedKindReason('script')).toBe(
        canAuthorScripts ? null : 'editor.nodePicker.requiresPermission:scripts:author',
      )
      expect(access.protectedKindReason('code-host-call')).toBe(
        canAuthorCodeHost ? null : 'editor.nodePicker.requiresPermission:code-host-calls:author',
      )
    },
  )
})

describe('RFC-740 · 在边上插入步骤：旧边的目标接不了时全部候选置灰', () => {
  const text = (key: string, options?: Record<string, unknown>): string => i18n.t(key, options)
  const AGENTS = [{ id: 'a-writer', name: 'writer', outputs: ['doc'] }] as unknown as Agent[]
  const AUTHORABLE_KINDS = NODE_KIND.filter((kind) => !isSynthesizedOnlyNodeKind(kind))

  const child: WorkflowDefinition = {
    $schema_version: 6,
    inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
    nodes: [],
    edges: [],
  }

  function renderInsertCatalog(input: {
    grants: typeof NO_GRANTS
    target: Record<string, unknown>
    portName: string
    resolved?: boolean
  }) {
    const picked: PaletteItem[] = []
    const access = privilegedNodeAccessOf(input.grants, text)
    const definition: WorkflowDefinition = {
      $schema_version: 6,
      inputs: [],
      nodes: [
        { id: 'writer', kind: 'agent-single', agentId: 'a-writer', agentName: 'writer' },
        { id: 'target', ...input.target },
      ] as unknown as WorkflowNode[],
      edges: [
        {
          id: 'old',
          source: { nodeId: 'writer', portName: 'doc' },
          target: { nodeId: 'target', portName: input.portName },
        },
      ],
    }
    const context = createWorkflowSemanticContext(AGENTS, () =>
      input.resolved === true ? child : null,
    )
    render(
      <WorkflowNodePickerCatalog
        agents={AGENTS}
        onPick={(item) => picked.push(item)}
        // The order of the canvas: the candidate's own permission, then the old edge's target.
        disabledReason={(item) =>
          access.paletteDisabledReason(item) ??
          edgeInsertionTargetDisabledReason(
            definition,
            'old',
            context,
            access.protectedKindReason,
            text,
          )
        }
      />,
    )
    const rows = screen.getAllByTestId(/^workflow-node-picker-item-/)
    // Every authorable kind has a row, so "all rows" below really is every candidate.
    expect(new Set(rows.map((row) => row.getAttribute('data-node-kind')))).toEqual(
      new Set(AUTHORABLE_KINDS),
    )
    return { rows, picked }
  }

  function expectAllDisabled(
    { rows, picked }: ReturnType<typeof renderInsertCatalog>,
    reason: string,
  ) {
    for (const row of rows) {
      expect(row.getAttribute('aria-disabled')).toBe('true')
      expect(row.textContent).toContain(reason)
      fireEvent.click(row)
    }
    expect(picked).toEqual([])
  }

  test.each([
    ['script', 'scripts:author', { canAuthorScripts: false, canAuthorCodeHost: true }],
    [
      'code-host-call',
      'code-host-calls:author',
      { canAuthorScripts: true, canAuthorCodeHost: false },
    ],
  ])('目标是受保护的 %s：写明缺 %s', (kind, permission, grants) => {
    const catalog = renderInsertCatalog({ grants, target: { kind }, portName: 'doc' })
    expectAllDisabled(catalog, text('editor.nodePicker.requiresPermission', { permission }))
  })

  test('目标是解析不到的工作流调用：写明暂时列不出输入', () => {
    const catalog = renderInsertCatalog({
      grants: ALL_GRANTS,
      target: { kind: 'call-workflow', workflowName: 'child' },
      portName: 'topic',
    })
    expectAllDisabled(catalog, text('editor.connectionDialog.declaredPortsUnresolved'))
  })

  test('目标是工作流调用而旧端口名没有声明：点名那个端口', () => {
    const catalog = renderInsertCatalog({
      grants: ALL_GRANTS,
      target: { kind: 'call-workflow', workflowName: 'child' },
      portName: 'doc',
      resolved: true,
    })
    const reason = text('editor.connectionDialog.insertTargetPortUndeclared', { port: 'doc' })
    expect(reason).toContain('doc')
    expectAllDisabled(catalog, reason)
  })

  test.each([
    ['工作流调用，旧端口名在声明里', { kind: 'call-workflow', workflowName: 'child' }, 'topic'],
    ['有权限的脚本', { kind: 'script' }, 'doc'],
    ['工作组调用', { kind: 'call-workgroup' }, 'doc'],
    ['代理', { kind: 'agent-single', agentId: 'a-writer', agentName: 'writer' }, 'doc'],
  ])('目标是%s：不因目标置灰', (_label, target, portName) => {
    const { rows } = renderInsertCatalog({ grants: ALL_GRANTS, target, portName, resolved: true })
    for (const row of rows) expect(row.getAttribute('aria-disabled')).toBeNull()
  })

  // The catalog above repeats the canvas's composition; this and the canvas cases below tie the
  // canvas's own callback to it.
  test('画布的取原因函数：先候选权限，再旧边目标，最后才造候选', () => {
    const source = readFileSync(
      join(__dirname, '..', 'src', 'components', 'canvas', 'WorkflowCanvas.tsx'),
      'utf8',
    )
    const start = source.indexOf('const nodePickerDisabledReason = useCallback(')
    const end = source.indexOf('const pickNode = useCallback(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end)
    const steps = [
      'paletteDisabledReason(item)',
      'edgeInsertionTargetDisabledReason(',
      'makeEdgeInsertionCandidate(item',
    ].map((step) => body.indexOf(step))
    expect(steps).not.toContain(-1)
    expect(steps).toEqual([...steps].sort((left, right) => left - right))
    expect(source).toContain('disabledReason={nodePickerDisabledReason}')
  })
})

// happy-dom measures no node, so xyflow renders no edge and neither the midpoint "+" nor the edge
// itself can be clicked. The handle the editor page uses opens the same two dialogs, so the canvas's
// own wiring (reasons, workflow list) is checked on the real component.
describe('RFC-740 · 画布自己的接线：插入步骤与连接对话框', () => {
  const text = (key: string, options?: Record<string, unknown>): string => i18n.t(key, options)
  const unresolved = () => text('editor.connectionDialog.declaredPortsUnresolved')
  const AGENTS = [{ id: 'a-writer', name: 'writer', outputs: ['doc'] }] as unknown as Agent[]
  const CHILD_ROW = {
    id: 'wf-child',
    name: 'child',
    definition: {
      $schema_version: 6,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [],
      edges: [],
    },
  } as unknown as Workflow
  const CHILD_ROW_WITHOUT_INPUTS: Workflow = {
    ...CHILD_ROW,
    definition: { ...CHILD_ROW.definition, inputs: [] },
  }

  afterEach(() => vi.restoreAllMocks())

  /** `writer.doc → target.<targetPort>`; no permission is granted (there is no signed-in actor). */
  function renderCanvas(
    target: Record<string, unknown>,
    workflows: Workflow[] = [],
    targetPort = 'doc',
  ) {
    const position = { x: 0, y: 0 }
    const definition = {
      $schema_version: 6,
      inputs: [],
      nodes: [
        { id: 'writer', kind: 'agent-single', agentId: 'a-writer', agentName: 'writer', position },
        { id: 'target', position, ...target },
      ],
      edges: [
        {
          id: 'old',
          source: { nodeId: 'writer', portName: 'doc' },
          target: { nodeId: 'target', portName: targetPort },
        },
      ],
    } as unknown as WorkflowDefinition
    return mountCanvas(definition, workflows)
  }

  function mountCanvas(definition: WorkflowDefinition, workflows: Workflow[] = []) {
    vi.spyOn(api, 'get').mockImplementation(async () => workflows as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData([...WORKFLOWS_QUERY_KEY], workflows)
    const handleRef = createRef<WorkflowCanvasHandle>()
    const onChange = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <WorkflowCanvas
          surface="editor"
          definition={definition}
          agents={AGENTS}
          onChange={onChange}
          ref={handleRef}
        />
      </QueryClientProvider>,
    )
    return { handle: handleRef.current!, onChange, client }
  }

  /** The agent candidate in the open insert-step picker. */
  const agentRow = () =>
    within(screen.getByTestId('workflow-node-picker-dialog'))
      .getAllByTestId(/^workflow-node-picker-item-/)
      .find((row) => row.getAttribute('data-node-kind') === 'agent-single')!

  const CALL = { kind: 'call-workflow', workflowName: 'child' }
  const scriptReason = () =>
    text('editor.nodePicker.requiresPermission', { permission: 'scripts:author' })
  const undeclared = () =>
    text('editor.connectionDialog.insertTargetPortUndeclared', { port: 'doc' })
  const noInputs = () => text('editor.connectionDialog.declaredPortsEmpty')

  test.each<[string, Record<string, unknown>, Workflow[], () => string]>([
    ['受保护的脚本', { kind: 'script' }, [], scriptReason],
    ['解析不到的工作流调用', CALL, [], unresolved],
    ['旧端口名没有声明的工作流调用', CALL, [CHILD_ROW], undeclared],
    ['没有声明输入的工作流调用', CALL, [CHILD_ROW_WITHOUT_INPUTS], noInputs],
  ])('在边上插入步骤，旧边目标是%s：代理那一行也写着原因', (_label, target, rows, reason) => {
    const { handle, onChange } = renderCanvas(target, rows)
    act(() => handle.openNodePicker({ kind: 'insert-edge', edgeId: 'old' }, document.body))
    expect(agentRow().getAttribute('aria-disabled')).toBe('true')
    expect(agentRow().textContent).toContain(reason())
    fireEvent.click(agentRow())
    expect(onChange).not.toHaveBeenCalled()
  })

  test.each<[string, Record<string, unknown>, () => string]>([
    ['受保护的脚本', { kind: 'script' }, scriptReason],
    ['解析不到的工作流调用', CALL, unresolved],
  ])('重连一条接在%s上的边：提交是灰的，写明原因', (_label, target, reason) => {
    const { handle } = renderCanvas(target)
    act(() => handle.openEdgeReconnect('old'))
    expect(screen.getByTestId<HTMLButtonElement>('connection-submit').disabled).toBe(true)
    expect(screen.getByTestId('connection-compatibility').textContent).toBe(reason())
  })

  test('连接下一步到工作流调用：画布把工作流清单交给了对话框', () => {
    const { handle } = renderCanvas(CALL, [CHILD_ROW])
    act(() => handle.openConnection('writer'))
    expect(screen.getByTestId('connection-preview').textContent).toContain(
      'writer.doc → target.topic',
    )
    expect(screen.getByTestId<HTMLButtonElement>('connection-submit').disabled).toBe(false)
  })

  // The two ports have different names and the target is neither the only nor the first node that
  // could take the edge, so no default of the dialog can stand in for an end the canvas left out.
  describe('重连一条接在共用输入上的边', () => {
    const position = { x: 0, y: 0 }
    const agentNode = (id: string) => ({
      id,
      kind: 'agent-single',
      agentId: 'a-writer',
      agentName: 'writer',
      position,
    })
    const edges = [
      {
        id: 'old',
        source: { nodeId: 'writer', portName: 'legacy' },
        target: { nodeId: 'second', portName: 'in' },
      },
      {
        id: 'sibling',
        source: { nodeId: 'first', portName: 'doc' },
        target: { nodeId: 'second', portName: 'in' },
      },
    ]
    const definition = {
      $schema_version: 6,
      inputs: [],
      nodes: [agentNode('writer'), agentNode('first'), agentNode('second')],
      edges,
    } as unknown as WorkflowDefinition

    test('对话框打开在这条边自己的来源端口、目标节点与目标端口上', () => {
      const { handle } = mountCanvas(definition)
      act(() => handle.openEdgeReconnect('old'))
      expect(screen.getByTestId('connection-preview').textContent).toContain(
        'writer.legacy → second.in',
      )
    })

    test('原样提交，画布交出的边一条不少、次序不变', () => {
      const { handle, onChange } = mountCanvas(definition)
      act(() => handle.openEdgeReconnect('old'))
      fireEvent.click(screen.getByTestId('connection-submit'))
      expect(onChange).toHaveBeenCalledTimes(1)
      expect((onChange.mock.calls[0]![0] as WorkflowDefinition).edges).toEqual([
        {
          id: 'old',
          source: { nodeId: 'writer', portName: 'legacy' },
          target: { nodeId: 'second', portName: 'in' },
        },
        {
          id: 'sibling',
          source: { nodeId: 'first', portName: 'doc' },
          target: { nodeId: 'second', portName: 'in' },
        },
      ])
    })
  })

  describe('工作流清单在画布打开之后才到', () => {
    async function deliverChild(client: QueryClient) {
      // The refetch on mount still answers with the empty list; it must not land after the new one.
      await waitFor(() => expect(client.isFetching()).toBe(0))
      vi.mocked(api.get).mockImplementation(async () => [CHILD_ROW] as never)
      act(() => {
        client.setQueryData([...WORKFLOWS_QUERY_KEY], [CHILD_ROW])
      })
    }

    test('连接对话框从“列不出输入”变成可以提交', async () => {
      const { handle, client } = renderCanvas(CALL)
      act(() => handle.openConnection('writer'))
      expect(screen.getByTestId('connection-compatibility').textContent).toBe(unresolved())
      await deliverChild(client)
      await waitFor(() =>
        expect(screen.getByTestId('connection-preview').textContent).toContain(
          'writer.doc → target.topic',
        ),
      )
      expect(screen.getByTestId<HTMLButtonElement>('connection-submit').disabled).toBe(false)
    })

    test('插入步骤的候选从置灰变成可选', async () => {
      const { handle, client } = renderCanvas(CALL, [], 'topic')
      act(() => handle.openNodePicker({ kind: 'insert-edge', edgeId: 'old' }, document.body))
      expect(agentRow().getAttribute('aria-disabled')).toBe('true')
      expect(agentRow().textContent).toContain(unresolved())
      await deliverChild(client)
      await waitFor(() => expect(agentRow().getAttribute('aria-disabled')).toBeNull())
    })
  })
})
