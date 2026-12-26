import { describe, expect, test } from 'vitest'
import type { Agent, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import {
  createWorkflowSemanticContext,
  isWorkflowEdgeInsertable,
  planWorkflowEdgeInsertion,
} from '../src/lib/workflow-connection-plan'
import { applyWorkflowTransition } from '../src/lib/workflow-transition'

function agentNode(id: string, agentName = id, x = 0): WorkflowNode {
  return {
    id,
    kind: 'agent-single',
    agentId: `agent-${agentName}`,
    agentName,
    position: { x, y: 0 },
  } as WorkflowNode
}

const agents = [
  { id: 'agent-a', name: 'a', outputs: ['doc'], outputKinds: { doc: 'markdown' } },
  { id: 'agent-n', name: 'n', outputs: ['out'], outputKinds: { out: 'string' } },
] as unknown as Agent[]

function ordinaryDefinition(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      agentNode('a', 'a', 0),
      agentNode('n-placeholder', 'n', 200),
      { id: 'b', kind: 'output', position: { x: 500, y: 0 } } as WorkflowNode,
    ],
    edges: [
      {
        id: 'old-edge',
        source: { nodeId: 'a', portName: 'doc' },
        target: { nodeId: 'b', portName: 'existing' },
      },
    ],
  }
}

describe('workflow edge insertion planner', () => {
  test('atomically preserves the old target port name on the rewired edge', () => {
    const definition = ordinaryDefinition()
    definition.nodes = definition.nodes.filter((node) => node.id !== 'n-placeholder')
    const context = createWorkflowSemanticContext(agents, () => null)
    const inserted = agentNode('n', 'n', 240)
    const plan = planWorkflowEdgeInsertion(definition, 'old-edge', inserted, context)
    expect(plan).toMatchObject({ ok: true, removeEdgeIds: ['old-edge'] })
    if (!plan.ok) throw new Error(plan.reason.message)
    expect(plan.addNodes).toEqual([inserted])

    const result = applyWorkflowTransition(definition, { kind: 'connection', plan }, context)
    expect(result.warnings).toEqual([])
    expect(result.next.edges).toHaveLength(2)
    expect(result.next.edges).toContainEqual(
      expect.objectContaining({
        source: { nodeId: 'a', portName: 'doc' },
        target: { nodeId: 'n', portName: 'doc' },
      }),
    )
    expect(result.next.edges).toContainEqual(
      expect.objectContaining({
        source: { nodeId: 'n', portName: 'out' },
        target: { nodeId: 'b', portName: 'existing' },
      }),
    )
    expect(result.next.edges.some((edge) => edge.id === 'old-edge')).toBe(false)
    // RFC-354: the output node carries no port declaration — the edge IS the port.
    expect(result.next.nodes.find((node) => node.id === 'b')).toEqual({
      id: 'b',
      kind: 'output',
      position: { x: 500, y: 0 },
    })
  })

  test('fails closed for boundary and wrapper-inner edges', () => {
    const context = createWorkflowSemanticContext(agents, () => null)
    const boundary = ordinaryDefinition()
    boundary.nodes = boundary.nodes.filter((node) => node.id !== 'n-placeholder')
    boundary.edges[0] = { ...boundary.edges[0]!, boundary: 'wrapper-output' }
    expect(planWorkflowEdgeInsertion(boundary, 'old-edge', agentNode('n', 'n'), context).ok).toBe(
      false,
    )

    const inner = ordinaryDefinition()
    inner.nodes = [
      ...inner.nodes.filter((node) => node.id !== 'n-placeholder'),
      {
        id: 'wrap',
        kind: 'wrapper-git',
        nodeIds: ['a'],
        position: { x: -20, y: -20 },
      } as WorkflowNode,
    ]
    expect(planWorkflowEdgeInsertion(inner, 'old-edge', agentNode('n', 'n'), context).ok).toBe(
      false,
    )
  })
})

// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, §8.1): the insert step
// used to refuse these kinds on either side, because their inputs read as "unknown".
describe('RFC-740 — inserting next to script, code-host-call, call-workgroup and call-workflow', () => {
  const child: WorkflowDefinition = {
    $schema_version: 6,
    inputs: [{ kind: 'text', key: 'requirement', label: 'Requirement' }],
    nodes: [],
    edges: [],
  }
  const context = createWorkflowSemanticContext(agents, (ref) =>
    ref.id === 'wf-child' ? child : ref.id === 'wf-hidden' ? 'forbidden' : null,
  )

  function step(id: string, kind: string, extra: Record<string, unknown> = {}): WorkflowNode {
    return { id, kind, position: { x: 240, y: 0 }, ...extra } as unknown as WorkflowNode
  }

  /** a.doc → target.<portName>, both at the top level. */
  function edgeInto(target: WorkflowNode, portName: string): WorkflowDefinition {
    return {
      $schema_version: 6,
      inputs: [],
      nodes: [agentNode('a', 'a', 0), target],
      edges: [
        {
          id: 'old-edge',
          source: { nodeId: 'a', portName: 'doc' },
          target: { nodeId: target.id, portName },
        },
      ],
    }
  }

  function endpoints(definition: WorkflowDefinition): string[] {
    return definition.edges
      .map(
        (edge) =>
          `${edge.source.nodeId}.${edge.source.portName} -> ${edge.target.nodeId}.${edge.target.portName}`,
      )
      .sort()
  }

  function insert(definition: WorkflowDefinition, inserted: WorkflowNode): WorkflowDefinition {
    const plan = planWorkflowEdgeInsertion(definition, 'old-edge', inserted, context)
    if (!plan.ok) throw new Error(plan.reason.message)
    const result = applyWorkflowTransition(definition, { kind: 'connection', plan }, context)
    expect(result.warnings).toEqual([])
    return result.next
  }

  test.each([
    ['script', 'stdout'],
    ['code-host-call', 'response'],
    ['call-workgroup', 'result'],
  ])('%s can be inserted and the old target port name is kept', (kind, outputPort) => {
    const next = insert(edgeInto(step('b', 'output'), 'existing'), step('n', kind))
    expect(endpoints(next)).toEqual(['a.doc -> n.doc', `n.${outputPort} -> b.existing`])
    expect(next.nodes.map((candidate) => candidate.id)).toEqual(['a', 'b', 'n'])
  })

  test.each([
    ['script', {}],
    ['code-host-call', {}],
    ['call-workgroup', {}],
    ['call-workflow', { workflowId: 'wf-child' }],
  ])('an agent can be inserted before %s', (kind, extra) => {
    const next = insert(edgeInto(step('b', kind, extra), 'requirement'), agentNode('n', 'n', 240))
    expect(endpoints(next)).toEqual(['a.doc -> n.doc', 'n.out -> b.requirement'])
  })

  test.each([
    ['its child is not resolved', { workflowId: 'wf-missing' }, 'requirement'],
    ['its child is not visible', { workflowId: 'wf-hidden' }, 'requirement'],
    ['the old port name is not declared', { workflowId: 'wf-child' }, 'doc'],
  ])('nothing can be inserted before a call-workflow when %s', (_label, extra, portName) => {
    const definition = edgeInto(step('b', 'call-workflow', extra), portName)
    expect(
      planWorkflowEdgeInsertion(definition, 'old-edge', agentNode('n', 'n'), context),
    ).toMatchObject({ ok: false, reason: { code: 'edge-insert-candidate-incompatible' } })
  })

  test('a call-workflow without a selected child still cannot be inserted', () => {
    const definition = edgeInto(step('b', 'output'), 'existing')
    expect(
      planWorkflowEdgeInsertion(definition, 'old-edge', step('n', 'call-workflow'), context),
    ).toMatchObject({ ok: false, reason: { code: 'edge-insert-candidate-incompatible' } })
  })
})

describe('which edges take a step, and where an inserted review leaves', () => {
  const lister = [
    { id: 'agent-l', name: 'l', outputs: ['docs'], outputKinds: { docs: 'list<path<md>>' } },
  ] as unknown as Agent[]
  const context = createWorkflowSemanticContext(lister, () => null)
  const call = (id: string): WorkflowNode =>
    ({ id, kind: 'call-workgroup', position: { x: 0, y: 0 } }) as unknown as WorkflowNode

  function between(
    source: WorkflowNode,
    sourcePort: string,
    target: WorkflowNode,
    targetPort: string,
  ): WorkflowDefinition {
    return {
      $schema_version: 6,
      inputs: [],
      nodes: [source, target],
      edges: [
        {
          id: 'old-edge',
          source: { nodeId: source.id, portName: sourcePort },
          target: { nodeId: target.id, portName: targetPort },
        },
      ],
    }
  }

  // The other end is a workgroup call, which has no system ports: each port has to be looked up on
  // its own node.
  test.each([
    ['a data edge does', between(agentNode('a', 'l'), 'docs', call('b'), 'x'), true],
    [
      'an edge leaving a system port does not',
      between(agentNode('a', 'l'), '__clarify__', call('b'), 'x'),
      false,
    ],
    [
      'an edge entering a system port does not',
      between(call('a'), 'result', agentNode('b', 'l'), '__clarify_response__'),
      false,
    ],
  ])('%s', (_label, definition, expected) => {
    expect(isWorkflowEdgeInsertable(definition, 'old-edge', context)).toBe(expected)
  })

  // The review's output port depends on what it reviews, so its new input edge has to count.
  test('a review inserted into an edge with a list of documents leaves by "accepted"', () => {
    const review = { id: 'r', kind: 'review', position: { x: 0, y: 0 } } as unknown as WorkflowNode
    const definition = between(agentNode('a', 'l'), 'docs', agentNode('b', 'l', 400), 'x')
    const plan = planWorkflowEdgeInsertion(definition, 'old-edge', review, context)
    if (!plan.ok) throw new Error(plan.reason.message)
    expect(plan.addEdges.map(({ source, target }) => [source, target])).toEqual([
      [
        { nodeId: 'a', portName: 'docs' },
        { nodeId: 'r', portName: '__review_input__' },
      ],
      [
        { nodeId: 'r', portName: 'accepted' },
        { nodeId: 'b', portName: 'x' },
      ],
    ])
  })
})
