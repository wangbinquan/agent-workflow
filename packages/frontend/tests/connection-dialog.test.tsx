import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { Agent, WorkflowDefinition, WorkflowEdge, WorkflowNode } from '@agent-workflow/shared'
import { CLARIFY_SOURCE_PORT_NAME, REVIEW_INPUT_PORT_NAME } from '@agent-workflow/shared'
import { ConnectionDialog } from '../src/components/workflow-editor/ConnectionDialog'
import { ManagedLiveRegionProvider } from '../src/components/ManagedLiveRegion'
import { privilegedNodeAccessOf } from '../src/hooks/usePrivilegedNodes'
import { createWorkflowSemanticContext } from '../src/lib/workflow-connection-plan'
import { applyWorkflowTransition } from '../src/lib/workflow-transition'
import i18n from '../src/i18n'

function agentNode(id: string, agentName = id): WorkflowNode {
  return {
    id,
    kind: 'agent-single',
    agentId: `a-${agentName}`,
    agentName,
    position: { x: 0, y: 0 },
  } as WorkflowNode
}

const definition: WorkflowDefinition = {
  $schema_version: 4,
  inputs: [],
  nodes: [
    agentNode('source'),
    agentNode('target'),
    {
      id: 'review',
      kind: 'review',
      inputSource: { nodeId: '', portName: '' },
      position: { x: 0, y: 0 },
    } as WorkflowNode,
  ],
  edges: [],
}

const agents = [
  {
    id: 'a-source',
    name: 'source',
    outputs: ['doc'],
    outputKinds: { doc: 'markdown' },
  },
  { id: 'a-target', name: 'target', outputs: ['out'], outputKinds: { out: 'string' } },
] as unknown as Agent[]

afterEach(() => cleanup())

function renderDialog(props: Partial<React.ComponentProps<typeof ConnectionDialog>> = {}) {
  type OnApply = React.ComponentProps<typeof ConnectionDialog>['onApply']
  const onApply = vi.fn(
    (_plan: Parameters<OnApply>[0], _targetNodeId: Parameters<OnApply>[1]) => true,
  )
  const result = render(
    <I18nextProvider i18n={i18n}>
      <ConnectionDialog
        open
        definition={definition}
        semanticContext={createWorkflowSemanticContext(agents, () => null)}
        targetDisabledReason={() => null}
        sourceNodeId="source"
        onApply={onApply}
        onClose={vi.fn()}
        {...props}
      />
    </I18nextProvider>,
  )
  return { ...result, onApply }
}

async function chooseTarget(getByTestId: ReturnType<typeof render>['getByTestId'], label: RegExp) {
  fireEvent.click(getByTestId('connection-target-node'))
  const option = await waitFor(() => {
    const found = document.querySelectorAll<HTMLElement>('[role="option"]')
    const match = [...found].find((element) => label.test(element.textContent ?? ''))
    expect(match).toBeDefined()
    return match!
  })
  fireEvent.mouseDown(option)
}

describe('ConnectionDialog', () => {
  test('delegates compatibility updates to the editor page live region', async () => {
    const { getByTestId } = render(
      <I18nextProvider i18n={i18n}>
        <ManagedLiveRegionProvider>
          <ConnectionDialog
            open
            definition={definition}
            semanticContext={createWorkflowSemanticContext(agents, () => null)}
            targetDisabledReason={() => null}
            sourceNodeId="source"
            onApply={() => true}
            onClose={() => undefined}
          />
        </ManagedLiveRegionProvider>
      </I18nextProvider>,
    )

    expect(document.querySelectorAll('[aria-live]')).toHaveLength(1)
    expect(getByTestId('connection-compatibility').getAttribute('role')).toBeNull()
    await waitFor(() => expect(getByTestId('managed-live-region').textContent).not.toBe(''))
  })

  test('moves initial focus to the first endpoint field', async () => {
    const { getByTestId } = renderDialog()
    await waitFor(() => expect(document.activeElement).toBe(getByTestId('connection-source-port')))
  })

  test('shows source, target, NEW/REUSE and a readable endpoint preview', () => {
    const { getByTestId, getByText } = renderDialog()
    expect(getByTestId('connection-source-port')).not.toBeNull()
    expect(getByTestId('connection-target-node')).not.toBeNull()
    expect(getByTestId('connection-mode-new')).not.toBeNull()
    expect(getByTestId('connection-mode-reuse')).not.toBeNull()
    expect(getByTestId('connection-preview').textContent).toMatch(/source\.doc.*target/)
    expect(getByText(/New input|新增输入/)).not.toBeNull()
  })

  test('review uses the fixed shared port and submits one planner result', async () => {
    const { getByTestId, onApply } = renderDialog()
    await chooseTarget(getByTestId, /review/)
    expect(getByTestId('connection-target-port').textContent).toContain(REVIEW_INPUT_PORT_NAME)
    expect(getByTestId('connection-mode-new')).toHaveProperty('disabled', true)
    fireEvent.click(getByTestId('connection-submit'))
    expect(onApply).toHaveBeenCalledTimes(1)
    const [plan, targetNodeId] = onApply.mock.calls[0]!
    expect(targetNodeId).toBe('review')
    expect(plan).toMatchObject({ ok: true, compatibility: 'compatible' })
    expect(plan.addEdges[0]?.target.portName).toBe(REVIEW_INPUT_PORT_NAME)
  })

  test('occupied REUSE names the edge that will be replaced', () => {
    const occupied: WorkflowDefinition = {
      ...definition,
      edges: [
        {
          id: 'old-edge',
          source: { nodeId: 'review', portName: 'approved_doc' },
          target: { nodeId: 'target', portName: 'existing' },
        },
      ],
    }
    const { getByTestId } = renderDialog({ definition: occupied })
    fireEvent.click(getByTestId('connection-mode-reuse'))
    expect(getByTestId('connection-replacement').textContent).toContain('old-edge')
  })

  test('edge reconnect replaces the selected edge in one fresh semantic plan', async () => {
    const reconnecting: WorkflowDefinition = {
      ...definition,
      edges: [
        {
          id: 'selected-edge',
          source: { nodeId: 'source', portName: 'doc' },
          target: { nodeId: 'target', portName: 'legacy' },
        },
      ],
    }
    const { getByTestId, onApply } = renderDialog({
      definition: reconnecting,
      sourceNodeId: 'source',
      sourcePortName: 'doc',
      replaceEdgeId: 'selected-edge',
      initialTargetNodeId: 'target',
      initialTargetPortName: 'legacy',
    })
    await waitFor(() => expect(getByTestId('connection-submit')).toHaveProperty('disabled', false))
    fireEvent.click(getByTestId('connection-submit'))
    const [plan] = onApply.mock.calls[0]!
    expect(plan.removeEdgeIds).toContain('selected-edge')
    expect(plan.addEdges).toEqual([
      expect.objectContaining({
        id: 'selected-edge',
        source: { nodeId: 'source', portName: 'doc' },
        target: { nodeId: 'target', portName: 'legacy' },
      }),
    ])
    const applied = applyWorkflowTransition(
      reconnecting,
      { kind: 'connection', plan },
      createWorkflowSemanticContext(agents, () => null),
    )
    expect(applied.warnings).toEqual([])
    expect(applied.next.edges).toEqual(plan.addEdges)
  })

  test('inventory changes recompute compatibility and invalidate the old submit plan', async () => {
    const { getByTestId, rerender } = renderDialog({ sourceNodeId: 'source' })
    await chooseTarget(getByTestId, /review/)
    expect(getByTestId('connection-submit')).toHaveProperty('disabled', false)
    rerender(
      <I18nextProvider i18n={i18n}>
        <ConnectionDialog
          open
          definition={definition}
          semanticContext={createWorkflowSemanticContext(
            [{ ...agents[0]!, outputKinds: { doc: 'string' } }, agents[1]!],
            () => null,
          )}
          targetDisabledReason={() => null}
          sourceNodeId="source"
          onApply={() => true}
          onClose={() => undefined}
        />
      </I18nextProvider>,
    )
    expect(getByTestId('connection-submit')).toHaveProperty('disabled', true)
    expect(getByTestId('connection-compatibility').textContent).toMatch(/Incompatible|不兼容/)
  })

  test('fan-out boundary names inner/outer endpoints and requires explicit kind and role', async () => {
    const fanoutDefinition: WorkflowDefinition = {
      $schema_version: 6,
      inputs: [],
      nodes: [
        { ...agentNode('outer', 'outer'), agentId: 'outer-agent' } as WorkflowNode,
        {
          id: 'fanout',
          kind: 'wrapper-fanout',
          nodeIds: ['inner'],
          position: { x: 100, y: 0 },
        } as WorkflowNode,
        { ...agentNode('inner', 'inner'), agentId: 'inner-agent' } as WorkflowNode,
      ],
      edges: [],
    }
    const fanoutAgents = [
      {
        id: 'outer-agent',
        name: 'outer',
        outputs: ['items'],
        outputKinds: { items: 'list<string>' },
      },
      { id: 'inner-agent', name: 'inner', outputs: ['out'], outputKinds: { out: 'string' } },
    ] as unknown as Agent[]
    const { getByTestId, onApply } = renderDialog({
      definition: fanoutDefinition,
      semanticContext: createWorkflowSemanticContext(fanoutAgents, () => null),
      sourceNodeId: 'outer',
    })
    await chooseTarget(getByTestId, /inner/)
    expect(getByTestId('connection-fanout-boundary').textContent).toMatch(/outer.*fanout.*inner/i)
    expect((getByTestId('connection-fanout-kind') as HTMLInputElement).value).toBe('list<string>')
    expect(getByTestId('connection-fanout-role-shard').getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(getByTestId('connection-submit')).toHaveProperty('disabled', false))
    fireEvent.click(getByTestId('connection-submit'))
    expect(onApply).toHaveBeenCalledTimes(1)
    const [plan] = onApply.mock.calls[0]!
    expect(plan.addEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ boundary: 'wrapper-input' }),
        expect.objectContaining({ target: { nodeId: 'fanout', portName: 'items' } }),
      ]),
    )
    // RFC-354: the parameter is the edge; the shard role is the one node patch.
    expect(plan.nodePatches).toEqual([
      { kind: 'set-fanout-shard-source', wrapperNodeId: 'fanout', shardSourcePort: 'items' },
    ])
  })
})

// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes §1.6, §1.8, §8.1). Locks the
// guided dialog to the shared input-port policy: script / code-host-call / call-workgroup take any
// name, call-workflow takes only what the child declares; and to "store only what the user picked":
// refreshed data never overwrites a choice, and no choice leaks into the next opening.

type DialogProps = React.ComponentProps<typeof ConnectionDialog>

/** Read at call time: a suite may run under either language. */
const text = (key: string, options?: Record<string, unknown>): string => i18n.t(key, options)
const dialogText = (key: string): string => text(`editor.connectionDialog.${key}`)

interface Capability {
  id: string
  name: string
  outputs: string[]
  outputKinds: Record<string, string>
  role?: 'normal' | 'aggregator'
}

function capability(
  name: string,
  outputKinds: Record<string, string>,
  role?: Capability['role'],
): Capability {
  return {
    id: `a-${name}`,
    name,
    outputs: Object.keys(outputKinds),
    outputKinds,
    ...(role === undefined ? {} : { role }),
  }
}

const CAPABILITIES: Capability[] = [
  capability('writer', { doc: 'markdown', notes: 'string', refs: 'string' }),
  capability('reader', { out: 'string' }),
  capability('lister', { items: 'list<string>', more: 'list<string>' }),
  capability('feeder', { answer: 'list<string>' }),
  capability('merger', { merged: 'markdown' }, 'aggregator'),
]

function nodeOf(id: string, kind: string, fields: Record<string, unknown> = {}): WorkflowNode {
  return { id, kind, position: { x: 0, y: 0 }, ...fields } as unknown as WorkflowNode
}

/** `wire('e', 'writer.doc', 'reader.in')` */
function wire(
  id: string,
  source: string,
  target: string,
  boundary?: 'wrapper-input' | 'wrapper-output',
): WorkflowEdge {
  const ref = (value: string) => {
    const [nodeId = '', portName = ''] = value.split('.')
    return { nodeId, portName }
  }
  return {
    id,
    source: ref(source),
    target: ref(target),
    ...(boundary === undefined ? {} : { boundary }),
  }
}

function graph(nodes: WorkflowNode[], edges: WorkflowEdge[] = []): WorkflowDefinition {
  return { $schema_version: 6, inputs: [], nodes, edges }
}

/** A child workflow: `inputs` are what a call takes, `outputs` what it gives. */
function childWorkflow(inputs: string[], outputs: string[] = []): WorkflowDefinition {
  return {
    $schema_version: 6,
    inputs: inputs.map((key) => ({ kind: 'text', key, label: key })),
    nodes: [agentNode('worker', 'writer'), nodeOf('result', 'output')],
    edges: outputs.map((name) => wire(`out-${name}`, 'worker.doc', `result.${name}`)),
  }
}

const CHILD = childWorkflow(['topic', 'requirement'], ['summary', 'report'])
const callNode = (id: string, workflowName = 'child') =>
  nodeOf(id, 'call-workflow', { workflowName })

/** Children not listed resolve to null, as the real resolver answers while its list is loading. */
function contextWith(
  children: Record<string, WorkflowDefinition> = { child: CHILD },
  capabilities: Capability[] = CAPABILITIES,
) {
  return createWorkflowSemanticContext(capabilities, (ref) =>
    ref.name === undefined ? null : (children[ref.name] ?? null),
  )
}

function mountDialog(initial: Partial<DialogProps> & Pick<DialogProps, 'definition'>) {
  const onApply = vi.fn(
    (_plan: Parameters<DialogProps['onApply']>[0], _targetNodeId: string): boolean => true,
  )
  let props: DialogProps = {
    open: true,
    semanticContext: contextWith(),
    targetDisabledReason: () => null,
    sourceNodeId: 'writer',
    onApply,
    onClose: vi.fn(),
    ...initial,
  }
  const ui = () => (
    <I18nextProvider i18n={i18n}>
      <ConnectionDialog {...props} />
    </I18nextProvider>
  )
  const { rerender } = render(ui())
  return {
    update(patch: Partial<DialogProps>) {
      props = { ...props, ...patch }
      rerender(ui())
    },
    submit() {
      expect(submitButton().disabled).toBe(false)
      fireEvent.click(submitButton())
      expect(onApply).toHaveBeenCalledTimes(1)
      return onApply.mock.calls[0]![0]
    },
  }
}

/** What the canvas passes while no dialog is open: it stays mounted, with an empty source. */
const CLOSED: Partial<DialogProps> = {
  open: false,
  sourceNodeId: '',
  sourcePortName: undefined,
  replaceEdgeId: undefined,
  initialTargetNodeId: undefined,
  initialTargetPortName: undefined,
}

/** The props the canvas derives when an existing edge is reconnected. */
function reconnect(definition: WorkflowDefinition, edgeId: string) {
  const edge = definition.edges.find((candidate) => candidate.id === edgeId)!
  return {
    open: true,
    definition,
    sourceNodeId: edge.source.nodeId,
    sourcePortName: edge.source.portName,
    replaceEdgeId: edgeId,
    initialTargetNodeId: edge.target.nodeId,
    initialTargetPortName: edge.target.portName,
  }
}

/** The canvas after the reconnected edge has disappeared: it still names the edge, but has no ends. */
function withoutReplacedEdge(definition: WorkflowDefinition, edgeId: string): Partial<DialogProps> {
  return {
    definition: { ...definition, edges: definition.edges.filter(({ id }) => id !== edgeId) },
    sourcePortName: undefined,
    initialTargetNodeId: undefined,
    initialTargetPortName: undefined,
  }
}

/** The same after a node was deleted: its edges, the reconnected one included, went with it. */
function withoutNode(
  definition: WorkflowDefinition,
  nodeId: string,
  edgeId: string,
): Partial<DialogProps> {
  return withoutReplacedEdge(
    {
      ...definition,
      nodes: definition.nodes.filter(({ id }) => id !== nodeId),
      edges: definition.edges.filter(
        ({ source, target }) => source.nodeId !== nodeId && target.nodeId !== nodeId,
      ),
    },
    edgeId,
  )
}

const submitButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: dialogText('apply') })
const newInputButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: dialogText('newInput') })
const reuseButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: dialogText('reuseInput') })
const replacement = () => screen.queryByTestId('connection-replacement')?.textContent
const isPressed = (button: HTMLElement) => button.getAttribute('aria-pressed') === 'true'
const sourcePortSelect = () => screen.getByRole('combobox', { name: dialogText('sourcePort') })
const targetNodeSelect = () => screen.getByRole('combobox', { name: dialogText('targetNode') })
const targetPort = () => within(screen.getByTestId('connection-target-port'))
const targetPortSelect = () => targetPort().getByRole<HTMLButtonElement>('combobox')
const targetPortInput = () => targetPort().getByRole<HTMLInputElement>('textbox')
const fanoutKindInput = () => screen.getByTestId<HTMLInputElement>('connection-fanout-kind')
const compatibility = () => screen.getByTestId('connection-compatibility')
/** `source.port → target.port`, i.e. the two ends the dialog is about to connect. */
const endpoints = () => screen.getByTestId('connection-preview').querySelector('code')?.textContent

function typeInto(input: HTMLInputElement, value: string) {
  fireEvent.change(input, { target: { value } })
}

const optionTitle = (option: HTMLElement) =>
  option.querySelector('.select__option-title-row')?.textContent ?? ''

async function chooseOption(select: HTMLElement, matches: (title: string) => boolean) {
  fireEvent.click(select)
  const options = await screen.findAllByRole('option')
  const option = options.find((candidate) => matches(optionTitle(candidate)))
  expect(option, options.map(optionTitle).join(' | ')).toBeDefined()
  fireEvent.mouseDown(option!)
}

async function optionsOf(select: HTMLElement): Promise<string[]> {
  fireEvent.click(select)
  const titles = (await screen.findAllByRole('option')).map(optionTitle)
  fireEvent.click(select)
  return titles
}

const chooseSourcePort = (name: string) =>
  chooseOption(sourcePortSelect(), (title) => title === name)
const chooseTargetPort = (name: string) =>
  chooseOption(targetPortSelect(), (title) => title === name)
/** Agents are labelled `name (id)`, the other kinds `id · kind`. */
const chooseTargetNode = (id: string) =>
  chooseOption(
    targetNodeSelect(),
    (title) => title.endsWith(`(${id})`) || title.startsWith(`${id} · `),
  )

/** The hint sits in the field that holds the target port. */
const targetPortField = () => screen.getByTestId('connection-target-port').closest('label')

function expectNoDeclaredPortsHint() {
  expect(screen.queryAllByText(dialogText('declaredPortsUnresolved'))).toEqual([])
  expect(screen.queryAllByText(dialogText('declaredPortsEmpty'))).toEqual([])
}

/** One reason drives the button, the text and the colour. */
function expectBlockedBy(reason: string) {
  expect(submitButton().disabled).toBe(true)
  expect(compatibility().textContent).toBe(reason)
  expect(compatibility().getAttribute('data-tone')).not.toBe('success')
}

const PERMISSIONS = {
  script: 'scripts:author',
  'code-host-call': 'code-host-calls:author',
} as const
const permissionReason = (kind: keyof typeof PERMISSIONS) =>
  text('editor.nodePicker.requiresPermission', { permission: PERMISSIONS[kind] })
const withoutPermissions = (kind: string) =>
  privilegedNodeAccessOf(
    { canAuthorScripts: false, canAuthorCodeHost: false },
    text,
  ).protectedKindReason(kind)

describe('RFC-740 connection dialog: which target ports are offered', () => {
  test.each(['script', 'code-host-call', 'call-workgroup'])(
    '%s takes a new input under any name',
    async (kind) => {
      const { submit } = mountDialog({
        definition: graph([agentNode('writer'), agentNode('reader'), nodeOf('tool', kind)]),
      })
      await chooseTargetNode('tool')
      expect(newInputButton().disabled).toBe(false)
      expect(submitButton().disabled).toBe(false)
      typeInto(targetPortInput(), 'any name')

      expect(submit().addEdges).toEqual([
        expect.objectContaining({
          source: { nodeId: 'writer', portName: 'doc' },
          target: { nodeId: 'tool', portName: 'any name' },
        }),
      ])
    },
  )

  test.each(['script', 'code-host-call', 'call-workgroup'])(
    '%s lets an existing input be reused',
    async (kind) => {
      const { submit } = mountDialog({
        definition: graph(
          [agentNode('writer'), agentNode('reader'), nodeOf('tool', kind)],
          [wire('old', 'reader.out', 'tool.existing')],
        ),
      })
      await chooseTargetNode('tool')
      fireEvent.click(reuseButton())

      const plan = submit()
      expect(plan.removeEdgeIds).toEqual(['old'])
      expect(plan.addEdges[0]?.target).toEqual({ nodeId: 'tool', portName: 'existing' })
    },
  )

  test.each(['script', 'code-host-call', 'call-workgroup'])(
    '%s takes the output of a fan-out wrapper',
    async (kind) => {
      const { submit } = mountDialog({
        definition: graph([
          agentNode('merger'),
          nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
          nodeOf('tool', kind),
        ]),
        sourceNodeId: 'merger',
      })
      await chooseTargetNode('tool')
      expect(screen.getByTestId('connection-fanout-boundary')).not.toBeNull()

      expect(submit().addEdges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: { nodeId: 'fan', portName: 'merged' },
            target: { nodeId: 'tool', portName: 'merged' },
          }),
        ]),
      )
    },
  )

  test('call-workflow offers the declared inputs only and defaults to the unwired one', async () => {
    const { submit } = mountDialog({
      definition: graph(
        [agentNode('writer'), agentNode('reader'), callNode('flow')],
        [wire('taken', 'reader.out', 'flow.topic')],
      ),
    })
    await chooseTargetNode('flow')
    expect(newInputButton().disabled).toBe(true)
    expect(isPressed(reuseButton())).toBe(true)
    expect(await optionsOf(targetPortSelect())).toEqual(['topic', 'requirement'])
    expect(endpoints()).toBe('writer.doc → flow.requirement')
    expectNoDeclaredPortsHint()

    const plan = submit()
    expect(plan.removeEdgeIds).toEqual([])
    expect(plan.addEdges[0]?.target).toEqual({ nodeId: 'flow', portName: 'requirement' })
  })

  test('call-workflow with every input wired names the edge that would be replaced', async () => {
    const { submit } = mountDialog({
      definition: graph(
        [agentNode('writer'), agentNode('reader'), callNode('flow')],
        [
          wire('on-topic', 'reader.out', 'flow.topic'),
          wire('on-req', 'reader.out', 'flow.requirement'),
        ],
      ),
    })
    await chooseTargetNode('flow')
    expect(endpoints()).toBe('writer.doc → flow.topic')
    expect(screen.getByTestId('connection-replacement').textContent).toContain('on-topic')
    expect(submit().removeEdgeIds).toEqual(['on-topic'])
  })

  test('call-workflow with every input wired defaults to the one named like the source port', async () => {
    const { submit } = mountDialog({
      definition: graph(
        [agentNode('writer'), agentNode('reader'), callNode('flow')],
        [wire('on-topic', 'reader.out', 'flow.topic'), wire('on-doc', 'reader.out', 'flow.doc')],
      ),
      semanticContext: contextWith({ child: childWorkflow(['topic', 'doc']) }),
    })
    await chooseTargetNode('flow')
    expect(endpoints()).toBe('writer.doc → flow.doc')
    expect(submit().removeEdgeIds).toEqual(['on-doc'])
  })

  // The wrapper's outlet is called `merged`, which the child does not declare; `topic` it does.
  test('call-workflow takes the output of a fan-out wrapper on a declared input', async () => {
    const { submit } = mountDialog({
      definition: graph([
        agentNode('merger'),
        nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
        callNode('flow'),
      ]),
      sourceNodeId: 'merger',
    })
    await chooseTargetNode('flow')
    expect(submit().addEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: { nodeId: 'fan', portName: 'merged' },
          target: { nodeId: 'flow', portName: 'topic' },
        }),
      ]),
    )
  })

  test('a target without inputs has nothing to reuse', () => {
    mountDialog({ definition: graph([agentNode('writer'), agentNode('reader')]) })
    expect(newInputButton().disabled).toBe(false)
    expect(reuseButton().disabled).toBe(true)
  })

  test.each([
    ['points at a workflow that is not in the inventory', 'child'],
    ['has no workflow selected', ''],
  ])('a call-workflow that %s cannot be submitted, and says why', async (_label, workflowName) => {
    mountDialog({
      definition: graph([agentNode('writer'), callNode('flow', workflowName)]),
      semanticContext: contextWith({}),
    })
    await chooseTargetNode('flow')
    expect(newInputButton().disabled).toBe(true)
    expect(targetPortSelect().disabled).toBe(true)
    expect(targetPortField()?.textContent).toContain(dialogText('declaredPortsUnresolved'))
    expectBlockedBy(dialogText('declaredPortsUnresolved'))
  })

  test('the declared inputs become available when the inventory arrives', async () => {
    const { update, submit } = mountDialog({
      definition: graph([agentNode('writer'), callNode('flow')]),
      semanticContext: contextWith({}),
    })
    await chooseTargetNode('flow')
    expect(submitButton().disabled).toBe(true)

    update({ semanticContext: contextWith() })
    expectNoDeclaredPortsHint()
    expect(await optionsOf(targetPortSelect())).toEqual(['topic', 'requirement'])
    expect(submit().addEdges[0]?.target).toEqual({ nodeId: 'flow', portName: 'topic' })
  })

  test('a call-workflow that declares no inputs cannot be submitted, and says why', async () => {
    mountDialog({
      definition: graph([agentNode('writer'), callNode('flow')]),
      semanticContext: contextWith({ child: childWorkflow([]) }),
    })
    await chooseTargetNode('flow')
    expect(newInputButton().disabled).toBe(true)
    expect(targetPortField()?.textContent).toContain(dialogText('declaredPortsEmpty'))
    expectBlockedBy(dialogText('declaredPortsEmpty'))
  })

  // Across the boundary the planner looks at the outer source only, so its plan IS compatible here.
  describe('call-workflow inside a fan-out wrapper, source outside', () => {
    const definition = graph([
      agentNode('lister'),
      nodeOf('fan', 'wrapper-fanout', { nodeIds: ['flow'] }),
      callNode('flow'),
    ])

    test.each([
      ['unresolved', {}, 'declaredPortsUnresolved'],
      ['without inputs', { child: childWorkflow([]) }, 'declaredPortsEmpty'],
    ] as const)('%s: cannot be submitted', async (_label, children, reasonKey) => {
      mountDialog({
        definition,
        sourceNodeId: 'lister',
        semanticContext: contextWith(children),
      })
      await chooseTargetNode('flow')
      expect(screen.getByTestId('connection-fanout-boundary')).not.toBeNull()
      expectBlockedBy(dialogText(reasonKey))
    })

    test('resolved: the port is chosen from the declared inputs', async () => {
      const { submit } = mountDialog({ definition, sourceNodeId: 'lister' })
      await chooseTargetNode('flow')
      expect(await optionsOf(targetPortSelect())).toEqual(['topic', 'requirement'])
      await chooseTargetPort('requirement')
      expect(submit().addEdges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            boundary: 'wrapper-input',
            target: { nodeId: 'flow', portName: 'requirement' },
          }),
        ]),
      )
    })

    test('resolved: the default is not a parameter that another source feeds', async () => {
      const { submit } = mountDialog({
        definition: {
          ...definition,
          nodes: [...definition.nodes, agentNode('feeder')],
          edges: [wire('feed', 'feeder.answer', 'fan.topic')],
        },
        sourceNodeId: 'lister',
      })
      await chooseTargetNode('flow')
      expect(endpoints()).toBe('lister.items → flow.requirement')
      expect(submit().removeEdgeIds).toEqual([])
    })
  })

  test.each(['input', 'clarify', 'clarify-cross-agent'])(
    '%s as target shows neither declared-ports hint',
    async (kind) => {
      mountDialog({ definition: graph([agentNode('writer'), nodeOf('other', kind)]) })
      await chooseTargetNode('other')
      expect(endpoints()).toMatch(/→ other\./)
      expectNoDeclaredPortsHint()
    },
  )

  test.each(['input', 'code-round'])(
    '%s as target keeps "new input" with a text box and cannot be submitted',
    async (kind) => {
      mountDialog({ definition: graph([agentNode('writer'), nodeOf('other', kind)]) })
      await chooseTargetNode('other')
      expect(newInputButton().disabled).toBe(false)
      expect(isPressed(newInputButton())).toBe(true)
      expect(targetPortInput().value).toBe('doc')
      expect(targetPort().queryByRole('combobox')).toBeNull()
      expect(submitButton().disabled).toBe(true)
      expectNoDeclaredPortsHint()
    },
  )
})

describe('RFC-740 connection dialog: call-workflow as source', () => {
  test('without outgoing edges every declared output is listed and the first is chosen', async () => {
    const { submit } = mountDialog({
      definition: graph([callNode('flow'), agentNode('reader')]),
      sourceNodeId: 'flow',
    })
    expect(await optionsOf(sourcePortSelect())).toEqual(['summary', 'report'])
    expect(submit().addEdges[0]).toMatchObject({
      source: { nodeId: 'flow', portName: 'summary' },
      target: { nodeId: 'reader', portName: 'summary' },
    })
  })

  test.each([
    ['a declared output', 'report', ['summary', 'report']],
    ['an undeclared name, listed last', 'legacy', ['summary', 'report', 'legacy']],
  ])(
    'with one outgoing edge on %s all outputs are still listed',
    async (_label, used, expected) => {
      mountDialog({
        definition: graph(
          [callNode('flow'), agentNode('reader')],
          [wire('used', `flow.${used}`, 'reader.in')],
        ),
        sourceNodeId: 'flow',
      })
      expect(await optionsOf(sourcePortSelect())).toEqual(expected)
      expect(endpoints()).toBe('flow.summary → reader.summary')
    },
  )

  test('its outputs become available when the inventory arrives', async () => {
    const { update } = mountDialog({
      definition: graph([callNode('flow'), agentNode('reader')]),
      sourceNodeId: 'flow',
      semanticContext: contextWith({}),
    })
    expect(submitButton().disabled).toBe(true)

    update({ semanticContext: contextWith() })
    expect(await optionsOf(sourcePortSelect())).toEqual(['summary', 'report'])
    expect(endpoints()).toBe('flow.summary → reader.summary')
    expect(submitButton().disabled).toBe(false)
  })
})

describe('RFC-740 connection dialog: reconnecting an edge into call-workflow', () => {
  const nodes = [agentNode('writer'), callNode('flow')]

  test('a target port that is no longer declared gives way to the default', () => {
    const { submit } = mountDialog(
      reconnect(graph(nodes, [wire('e', 'writer.doc', 'flow.gone')]), 'e'),
    )
    expect(endpoints()).toBe('writer.doc → flow.topic')
    expect(submit().addEdges).toEqual([
      expect.objectContaining({ id: 'e', target: { nodeId: 'flow', portName: 'topic' } }),
    ])
  })

  test('a target port that is still declared is kept', () => {
    const { submit } = mountDialog(
      reconnect(graph(nodes, [wire('e', 'writer.doc', 'flow.requirement')]), 'e'),
    )
    expect(submit().addEdges).toEqual([
      expect.objectContaining({ id: 'e', target: { nodeId: 'flow', portName: 'requirement' } }),
    ])
  })

  // A closed target has no "new input", so "reuse" is the pressed button from the start. Clicking
  // it again used to drop the port and fall back to the first free declared one (`topic`): applying
  // without reading the preview then moved the edge to another input.
  describe('clicking the already pressed "reuse"', () => {
    const edge = wire('e', 'writer.doc', 'flow.requirement')

    test('keeps the port of the reconnected edge', () => {
      const { submit } = mountDialog(reconnect(graph(nodes, [edge]), 'e'))
      expect(isPressed(reuseButton())).toBe(true)
      fireEvent.click(reuseButton())
      expect(endpoints()).toBe('writer.doc → flow.requirement')
      expect(submit().addEdges).toEqual([
        expect.objectContaining({ id: 'e', target: { nodeId: 'flow', portName: 'requirement' } }),
      ])
    })

    test('keeps it while the child is still loading, and after the list arrives', () => {
      const { update, submit } = mountDialog({
        ...reconnect(graph(nodes, [edge]), 'e'),
        semanticContext: contextWith({}),
      })
      fireEvent.click(reuseButton())
      expect(endpoints()).toBe('writer.doc → flow.requirement')
      expect(submitButton().disabled).toBe(true)
      update({ semanticContext: contextWith() })
      expect(endpoints()).toBe('writer.doc → flow.requirement')
      expect(submit().addEdges).toEqual([
        expect.objectContaining({ id: 'e', target: { nodeId: 'flow', portName: 'requirement' } }),
      ])
    })

    test('keeps a declared input picked for a new connection', async () => {
      mountDialog({ definition: graph(nodes), initialTargetNodeId: 'flow' })
      expect(endpoints()).toBe('writer.doc → flow.topic')
      await chooseTargetPort('requirement')
      fireEvent.click(reuseButton())
      expect(endpoints()).toBe('writer.doc → flow.requirement')
    })
  })

  // The list reports the node that is already selected, too.
  describe('choosing the target node that is already selected', () => {
    test('keeps the port of the reconnected edge', async () => {
      const { submit } = mountDialog(
        reconnect(graph(nodes, [wire('e', 'writer.doc', 'flow.requirement')]), 'e'),
      )
      await chooseTargetNode('flow')
      expect(endpoints()).toBe('writer.doc → flow.requirement')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('keeps a declared input picked for a new connection', async () => {
      mountDialog({ definition: graph(nodes) })
      await chooseTargetPort('requirement')
      await chooseTargetNode('flow')
      expect(endpoints()).toBe('writer.doc → flow.requirement')
    })

    test('keeps "reuse" and the reused input of an agent', async () => {
      mountDialog({
        definition: graph(
          [agentNode('writer'), agentNode('reader'), agentNode('feeder')],
          [wire('x', 'feeder.answer', 'reader.x'), wire('y', 'feeder.answer', 'reader.y')],
        ),
      })
      fireEvent.click(reuseButton())
      await chooseTargetPort('y')
      await chooseTargetNode('reader')
      expect(isPressed(reuseButton())).toBe(true)
      expect(endpoints()).toBe('writer.doc → reader.y')
    })
  })

  // The backend lets several edges feed one declared input. The dialog wires a call-workflow by
  // "reuse", which replaces: on the edge's own input that would take the other edges away.
  describe('whose input another edge feeds too', () => {
    const definition = graph(
      [...nodes, agentNode('feeder')],
      [
        wire('e', 'writer.doc', 'flow.requirement'),
        wire('sibling', 'feeder.answer', 'flow.requirement'),
        wire('on-topic', 'feeder.answer', 'flow.topic'),
      ],
    )
    test('applying it untouched replaces only the edge itself', () => {
      const { submit } = mountDialog(reconnect(definition, 'e'))
      expect(endpoints()).toBe('writer.doc → flow.requirement')
      expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'e' }))

      const plan = submit()
      expect(plan.removeEdgeIds).toEqual(['e'])
      const applied = applyWorkflowTransition(
        definition,
        { kind: 'connection', plan },
        contextWith(),
      ).next
      expect(applied.edges.map(({ id }) => id).sort()).toEqual(['e', 'on-topic', 'sibling'])
    })

    test('another source port leaves the other edge alone as well', async () => {
      const { submit } = mountDialog(reconnect(definition, 'e'))
      await chooseSourcePort('notes')
      expect(endpoints()).toBe('writer.notes → flow.requirement')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('another declared input replaces what is there; the own one again does not', async () => {
      const { submit } = mountDialog(reconnect(definition, 'e'))
      await chooseTargetPort('topic')
      expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'on-topic, e' }))

      await chooseTargetPort('requirement')
      expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'e' }))
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('out of a fan-out wrapper: the same', () => {
      const { submit } = mountDialog(
        reconnect(
          graph(
            [
              agentNode('merger'),
              agentNode('feeder'),
              nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
              callNode('flow'),
            ],
            [
              wire('e', 'merger.merged', 'flow.requirement'),
              wire('sibling', 'feeder.answer', 'flow.requirement'),
            ],
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('merger.merged → flow.requirement')
      const plan = submit()
      expect(plan.removeEdgeIds).toEqual(['e'])
      expect(plan.addEdges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: { nodeId: 'fan', portName: 'merged' },
            target: { nodeId: 'flow', portName: 'requirement' },
          }),
        ]),
      )
    })

    test('out of a fan-out wrapper whose outlet feeds it already: that edge is not doubled', () => {
      const promoted = graph(
        [
          agentNode('merger'),
          nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
          callNode('flow'),
        ],
        [
          wire('e', 'merger.merged', 'flow.requirement'),
          wire('promotion', 'merger.merged', 'fan.merged', 'wrapper-output'),
          wire('outlet', 'fan.merged', 'flow.requirement'),
        ],
      )
      const { submit } = mountDialog(reconnect(promoted, 'e'))
      expect(submit().removeEdgeIds).toEqual(['promotion', 'outlet', 'e'])
    })

    test('out of a fan-out wrapper whose other outlet feeds it, too: that edge stays', () => {
      const { submit } = mountDialog({
        ...reconnect(
          graph(
            [
              agentNode('merger'),
              nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
              callNode('flow'),
            ],
            [
              wire('e', 'merger.merged', 'flow.requirement'),
              wire('promotion', 'merger.extra', 'fan.extra', 'wrapper-output'),
              wire('outlet', 'fan.extra', 'flow.requirement'),
            ],
          ),
          'e',
        ),
        semanticContext: contextWith(undefined, [
          capability('merger', { merged: 'markdown', extra: 'markdown' }, 'aggregator'),
        ]),
      })
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    // The backend rejects a review with two inbound edges, so there the other one does go.
    test('a review takes one edge only: the other one is replaced, and named', () => {
      const { submit } = mountDialog(
        reconnect(
          graph(
            [agentNode('writer'), agentNode('feeder'), nodeOf('gate', 'review')],
            [
              wire('e', 'writer.doc', `gate.${REVIEW_INPUT_PORT_NAME}`),
              wire('sibling', 'feeder.answer', `gate.${REVIEW_INPUT_PORT_NAME}`),
            ],
          ),
          'e',
        ),
      )
      expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'sibling, e' }))
      expect(submit().removeEdgeIds).toEqual(['sibling', 'e'])
    })
  })
})

// AC-6: a reconnect opens on both ends of the edge. An agent input may be fed by several edges, and
// the name being "taken" by the other one used to replace it with the source port name: applying
// the untouched dialog then moved the edge off the shared input (the dialog before RFC-740 did the
// same).
describe('RFC-740 connection dialog: reconnecting an edge whose input another edge feeds too', () => {
  const definition = graph(
    [agentNode('writer'), agentNode('reader'), agentNode('second', 'reader'), agentNode('feeder')],
    [
      wire('e', 'writer.doc', 'reader.in'),
      wire('sibling', 'feeder.answer', 'reader.in'),
      wire('elsewhere', 'feeder.answer', 'second.in'),
    ],
  )

  test('it opens on the shared input, and applying it untouched leaves the other edge alone', () => {
    const { submit } = mountDialog(reconnect(definition, 'e'))
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.doc → reader.in')
    const plan = submit()
    expect(plan.removeEdgeIds).toEqual(['e'])
    expect(plan.addEdges).toEqual([
      expect.objectContaining({
        id: 'e',
        source: { nodeId: 'writer', portName: 'doc' },
        target: { nodeId: 'reader', portName: 'in' },
      }),
    ])
  })

  test('another source port keeps the shared input', async () => {
    const { submit } = mountDialog(reconnect(definition, 'e'))
    await chooseSourcePort('notes')
    expect(endpoints()).toBe('writer.notes → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('an update of the canvas while it is open keeps the shared input', () => {
    const { update } = mountDialog(reconnect(definition, 'e'))
    update({ definition: { ...definition, nodes: [...definition.nodes, agentNode('late')] } })
    expect(endpoints()).toBe('writer.doc → reader.in')
  })

  // Only the edge's own input is exempt: on another node the same name belongs to someone else.
  test('on another target the same name counts as taken', async () => {
    mountDialog(reconnect(definition, 'e'))
    await chooseTargetNode('second')
    expect(endpoints()).toBe('writer.doc → second.doc')
  })

  // The canvas keeps the dialog mounted and closed, with whatever target it showed last.
  test('opened by the canvas after another target was shown, it is still the shared input', () => {
    const { update, submit } = mountDialog({ definition, ...CLOSED })
    update({ open: true, sourceNodeId: 'feeder', initialTargetNodeId: 'second' })
    update(CLOSED)
    update(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.doc → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  // `reader` comes first in the list: opening on `second` has to come from the edge.
  test('opened by the canvas on a target that is not the first possible one', () => {
    const { update, submit } = mountDialog({ definition, ...CLOSED })
    update(reconnect({ ...definition, edges: [wire('e', 'writer.doc', 'second.in')] }, 'e'))
    expect(endpoints()).toBe('writer.doc → second.in')
    expect(submit().addEdges).toEqual([
      expect.objectContaining({ id: 'e', target: { nodeId: 'second', portName: 'in' } }),
    ])
  })

  test('the other edge removed from the canvas while it is open: still the same input', () => {
    const { update, submit } = mountDialog(reconnect(definition, 'e'))
    update({
      definition: { ...definition, edges: definition.edges.filter(({ id }) => id !== 'sibling') },
    })
    expect(endpoints()).toBe('writer.doc → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('the other edge arriving while it is open: still the same input', () => {
    const alone = { ...definition, edges: definition.edges.filter(({ id }) => id !== 'sibling') }
    const { update, submit } = mountDialog(reconnect(alone, 'e'))
    update({ definition })
    expect(endpoints()).toBe('writer.doc → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  // The exemption is for the edge's own input, not for every input of its target.
  test('another taken name typed on the same target still gives way to the default', async () => {
    mountDialog(
      reconnect(
        { ...definition, edges: [...definition.edges, wire('x', 'feeder.answer', 'reader.x')] },
        'e',
      ),
    )
    typeInto(targetPortInput(), 'x')
    await chooseSourcePort('notes')
    expect(endpoints()).toBe('writer.notes → reader.notes')
  })

  test('its own name typed again stays when another source port is chosen', async () => {
    mountDialog(reconnect(definition, 'e'))
    typeInto(targetPortInput(), 'x')
    typeInto(targetPortInput(), 'in')
    await chooseSourcePort('notes')
    expect(endpoints()).toBe('writer.notes → reader.in')
  })

  // Both ends lie inside the loop, so the edge crosses no fan-out boundary and replaces nothing.
  test('inside a loop, next to a parameter of the loop: the shared input is kept', () => {
    const { submit } = mountDialog(
      reconnect(
        graph(
          [
            agentNode('lister'),
            agentNode('feeder'),
            nodeOf('loop', 'wrapper-loop', { nodeIds: ['lister', 'inner'] }),
            agentNode('inner', 'reader'),
          ],
          [
            wire('e', 'lister.items', 'inner.in'),
            wire('feed', 'feeder.answer', 'loop.p'),
            wire('hand-off', 'loop.p', 'inner.in', 'wrapper-input'),
          ],
        ),
        'e',
      ),
    )
    expect(endpoints()).toBe('lister.items → inner.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  // A plain edge across the boundary (left behind when a node is moved into the wrapper) is what the
  // validator asks to reconnect. There the planner replaces what already lands on the name, so
  // keeping it would take edges away that nobody touched.
  describe('across a fan-out boundary', () => {
    const inside = (...edges: WorkflowEdge[]) =>
      graph(
        [
          agentNode('lister'),
          agentNode('feeder'),
          nodeOf('fan', 'wrapper-fanout', {
            nodeIds: ['inner', 'inner2', 'merger'],
            shardSourcePort: 'in',
          }),
          agentNode('inner', 'reader'),
          agentNode('inner2', 'reader'),
          agentNode('merger'),
        ],
        [wire('e', 'lister.items', 'inner.in'), ...edges],
      )

    test('inwards, next to another plain edge: the shared input is kept', () => {
      const { submit } = mountDialog(
        reconnect(inside(wire('sibling', 'feeder.answer', 'inner.in')), 'e'),
      )
      expect(endpoints()).toBe('lister.items → inner.in')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test.each([
      ['the parameter of that name is fed by another source', 'in'],
      ['another parameter is handed to that input', 'other'],
    ])('inwards, %s: a new input, and nothing else is removed', (_label, parameter) => {
      const { submit } = mountDialog(
        reconnect(
          inside(
            wire('feed', 'feeder.answer', `fan.${parameter}`),
            wire('hand-off', `fan.${parameter}`, 'inner.in', 'wrapper-input'),
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('lister.items → inner.items')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    // The wrapper's parameter is replaced even where this member never read it: whoever does would
    // silently get another source.
    test.each([
      [
        'the parameter of that name is fed by another node and handed to another member only',
        [
          wire('feed', 'feeder.answer', 'fan.in'),
          wire('hand-off', 'fan.in', 'inner2.x', 'wrapper-input'),
        ],
      ],
      [
        'it is fed by another port of the same node',
        [
          wire('feed', 'lister.more', 'fan.in'),
          wire('hand-off', 'fan.in', 'inner2.x', 'wrapper-input'),
        ],
      ],
      ['it is fed and handed to nobody', [wire('feed', 'feeder.answer', 'fan.in')]],
      [
        'the wrapper promotes an output under that name',
        [wire('promotion', 'merger.merged', 'fan.in', 'wrapper-output')],
      ],
      [
        'the wrapper promotes an output under that name, next to another plain edge',
        [
          wire('promotion', 'merger.merged', 'fan.in', 'wrapper-output'),
          wire('sibling', 'feeder.answer', 'inner.in'),
        ],
      ],
    ])('inwards, %s: a new input, and nothing else is removed', (_label, edges) => {
      const { submit } = mountDialog(reconnect(inside(...edges), 'e'))
      expect(endpoints()).toBe('lister.items → inner.items')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('inwards to a call-workflow, the parameter is fed by another source: another declared input', () => {
      const { submit } = mountDialog(
        reconnect(
          graph(
            [
              agentNode('lister'),
              agentNode('feeder'),
              nodeOf('fan', 'wrapper-fanout', { nodeIds: ['flow'], shardSourcePort: 'x' }),
              callNode('flow'),
            ],
            [
              wire('e', 'lister.items', 'flow.requirement'),
              wire('feed', 'feeder.answer', 'fan.requirement'),
            ],
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('lister.items → flow.topic')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('inwards, another parameter handed to the same input of another member: it is kept', () => {
      const { submit } = mountDialog(
        reconnect(
          inside(
            wire('sibling', 'feeder.answer', 'inner.in'),
            wire('feed', 'feeder.answer', 'fan.other'),
            wire('hand-off', 'fan.other', 'inner2.in', 'wrapper-input'),
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('lister.items → inner.in')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('inwards, the parameter is fed by the same source and port: the input is kept', () => {
      mountDialog(
        reconnect(
          inside(
            wire('feed', 'lister.items', 'fan.in'),
            wire('hand-off', 'fan.in', 'inner.in', 'wrapper-input'),
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('lister.items → inner.in')
    })

    test('outwards, with no other edge on the input: the input is kept', () => {
      mountDialog(
        reconnect(
          graph(
            [
              agentNode('merger'),
              nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
              agentNode('reader'),
            ],
            [wire('e', 'merger.merged', 'reader.in')],
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('merger.merged → reader.in')
    })

    test('outwards: a new input, and the other edge stays', () => {
      const { submit } = mountDialog(
        reconnect(
          graph(
            [
              agentNode('merger'),
              agentNode('feeder'),
              nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger'] }),
              agentNode('reader'),
            ],
            [
              wire('e', 'merger.merged', 'reader.in'),
              wire('sibling', 'feeder.answer', 'reader.in'),
            ],
          ),
          'e',
        ),
      )
      expect(endpoints()).toBe('merger.merged → reader.merged')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })
  })
})

// Another tab may edit the very edge that is being reconnected. What the user has not touched
// follows it, or applying the untouched dialog would undo that edit.
describe('RFC-740 connection dialog: the reconnected edge changes while it is open', () => {
  const nodes = [
    agentNode('writer'),
    agentNode('reader'),
    agentNode('second', 'reader'),
    callNode('flow'),
  ]
  const withEdge = (source: string, target: string) => graph(nodes, [wire('e', source, target)])
  const opened = () => mountDialog(reconnect(withEdge('writer.notes', 'reader.in'), 'e'))

  test.each([
    ['its input was renamed', 'writer.notes', 'reader.renamed'],
    ['it was moved to another node', 'writer.notes', 'second.in'],
    ['it was moved to a declared input', 'writer.notes', 'flow.requirement'],
    ['its source port was changed', 'writer.refs', 'reader.in'],
  ])('%s: both ends follow, and applying it changes nothing', (_label, source, target) => {
    const { update, submit } = opened()
    update(reconnect(withEdge(source, target), 'e'))
    expect(endpoints()).toBe(`${source} → ${target}`)
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('a declared input renamed there is followed, too', () => {
    const { update } = mountDialog(reconnect(withEdge('writer.doc', 'flow.requirement'), 'e'))
    update(reconnect(withEdge('writer.doc', 'flow.topic'), 'e'))
    expect(endpoints()).toBe('writer.doc → flow.topic')
  })

  test('a typed name stays', () => {
    const { update } = opened()
    typeInto(targetPortInput(), 'mine')
    update(reconnect(withEdge('writer.notes', 'reader.renamed'), 'e'))
    expect(endpoints()).toBe('writer.notes → reader.mine')
  })

  test('a picked target stays, and the name it brings follows the edge', async () => {
    const { update } = opened()
    await chooseTargetNode('second')
    expect(endpoints()).toBe('writer.notes → second.in')
    update(reconnect(withEdge('writer.notes', 'reader.renamed'), 'e'))
    expect(endpoints()).toBe('writer.notes → second.renamed')
  })

  test('a picked declared input stays', async () => {
    const child = childWorkflow(['topic', 'requirement', 'extra'])
    const { update } = mountDialog({
      ...reconnect(withEdge('writer.doc', 'flow.topic'), 'e'),
      semanticContext: contextWith({ child }),
    })
    await chooseTargetPort('extra')
    update(reconnect(withEdge('writer.doc', 'flow.requirement'), 'e'))
    expect(endpoints()).toBe('writer.doc → flow.extra')
  })

  // What the user chose on the target side was chosen on the node shown then. Following the edge to
  // another node with it would replace an edge there that nobody picked.
  describe('it is moved to another node after a choice on the target side', () => {
    const others = [
      wire('x', 'feeder.answer', 'reader.x'),
      wire('y', 'feeder.answer', 'reader.y'),
      wire('p', 'feeder.answer', 'second.p'),
    ]
    const definitionWith = (source: string, target: string) =>
      graph(
        [...nodes, agentNode('feeder'), nodeOf('gate', 'review'), callNode('flow2')],
        [...others, wire('e', source, target)],
      )

    test('a reused input stays, and only its edge is replaced', async () => {
      const { update, submit } = mountDialog(
        reconnect(definitionWith('writer.notes', 'reader.in'), 'e'),
      )
      fireEvent.click(reuseButton())
      await chooseTargetPort('y')
      update(reconnect(definitionWith('writer.notes', 'second.in'), 'e'))
      expect(isPressed(reuseButton())).toBe(true)
      expect(endpoints()).toBe('writer.notes → reader.y')
      expect(submit().removeEdgeIds).toEqual(['y', 'e'])
    })

    test('"reuse" alone stays on the first input of the same node', () => {
      const { update, submit } = mountDialog(
        reconnect(definitionWith('writer.notes', 'reader.in'), 'e'),
      )
      fireEvent.click(reuseButton())
      update(reconnect(definitionWith('writer.notes', 'second.in'), 'e'))
      expect(endpoints()).toBe('writer.notes → reader.x')
      expect(submit().removeEdgeIds).toEqual(['x', 'e'])
    })

    test('"new input" stays on the same node', () => {
      const { update, submit } = mountDialog(
        reconnect(definitionWith('writer.notes', 'reader.in'), 'e'),
      )
      fireEvent.click(newInputButton())
      update(reconnect(definitionWith('writer.notes', 'second.in'), 'e'))
      expect(endpoints()).toBe('writer.notes → reader.notes')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('a typed name stays on the same node', () => {
      const { update, submit } = mountDialog(
        reconnect(definitionWith('writer.notes', 'reader.in'), 'e'),
      )
      typeInto(targetPortInput(), 'mine')
      update(reconnect(definitionWith('writer.notes', 'second.in'), 'e'))
      expect(endpoints()).toBe('writer.notes → reader.mine')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('a picked declared input stays on the same call', async () => {
      const { update } = mountDialog(reconnect(definitionWith('writer.notes', 'flow.topic'), 'e'))
      await chooseTargetPort('requirement')
      update(reconnect(definitionWith('writer.notes', 'flow2.topic'), 'e'))
      expect(endpoints()).toBe('writer.notes → flow.requirement')
    })

    test('the source port, not chosen, still follows the edge', () => {
      const { update } = mountDialog(reconnect(definitionWith('writer.notes', 'reader.in'), 'e'))
      typeInto(targetPortInput(), 'mine')
      update(reconnect(definitionWith('writer.refs', 'second.in'), 'e'))
      expect(endpoints()).toBe('writer.refs → reader.mine')
    })

    test('a picked source port alone leaves the target free: it follows the edge', async () => {
      const { update, submit } = mountDialog(
        reconnect(definitionWith('writer.notes', 'reader.in'), 'e'),
      )
      await chooseSourcePort('refs')
      update(reconnect(definitionWith('writer.notes', 'second.in'), 'e'))
      expect(endpoints()).toBe('writer.refs → second.in')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    // "Reuse" is the pressed button there from the start: clicking it is no choice.
    test.each([
      ['a call-workflow', 'writer.notes', 'flow.requirement'],
      ['a review', 'writer.doc', `gate.${REVIEW_INPUT_PORT_NAME}`],
    ])(
      'clicking the pressed "reuse" on %s is none: the dialog follows the edge',
      (_label, source, target) => {
        const { update, submit } = mountDialog(reconnect(definitionWith(source, target), 'e'))
        fireEvent.click(reuseButton())
        expect(endpoints()).toBe(`${source} → ${target}`)
        update(reconnect(definitionWith(source, 'reader.in'), 'e'))
        expect(isPressed(newInputButton())).toBe(true)
        expect(endpoints()).toBe(`${source} → reader.in`)
        expect(submit().removeEdgeIds).toEqual(['e'])
      },
    )

    test.each([
      ['"reuse"', () => fireEvent.click(reuseButton())],
      ['"new input"', () => fireEvent.click(newInputButton())],
    ])(
      '%s chosen on a node that is then deleted does not apply to the node of the edge',
      async (_label, choose) => {
        const definition = definitionWith('writer.notes', 'reader.in')
        const { update, submit } = mountDialog(reconnect(definition, 'e'))
        await chooseTargetNode('second')
        choose()
        update({
          definition: {
            ...definition,
            nodes: definition.nodes.filter(({ id }) => id !== 'second'),
            edges: definition.edges.filter(({ id }) => id !== 'p'),
          },
        })
        expect(isPressed(newInputButton())).toBe(true)
        expect(endpoints()).toBe('writer.notes → reader.in')
        expect(submit().removeEdgeIds).toEqual(['e'])
      },
    )

    test('an input picked on a call that is then deleted does not apply to the call shown instead', async () => {
      const definition = graph(
        [...nodes, agentNode('feeder'), callNode('flow2')],
        [wire('x', 'feeder.answer', 'flow2.topic'), wire('e', 'writer.notes', 'flow2.requirement')],
      )
      const { update, submit } = mountDialog(reconnect(definition, 'e'))
      await chooseTargetNode('flow')
      await chooseTargetPort('topic')
      update({
        definition: { ...definition, nodes: definition.nodes.filter(({ id }) => id !== 'flow') },
      })
      expect(endpoints()).toBe('writer.notes → flow2.requirement')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('"reuse" chosen on a node that is then deleted stays forgotten when a name is typed', async () => {
      const definition = definitionWith('writer.notes', 'reader.in')
      const { update, submit } = mountDialog(reconnect(definition, 'e'))
      await chooseTargetNode('second')
      fireEvent.click(reuseButton())
      update({
        definition: {
          ...definition,
          nodes: definition.nodes.filter(({ id }) => id !== 'second'),
          edges: definition.edges.filter(({ id }) => id !== 'p'),
        },
      })
      typeInto(targetPortInput(), 'mine')
      expect(isPressed(newInputButton())).toBe(true)
      expect(endpoints()).toBe('writer.notes → reader.mine')
      expect(submit().removeEdgeIds).toEqual(['e'])
    })
  })
})

describe('RFC-740 connection dialog: "reuse" holds the input it was chosen on', () => {
  const nodes = [
    agentNode('writer'),
    agentNode('reader'),
    agentNode('second', 'reader'),
    agentNode('feeder'),
    callNode('flow'),
    nodeOf('gate', 'review'),
  ]
  const x = wire('x', 'feeder.answer', 'reader.x')
  const y = wire('y', 'feeder.answer', 'reader.y')
  const z = wire('z', 'feeder.answer', 'reader.z')
  const e = wire('e', 'writer.notes', 'reader.in')
  const opened = () => mountDialog(reconnect(graph(nodes, [x, y, z, e]), 'e'))

  test('another input comes first in the list: the one shown at the click stays', () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    expect(endpoints()).toBe('writer.notes → reader.x')
    update(reconnect(graph(nodes, [z, x, y, e]), 'e'))
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.x')
    expect(submit().removeEdgeIds).toEqual(['x', 'e'])
  })

  test('an unrelated update keeps it', () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    update(reconnect(graph([...nodes, agentNode('added', 'reader')], [x, y, z, e]), 'e'))
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.x')
    expect(submit().removeEdgeIds).toEqual(['x', 'e'])
  })

  test('the input shown at the click is gone: a new input again, and no other edge is replaced', () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    update(reconnect(graph(nodes, [y, z, e]), 'e'))
    expect(isPressed(newInputButton())).toBe(true)
    expect(isPressed(reuseButton())).toBe(false)
    expect(endpoints()).toBe('writer.notes → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('the input picked from the list is gone: the same', async () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    await chooseTargetPort('y')
    update(reconnect(graph(nodes, [x, z, e]), 'e'))
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('for a new connection, the default name is what is left', () => {
    const { update, submit } = mountDialog({ definition: graph(nodes, [x, y]) })
    fireEvent.click(reuseButton())
    expect(endpoints()).toBe('writer.doc → reader.x')
    update({ definition: graph(nodes, [y]) })
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.doc → reader.doc')
    expect(submit().removeEdgeIds).toEqual([])
  })

  test('its target is deleted: an input of the same name on the target shown instead is not reused', async () => {
    const definition = graph(nodes, [x, wire('same', 'feeder.answer', 'second.x'), e])
    const { update, submit } = mountDialog(reconnect(definition, 'e'))
    await chooseTargetNode('second')
    fireEvent.click(reuseButton())
    expect(endpoints()).toBe('writer.notes → second.x')
    update({
      definition: {
        ...definition,
        nodes: nodes.filter(({ id }) => id !== 'second'),
        edges: [x, e],
      },
    })
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('a name typed before the click does not return in its place', () => {
    const { update } = opened()
    typeInto(targetPortInput(), 'mine')
    fireEvent.click(reuseButton())
    update(reconnect(graph(nodes, [y, z, e]), 'e'))
    expect(endpoints()).toBe('writer.notes → reader.in')
  })

  test('the input comes back: it is reused again', async () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    await chooseTargetPort('y')
    update(reconnect(graph(nodes, [x, z, e]), 'e'))
    expect(isPressed(newInputButton())).toBe(true)
    update(reconnect(graph(nodes, [x, z, y, e]), 'e'))
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.y')
    expect(submit().removeEdgeIds).toEqual(['y', 'e'])
  })

  test('a name typed while it is gone counts, also once the input is back', () => {
    const { update, submit } = opened()
    fireEvent.click(reuseButton())
    update(reconnect(graph(nodes, [y, z, e]), 'e'))
    typeInto(targetPortInput(), 'mine')
    expect(endpoints()).toBe('writer.notes → reader.mine')
    update(reconnect(graph(nodes, [x, y, z, e]), 'e'))
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → reader.mine')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('"new input" clicked after "reuse" gives the default name', () => {
    const { submit } = opened()
    fireEvent.click(reuseButton())
    fireEvent.click(newInputButton())
    expect(isPressed(newInputButton())).toBe(true)
    expect(isPressed(reuseButton())).toBe(false)
    expect(endpoints()).toBe('writer.notes → reader.notes')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  // Targets with a closed list know no "new input": the default of the list takes over there.
  test('a picked input that a called workflow no longer declares gives way to another declared one', async () => {
    const { update, submit } = mountDialog(
      reconnect(graph(nodes, [wire('e', 'writer.notes', 'flow.topic')]), 'e'),
    )
    await chooseTargetPort('requirement')
    update({ semanticContext: contextWith({ child: childWorkflow(['topic', 'extra']) }) })
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe('writer.notes → flow.topic')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('a review keeps its only input when the edge on it is deleted', () => {
    const onReview = wire('r', 'feeder.answer', `gate.${REVIEW_INPUT_PORT_NAME}`)
    const { update, submit } = mountDialog({
      definition: graph(nodes, [onReview]),
      initialTargetNodeId: 'gate',
    })
    fireEvent.click(reuseButton())
    update({ definition: graph(nodes, []) })
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe(`writer.doc → gate.${REVIEW_INPUT_PORT_NAME}`)
    expect(submit().removeEdgeIds).toEqual([])
  })
})

describe('RFC-740 connection dialog: a typed name belongs to the target it was typed on', () => {
  // `merged` is an output the wrapper hands outward, `topic` a parameter that `lister` feeds.
  // Connecting into the wrapper under either name takes that edge away.
  const nodes = [
    agentNode('feeder'),
    agentNode('lister'),
    agentNode('merger'),
    agentNode('reader'),
    agentNode('second', 'reader'),
    nodeOf('tool', 'script'),
    nodeOf('fan', 'wrapper-fanout', { nodeIds: ['merger', 'inner'] }),
    agentNode('inner', 'reader'),
  ]
  const promotion = wire('promotion', 'merger.merged', 'fan.merged', 'wrapper-output')
  const parameter = wire('parameter', 'lister.items', 'fan.topic')
  const definitionWith = (target: string, ...edges: WorkflowEdge[]) =>
    graph(nodes, [promotion, parameter, ...edges, wire('e', 'feeder.answer', target)])
  const without = (definition: WorkflowDefinition, nodeId: string): WorkflowDefinition => ({
    ...definition,
    nodes: definition.nodes.filter(({ id }) => id !== nodeId),
  })

  test('its target is deleted: the edge is back on its own input, and nothing else is replaced', async () => {
    const definition = definitionWith('merger.in')
    const { update, submit } = mountDialog(reconnect(definition, 'e'))
    await chooseTargetNode('tool')
    typeInto(targetPortInput(), 'merged')
    update({ definition: without(definition, 'tool') })
    expect(endpoints()).toBe('feeder.answer → merger.in')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('its target is deleted while a new connection is made: the default name there', async () => {
    const definition = graph(nodes)
    const { update } = mountDialog({ definition, sourceNodeId: 'feeder' })
    await chooseTargetNode('second')
    typeInto(targetPortInput(), 'mine')
    update({ definition: without(definition, 'second') })
    expect(endpoints()).toBe('feeder.answer → lister.answer')
  })

  test('its target comes back: so does the name, though it is taken on the one shown meanwhile', async () => {
    const definition = definitionWith('reader.in', wire('other', 'lister.items', 'reader.mine'))
    const { update } = mountDialog(reconnect(definition, 'e'))
    await chooseTargetNode('second')
    typeInto(targetPortInput(), 'mine')
    update({ definition: without(definition, 'second') })
    expect(endpoints()).toBe('feeder.answer → reader.in')
    update({ definition })
    expect(endpoints()).toBe('feeder.answer → second.mine')
  })

  test('another target picked since is deleted: the name is still there on its own target', async () => {
    const definition = definitionWith('reader.in')
    const { update } = mountDialog(reconnect(definition, 'e'))
    typeInto(targetPortInput(), 'mine')
    await chooseTargetNode('second')
    expect(endpoints()).toBe('feeder.answer → second.mine')
    update({ definition: without(definition, 'second') })
    expect(endpoints()).toBe('feeder.answer → reader.mine')
  })

  test('picking another target takes a free name along, into a fan-out wrapper too', async () => {
    const { submit } = mountDialog(reconnect(definitionWith('tool.k'), 'e'))
    typeInto(targetPortInput(), 'mine')
    await chooseTargetNode('second')
    expect(endpoints()).toBe('feeder.answer → second.mine')
    await chooseTargetNode('merger')
    expect(endpoints()).toBe('feeder.answer → merger.mine')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test.each([
    ['an output the wrapper hands outward', 'merged'],
    ['a parameter that another source feeds', 'topic'],
  ])('picking a member of a fan-out wrapper where it is %s: the default name', async (_l, name) => {
    const { submit } = mountDialog(reconnect(definitionWith('tool.k'), 'e'))
    typeInto(targetPortInput(), name)
    await chooseTargetNode('merger')
    expect(endpoints()).toBe('feeder.answer → merger.answer')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('the parameter is wired elsewhere after the name was typed: the default name', () => {
    const { update, submit } = mountDialog(reconnect(definitionWith('merger.in'), 'e'))
    typeInto(targetPortInput(), 'mine')
    expect(endpoints()).toBe('feeder.answer → merger.mine')
    update(reconnect(definitionWith('merger.in', wire('late', 'lister.more', 'fan.mine')), 'e'))
    expect(endpoints()).toBe('feeder.answer → merger.answer')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('it still goes along when "reuse" was clicked before the other target was picked', async () => {
    const definition = definitionWith('reader.in', wire('other', 'lister.items', 'reader.x'))
    mountDialog(reconnect(definition, 'e'))
    typeInto(targetPortInput(), 'mine')
    fireEvent.click(reuseButton())
    await chooseTargetNode('second')
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('feeder.answer → second.mine')
  })

  test('a taken parameter typed on one member is not replaced from another member', async () => {
    const { submit } = mountDialog(reconnect(definitionWith('merger.in'), 'e'))
    typeInto(targetPortInput(), 'topic')
    await chooseTargetNode('inner')
    expect(endpoints()).toBe('feeder.answer → inner.answer')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  // Typed there, with the replaced edge named in the preview: that is a choice, and updates keep it.
  test('typed on the member itself, a taken parameter is replaced, also after an update', () => {
    const { update, submit } = mountDialog(reconnect(definitionWith('merger.in'), 'e'))
    typeInto(targetPortInput(), 'topic')
    expect(endpoints()).toBe('feeder.answer → merger.topic')
    expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'parameter, e' }))
    update(reconnect(definitionWith('merger.in', wire('new', 'lister.more', 'reader.in')), 'e'))
    expect(endpoints()).toBe('feeder.answer → merger.topic')
    expect(submit().removeEdgeIds).toEqual(['parameter', 'e'])
  })
})

// Applying a reconnect puts its edge back, so once another tab has deleted that edge the dialog must
// not be applied: it would undo the deletion, or wire the edge to a node nobody chose.
describe('RFC-740 connection dialog: the reconnected edge is gone', () => {
  // Neither end is the first of its list, where a dialog that forgot them would land.
  const definition = graph(
    [
      agentNode('writer'),
      agentNode('reader'),
      agentNode('second', 'reader'),
      agentNode('feeder'),
      callNode('flow'),
    ],
    [
      wire('e', 'writer.refs', 'second.in'),
      wire('x', 'feeder.answer', 'second.x'),
      wire('y', 'feeder.answer', 'second.y'),
    ],
  )
  const GONE = {
    'zh-CN': '这条边已经不在了，可能已在别处删除。请关闭后重新连接。',
    'en-US':
      'This edge no longer exists; it may have been deleted elsewhere. Close this dialog and connect again.',
  }
  const REPLACES_E = { 'zh-CN': '将替换边：e', 'en-US': 'This replaces edge(s): e' }
  const expectGone = (reason = GONE['zh-CN']) => {
    expectBlockedBy(reason)
    expect(replacement()).toBeUndefined()
  }
  const LOSSES: Array<[string, Partial<DialogProps>]> = [
    ['the edge', withoutReplacedEdge(definition, 'e')],
    ['its target node', withoutNode(definition, 'second', 'e')],
    ['its source node', withoutNode(definition, 'writer', 'e')],
  ]

  describe.each(['zh-CN', 'en-US'] as const)('%s', (language) => {
    test.each(LOSSES)(
      '%s was deleted: both ends stay, and it cannot be submitted',
      async (_label, loss) => {
        await i18n.changeLanguage(language)
        const { update } = mountDialog(reconnect(definition, 'e'))
        expect(submitButton().disabled).toBe(false)
        expect(replacement()).toBe(REPLACES_E[language])
        update(loss)
        expect(endpoints()).toBe('writer.refs → second.in')
        expectGone(GONE[language])
      },
    )
  })

  test.each(LOSSES)('%s was deleted and comes back: it works again', async (_label, loss) => {
    await i18n.changeLanguage('zh-CN')
    const { update, submit } = mountDialog(reconnect(definition, 'e'))
    update(loss)
    expectGone()

    update(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.refs → second.in')
    expect(compatibility().textContent).toBe('兼容')
    expect(compatibility().getAttribute('data-tone')).toBe('success')
    expect(replacement()).toBe(REPLACES_E['zh-CN'])
    const plan = submit()
    expect(plan.removeEdgeIds).toEqual(['e'])
    expect(plan.addEdges).toEqual([wire('e', 'writer.refs', 'second.in')])
  })

  test.each([
    ['source port', 'writer.notes', 'second.in'],
    ['target node', 'writer.refs', 'reader.in'],
    ['target input', 'writer.refs', 'second.renamed'],
  ])(
    'its %s was changed before it was deleted: the changed ends stay',
    async (_label, source, target) => {
      await i18n.changeLanguage('zh-CN')
      const moved = graph(definition.nodes, [wire('e', source, target)])
      const { update } = mountDialog(reconnect(definition, 'e'))
      update(reconnect(moved, 'e'))
      update(withoutReplacedEdge(moved, 'e'))
      expect(endpoints()).toBe(`${source} → ${target}`)
      expectGone()
    },
  )

  test.each(LOSSES)(
    '%s was deleted after the user had chosen: the choices stay shown',
    async (_label, loss) => {
      await i18n.changeLanguage('zh-CN')
      const { update } = mountDialog(reconnect(definition, 'e'))
      await chooseSourcePort('notes')
      fireEvent.click(reuseButton())
      await chooseTargetPort('y')
      expect(replacement()).toBe('将替换边：y, e')
      update(loss)
      expect(isPressed(reuseButton())).toBe(true)
      expect(endpoints()).toBe('writer.notes → second.y')
      expectGone()

      update(reconnect(definition, 'e'))
      expect(endpoints()).toBe('writer.notes → second.y')
      expect(submitButton().disabled).toBe(false)
    },
  )

  test('a called workflow was deleted: its declared input stays selected', async () => {
    await i18n.changeLanguage('zh-CN')
    const intoFlow = graph(definition.nodes, [wire('e', 'writer.doc', 'flow.requirement')])
    const { update } = mountDialog(reconnect(intoFlow, 'e'))
    update(withoutNode(intoFlow, 'flow', 'e'))
    expect(isPressed(reuseButton())).toBe(true)
    expect(endpoints()).toBe('writer.doc → flow.requirement')
    expectGone()
  })

  test('it was the only edge to use its source name: the name stays', async () => {
    await i18n.changeLanguage('zh-CN')
    const legacy = graph(definition.nodes, [wire('e', 'writer.legacy', 'reader.in')])
    const { update } = mountDialog(reconnect(legacy, 'e'))
    update(withoutReplacedEdge(legacy, 'e'))
    expect(endpoints()).toBe('writer.legacy → reader.in')
    expect(await optionsOf(sourcePortSelect())).toContain('legacy')
    expectGone()
  })

  test('that reason comes before a missing permission', async () => {
    await i18n.changeLanguage('zh-CN')
    const intoScript = graph(
      [agentNode('writer'), nodeOf('tool', 'script')],
      [wire('e', 'writer.doc', 'tool.doc')],
    )
    const { update } = mountDialog({
      ...reconnect(intoScript, 'e'),
      targetDisabledReason: withoutPermissions,
    })
    expectBlockedBy(permissionReason('script'))
    update(withoutReplacedEdge(intoScript, 'e'))
    expectGone()
  })

  test('that reason comes before the one why the inputs cannot be listed', async () => {
    await i18n.changeLanguage('zh-CN')
    const intoFlow = graph(definition.nodes, [wire('e', 'writer.doc', 'flow.topic')])
    const { update } = mountDialog({
      ...reconnect(intoFlow, 'e'),
      semanticContext: contextWith({}),
    })
    expectBlockedBy('被调工作流未选择、不可见或仍在加载，暂时列不出输入。')
    update(withoutReplacedEdge(intoFlow, 'e'))
    expectGone()
  })

  test('with another target picked, the name the edge brought there stays', async () => {
    await i18n.changeLanguage('zh-CN')
    const { update } = mountDialog(reconnect(definition, 'e'))
    await chooseTargetNode('reader')
    expect(endpoints()).toBe('writer.refs → reader.in')
    update(withoutNode(definition, 'second', 'e'))
    expect(endpoints()).toBe('writer.refs → reader.in')
    expectGone()
  })

  // On the canvas the dialog is there, closed, before it opens, with the same definition.
  test('opened by the canvas, both ends stay as well', async () => {
    await i18n.changeLanguage('zh-CN')
    const { update } = mountDialog({ ...CLOSED, definition })
    update(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.refs → second.in')
    update(withoutReplacedEdge(definition, 'e'))
    expect(endpoints()).toBe('writer.refs → second.in')
    expectGone()
  })

  test('closed and opened for a new connection, the dialog uses what is there now', () => {
    const loss = withoutNode(definition, 'second', 'e')
    const { update, submit } = mountDialog(reconnect(definition, 'e'))
    update(loss)
    update(CLOSED)
    update({ open: true, sourceNodeId: 'writer' })
    expect(endpoints()).toBe('writer.doc → reader.doc')
    expect(submit().removeEdgeIds).toEqual([])
  })
})

describe('RFC-740 connection dialog: updates while it is open keep the choices', () => {
  const nodes = [
    agentNode('lister'),
    agentNode('reader'),
    agentNode('feeder'),
    agentNode('other', 'reader'),
    callNode('flow'),
    nodeOf('fan', 'wrapper-fanout', { nodeIds: ['inner'] }),
    agentNode('inner', 'reader'),
  ]
  const edges = [
    wire('x', 'reader.out', 'other.x'),
    wire('y', 'feeder.answer', 'other.y'),
    wire('elsewhere', 'feeder.answer', 'reader.in'),
  ]
  const definition = graph(nodes, edges)

  // The third entry shows that the update reached the dialog: a dialog deaf to it keeps every choice.
  const UPDATES: Array<[string, Partial<DialogProps>, () => Promise<void>]> = [
    [
      'the canvas definition changed',
      {
        definition: graph(
          [...nodes, agentNode('added', 'reader')],
          [edges[0]!, edges[1]!, wire('elsewhere', 'feeder.answer', 'reader.renamed')],
        ),
      },
      async () => {
        expect(await optionsOf(targetNodeSelect())).toContain('reader (added)')
      },
    ],
    [
      'the agent inventory changed',
      {
        semanticContext: contextWith(undefined, [
          ...CAPABILITIES.filter((agent) => agent.name !== 'lister'),
          capability('lister', { items: 'list<string>', more: 'list<string>', third: 'string' }),
        ]),
      },
      async () => {
        expect(await optionsOf(sourcePortSelect())).toContain('third')
      },
    ],
    [
      'the workflow inventory changed',
      {
        semanticContext: contextWith({
          child: childWorkflow(['added', 'topic', 'requirement'], ['summary']),
          another: childWorkflow(['x']),
        }),
      },
      async () => {
        await chooseTargetNode('reader')
        await chooseTargetNode('flow')
        expect(await optionsOf(targetPortSelect())).toEqual(['added', 'topic', 'requirement'])
      },
    ],
  ]

  describe.each(UPDATES)('%s', (_label, patch, expectArrived) => {
    test('the dialog shows what is new', async () => {
      const { update } = mountDialog({ definition, sourceNodeId: 'lister' })
      update(patch)
      await expectArrived()
    })

    test('source port, fan-out kind and typed name stay', async () => {
      const { update } = mountDialog({ definition, sourceNodeId: 'lister' })
      await chooseTargetNode('inner')
      await chooseSourcePort('more')
      typeInto(fanoutKindInput(), 'list<markdown>')
      typeInto(targetPortInput(), 'typed')

      update(patch)
      expect(fanoutKindInput().value).toBe('list<markdown>')
      expect(isPressed(newInputButton())).toBe(true)
      expect(endpoints()).toBe('lister.more → inner.typed')
    })

    test('the closed port picked from the declaration stays', async () => {
      const { update } = mountDialog({ definition, sourceNodeId: 'lister' })
      await chooseTargetNode('flow')
      await chooseSourcePort('more')
      await chooseTargetPort('requirement')

      update(patch)
      expect(endpoints()).toBe('lister.more → flow.requirement')
      expect(submitButton().disabled).toBe(false)
    })

    test('"reuse" and the reused port stay', async () => {
      const { update } = mountDialog({ definition, sourceNodeId: 'lister' })
      await chooseTargetNode('other')
      await chooseSourcePort('more')
      fireEvent.click(reuseButton())
      await chooseTargetPort('y')

      update(patch)
      expect(isPressed(reuseButton())).toBe(true)
      expect(endpoints()).toBe('lister.more → other.y')
    })

    test('a source port picked while reconnecting stays', async () => {
      const reconnected = [...edges, wire('e', 'lister.items', 'other.z')]
      const { update } = mountDialog(reconnect(graph(nodes, reconnected), 'e'))
      await chooseSourcePort('more')

      update(
        patch.definition === undefined
          ? patch
          : {
              definition: {
                ...patch.definition,
                edges: [...patch.definition.edges, reconnected.at(-1)!],
              },
            },
      )
      expect(endpoints()).toBe('lister.more → other.z')
    })
  })

  test('a typed name the target meanwhile got is replaced by the default name', async () => {
    const { update } = mountDialog({ definition, sourceNodeId: 'lister' })
    await chooseTargetNode('other')
    typeInto(targetPortInput(), 'mine')
    expect(targetPortInput().value).toBe('mine')

    update({ definition: graph(nodes, [...edges, wire('new', 'feeder.answer', 'other.mine')]) })
    expect(targetPortInput().value).toBe('items')
  })
})

describe('RFC-740 connection dialog: default name of a new input', () => {
  const definition = graph([agentNode('writer'), agentNode('reader')])

  test('it is the source port name, and follows the source port', async () => {
    mountDialog({ definition })
    expect(targetPortInput().value).toBe('doc')
    await chooseSourcePort('notes')
    expect(targetPortInput().value).toBe('notes')
  })

  test('it gets a number when the target already has an input of that name', () => {
    mountDialog({
      definition: graph(definition.nodes, [wire('e', 'writer.notes', 'reader.doc')]),
    })
    expect(targetPortInput().value).toBe('doc_2')
  })

  // The planner keeps `questions` for the clarify channel, on whatever target.
  describe('a source port called "questions"', () => {
    const asking = {
      sourceNodeId: 'asker',
      semanticContext: contextWith(undefined, [
        ...CAPABILITIES,
        capability('asker', { questions: 'string' }),
      ]),
    }
    const nodes = [agentNode('asker'), agentNode('reader'), agentNode('second', 'reader')]

    test('the default is the next name, and can be submitted', () => {
      const { submit } = mountDialog({ definition: graph(nodes), ...asking })
      expect(targetPortInput().value).toBe('questions_2')
      expect(submit().addEdges[0]).toMatchObject({
        source: { nodeId: 'asker', portName: 'questions' },
        target: { nodeId: 'reader', portName: 'questions_2' },
      })
    })

    test('the next name is taken as well: the one after it', () => {
      mountDialog({
        definition: graph(nodes, [wire('x', 'second.out', 'reader.questions_2')]),
        ...asking,
      })
      expect(targetPortInput().value).toBe('questions_3')
    })

    test('an edge that has the name does not bring it to another target', async () => {
      mountDialog({
        ...asking,
        ...reconnect(graph(nodes, [wire('e', 'asker.questions', 'reader.questions')]), 'e'),
      })
      await chooseTargetNode('second')
      expect(targetPortInput().value).toBe('questions_2')
    })
  })

  // The planner keeps these names for the clarify channels, on whatever target.
  describe.each(['questions', '__clarify_response__', '__external_feedback__'])(
    'the reserved name "%s"',
    (reserved) => {
      const asking = (children?: Record<string, WorkflowDefinition>) => ({
        sourceNodeId: 'asker',
        semanticContext: contextWith(children, [
          ...CAPABILITIES,
          capability('asker', { [reserved]: 'list<string>' }),
        ]),
      })
      const nodes = [agentNode('asker'), agentNode('feeder'), agentNode('reader'), callNode('flow')]

      test('as source port, the default of a new input is the next name', () => {
        const { submit } = mountDialog({
          definition: graph(nodes),
          ...asking(),
          initialTargetNodeId: 'reader',
        })
        expect(targetPortInput().value).toBe(`${reserved}_2`)
        expect(submit().addEdges[0]?.target).toEqual({
          nodeId: 'reader',
          portName: `${reserved}_2`,
        })
      })

      test('declared next to another input, the default is the other one', async () => {
        const { submit } = mountDialog({
          definition: graph(nodes),
          ...asking({ child: childWorkflow([reserved, 'other']) }),
          initialTargetNodeId: 'flow',
        })
        expect(await optionsOf(targetPortSelect())).toEqual([reserved, 'other'])
        expect(endpoints()).toBe(`asker.${reserved} → flow.other`)
        expect(submit().addEdges[0]?.target).toEqual({ nodeId: 'flow', portName: 'other' })
      })

      test('declared next to a wired input, the default replaces there, and says so', () => {
        const { submit } = mountDialog({
          definition: graph(nodes, [wire('x', 'feeder.answer', 'flow.other')]),
          ...asking({ child: childWorkflow([reserved, 'other']) }),
          initialTargetNodeId: 'flow',
        })
        expect(endpoints()).toBe(`asker.${reserved} → flow.other`)
        expect(replacement()).toBe(text('editor.connectionDialog.replaces', { edges: 'x' }))
        expect(submit().removeEdgeIds).toEqual(['x'])
      })

      test('picked by hand, it is refused with the reason of the planner', async () => {
        mountDialog({
          definition: graph(nodes),
          ...asking({ child: childWorkflow([reserved, 'other']) }),
          initialTargetNodeId: 'flow',
        })
        await chooseTargetPort(reserved)
        expect(endpoints()).toBe(`asker.${reserved} → flow.${reserved}`)
        expectBlockedBy('Clarify system ports require a typed channel request.')
      })

      test('declared alone, it is shown and refused with the reason of the planner', () => {
        mountDialog({
          definition: graph(nodes),
          ...asking({ child: childWorkflow([reserved]) }),
          initialTargetNodeId: 'flow',
        })
        expect(endpoints()).toBe(`asker.${reserved} → flow.${reserved}`)
        expectBlockedBy('Clarify system ports require a typed channel request.')
      })

      // Into a fan-out wrapper the planner takes every name.
      test('declared by a call inside a fan-out wrapper, it is still the default', () => {
        const { submit } = mountDialog({
          definition: graph([...nodes, nodeOf('fan', 'wrapper-fanout', { nodeIds: ['flow'] })]),
          ...asking({ child: childWorkflow([reserved, 'other']) }),
          initialTargetNodeId: 'flow',
        })
        expect(endpoints()).toBe(`asker.${reserved} → flow.${reserved}`)
        expect(submit().removeEdgeIds).toEqual([])
      })
    },
  )

  test('a typed name does not follow the source port', async () => {
    mountDialog({ definition })
    typeInto(targetPortInput(), 'mine')
    await chooseSourcePort('notes')
    expect(targetPortInput().value).toBe('mine')
  })

  test('"new input" gives a typed name up for the default one', () => {
    mountDialog({ definition })
    typeInto(targetPortInput(), 'mine')
    fireEvent.click(newInputButton())
    expect(targetPortInput().value).toBe('doc')
  })

  test('"new input" gives the name of a reconnected edge up as well', () => {
    mountDialog(reconnect(graph(definition.nodes, [wire('e', 'writer.doc', 'reader.in')]), 'e'))
    expect(targetPortInput().value).toBe('in')
    fireEvent.click(newInputButton())
    expect(targetPortInput().value).toBe('doc')
  })

  test('after clearing the name, another source port brings its own name', async () => {
    mountDialog({ definition })
    typeInto(targetPortInput(), 'mine')
    typeInto(targetPortInput(), '')
    expect(targetPortInput().value).toBe('')
    await chooseSourcePort('notes')
    expect(targetPortInput().value).toBe('notes')
    expect(submitButton().disabled).toBe(false)
  })
})

describe('RFC-740 connection dialog: "reuse" and the fan-out kind', () => {
  test('clicking "reuse" again goes back to the first existing input', async () => {
    mountDialog({
      definition: graph(
        [agentNode('writer'), agentNode('reader'), agentNode('feeder')],
        [wire('x', 'feeder.answer', 'reader.x'), wire('y', 'feeder.answer', 'reader.y')],
      ),
    })
    fireEvent.click(reuseButton())
    await chooseTargetPort('y')
    expect(endpoints()).toBe('writer.doc → reader.y')
    fireEvent.click(reuseButton())
    expect(endpoints()).toBe('writer.doc → reader.x')
  })

  // Typed for `more`, it says nothing about what `items` carries.
  test('a typed kind belongs to the source port it was typed for', async () => {
    mountDialog({
      definition: graph([
        agentNode('lister'),
        nodeOf('fan', 'wrapper-fanout', { nodeIds: ['inner'] }),
        agentNode('inner', 'reader'),
      ]),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    await chooseSourcePort('more')
    typeInto(fanoutKindInput(), 'list<markdown>')
    await chooseSourcePort('items')
    expect(fanoutKindInput().value).toBe('list<string>')
  })

  test('the kind follows the agent inventory, and is "string" where none is declared', async () => {
    const { update } = mountDialog({
      definition: graph([
        agentNode('lister'),
        nodeOf('fan', 'wrapper-fanout', { nodeIds: ['inner'] }),
        agentNode('inner', 'reader'),
      ]),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    expect(fanoutKindInput().value).toBe('list<string>')

    update({
      semanticContext: contextWith(undefined, [capability('lister', { items: 'list<markdown>' })]),
    })
    expect(fanoutKindInput().value).toBe('list<markdown>')

    update({ semanticContext: contextWith(undefined, []) })
    expect(fanoutKindInput().value).toBe('string')
  })
})

describe('RFC-740 connection dialog: parameters of a fan-out wrapper', () => {
  const nodes = [
    agentNode('feeder'),
    agentNode('lister'),
    agentNode('lister2', 'lister'),
    nodeOf('fan', 'wrapper-fanout', { nodeIds: ['inner', 'merger'], shardSourcePort: 'items' }),
    agentNode('inner', 'reader'),
    agentNode('merger'),
    agentNode('outside', 'reader'),
  ]
  const fedBy = (source: string) =>
    graph(nodes, [
      wire('feed', source, 'fan.items'),
      wire('hand-off', 'fan.items', 'inner.topic', 'wrapper-input'),
    ])

  test('the default name does not take a parameter that another source feeds', async () => {
    const { submit } = mountDialog({
      definition: fedBy('feeder.answer'),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    expect(targetPortInput().value).toBe('items_2')

    const plan = submit()
    expect(plan.removeEdgeIds).not.toContain('feed')
    expect(plan.addEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: { nodeId: 'lister', portName: 'items' },
          target: { nodeId: 'fan', portName: 'items_2' },
        }),
      ]),
    )
  })

  test.each([
    ['the same port name of another node', 'lister2.items'],
    ['another port of the same node', 'lister.more'],
  ])('nor one that %s feeds', async (_label, source) => {
    const { submit } = mountDialog({ definition: fedBy(source), sourceNodeId: 'lister' })
    await chooseTargetNode('inner')
    expect(targetPortInput().value).toBe('items_2')
    expect(submit().removeEdgeIds).toEqual([])
  })

  // Connecting under that name would remove the promotion, and `outside` would read a parameter.
  test('nor the name of an output that the wrapper promotes', async () => {
    const { submit } = mountDialog({
      definition: graph(nodes, [
        wire('promotion', 'merger.merged', 'fan.items', 'wrapper-output'),
        wire('use', 'fan.items', 'outside.in'),
      ]),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    expect(targetPortInput().value).toBe('items_2')
    expect(submit().removeEdgeIds).toEqual([])
  })

  test('nor does a reconnected edge bring such a name from another target', async () => {
    const { submit } = mountDialog(
      reconnect(
        graph(nodes, [
          wire('e', 'lister.items', 'outside.topic'),
          wire('feed', 'feeder.answer', 'fan.topic'),
        ]),
        'e',
      ),
    )
    await chooseTargetNode('inner')
    expect(targetPortInput().value).toBe('items')
    expect(submit().removeEdgeIds).toEqual(['e'])
  })

  test('a parameter fed by the same source and port may be used again', async () => {
    const { submit } = mountDialog({
      definition: fedBy('lister.items'),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    expect(targetPortInput().value).toBe('items')
    expect(submit().addEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: { nodeId: 'lister', portName: 'items' },
          target: { nodeId: 'fan', portName: 'items' },
        }),
      ]),
    )
  })

  test('typing the taken name still submits, and the preview names the replaced edge', async () => {
    const { submit } = mountDialog({
      definition: fedBy('feeder.answer'),
      sourceNodeId: 'lister',
    })
    await chooseTargetNode('inner')
    typeInto(targetPortInput(), 'items')
    expect(screen.getByTestId('connection-replacement').textContent).toContain('feed')
    expect(submit().removeEdgeIds).toContain('feed')
  })
})

describe('RFC-740 connection dialog: reconnecting from an undeclared source name', () => {
  test('source agent: the name stays selected and is submitted unchanged', async () => {
    const definition = graph(
      [agentNode('writer'), agentNode('reader')],
      [wire('e', 'writer.legacy', 'reader.in')],
    )
    const { submit } = mountDialog(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.legacy → reader.in')
    // An agent also declares its clarify channel; a name only an edge uses comes after every declared one.
    expect(await optionsOf(sourcePortSelect())).toEqual([
      'doc',
      'notes',
      'refs',
      CLARIFY_SOURCE_PORT_NAME,
      'legacy',
    ])
    expect(submit().addEdges).toEqual([
      expect.objectContaining({ id: 'e', source: { nodeId: 'writer', portName: 'legacy' } }),
    ])
  })

  test('source call-workflow with another outgoing edge: the same', async () => {
    const definition = graph(
      [callNode('flow'), agentNode('reader'), agentNode('other', 'reader')],
      [wire('another', 'flow.summary', 'other.in'), wire('e', 'flow.legacy', 'reader.in')],
    )
    const { submit } = mountDialog(reconnect(definition, 'e'))
    expect(endpoints()).toBe('flow.legacy → reader.in')
    expect(await optionsOf(sourcePortSelect())).toEqual(['summary', 'report', 'legacy'])
    expect(submit().addEdges).toEqual([
      expect.objectContaining({ id: 'e', source: { nodeId: 'flow', portName: 'legacy' } }),
    ])
  })
})

describe('RFC-740 connection dialog: one reason for button, text and colour', () => {
  test.each(['script', 'code-host-call'] as const)(
    '%s without the authoring permission',
    async (kind) => {
      mountDialog({
        definition: graph([agentNode('writer'), nodeOf('tool', kind)]),
        targetDisabledReason: withoutPermissions,
      })
      await chooseTargetNode('tool')
      expectBlockedBy(permissionReason(kind))
    },
  )

  test('reconnecting away from a protected target is blocked, whatever the new target', async () => {
    const definition = graph(
      [agentNode('writer'), agentNode('reader'), nodeOf('tool', 'script')],
      [wire('e', 'writer.doc', 'tool.doc')],
    )
    mountDialog({ ...reconnect(definition, 'e'), targetDisabledReason: withoutPermissions })
    expectBlockedBy(permissionReason('script'))
    await chooseTargetNode('reader')
    expectBlockedBy(permissionReason('script'))
  })

  test('the permission comes before an unresolved child, which its field still explains', async () => {
    const definition = graph(
      [agentNode('writer'), nodeOf('tool', 'script'), callNode('flow')],
      [wire('e', 'writer.doc', 'tool.doc')],
    )
    mountDialog({
      ...reconnect(definition, 'e'),
      semanticContext: contextWith({}),
      targetDisabledReason: withoutPermissions,
    })
    await chooseTargetNode('flow')
    expectBlockedBy(permissionReason('script'))
    expect(targetPortField()?.textContent).toContain(dialogText('declaredPortsUnresolved'))
  })

  test('changing from a script to an agent removes the reason', async () => {
    const { submit } = mountDialog({
      definition: graph([agentNode('writer'), nodeOf('tool', 'script'), agentNode('reader')]),
      targetDisabledReason: withoutPermissions,
    })
    await chooseTargetNode('tool')
    expect(submitButton().disabled).toBe(true)

    await chooseTargetNode('reader')
    expect(screen.queryByText(permissionReason('script'))).toBeNull()
    expect(compatibility().textContent).toBe(dialogText('compatibility.compatible'))
    expect(compatibility().getAttribute('data-tone')).toBe('success')
    expect(submit().addEdges[0]?.target.nodeId).toBe('reader')
  })

  // Behind a disabled button React never calls the handler, so no click can tell whether the handler
  // keeps a condition of its own (design §1.6: it must not). Only the source shows it.
  test('the submit handler checks the same canSubmit that disables the button', () => {
    const source = readFileSync(
      join(__dirname, '..', 'src', 'components', 'workflow-editor', 'ConnectionDialog.tsx'),
      'utf8',
    )
    const start = source.indexOf('data-testid="connection-submit"')
    const end = source.indexOf('props.onApply(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const button = source.slice(start, end)
    expect(button).toContain('disabled={!canSubmit}')
    expect(button).toContain('if (!canSubmit) return')
    expect(button).not.toContain('compatibility')
  })

  test('the reason is what gets announced', async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <ManagedLiveRegionProvider>
          <ConnectionDialog
            open
            definition={graph([agentNode('writer'), nodeOf('tool', 'script')])}
            semanticContext={contextWith()}
            targetDisabledReason={withoutPermissions}
            sourceNodeId="writer"
            onApply={() => true}
            onClose={() => undefined}
          />
        </ManagedLiveRegionProvider>
      </I18nextProvider>,
    )
    await waitFor(() =>
      expect(screen.getByTestId('managed-live-region').textContent).toBe(
        permissionReason('script'),
      ),
    )
  })

  test('a reason that appears while the dialog is open is announced', async () => {
    const ui = (targetDisabledReason: DialogProps['targetDisabledReason']) => (
      <I18nextProvider i18n={i18n}>
        <ManagedLiveRegionProvider>
          <ConnectionDialog
            open
            definition={graph([agentNode('writer'), nodeOf('tool', 'script')])}
            semanticContext={contextWith()}
            targetDisabledReason={targetDisabledReason}
            sourceNodeId="writer"
            onApply={() => true}
            onClose={() => undefined}
          />
        </ManagedLiveRegionProvider>
      </I18nextProvider>
    )
    const announced = () => screen.getByTestId('managed-live-region').textContent
    const { rerender } = render(ui(() => null))
    await waitFor(() => expect(announced()).toBe(dialogText('compatibility.compatible')))
    rerender(ui(withoutPermissions))
    await waitFor(() => expect(announced()).toBe(permissionReason('script')))
  })
})

describe('RFC-740 connection dialog: changing the target node', () => {
  const nodes = [
    agentNode('writer'),
    nodeOf('gate', 'review'),
    callNode('flow'),
    agentNode('reader'),
    agentNode('other', 'reader'),
  ]

  test.each(['gate', 'flow'])(
    'from %s to an agent: a new input named after the source port',
    async (closedTarget) => {
      mountDialog({ definition: graph(nodes) })
      await chooseTargetNode(closedTarget)
      expect(isPressed(reuseButton())).toBe(true)

      await chooseTargetNode('reader')
      expect(isPressed(newInputButton())).toBe(true)
      expect(targetPortInput().value).toBe('doc')
    },
  )

  test.each([
    ['review', `gate.${REVIEW_INPUT_PORT_NAME}`],
    ['call-workflow', 'flow.requirement'],
  ])(
    'reconnecting an edge that pointed to %s, then choosing an agent: the same',
    async (_kind, oldTarget) => {
      mountDialog(reconnect(graph(nodes, [wire('e', 'writer.doc', oldTarget)]), 'e'))
      expect(endpoints()).toBe(`writer.doc → ${oldTarget}`)

      await chooseTargetNode('reader')
      expect(isPressed(newInputButton())).toBe(true)
      expect(targetPortInput().value).toBe('doc')
    },
  )

  test.each(['gate', 'flow'])(
    'clicking the pressed "reuse" on %s does not carry over to an agent',
    async (closedTarget) => {
      const { submit } = mountDialog({
        definition: graph(nodes, [wire('x', 'other.out', 'reader.x')]),
      })
      await chooseTargetNode(closedTarget)
      fireEvent.click(reuseButton())
      await chooseTargetNode('reader')
      expect(isPressed(newInputButton())).toBe(true)
      expect(endpoints()).toBe('writer.doc → reader.doc')
      expect(submit().removeEdgeIds).toEqual([])
    },
  )

  test('"reuse" on one agent does not carry over to another', async () => {
    mountDialog({
      definition: graph(nodes, [
        wire('x', 'other.out', 'reader.x'),
        wire('y', 'reader.out', 'other.y'),
      ]),
    })
    await chooseTargetNode('reader')
    fireEvent.click(reuseButton())
    expect(endpoints()).toBe('writer.doc → reader.x')

    await chooseTargetNode('other')
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.doc → other.doc')
  })

  test('a declared input picked on one call does not carry over to another call', async () => {
    mountDialog({ definition: graph([...nodes, callNode('flow2')]) })
    await chooseTargetNode('flow')
    await chooseTargetPort('requirement')
    await chooseTargetNode('flow2')
    expect(endpoints()).toBe('writer.doc → flow2.topic')
  })

  // The way back has to end where the dialog opened, or a look at another target moves the edge.
  describe('reconnecting: to another target and back', () => {
    const shared = wire('sibling', 'reader.out', 'other.in')
    // The name of the edge is taken on the target looked at in between.
    const onTheWay = wire('on-the-way', 'writer.notes', 'reader.in')

    test.each([
      ['an agent input', 'other.in', []],
      ['an agent input that another edge feeds too', 'other.in', [shared]],
      ['a declared input that is not the first', 'flow.requirement', []],
    ])('%s is the own one again', async (_label, ownEnd, edges) => {
      const { submit } = mountDialog(
        reconnect(graph(nodes, [wire('e', 'writer.doc', ownEnd), onTheWay, ...edges]), 'e'),
      )
      await chooseTargetNode('gate')
      await chooseTargetNode('reader')
      expect(endpoints()).toBe('writer.doc → reader.doc')
      await chooseTargetNode(ownEnd.split('.')[0]!)
      expect(endpoints()).toBe(`writer.doc → ${ownEnd}`)
      expect(submit().removeEdgeIds).toEqual(['e'])
    })

    test('"new input" clicked before leaving is forgotten on the way back', async () => {
      mountDialog(reconnect(graph(nodes, [wire('e', 'writer.doc', 'other.in')]), 'e'))
      fireEvent.click(newInputButton())
      expect(endpoints()).toBe('writer.doc → other.doc')
      await chooseTargetNode('reader')
      await chooseTargetNode('other')
      expect(endpoints()).toBe('writer.doc → other.in')
    })

    test('the name of an agent input comes along to where it is free', async () => {
      mountDialog(reconnect(graph(nodes, [wire('e', 'writer.doc', 'other.in')]), 'e'))
      await chooseTargetNode('reader')
      expect(endpoints()).toBe('writer.doc → reader.in')
    })

    test('it gives way to the default where it is taken', async () => {
      mountDialog(reconnect(graph(nodes, [wire('e', 'writer.doc', 'reader.in'), shared]), 'e'))
      await chooseTargetNode('other')
      expect(endpoints()).toBe('writer.doc → other.doc')
    })
  })

  test('between two agents the typed name stays', async () => {
    mountDialog({ definition: graph(nodes) })
    await chooseTargetNode('reader')
    typeInto(targetPortInput(), 'mine')
    await chooseTargetNode('other')
    expect(endpoints()).toBe('writer.doc → other.mine')
  })
})

// The dialog stays mounted on the canvas and only `open` toggles. Mounting it open, as the older
// cases above do, cannot show what one opening leaves behind for the next.
describe('RFC-740 connection dialog: closed first, then opened', () => {
  test('the default name is the source port name, not a leftover "input"', () => {
    const { update } = mountDialog({
      ...CLOSED,
      definition: graph([agentNode('writer'), agentNode('reader')]),
    })
    expect(screen.queryByRole('dialog')).toBeNull()

    update({ open: true, sourceNodeId: 'writer' })
    expect(isPressed(newInputButton())).toBe(true)
    expect(endpoints()).toBe('writer.doc → reader.doc')
  })

  test('a source port picked earlier does not replace the source of a reconnected edge', async () => {
    const definition = graph(
      [agentNode('writer'), agentNode('reader')],
      [wire('e', 'writer.refs', 'reader.in')],
    )
    const { update, submit } = mountDialog({ ...CLOSED, definition })
    update({ open: true, sourceNodeId: 'writer' })
    await chooseSourcePort('notes')
    expect(endpoints()).toMatch(/^writer\.notes /)

    update(CLOSED)
    update(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.refs → reader.in')
    expect(submit().addEdges).toEqual([
      expect.objectContaining({
        id: 'e',
        source: { nodeId: 'writer', portName: 'refs' },
        target: { nodeId: 'reader', portName: 'in' },
      }),
    ])
  })

  test.each([
    ['the same source node', 'lister'],
    ['another source node', 'lister2'],
  ])(
    'opening for %s starts over; only the target node and the fan-out role remain',
    async (_label, nextSource) => {
      const { update } = mountDialog({
        ...CLOSED,
        definition: graph(
          [
            agentNode('lister'),
            agentNode('lister2', 'lister'),
            agentNode('feeder'),
            nodeOf('fan', 'wrapper-fanout', { nodeIds: ['inner'], shardSourcePort: 'topic' }),
            agentNode('inner', 'reader'),
          ],
          [
            wire('feed', 'feeder.answer', 'fan.topic'),
            wire('hand-off', 'fan.topic', 'inner.topic', 'wrapper-input'),
          ],
        ),
      })
      update({ open: true, sourceNodeId: 'lister' })
      await chooseTargetNode('inner')
      await chooseSourcePort('more')
      typeInto(fanoutKindInput(), 'list<markdown>')
      typeInto(targetPortInput(), 'mine')
      fireEvent.click(screen.getByRole('button', { name: dialogText('fanoutBroadcast') }))
      fireEvent.click(reuseButton())
      expect(endpoints()).toBe('lister.more → inner.topic')

      update(CLOSED)
      update({ open: true, sourceNodeId: nextSource })
      expect(isPressed(newInputButton())).toBe(true)
      expect(isPressed(reuseButton())).toBe(false)
      expect(endpoints()).toBe(`${nextSource}.items → inner.items`)
      expect(fanoutKindInput().value).toBe('list<string>')
      expect(isPressed(screen.getByRole('button', { name: dialogText('fanoutBroadcast') }))).toBe(
        true,
      )

      // The kind typed last time belonged to `more`: it must not wait there either.
      await chooseSourcePort('more')
      expect(fanoutKindInput().value).toBe('list<string>')
      expect(targetPortInput().value).toBe('more')
    },
  )

  test('a reconnect starts over on the ends of its edge', async () => {
    const definition = graph(
      [agentNode('writer'), agentNode('reader'), agentNode('second', 'reader')],
      [wire('e', 'writer.doc', 'second.in')],
    )
    const { update } = mountDialog({ ...CLOSED, definition })
    update(reconnect(definition, 'e'))
    await chooseTargetNode('reader')
    typeInto(targetPortInput(), 'mine')
    expect(endpoints()).toBe('writer.doc → reader.mine')

    update(CLOSED)
    update(reconnect(definition, 'e'))
    expect(endpoints()).toBe('writer.doc → second.in')
  })

  test('a new connection after a reconnect keeps its target node, not its input name', () => {
    const definition = graph(
      [agentNode('writer'), agentNode('reader'), agentNode('second', 'reader')],
      [wire('e', 'writer.notes', 'second.in')],
    )
    const { update } = mountDialog({ ...CLOSED, definition })
    update(reconnect(definition, 'e'))
    update(CLOSED)
    update({ open: true, sourceNodeId: 'writer' })
    expect(endpoints()).toBe('writer.doc → second.doc')
  })

  test('a target that was deleted while picked does not return for the next connection', async () => {
    const definition = graph([
      agentNode('writer'),
      agentNode('reader'),
      agentNode('second', 'reader'),
      agentNode('feeder'),
    ])
    const { update } = mountDialog({ ...CLOSED, definition })
    update({ open: true, sourceNodeId: 'writer' })
    await chooseTargetNode('second')
    update({
      definition: { ...definition, nodes: definition.nodes.filter(({ id }) => id !== 'second') },
    })
    expect(endpoints()).toBe('writer.doc → reader.doc')

    update(CLOSED)
    update({ definition })
    update({ open: true, sourceNodeId: 'feeder' })
    expect(endpoints()).toBe('feeder.answer → reader.answer')
  })

  test('a declared input picked earlier gives way to the default', async () => {
    const { update } = mountDialog({
      ...CLOSED,
      definition: graph([agentNode('writer'), callNode('flow')]),
    })
    update({ open: true, sourceNodeId: 'writer' })
    await chooseTargetNode('flow')
    await chooseTargetPort('requirement')
    expect(endpoints()).toBe('writer.doc → flow.requirement')

    update(CLOSED)
    update({ open: true, sourceNodeId: 'writer' })
    expect(endpoints()).toBe('writer.doc → flow.topic')
  })
})
