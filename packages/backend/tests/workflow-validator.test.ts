// Coverage for the 5-item static check in services/workflow.validator.ts (P-2-01).
//
// All cases are pure: no daemon, no DB. We hand validateWorkflowDef the
// definition + an Agent[] / Skill[] context built in-test, so we can exercise
// each rule with a minimal valid case + a minimal invalid case.

import type { Agent, Skill, WorkflowDefinition } from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { validateWorkflowDef } from '../src/modules/resource-catalog/domain/workflowValidator'

// RFC-223 (PR-1): agent refs are stored BY ID. This helper takes skill /
// dependsOn NAMES and maps them to the `skill-<name>` / `agent-<name>` id
// convention the sibling `skill()` fixture + closure use (node→agent stays by
// name via agentName).
function agent(
  name: string,
  outputs: string[] = [],
  skills: string[] = [],
  dependsOn: string[] = [],
): Agent {
  return {
    id: `agent-${name}`,
    name,
    description: '',
    outputs,
    syncOutputsOnIterate: true,
    permission: {},
    skills: skills.map((s) => ({ kind: 'managed' as const, skillId: `skill-${s}` })),
    dependsOn: dependsOn.map((d) => `agent-${d}`),
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
    schemaVersion: 1,
    createdAt: 0,
    updatedAt: 0,
  }
}

function skill(name: string): Skill {
  return {
    id: `skill-${name}`,
    name,
    description: '',
    sourceKind: 'managed',
    managedPath: '/tmp/' + name,
    schemaVersion: 1,
    contentVersion: 1,
    metaRevision: 1,
    createdAt: 0,
    updatedAt: 0,
  }
}

const EMPTY_CTX = { agents: [], skills: [] }

function makeDef(parts: Partial<WorkflowDefinition>): WorkflowDefinition {
  const definition: WorkflowDefinition = {
    $schema_version: 1,
    inputs: [],
    nodes: [],
    edges: [],
    ...parts,
  }
  return {
    ...definition,
    nodes: definition.nodes.map((node) =>
      node.kind === 'agent-single' &&
      typeof (node as Record<string, unknown>).agentId !== 'string' &&
      typeof (node as Record<string, unknown>).agentName === 'string'
        ? ({
            ...(node as Record<string, unknown>),
            agentId: `agent-${String((node as Record<string, unknown>).agentName)}`,
          } as typeof node)
        : node,
    ),
  }
}

// ---------------------------------------------------------------------------
// Rule 1 — edge port existence
// ---------------------------------------------------------------------------

describe('rule 1: edge port existence', () => {
  test('valid: edge between input.outPort and output.inPort', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'requirement', label: 'requirement' }],
      nodes: [
        { id: 'i1', kind: 'input', inputKey: 'requirement' },
        {
          id: 'o1',
          kind: 'output',
          ports: [{ name: 'final', bind: { nodeId: 'i1', portName: 'requirement' } }],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'i1', portName: 'requirement' },
          target: { nodeId: 'o1', portName: 'final' },
        },
      ],
    })
    const res = validateWorkflowDef(def, EMPTY_CTX)
    expect(res.ok).toBe(true)
  })

  test('invalid: edge source node missing', () => {
    const def = makeDef({
      nodes: [{ id: 'o1', kind: 'output', ports: [] }],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'ghost', portName: 'x' },
          target: { nodeId: 'o1', portName: 'final' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).toContain('edge-source-node-missing')
  })

  test('invalid: edge source port not in node outputs', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'requirement', label: 'requirement' }],
      nodes: [
        { id: 'i1', kind: 'input', inputKey: 'requirement' },
        {
          id: 'o1',
          kind: 'output',
          ports: [{ name: 'final', bind: { nodeId: 'i1', portName: 'requirement' } }],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'i1', portName: 'wrong_port' },
          target: { nodeId: 'o1', portName: 'final' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).toContain('edge-source-port-missing')
  })
})

// ---------------------------------------------------------------------------
// Rule 2 — topology (cycles only inside loop wrappers)
// ---------------------------------------------------------------------------

describe('rule 2: topology', () => {
  test('valid: linear input → agent → output', () => {
    const a = agent('coder', ['result'])
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'req', label: 'req' }],
      nodes: [
        { id: 'i1', kind: 'input', inputKey: 'req' },
        {
          id: 'a1',
          kind: 'agent-single',
          agentName: 'coder',
          promptTemplate: 'do {{req}}',
        },
        {
          id: 'o1',
          kind: 'output',
          ports: [{ name: 'r', bind: { nodeId: 'a1', portName: 'result' } }],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'i1', portName: 'req' },
          target: { nodeId: 'a1', portName: 'req' },
        },
        {
          id: 'e2',
          source: { nodeId: 'a1', portName: 'result' },
          target: { nodeId: 'o1', portName: 'r' },
        },
      ],
    })
    const res = validateWorkflowDef(def, { agents: [a], skills: [] })
    expect(res.ok).toBe(true)
  })

  test('invalid: cycle outside any loop wrapper', () => {
    const a1 = agent('a1', ['out'])
    const a2 = agent('a2', ['out'])
    const def = makeDef({
      nodes: [
        { id: 'n1', kind: 'agent-single', agentName: 'a1' },
        { id: 'n2', kind: 'agent-single', agentName: 'a2' },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'n1', portName: 'out' },
          target: { nodeId: 'n2', portName: 'x' },
        },
        {
          id: 'e2',
          source: { nodeId: 'n2', portName: 'out' },
          target: { nodeId: 'n1', portName: 'x' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [a1, a2], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('topology-cycle')
  })

  test('valid: cycle is permitted entirely inside a loop wrapper', () => {
    const a1 = agent('a1', ['out'])
    const a2 = agent('a2', ['out'])
    const def = makeDef({
      nodes: [
        { id: 'n1', kind: 'agent-single', agentName: 'a1' },
        { id: 'n2', kind: 'agent-single', agentName: 'a2' },
        {
          id: 'wl',
          kind: 'wrapper-loop',
          nodeIds: ['n1', 'n2'],
          maxIterations: 3,
          exitCondition: { kind: 'port-empty' },
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'n1', portName: 'out' },
          target: { nodeId: 'n2', portName: 'x' },
        },
        {
          id: 'e2',
          source: { nodeId: 'n2', portName: 'out' },
          target: { nodeId: 'n1', portName: 'x' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [a1, a2], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).not.toContain('topology-cycle')
  })
})

// ---------------------------------------------------------------------------
// Rule 3 — wrapper required fields
// ---------------------------------------------------------------------------

describe('rule 3: wrapper required fields', () => {
  test('valid: wrapper-loop with all required fields', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'r', label: 'r' }],
      nodes: [
        { id: 'n1', kind: 'input', inputKey: 'r' },
        {
          id: 'wl',
          kind: 'wrapper-loop',
          nodeIds: ['n1'],
          maxIterations: 5,
          continueOnMaxIterations: true,
          exitCondition: { kind: 'port-count-lt', nodeId: 'n1', portName: 'r', n: 1 },
        },
      ],
    })
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).not.toContain('wrapper-loop-max-iterations')
    expect(codes).not.toContain('wrapper-loop-exit-condition')
    expect(codes).not.toContain('wrapper-empty')
  })

  test.each([false, true])(
    'valid: wrapper-loop accepts continueOnMaxIterations=%s',
    (continueOnMaxIterations) => {
      const def = makeDef({
        inputs: [{ kind: 'text', key: 'r', label: 'r' }],
        nodes: [
          { id: 'n1', kind: 'input', inputKey: 'r' },
          {
            id: 'wl',
            kind: 'wrapper-loop',
            nodeIds: ['n1'],
            maxIterations: 2,
            continueOnMaxIterations,
            exitCondition: { kind: 'port-empty', nodeId: 'n1', portName: 'r' },
          },
        ],
      })
      expect(validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)).not.toContain(
        'wrapper-loop-continue-on-max-iterations',
      )
    },
  )

  test.each([[null], ['true'], [1], [[]], [{}]] as const)(
    'invalid: continueOnMaxIterations=%p fails closed at its inspector field',
    (continueOnMaxIterations) => {
      const def = makeDef({
        inputs: [{ kind: 'text', key: 'r', label: 'r' }],
        nodes: [
          { id: 'n1', kind: 'input', inputKey: 'r' },
          {
            id: 'wl',
            kind: 'wrapper-loop',
            nodeIds: ['n1'],
            maxIterations: 2,
            continueOnMaxIterations,
            exitCondition: { kind: 'port-empty', nodeId: 'n1', portName: 'r' },
          },
        ],
      } as Partial<WorkflowDefinition>)
      const issue = validateWorkflowDef(def, EMPTY_CTX).issues.find(
        (candidate) => candidate.code === 'wrapper-loop-continue-on-max-iterations',
      )
      expect(issue).toMatchObject({
        pointer: 'wl',
        target: {
          kind: 'node-field',
          nodeId: 'wl',
          field: 'loop-continue-on-max-iterations',
        },
      })
    },
  )

  test('invalid: port-count-lt requires a positive integer n', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'r', label: 'r' }],
      nodes: [
        { id: 'n1', kind: 'input', inputKey: 'r' },
        {
          id: 'wl',
          kind: 'wrapper-loop',
          nodeIds: ['n1'],
          maxIterations: 5,
          exitCondition: { kind: 'port-count-lt', nodeId: 'n1', portName: 'r' },
        },
      ],
    })
    expect(validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)).toContain(
      'wrapper-loop-exit-condition',
    )
  })

  test('invalid: wrapper-loop missing maxIterations + exitCondition + inner', () => {
    const def = makeDef({
      nodes: [{ id: 'wl', kind: 'wrapper-loop', nodeIds: [] }],
    })
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).toContain('wrapper-empty')
    expect(codes).toContain('wrapper-loop-max-iterations')
    expect(codes).toContain('wrapper-loop-exit-condition')
  })

  test('invalid: wrapper-git with empty nodeIds', () => {
    const def = makeDef({ nodes: [{ id: 'wg', kind: 'wrapper-git', nodeIds: [] }] })
    expect(validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)).toContain('wrapper-empty')
  })
})

// ---------------------------------------------------------------------------
// Rule 4 — reference resolution (agent / skill / sourcePort / bindings / keys)
// ---------------------------------------------------------------------------

describe('rule 4: reference resolution', () => {
  test('上线前加固：duplicate node ids are rejected before scheduler Map folding', () => {
    const def = makeDef({
      nodes: [
        { id: 'dup', kind: 'input', inputKey: 'requirement' },
        { id: 'dup', kind: 'agent-single', agentName: 'coder' },
      ],
    })
    const result = validateWorkflowDef(def, {
      agents: [agent('coder', ['result'])],
      skills: [],
    })
    expect(result.ok).toBe(false)
    expect(result.issues.filter((issue) => issue.code === 'node-id-duplicate')).toHaveLength(1)
    expect(result.issues.find((issue) => issue.code === 'node-id-duplicate')?.target).toEqual({
      kind: 'workflow',
    })
  })

  test('valid: known agent, known skill, valid binding', () => {
    const a = agent('coder', ['result'], ['py-utils'])
    const def = makeDef({
      nodes: [
        { id: 'a1', kind: 'agent-single', agentName: 'coder' },
        {
          id: 'o1',
          kind: 'output',
          ports: [{ name: 'r', bind: { nodeId: 'a1', portName: 'result' } }],
        },
      ],
    })
    const res = validateWorkflowDef(def, { agents: [a], skills: [skill('py-utils')] })
    expect(res.ok).toBe(true)
  })

  test('invalid: agent not found + skill not found + bad output edge + duplicate input key', () => {
    const a = agent('coder', ['result'], ['missing-skill'])
    const def = makeDef({
      inputs: [
        { kind: 'text', key: 'req', label: 'r' },
        { kind: 'text', key: 'req', label: 'dup' },
      ],
      nodes: [
        { id: 'a1', kind: 'agent-single', agentName: 'ghost' },
        { id: 'a2', kind: 'agent-single', agentName: 'coder' },
        {
          id: 'o1',
          kind: 'output',
          ports: [{ name: 'r', bind: { nodeId: 'a2', portName: 'nope' } }],
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [a], skills: [] }).issues.map((i) => i.code)
    expect(codes).toContain('agent-not-found')
    expect(codes).toContain('skill-not-found')
    // RFC-354: the v5 `ports[].bind` upgrades into an inbound edge, so the
    // broken source port is an ordinary edge issue.
    expect(codes).toContain('edge-source-port-missing')
    expect(codes).toContain('input-key-duplicate')
  })

  // RFC-060 PR-E: agent-multi removed; agent-multi-source-port-missing and
  // the matching shardingStrategy rules went away. wrapper-fanout's
  // shardSource validation (covered in workflow-validator-aggregator-placement
  // / wrapper-fanout-* tests) is the replacement.
})

// ---------------------------------------------------------------------------
// Rule 5 — prompt template variable resolution
// ---------------------------------------------------------------------------

describe('rule 5: prompt template', () => {
  test('valid: template references inbound port + builtin only', () => {
    const a = agent('coder', ['result'])
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'requirement', label: 'requirement' }],
      nodes: [
        { id: 'i1', kind: 'input', inputKey: 'requirement' },
        {
          id: 'a1',
          kind: 'agent-single',
          agentName: 'coder',
          promptTemplate: 'work on {{requirement}} in {{__repo_path__}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'i1', portName: 'requirement' },
          target: { nodeId: 'a1', portName: 'requirement' },
        },
      ],
    })
    const res = validateWorkflowDef(def, { agents: [a], skills: [] })
    expect(res.ok).toBe(true)
  })

  test('invalid: template references undefined var', () => {
    const a = agent('coder', ['result'])
    const def = makeDef({
      nodes: [
        {
          id: 'a1',
          kind: 'agent-single',
          agentName: 'coder',
          promptTemplate: 'do {{requirement}}',
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [a], skills: [] }).issues.map((i) => i.code)
    expect(codes).toContain('prompt-template-unresolved')
  })

  function promptIssues(promptTemplate: string) {
    const def = makeDef({
      nodes: [{ id: 'a1', kind: 'agent-single', agentName: 'coder', promptTemplate }],
    })
    return validateWorkflowDef(def, {
      agents: [agent('coder', ['result'])],
      skills: [],
    }).issues.filter((issue) => issue.code.startsWith('prompt-template-'))
  }

  test('extracts unique {{name}} tokens with optional whitespace', () => {
    expect(promptIssues('a {{x}} b {{ y }} c {{x}}').map((issue) => issue.message)).toEqual(
      ['x', 'y'].map(
        (name) => `node 'a1' prompt references {{${name}}} but has no matching inbound port`,
      ),
    )
  })

  test('ignores malformed braces', () => {
    expect(promptIssues('{}{x}}{{{}')).toEqual([])
  })

  // RFC-060 PR-E: agent-multi removed; the sourcePort-as-template-var case
  // is no longer applicable. wrapper-fanout puts the shard value into the
  // inner node's inbound port via a boundary-input edge, so the standard
  // inbound-port lookup already covers it.
})

// ---------------------------------------------------------------------------
// RFC-004 — input-node ↔ workflow.inputs[] bijection
//
// Locks in the new contract: an input node's inputKey MUST appear in
// definition.inputs[]; an orphan inputs[] entry surfaces as a warning that
// does NOT block task launch. If these go red, check
// workflow.validator.ts around the input-key-not-declared / input-orphan-
// declared block plus the WorkflowValidationIssue.severity field in
// packages/shared/src/schemas/workflow.ts.
// ---------------------------------------------------------------------------

describe('RFC-004: input-node ↔ workflow.inputs[] bijection', () => {
  test('error: input node inputKey not declared in inputs[]', () => {
    const def = makeDef({
      inputs: [],
      nodes: [{ id: 'i1', kind: 'input', inputKey: 'requirement' }],
    })
    const res = validateWorkflowDef(def, EMPTY_CTX)
    expect(res.ok).toBe(false)
    const issue = res.issues.find((i) => i.code === 'input-key-not-declared')
    expect(issue).toBeDefined()
    expect(issue?.pointer).toBe('i1')
    expect(issue?.severity ?? 'error').toBe('error')
  })

  test('ok: input node inputKey declared in inputs[]', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'requirement', label: 'requirement' }],
      nodes: [{ id: 'i1', kind: 'input', inputKey: 'requirement' }],
    })
    const res = validateWorkflowDef(def, EMPTY_CTX)
    expect(res.issues.find((i) => i.code === 'input-key-not-declared')).toBeUndefined()
    expect(res.ok).toBe(true)
  })

  test('warning (non-blocking): inputs[] declares a key no input node references', () => {
    const def = makeDef({
      inputs: [{ kind: 'text', key: 'orphan', label: 'orphan' }],
      nodes: [],
    })
    const res = validateWorkflowDef(def, EMPTY_CTX)
    const issue = res.issues.find((i) => i.code === 'input-orphan-declared')
    expect(issue).toBeDefined()
    expect(issue?.severity).toBe('warning')
    // Warning must not flip result.ok to false.
    expect(res.ok).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Rule 4b — review node (RFC-005)
// ---------------------------------------------------------------------------

describe('rule 4b: review node (RFC-005)', () => {
  function agentWithKinds(
    name: string,
    outputs: string[],
    outputKinds: Record<string, 'string' | 'markdown' | 'markdown_file'>,
  ): Agent {
    return { ...agent(name, outputs), outputKinds }
  }

  test('valid: review inputSource → agent.markdown port, rerunnable subset of upstream', () => {
    const designer = agentWithKinds('designer', ['design', 'plan'], {
      design: 'markdown',
      plan: 'markdown_file',
    })
    const def = makeDef({
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnReject: ['designer', 'in_1'],
          rerunnableOnIterate: ['designer'],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'designer', portName: 'topic' },
        },
      ],
    })
    const res = validateWorkflowDef(def, { agents: [designer], skills: [] })
    expect(res.ok).toBe(true)
  })

  test('invalid: inputSource missing entirely → review-input-source-missing', () => {
    const def = makeDef({
      $schema_version: 2,
      nodes: [{ id: 'rev_1', kind: 'review', rerunnableOnReject: [], rerunnableOnIterate: [] }],
    })
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).toContain('review-input-source-missing')
  })

  test('invalid: inputSource points at unknown node → edge-source-node-missing (v5 upgrade)', () => {
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'ghost', portName: 'design' },
          rerunnableOnReject: [],
          rerunnableOnIterate: [],
        },
      ],
    })
    // RFC-354: the v5 inputSource upgrades into the review's inbound edge.
    const codes = validateWorkflowDef(def, EMPTY_CTX).issues.map((i) => i.code)
    expect(codes).toContain('edge-source-node-missing')
  })

  test('invalid: inputSource port not declared on source node → edge-source-port-missing', () => {
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'absent_port' },
          rerunnableOnReject: ['designer'],
          rerunnableOnIterate: ['designer'],
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('edge-source-port-missing')
  })

  test('invalid: agent port not declared as markdown[_file] → review-input-source-not-markdown', () => {
    const designer = agentWithKinds('designer', ['notes'], { notes: 'string' })
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'notes' },
          rerunnableOnReject: ['designer'],
          rerunnableOnIterate: ['designer'],
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('review-input-source-not-markdown')
  })

  test('invalid: source is a wrapper-git (non-agent) → review-input-source-not-markdown', () => {
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'g1', kind: 'wrapper-git', nodeIds: ['inner_a'] },
        { id: 'inner_a', kind: 'agent-single', agentName: 'x', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'g1', portName: 'git_diff' },
          rerunnableOnReject: ['g1'],
          rerunnableOnIterate: ['g1'],
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [agent('x', [])], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('review-input-source-not-markdown')
  })

  test('invalid: rerunnableOnReject id not in reachable upstream → review-rerunnable-out-of-scope', () => {
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const sibling = agent('sibling', ['unrelated'])
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        { id: 'sibling', kind: 'agent-single', agentName: 'sibling', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          // 'sibling' is NOT upstream of designer → out of scope.
          rerunnableOnReject: ['designer', 'sibling'],
          rerunnableOnIterate: ['designer'],
        },
      ],
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'designer', portName: 'topic' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer, sibling], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('review-rerunnable-out-of-scope')
  })

  test('invalid: rerunnableOnIterate same out-of-scope check', () => {
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnReject: ['designer'],
          rerunnableOnIterate: ['designer', 'ghost_node'],
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer], skills: [] }).issues.map(
      (i) => i.code,
    )
    expect(codes).toContain('review-rerunnable-out-of-scope')
  })

  test('rerunnableOnReject empty does NOT emit `review-rerunnable-empty-on-reject` — runtime always re-runs direct upstream', () => {
    // 2026-05-22 UI bug fix: this warning used to fire when
    // rerunnableOnReject was empty, with the misleading message
    // "reject will have nothing to re-run". But the runtime
    // (modules/collaboration/application/review/reviewDecision.ts#planRerun — "direct upstream always rerunnable,
    // regardless of config") always adds dv.sourceNodeId into the rerun
    // set, so empty is fully functional. The warning had no semantic
    // value (false claim + spurious noise) and was removed; this test
    // pins the code to never fire so a regression that reinstates it
    // shows up immediately.
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnReject: [],
          rerunnableOnIterate: ['designer'],
        },
      ],
    })
    const res = validateWorkflowDef(def, { agents: [designer], skills: [] })
    const empty = res.issues.find((i) => i.code === 'review-rerunnable-empty-on-reject')
    expect(empty).toBeUndefined()
    expect(res.ok).toBe(true)
  })

  test('rerunnable subset can include transitive upstream (input → designer → review)', () => {
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const def = makeDef({
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          // 'in_1' is transitively upstream of designer — should be allowed.
          rerunnableOnReject: ['designer', 'in_1'],
          rerunnableOnIterate: ['designer'],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'designer', portName: 'topic' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer], skills: [] })
      .issues.filter((i) => (i.severity ?? 'error') === 'error')
      .map((i) => i.code)
    expect(codes).not.toContain('review-rerunnable-out-of-scope')
  })

  test('review node publishes approved_doc + approval_meta as output ports (edges can reference them)', () => {
    const designer = agentWithKinds('designer', ['design'], { design: 'markdown' })
    const def = makeDef({
      $schema_version: 2,
      nodes: [
        { id: 'designer', kind: 'agent-single', agentName: 'designer', promptTemplate: '' },
        {
          id: 'rev_1',
          kind: 'review',
          inputSource: { nodeId: 'designer', portName: 'design' },
          rerunnableOnReject: ['designer'],
          rerunnableOnIterate: ['designer'],
        },
        {
          id: 'out_1',
          kind: 'output',
          ports: [
            { name: 'final', bind: { nodeId: 'rev_1', portName: 'approved_doc' } },
            { name: 'audit', bind: { nodeId: 'rev_1', portName: 'approval_meta' } },
          ],
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'rev_1', portName: 'approved_doc' },
          target: { nodeId: 'out_1', portName: 'final' },
        },
      ],
    })
    const codes = validateWorkflowDef(def, { agents: [designer], skills: [] })
      .issues.filter((i) => (i.severity ?? 'error') === 'error')
      .map((i) => i.code)
    expect(codes).not.toContain('edge-source-port-missing')
    expect(codes).not.toContain('binding-port-missing')
  })
})
