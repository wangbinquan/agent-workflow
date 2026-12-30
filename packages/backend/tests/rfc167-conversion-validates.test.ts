// RFC-167 T1 — the DEFINITIVE check behind the "no synthetic IO nodes" v1
// decision: a `dwGeneratedToWorkflowDef` result (a pure agent-single chain with
// edges, no input/output IO nodes) must pass the generic `validateWorkflowDef`.
// If a future change makes the generic validator require an IO node, this test
// goes red and forces the conversion to re-introduce them.
//
// RFC-223 (PR-3b): the generated DAG references pool members by opaque tokens;
// `dwGeneratedToWorkflowDef` resolves them to the frozen canonical agentId
// (single conversion point), so the validated def is id-canonical here.

import { describe, expect, test } from 'bun:test'
import type { Agent, DwTokenMap } from '@agent-workflow/shared'
import { dwGeneratedToWorkflowDef, findNulTexts } from '@agent-workflow/shared'
import { validateWorkflowDef } from '../src/modules/resource-catalog/domain/workflowValidator'
import { evaluateGeneratedWorkflow } from '../src/modules/task-execution/domain/dynamicWorkflowGeneration'

function agent(name: string, outputs: string[] = []): Agent {
  return {
    id: `agent-${name}`,
    name,
    description: '',
    outputs,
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

/** token → the frozen agent binding the conversion stamps as canonical agentId. */
const TOKENS: DwTokenMap = new Map([
  ['member#1', { agentId: 'agent-coder', agentName: 'coder' }],
  ['member#2', { agentId: 'agent-auditor', agentName: 'auditor' }],
])

describe('RFC-167 dwGeneratedToWorkflowDef → validateWorkflowDef', () => {
  test('a single self-contained agent-single node validates (no IO nodes needed)', () => {
    const { def } = dwGeneratedToWorkflowDef(
      {
        nodes: [
          { id: 'n1', agentToken: 'member#1', promptTemplate: 'implement the goal', inputs: [] },
        ],
        edges: [],
      },
      TOKENS,
    )
    const res = validateWorkflowDef(def, { agents: [agent('coder')], skills: [] })
    expect(res.ok).toBe(true)
    expect(res.issues).toEqual([])
  })

  test('a two-node chain (b consumes a.patch) validates', () => {
    const { def } = dwGeneratedToWorkflowDef(
      {
        nodes: [
          { id: 'a', agentToken: 'member#1', promptTemplate: 'write the patch', inputs: [] },
          {
            id: 'b',
            agentToken: 'member#2',
            promptTemplate: 'review {{patch}}',
            inputs: [{ port: 'patch', from: { nodeId: 'a', portName: 'patch' } }],
          },
        ],
        edges: [],
      },
      TOKENS,
    )
    // coder must declare the `patch` output port the edge sources from.
    const res = validateWorkflowDef(def, {
      agents: [agent('coder', ['patch']), agent('auditor', ['report'])],
      skills: [],
    })
    expect(res.ok).toBe(true)
    expect(res.issues.filter((i) => i.severity !== 'warning')).toEqual([])
  })

  test('an edge sourcing a port the upstream agent does NOT declare fails (sanity: real validation runs)', () => {
    const { def } = dwGeneratedToWorkflowDef(
      {
        nodes: [
          { id: 'a', agentToken: 'member#1', promptTemplate: 'w', inputs: [] },
          {
            id: 'b',
            agentToken: 'member#2',
            promptTemplate: '{{ghost}}',
            inputs: [{ port: 'ghost', from: { nodeId: 'a', portName: 'ghost' } }],
          },
        ],
        edges: [],
      },
      TOKENS,
    )
    // coder declares no outputs → the edge's source port 'ghost' is invalid.
    const res = validateWorkflowDef(def, {
      agents: [agent('coder'), agent('auditor')],
      skills: [],
    })
    expect(res.ok).toBe(false)
  })
})

// RFC-746: a generated workflow can be saved as one of the workflows. The editor then sends the whole definition back with
// every save, and a page may not send a NUL.
test('a generated workflow with a NUL in a prompt is taken without it', () => {
  const evaluated = evaluateGeneratedWorkflow(
    JSON.stringify({
      nodes: [{ id: 'n1', agentToken: 'member#1', promptTemplate: 'split at \0', inputs: [] }],
      edges: [],
    }),
    TOKENS,
    (def) => validateWorkflowDef(def, { agents: [agent('coder'), agent('auditor')], skills: [] }),
  )
  if (!evaluated.ok) throw new Error(evaluated.errors.join('\n'))
  expect(evaluated.def.nodes[0]).toMatchObject({ promptTemplate: 'split at \ufffd' })
  expect(findNulTexts(evaluated.def)).toEqual([])
})
