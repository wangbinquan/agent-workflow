// EdgeInspector — RFC-003 rename + delete flow.
//
// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes §1.7, §1.8): the edges into
// call-workflow, script, code-host-call and call-workgroup can be renamed here, and a disabled
// selector says which of the three reasons applies.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import type { Permission, Workflow, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { api } from '../src/api/client'
import {
  EdgeInspector,
  hasConflict,
  type InspectorChangeMeta,
} from '../src/components/canvas/EdgeInspector'
import { WORKFLOWS_QUERY_KEY } from '../src/components/canvas/useWorkflowRefResolver'
import { meQueryOptions, type MeResponse } from '../src/hooks/useActor'
import i18n from '../src/i18n'
import { clearToken, setToken } from '../src/stores/auth'

function makeDef(): WorkflowDefinition {
  return {
    $schema_version: 1,
    inputs: [],
    nodes: [
      { id: 'in1', kind: 'input', inputKey: 'out' },
      { id: 'wrap_git_1', kind: 'wrapper-git', nodeIds: [] },
      { id: 'agent1', kind: 'agent-single', agentName: 'worker' },
    ],
    edges: [
      {
        id: 'e1',
        source: { nodeId: 'in1', portName: 'out' },
        target: { nodeId: 'agent1', portName: 'out' },
      },
      {
        id: 'e2',
        source: { nodeId: 'wrap_git_1', portName: 'git_diff' },
        target: { nodeId: 'agent1', portName: 'git_diff' },
      },
    ],
  }
}

function Host({
  onChangeSpy,
  initialDef,
}: {
  onChangeSpy: (def: WorkflowDefinition, meta: InspectorChangeMeta) => void
  initialDef: WorkflowDefinition
}) {
  const [def, setDef] = useState(initialDef)
  const edge = def.edges.find((e) => e.id === 'e1')
  // After delete the parent route would clear selection; mimic that here.
  if (edge === undefined) return null
  return (
    <EdgeInspector
      edge={edge}
      definition={def}
      onChange={(next, meta) => {
        setDef(next)
        onChangeSpy(next, meta)
      }}
      onClose={() => {}}
    />
  )
}

afterEach(() => {
  document.body.innerHTML = ''
})

function chooseTargetPort(name: string): void {
  fireEvent.click(screen.getByRole('combobox', { name: 'Target port name' }))
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (candidate) => candidate.querySelector('.select__option-title-row')?.textContent === name,
  )
  expect(option).toBeDefined()
  fireEvent.mouseDown(option!)
}

describe('EdgeInspector', () => {
  test('renames target.portName from the derived selector in one atomic change', () => {
    const onChange = vi.fn()
    render(<Host initialDef={makeDef()} onChangeSpy={onChange} />)
    chooseTargetPort('git_diff')
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0]![0] as WorkflowDefinition
    expect(next.edges.find((e) => e.id === 'e1')!.target.portName).toBe('git_diff')
    expect(onChange.mock.calls[0]?.[1]).toEqual({
      source: 'inspector',
      label: 'Target port name',
      transaction: 'single',
    })
  })

  test('renaming to an already-occupied port (same source+target) → blocked + conflict text', () => {
    const def = makeDef()
    // Add a sibling edge from `in1` to `agent1` already occupying `requirement`.
    def.edges.push({
      id: 'sibling',
      source: { nodeId: 'in1', portName: 'out' },
      target: { nodeId: 'agent1', portName: 'requirement' },
    })
    const onChange = vi.fn()
    const { container } = render(<Host initialDef={def} onChangeSpy={onChange} />)
    chooseTargetPort('requirement')
    expect(onChange).not.toHaveBeenCalled()
    // Asserted via class instead of text so the i18n race in test setup
    // doesn't matter (the conflict box renders <div class="error-box">).
    expect(container.querySelector('.error-box')).not.toBeNull()
  })

  test('choosing the unchanged target port is a no-op', () => {
    const onChange = vi.fn()
    const { container } = render(<Host initialDef={makeDef()} onChangeSpy={onChange} />)
    chooseTargetPort('out')
    expect(onChange).not.toHaveBeenCalled()
    expect(container.querySelector('.error-box')).toBeNull()
  })

  test('delete button removes the edge from definition', () => {
    const onChange = vi.fn()
    const { container } = render(<Host initialDef={makeDef()} onChangeSpy={onChange} />)
    // Match by class to avoid i18n race on button label.
    const btn = container.querySelector('.btn--danger') as HTMLButtonElement | null
    expect(btn).not.toBeNull()
    fireEvent.click(btn!)
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0]![0] as WorkflowDefinition
    expect(next.edges.find((e) => e.id === 'e1')).toBeUndefined()
    expect(next.edges).toHaveLength(1)
    expect(onChange.mock.calls[0]?.[1]).toEqual({
      source: 'inspector',
      label: 'Delete edge',
      transaction: 'single',
    })
  })

  test('fixed review target port is visibly disabled', () => {
    const def = makeDef()
    def.nodes.push({ id: 'review', kind: 'review' })
    def.edges[0] = {
      id: 'e1',
      source: { nodeId: 'in1', portName: 'out' },
      target: { nodeId: 'review', portName: '__review_input__' },
    }
    render(<Host initialDef={def} onChangeSpy={vi.fn()} />)
    const port = screen.getByRole('combobox', { name: 'Target port name' })
    expect(port).toHaveProperty('disabled', true)
    expect(port.textContent).toContain('__review_input__')
  })
})

describe('hasConflict', () => {
  test('same source + same target node + same new portName → conflict', () => {
    const def = makeDef()
    def.edges.push({
      id: 'sibling',
      source: { nodeId: 'in1', portName: 'out' },
      target: { nodeId: 'agent1', portName: 'requirement' },
    })
    expect(hasConflict(def, def.edges[0]!, 'requirement')).toBe(true)
  })

  test('same target node + same portName but DIFFERENT source → fan-in, NOT a conflict', () => {
    const def = makeDef()
    expect(hasConflict(def, def.edges[0]!, 'git_diff')).toBe(false)
  })

  test('renaming to its own current portName → not a conflict', () => {
    const def = makeDef()
    expect(hasConflict(def, def.edges[0]!, 'out')).toBe(false)
  })
})

describe('RFC-740 EdgeInspector: targets that used to be locked', () => {
  const portSelect = () =>
    screen.getByRole<HTMLButtonElement>('combobox', { name: i18n.t('inspector.edgePortNameLabel') })

  const fixedHint = () => i18n.t('inspector.edgePortFixedHint')
  const unresolvedHint = () => i18n.t('editor.connectionDialog.declaredPortsUnresolved')
  const permissionHint = (permission: string) =>
    i18n.t('editor.nodePicker.requiresPermission', { permission })

  /** Exactly this reason is shown, and the selector is disabled. */
  function expectDisabledBecause(reason: string) {
    expect(portSelect().disabled).toBe(true)
    expect(screen.getByText(reason)).not.toBeNull()
    for (const other of [
      fixedHint(),
      unresolvedHint(),
      permissionHint('scripts:author'),
      permissionHint('code-host-calls:author'),
    ]) {
      if (other !== reason) expect(screen.queryByText(other)).toBeNull()
    }
  }

  /** `e1` and `e2` of makeDef(), both landing on one node of the given kind. */
  function defWithTarget(kind: string, fields: Record<string, unknown> = {}): WorkflowDefinition {
    const def = makeDef()
    def.nodes[2] = { id: 'target', kind, ...fields } as unknown as WorkflowNode
    for (const edge of def.edges) edge.target.nodeId = 'target'
    return def
  }

  function callDef(portName: string): WorkflowDefinition {
    const def = defWithTarget('call-workflow', { workflowName: 'child' })
    def.edges = [{ ...def.edges[0]!, target: { nodeId: 'target', portName } }]
    return def
  }

  const CHILD_ROW = {
    id: 'wf-child',
    name: 'child',
    definition: {
      $schema_version: 6,
      inputs: [
        { kind: 'text', key: 'topic', label: 'topic' },
        { kind: 'text', key: 'requirement', label: 'requirement' },
      ],
      nodes: [],
      edges: [],
    },
  } as unknown as Workflow

  let workflows: Workflow[] = []

  function renderAs(permissions: Permission[], initialDef: WorkflowDefinition) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const actor: MeResponse = {
      user: { id: 'me', username: 'me', displayName: 'Me', role: 'user', status: 'active' },
      profile: { displayName: 'Me', gitName: 'Me', email: '', gitCommitIdentity: null },
      source: 'session',
      permissions,
      linkedIdentities: [],
      pats: [],
    }
    client.setQueryData(meQueryOptions('tok').queryKey, actor)
    client.setQueryData([...WORKFLOWS_QUERY_KEY], workflows)
    const onChange = vi.fn<(def: WorkflowDefinition, meta: InspectorChangeMeta) => void>()
    render(
      <QueryClientProvider client={client}>
        <Host initialDef={initialDef} onChangeSpy={onChange} />
      </QueryClientProvider>,
    )
    return { client, onChange }
  }

  beforeEach(() => {
    setToken('tok')
    workflows = [CHILD_ROW]
    // The mounted resolver refetches the list; it must answer with what the cache holds.
    vi.spyOn(api, 'get').mockImplementation(async () => workflows as never)
  })

  afterEach(() => {
    cleanup()
    clearToken()
    vi.restoreAllMocks()
  })

  function optionTitles(): string[] {
    fireEvent.click(portSelect())
    const titles = screen
      .getAllByRole('option')
      .map((option) => option.querySelector('.select__option-title-row')?.textContent ?? '')
    fireEvent.click(portSelect())
    return titles
  }

  test('call-workflow: the selector lists the declared ports, and renaming moves the edge', () => {
    const { onChange } = renderAs([], callDef('topic'))
    expect(portSelect().disabled).toBe(false)
    expect(optionTitles()).toEqual(['topic', 'requirement'])

    chooseTargetPort('requirement')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]![0].edges[0]!.target).toEqual({
      nodeId: 'target',
      portName: 'requirement',
    })
  })

  test('call-workflow: an undeclared name is shown as the current value and can be corrected', () => {
    const { onChange } = renderAs([], callDef('doc'))
    expect(portSelect().textContent).toContain('doc')
    expect(optionTitles()).toEqual(['topic', 'requirement', 'doc'])

    chooseTargetPort('topic')
    expect(onChange.mock.calls[0]![0].edges[0]!.target.portName).toBe('topic')
  })

  test('reason 1, fixed: a review input', () => {
    const def = defWithTarget('review')
    def.edges = [{ ...def.edges[0]!, target: { nodeId: 'target', portName: '__review_input__' } }]
    renderAs(['scripts:author', 'code-host-calls:author'], def)
    expectDisabledBecause(fixedHint())
  })

  test('reason 1, fixed: comes before a missing permission on a wrapper boundary edge', () => {
    const def = defWithTarget('script')
    def.nodes.push({
      id: 'fan',
      kind: 'wrapper-fanout',
      nodeIds: ['target'],
    } as unknown as WorkflowNode)
    def.edges = [
      {
        id: 'e1',
        source: { nodeId: 'fan', portName: 'docs' },
        target: { nodeId: 'target', portName: 'docs' },
        boundary: 'wrapper-input',
      },
    ]
    renderAs([], def)
    expectDisabledBecause(fixedHint())
  })

  test.each([
    ['script', 'scripts:author'],
    ['code-host-call', 'code-host-calls:author'],
  ] as const)('reason 2, permission: %s without %s', (kind, permission) => {
    renderAs([], defWithTarget(kind))
    expectDisabledBecause(permissionHint(permission))
  })

  test('reason 3, unresolved: goes away when the called workflow becomes known', async () => {
    workflows = []
    const { client } = renderAs([], callDef('doc'))
    expectDisabledBecause(unresolvedHint())
    expect(portSelect().textContent).toContain('doc')

    // Let the mount-time refetch settle first, or it would put the empty list back.
    await waitFor(() => expect(client.isFetching()).toBe(0))
    act(() => {
      client.setQueryData([...WORKFLOWS_QUERY_KEY], [CHILD_ROW])
    })
    await waitFor(() => expect(portSelect().disabled).toBe(false))
    expect(screen.queryByText(unresolvedHint())).toBeNull()
  })

  test.each<[string, Permission[]]>([
    ['script', ['scripts:author']],
    ['code-host-call', ['code-host-calls:author']],
    ['call-workgroup', []],
  ])('%s: with permission the edge moves to another input of the node', (kind, permissions) => {
    const { onChange } = renderAs(permissions, defWithTarget(kind))
    expect(portSelect().disabled).toBe(false)
    expect(optionTitles()).toEqual(['out', 'git_diff'])

    chooseTargetPort('git_diff')
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0]![0]
    expect(next.edges.map((edge) => [edge.id, edge.source.nodeId, edge.target.portName])).toEqual([
      ['e1', 'in1', 'git_diff'],
      ['e2', 'wrap_git_1', 'git_diff'],
    ])
  })
})
