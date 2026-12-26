// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, §1.9)
// — dragging, planning (connection dialog, insert step) and renaming agree on
// what a node takes as input, for every node kind.
//
// Regression: three private kind lists disagreed. Script, code-host-call and
// call-workgroup could be wired by dragging only, and a call-workflow edge that
// landed on the wrong name could not be corrected at all.

import {
  NODE_KIND,
  type NodeKind,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
} from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import {
  findNewInputTarget,
  namedInputDropPolicy,
  type NamedInputDropPolicy,
} from '../src/components/canvas/dropTarget'
import {
  inputPortChoices,
  planWorkflowConnection,
  preferredClosedPort,
  type ConnectionPlan,
  type WorkflowSemanticContext,
} from '../src/lib/workflow-connection-plan'
import {
  edgeTargetPortRenameBlock,
  isEdgeTargetPortRenameable,
  type EdgeTargetPortRenameBlock,
} from '../src/lib/workflow-transition'

function node(value: Record<string, unknown>): WorkflowNode {
  return value as unknown as WorkflowNode
}

function agent(id: string, agentId = id): WorkflowNode {
  return node({ id, kind: 'agent-single', agentId, agentName: agentId })
}

function definition(nodes: WorkflowNode[], edges: WorkflowEdge[] = []): WorkflowDefinition {
  return { $schema_version: 6, inputs: [], nodes, edges }
}

const CHILD: WorkflowDefinition = {
  $schema_version: 6,
  inputs: [
    { kind: 'text', key: 'requirement', label: 'Requirement' },
    { kind: 'files', key: 'attachments', label: 'Attachments' },
  ],
  nodes: [],
  edges: [],
}
const CHILD_WITHOUT_INPUTS: WorkflowDefinition = { ...CHILD, inputs: [] }

const context: WorkflowSemanticContext = {
  agentsByName: {
    source: {
      outputs: ['doc', 'paths'],
      outputKinds: { doc: 'markdown', paths: 'list<path<*>>' },
    },
    aggregator: {
      role: 'aggregator',
      outputs: ['raw'],
      outputKinds: { raw: 'markdown' },
      outputWrapperPortNames: { raw: 'promoted' },
    },
  },
  inventoryRevision: 'inventory-1',
  workflowByRef: (ref) => {
    if (ref.id === 'wf-child') return CHILD
    if (ref.id === 'wf-no-inputs') return CHILD_WITHOUT_INPUTS
    if (ref.id === 'wf-hidden') return 'forbidden'
    return null
  },
}

/** One node of the kind with id 'target'; call-workflow points at the resolvable child. */
function targetOf(kind: string, extra: Record<string, unknown> = {}): WorkflowNode {
  const base: Record<string, unknown> = { id: 'target', kind }
  if (kind === 'agent-single') Object.assign(base, { agentId: 'target', agentName: 'target' })
  if (kind === 'call-workflow') base.workflowId = 'wf-child'
  if (kind === 'input') base.inputKey = 'topic'
  if (kind.startsWith('wrapper-')) base.nodeIds = []
  return node({ ...base, ...extra })
}

function planTo(
  target: WorkflowNode,
  mode: 'new' | 'reuse',
  portName: string,
  options: { sourcePort?: string; edges?: WorkflowEdge[] } = {},
): ConnectionPlan {
  return planWorkflowConnection(
    definition([agent('source'), agent('prior'), target], options.edges ?? []),
    {
      kind: 'generic',
      edgeId: 'planned',
      source: { nodeId: 'source', portName: options.sourcePort ?? 'doc' },
      targetNodeId: 'target',
      target: { mode, portName },
    },
    context,
  )
}

/** The plan's compatibility, or the code it was refused with. */
function verdict(plan: ConnectionPlan): string {
  return plan.ok ? plan.compatibility : plan.reason.code
}

interface Surface {
  drop: NamedInputDropPolicy | null
  /** Planning onto the ordinary name 'requirement'. */
  new: string
  reuse: string
  rename: EdgeTargetPortRenameBlock | null
}

const REFUSED = 'connection-target-unsupported'

// Written by hand from design §1.9; `requirement` is a name the child workflow declares.
const SURFACES: Record<NodeKind, Surface> = {
  'agent-single': {
    drop: 'new-or-reuse',
    new: 'compatible',
    reuse: 'compatible',
    rename: null,
  },
  output: { drop: 'new-only', new: 'compatible', reuse: 'compatible', rename: null },
  'wrapper-git': { drop: null, new: 'compatible', reuse: 'compatible', rename: null },
  'wrapper-loop': { drop: null, new: 'compatible', reuse: 'compatible', rename: null },
  // A new fan-out parameter still needs an explicit shard / broadcast role.
  'wrapper-fanout': {
    drop: null,
    new: 'fanout-explicit-port-required',
    reuse: 'compatible',
    rename: null,
  },
  script: { drop: 'new-or-reuse', new: 'compatible', reuse: 'compatible', rename: null },
  'code-host-call': { drop: 'new-or-reuse', new: 'compatible', reuse: 'compatible', rename: null },
  'call-workgroup': { drop: 'new-or-reuse', new: 'compatible', reuse: 'compatible', rename: null },
  'call-workflow': { drop: null, new: 'compatible', reuse: 'compatible', rename: null },
  review: {
    drop: null,
    new: 'review-fixed-input-required',
    reuse: 'review-fixed-input-required',
    rename: 'fixed',
  },
  clarify: { drop: null, new: REFUSED, reuse: REFUSED, rename: 'fixed' },
  'clarify-cross-agent': { drop: null, new: REFUSED, reuse: REFUSED, rename: 'fixed' },
  input: { drop: null, new: REFUSED, reuse: REFUSED, rename: 'fixed' },
  'code-round': { drop: null, new: REFUSED, reuse: REFUSED, rename: 'fixed' },
}
const UNKNOWN_KIND: Surface = { drop: null, new: REFUSED, reuse: REFUSED, rename: 'fixed' }

const KINDS: Array<[string, Surface]> = [
  ...NODE_KIND.map((kind): [string, Surface] => [kind, SURFACES[kind]]),
  ['no-such-kind', UNKNOWN_KIND],
  ['constructor', UNKNOWN_KIND],
]

const EDGE_NAMED_CALLS = ['script', 'code-host-call', 'call-workgroup'] as const

describe('RFC-740 — every node kind: drag, plan and rename', () => {
  test.each(KINDS)('%s: a card-body drop', (kind, expected) => {
    expect(namedInputDropPolicy(kind)).toBe(expected.drop)
    const landed = findNewInputTarget(
      definition([agent('source'), targetOf(kind)]),
      [{ id: 'target', x: 0, y: 0, w: 100, h: 100 }],
      { x: 50, y: 50 },
      'source',
      'doc',
    )
    expect(landed).toEqual(expected.drop === null ? null : { nodeId: 'target', portName: 'doc' })
  })

  test.each(KINDS)('%s: planning a new or a reused input', (kind, expected) => {
    expect(verdict(planTo(targetOf(kind), 'new', 'requirement'))).toBe(expected.new)
    expect(verdict(planTo(targetOf(kind), 'reuse', 'requirement'))).toBe(expected.reuse)
  })

  test.each(KINDS)('%s: renaming the port an edge lands on', (kind, expected) => {
    const edge: WorkflowEdge = {
      id: 'existing',
      source: { nodeId: 'source', portName: 'doc' },
      target: { nodeId: 'target', portName: 'requirement' },
    }
    const def = definition([agent('source'), targetOf(kind)], [edge])
    expect(edgeTargetPortRenameBlock(def, edge, context)).toBe(expected.rename)
    expect(isEdgeTargetPortRenameable(def, edge, context)).toBe(expected.rename === null)
  })
})

describe('RFC-740 — input port choices', () => {
  test.each([
    ['review', ['__review_input__']],
    ['clarify', []],
    ['clarify-cross-agent', []],
  ] as const)('%s offers an ordinary connection only its fixed ports', (kind, ports) => {
    const target = targetOf(kind)
    expect(inputPortChoices(target, definition([target]), context)).toEqual(ports)
  })

  test('review takes a markdown source; a clarify system port needs a channel request', () => {
    expect(verdict(planTo(targetOf('review'), 'reuse', '__review_input__'))).toBe('compatible')
    for (const kind of ['clarify', 'clarify-cross-agent']) {
      expect(verdict(planTo(targetOf(kind), 'reuse', 'questions'))).toBe(
        'connection-channel-request-required',
      )
    }
  })

  test.each(EDGE_NAMED_CALLS)('%s takes any name', (kind) => {
    const target = targetOf(kind)
    expect(inputPortChoices(target, definition([target]), context)).toBe('open')
  })

  test.each(['input', 'code-round', 'no-such-kind'])('%s has nothing to offer', (kind) => {
    const target = targetOf(kind)
    expect(inputPortChoices(target, definition([target]), context)).toEqual([])
  })
})

describe('RFC-740 — script, code-host-call and call-workgroup name their inputs by edge', () => {
  for (const kind of EDGE_NAMED_CALLS) {
    test.each(['requirement', 'doc_2', '任意 name', 'X-1.y'])(
      `${kind}: a new input '%s' and reusing it are both compatible`,
      (portName) => {
        const fresh = planTo(targetOf(kind), 'new', portName)
        expect(fresh).toMatchObject({
          ok: true,
          compatibility: 'compatible',
          removeEdgeIds: [],
          addEdges: [
            {
              source: { nodeId: 'source', portName: 'doc' },
              target: { nodeId: 'target', portName },
            },
          ],
        })

        const occupied: WorkflowEdge = {
          id: 'occupied',
          source: { nodeId: 'prior', portName: 'result' },
          target: { nodeId: 'target', portName },
        }
        const reused = planTo(targetOf(kind), 'reuse', portName, { edges: [occupied] })
        expect(reused).toMatchObject({
          ok: true,
          compatibility: 'compatible',
          removeEdgeIds: ['occupied'],
        })
      },
    )

    test(`${kind} outside a fan-out takes the wrapper's output on any name`, () => {
      const def = definition([
        agent('aggregator'),
        node({
          id: 'fanout',
          kind: 'wrapper-fanout',
          nodeIds: ['aggregator'],
          shardSourcePort: 'items',
        }),
        targetOf(kind),
      ])
      const plan = planWorkflowConnection(
        def,
        {
          kind: 'fanout-boundary-output',
          wrapperNodeId: 'fanout',
          innerEndpoint: { nodeId: 'aggregator', portName: 'raw' },
          outerEndpoint: { nodeId: 'target', portName: 'any_name' },
          port: { portName: 'promoted' },
        },
        context,
      )
      expect(plan).toMatchObject({ ok: true, compatibility: 'compatible', warnings: [] })
    })
  }
})

describe('RFC-740 — call-workflow takes exactly the inputs its child declares', () => {
  const choicesOf = (workflowId: string | undefined) => {
    const target = targetOf('call-workflow', { workflowId })
    return inputPortChoices(target, definition([target]), context)
  }
  const verdictOf = (workflowId: string | undefined, portName: string): string =>
    verdict(planTo(targetOf('call-workflow', { workflowId }), 'reuse', portName))

  test('a declared name is compatible, an undeclared one is not', () => {
    expect(choicesOf('wf-child')).toEqual(['requirement', 'attachments'])
    expect(verdictOf('wf-child', 'requirement')).toBe('compatible')
    expect(verdictOf('wf-child', 'doc')).toBe('incompatible')
  })

  test.each([
    ['not selected', undefined],
    ['not found or still loading', 'wf-missing'],
    ['not visible', 'wf-hidden'],
  ])('a child that is %s leaves the compatibility unknown', (_label, workflowId) => {
    expect(choicesOf(workflowId)).toBe('unresolved')
    expect(verdictOf(workflowId, 'requirement')).toBe('unknown')
  })

  test('a child without inputs is a closed empty set, not an unresolved one', () => {
    expect(choicesOf('wf-no-inputs')).toEqual([])
    expect(verdictOf('wf-no-inputs', 'requirement')).toBe('incompatible')
  })

  // The child input's `files` is a launch-form kind, not a port kind: comparing the two would
  // reject a legal edge. The backend validator compares names only.
  test("a list<path<*>> source fits an input of kind 'files'", () => {
    const plan = planTo(targetOf('call-workflow'), 'reuse', 'attachments', { sourcePort: 'paths' })
    expect(verdict(plan)).toBe('compatible')
  })
})

describe('RFC-740 — preferredClosedPort', () => {
  test.each([
    ['a free port of the same name wins', ['a', 'b'], ['a'], 'b', 'b'],
    ['a wired same-named port yields to the first free one', ['a', 'b', 'c'], ['a'], 'a', 'b'],
    ['all wired: the same-named one', ['a', 'b'], ['a', 'b'], 'b', 'b'],
    ['no such name: the first free one', ['a', 'b'], [], 'doc', 'a'],
    ['all wired and no such name: the first', ['a', 'b'], ['a', 'b'], 'doc', 'a'],
    ['nothing declared: nothing', [], [], 'doc', undefined],
  ] as Array<[string, string[], string[], string, string | undefined]>)(
    '%s',
    (_label, names, wired, desired, expected) => {
      expect(preferredClosedPort(names, wired, desired)).toBe(expected)
    },
  )

  test('a free port of the same name wins over an earlier free one', () => {
    expect(preferredClosedPort(['a', 'b'], [], 'b')).toBe('b')
  })
})
