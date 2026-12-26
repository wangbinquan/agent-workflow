// RFC-199 G2 — review's single fixed input is one shared policy at both the
// editor planner and the authoritative save/import validator boundary.

import {
  NODE_KIND,
  REVIEW_INPUT_PORT_NAME,
  inputPortPolicyOf,
  type Agent,
  type NodeKindWithInputPolicy,
  type WorkflowDefinition,
  type WorkflowEdge,
} from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { validateWorkflowDef } from '../src/modules/resource-catalog/domain/workflowValidator'

function agent(name: string): Agent {
  return {
    id: `agent-${name}`,
    name,
    description: '',
    outputs: ['doc'],
    outputKinds: { doc: 'markdown' },
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
    schemaVersion: 1,
    createdAt: 0,
    updatedAt: 0,
  }
}

const agents = [agent('source'), agent('other')]

function edge(
  id: string,
  sourceNodeId: string,
  targetPortName: string = REVIEW_INPUT_PORT_NAME,
): WorkflowEdge {
  return {
    id,
    source: { nodeId: sourceNodeId, portName: 'doc' },
    target: { nodeId: 'review', portName: targetPortName },
  }
}

function definition(edges: WorkflowEdge[]): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [],
    nodes: [
      {
        id: 'source',
        kind: 'agent-single',
        agentId: 'agent-source',
        agentName: 'source',
      },
      {
        id: 'other',
        kind: 'agent-single',
        agentId: 'agent-other',
        agentName: 'other',
      },
      {
        id: 'review',
        kind: 'review',
        inputSource: { nodeId: 'source', portName: 'doc' },
        rerunnableOnReject: ['source'],
        rerunnableOnIterate: ['source'],
      },
    ],
    edges,
  }
}

function codes(def: WorkflowDefinition): string[] {
  return validateWorkflowDef(def, { agents, skills: [] }).issues.map((issue) => issue.code)
}

describe('RFC-199 review fixed-input validator policy', () => {
  test('accepts the canonical fixed port and matching inputSource mirror', () => {
    const result = codes(definition([edge('canonical', 'source')]))
    expect(result).not.toContain('edge-target-port-missing')
    expect(result).not.toContain('review-input-edge-conflict')
    expect(result).not.toContain('review-input-edge-mismatch')
  })

  test('rejects an arbitrary target port', () => {
    expect(codes(definition([edge('wrong-port', 'source', 'document')]))).toContain(
      'edge-target-port-missing',
    )
  })

  test('rejects multiple inbound edges instead of silently choosing one', () => {
    expect(codes(definition([edge('first', 'source'), edge('second', 'other')]))).toContain(
      'review-input-edge-conflict',
    )
  })

  test('a v5 inputSource that disagrees with the wired edge upgrades into a second edge → conflict', () => {
    // RFC-354: the review input IS its edge; the mirror field is gone, so a
    // disagreeing v5 `inputSource` becomes one more inbound edge and trips the
    // single-input rule instead of a mirror-mismatch code.
    expect(codes(definition([edge('mismatch', 'other')]))).toContain('review-input-edge-conflict')
  })
})

// RFC-740 F2 (design/RFC-740-closed-set-exhaustiveness-and-editor-fixes, §8.1): the editor offers
// any port name on the 'edge-named' kinds, so the validator has to accept any. A kind added to that
// policy without a node here does not compile.
describe('RFC-740 the validator agrees with the shared input port policy', () => {
  const EDGE_NAMED: Record<NodeKindWithInputPolicy<'edge-named'>, Record<string, unknown>> = {
    'agent-single': { agentId: 'agent-other', agentName: 'other' },
    output: {},
    'wrapper-git': { nodeIds: ['member'] },
    'wrapper-loop': {
      nodeIds: ['member'],
      maxIterations: 2,
      exitCondition: { kind: 'port-empty', portName: 'final' },
    },
    'wrapper-fanout': { nodeIds: ['member'], shardSourcePort: 'any_name' },
    'call-workgroup': { workgroupName: 'crew', goalTemplate: 'Handle {{any_name}}' },
    script: { language: 'python', script: 'print(1)' },
    'code-host-call': {
      provider: 'gitlab',
      action: 'custom',
      params: {},
      request: { method: 'GET', path: '/x' },
    },
  }
  type Kind = keyof typeof EDGE_NAMED

  /** Wires source.doc → target.<portName> and returns what rule edge-target-port-missing says. */
  function missingTargetPorts(
    kind: string,
    fields: Record<string, unknown>,
    portName: string,
  ): Array<{ pointer?: string; severity?: string }> {
    const child: WorkflowDefinition = {
      $schema_version: 6,
      inputs: [{ kind: 'text', key: 'requirement', label: 'Requirement' }],
      nodes: [],
      edges: [],
    }
    const def: WorkflowDefinition = {
      $schema_version: 6,
      inputs: [],
      nodes: [
        { id: 'source', kind: 'agent-single', agentId: 'agent-source', agentName: 'source' },
        { id: 'member', kind: 'agent-single', agentId: 'agent-other', agentName: 'other' },
        { id: 'target', kind, ...fields } as unknown as WorkflowDefinition['nodes'][number],
      ],
      edges: [
        {
          id: 'inbound',
          source: { nodeId: 'source', portName: 'doc' },
          target: { nodeId: 'target', portName },
        },
      ],
    }
    return validateWorkflowDef(def, {
      agents,
      skills: [],
      callWorkflows: new Map([['child', { id: 'wf-child', name: 'child', definition: child }]]),
    })
      .issues.filter((issue) => issue.code === 'edge-target-port-missing')
      .map(({ pointer, severity }) => ({ pointer, severity }))
  }

  test('the kinds checked below are exactly the edge-named ones', () => {
    expect(NODE_KIND.filter((kind) => inputPortPolicyOf(kind) === 'edge-named').sort()).toEqual(
      (Object.keys(EDGE_NAMED) as Kind[]).sort(),
    )
  })

  test.each(Object.keys(EDGE_NAMED) as Kind[])('%s accepts an arbitrary port name', (kind) => {
    expect(missingTargetPorts(kind, EDGE_NAMED[kind], 'any_name')).toEqual([])
  })

  test('call-workflow accepts a declared name only, so the rule above is really consulted', () => {
    const call = { workflowName: 'child' }
    expect(missingTargetPorts('call-workflow', call, 'requirement')).toEqual([])
    expect(missingTargetPorts('call-workflow', call, 'any_name')).toEqual([
      { pointer: 'inbound', severity: undefined },
    ])
  })
})
