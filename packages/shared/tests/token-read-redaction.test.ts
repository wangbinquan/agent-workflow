// RFC-643 — locks the token read rules that moved here from the retired backend `auth/tokenRedaction.ts` (and, for the
// MCP record mask, from identity-access's domain): the mask marker, the MCP record mask, the channel axis and the
// workflow-definition read lens. The outlets that apply them live with their owners in the backend; their parity with
// the retired file is held by `packages/backend/tests/rfc643-token-read-redaction-boundary.test.ts`.

import { describe, expect, test } from 'bun:test'
import { PRIVILEGED_LENS_TRANSPARENT } from '../src/privilegedNodeRedaction'
import {
  REDACTED,
  redactMcpRecord,
  redactWorkflowDefinitionFor,
  shouldRedactFor,
  workflowReadLensFor,
} from '../src/tokenReadRedaction'
import * as shared from '../src/index'

const definition = () => ({
  nodes: [
    {
      id: 's1',
      kind: 'script',
      language: 'python',
      script: 'print(1)',
      dependencies: ['requests'],
      env: { API_TOKEN: 'sk-live' },
    },
    { id: 'a1', kind: 'agent-single' },
  ],
  edges: [],
})

describe('RFC-643 — the shared token read rules', () => {
  test('the package entry offers every rule', () => {
    expect(shared.REDACTED).toBe('***')
    for (const name of [
      'redactMcpRecord',
      'shouldRedactFor',
      'workflowReadLensFor',
      'redactWorkflowDefinitionFor',
    ] as const)
      expect([name, typeof shared[name]]).toEqual([name, 'function'])
  })

  test('the channel axis: only a personal access token reads masked', () => {
    expect(REDACTED).toBe('***')
    expect(shouldRedactFor('pat')).toBe(true)
    expect(shouldRedactFor('session')).toBe(false)
    expect(shouldRedactFor('daemon')).toBe(false)
  })

  test('the MCP record mask keeps keys, collapses env / header values and the OAuth client secret', () => {
    const record = {
      id: 'm',
      config: {
        type: 'remote',
        env: { A: 'x' },
        headers: { Authorization: 'Bearer y' },
        oauth: { clientId: 'c', clientSecret: 's' },
      },
    }
    expect(redactMcpRecord(record)).toEqual({
      id: 'm',
      config: {
        type: 'remote',
        env: { A: REDACTED },
        headers: { Authorization: REDACTED },
        oauth: { clientId: 'c', clientSecret: REDACTED },
      },
    })
    expect(record.config.env.A).toBe('x')
    for (const passthrough of [null, 'text', [1], { id: 'no-config' }]) {
      expect(redactMcpRecord(passthrough)).toBe(passthrough)
    }
  })

  test('the read lens adds the authoring axis to the channel axis', () => {
    const author = new Set(['scripts:author', 'code-host-calls:author'] as const)
    const sessionAuthor = workflowReadLensFor({ source: 'session', permissions: author })
    expect(sessionAuthor).toEqual({ source: 'session', privileged: PRIVILEGED_LENS_TRANSPARENT })
    const unchanged = definition()
    expect(redactWorkflowDefinitionFor(unchanged, sessionAuthor)).toBe(unchanged)

    const tokenAuthor = workflowReadLensFor({ source: 'pat', permissions: author })
    const masked = redactWorkflowDefinitionFor(definition(), tokenAuthor) as ReturnType<
      typeof definition
    >
    expect(masked.nodes[0]).toMatchObject({ script: 'print(1)', env: { API_TOKEN: REDACTED } })

    const sessionReader = workflowReadLensFor({ source: 'session', permissions: new Set() })
    const hidden = redactWorkflowDefinitionFor(definition(), sessionReader) as ReturnType<
      typeof definition
    >
    expect(hidden.nodes[0]).toMatchObject({ script: REDACTED, env: { API_TOKEN: REDACTED } })
    expect(hidden.nodes[1]).toEqual({ id: 'a1', kind: 'agent-single' })
  })
})
