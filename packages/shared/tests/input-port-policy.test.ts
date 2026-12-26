// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, §1.2)
// — who decides the names of a node's input ports is answered in ONE table.
//
// It used to be three hand-written lists in the editor that disagreed, so the
// connection dialog, the insert step and the edge inspector refused script,
// code-host-call, call-workgroup and call-workflow while dragging accepted
// them. The expectations are written out by hand: changing a kind's policy must
// be a decision, not a side effect.

import { describe, expect, test } from 'bun:test'
import {
  NODE_KIND,
  declaredPorts,
  inputPortPolicyOf,
  type InputPortPolicy,
  type NodeKind,
  type WorkflowDefinition,
  type WorkflowNode,
} from '../src'

const EXPECTED: Record<NodeKind, InputPortPolicy> = {
  'agent-single': 'edge-named',
  input: 'none',
  output: 'edge-named',
  'wrapper-git': 'edge-named',
  'wrapper-loop': 'edge-named',
  'wrapper-fanout': 'edge-named',
  review: 'fixed',
  clarify: 'fixed',
  'clarify-cross-agent': 'fixed',
  'call-workflow': 'declared',
  'call-workgroup': 'edge-named',
  script: 'edge-named',
  'code-host-call': 'edge-named',
  'code-round': 'none',
}

/** A child whose inputs[] the call-workflow node mirrors. */
const CHILD: WorkflowDefinition = {
  $schema_version: 6,
  inputs: [{ kind: 'text', key: 'requirement', label: 'Requirement' }],
  nodes: [],
  edges: [],
}

function dataInputNames(kind: NodeKind): string[] {
  const subject = {
    id: 'subject',
    kind,
    agentId: 'worker',
    inputKey: 'topic',
    workflowId: 'child',
    nodeIds: ['member'],
    shardSourcePort: 'items',
  } as unknown as WorkflowNode
  // Wired on purpose: an edge names a port, but it must not turn into a declaration.
  const definition: WorkflowDefinition = {
    $schema_version: 6,
    inputs: [{ kind: 'text', key: 'topic', label: 'Topic' }],
    nodes: [
      subject,
      { id: 'member', kind: 'agent-single', agentId: 'worker' } as unknown as WorkflowNode,
      { id: 'source', kind: 'agent-single', agentId: 'worker' } as unknown as WorkflowNode,
    ],
    edges: [
      {
        id: 'inbound',
        source: { nodeId: 'source', portName: 'doc' },
        target: { nodeId: 'subject', portName: 'anything' },
      },
    ],
  }
  return declaredPorts(
    subject,
    definition,
    { worker: { outputs: ['doc'] } },
    { workflowByRef: () => CHILD },
  ).dataInputs.map((port) => port.name)
}

describe('RFC-740 — input port policy table', () => {
  test.each([...NODE_KIND])('%s has the hand-written policy', (kind) => {
    expect(inputPortPolicyOf(kind)).toBe(EXPECTED[kind])
  })

  test.each(['no-such-kind', '', 'constructor', '__proto__', 'toString'])(
    "unknown kind '%s' takes no input",
    (kind) => {
      expect(inputPortPolicyOf(kind)).toBe('none')
    },
  )

  test.each(NODE_KIND.filter((kind) => EXPECTED[kind] !== 'declared'))(
    '%s declares no data input, so the port table does not contradict the policy',
    (kind) => {
      expect(dataInputNames(kind)).toEqual([])
    },
  )

  test('call-workflow, the only declared kind, does declare its inputs once resolved', () => {
    expect(NODE_KIND.filter((kind) => inputPortPolicyOf(kind) === 'declared')).toEqual([
      'call-workflow',
    ])
    expect(dataInputNames('call-workflow')).toEqual(['requirement'])
  })
})
