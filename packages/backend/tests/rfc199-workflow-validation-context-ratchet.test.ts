// RFC-199 B3 validation-context source ratchet.
//
// Why this file exists: a receipt hash is only trustworthy when every live
// inventory field read by validation (including delegated port derivation)
// is represented by projectWorkflowValidationContext. Hand-maintained prose
// drifts silently, so the TypeScript checker inventories real Agent/Skill/Plugin
// property reads and follows helpers that receive those resource types.
//
// RFC-705 T2c: The live full-repo TypeScript Program scan runs inside
// `packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts` on the
// already-constructed `backendSharedProgram` (zero redundant `ts.createProgram` cold
// build). This file keeps the projection exclusion assertions, negative fixtures, and
// a structural lock proving the shared program suite enforces the live ratchet.

import { canonicalJson } from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { projectWorkflowValidationContext } from '../src/modules/resource-catalog/domain/workflowValidator'
import {
  RFC199_EXPECTED_SEMANTIC_READS,
  RFC199_EXPECTED_SEMANTIC_SOURCES,
  rfc199FixtureContext,
} from './helpers/rfc199ValidationContextRatchet'

describe('RFC-199 validation-context semantic source ratchet', () => {
  test('live TypeScript Program ratchet is enforced by rfc629-shared-program-guards', () => {
    const sharedGuardSource = readFileSync(
      resolve(import.meta.dir, 'architecture', 'rfc629-shared-program-guards.test.ts'),
      'utf8',
    )
    expect(sharedGuardSource).toContain('evaluateRfc199ValidationContextRatchet(')
    expect(sharedGuardSource).toContain('RFC199_EXPECTED_SEMANTIC_SOURCES')
    expect(sharedGuardSource).toContain('RFC199_EXPECTED_SEMANTIC_READS')
    expect(RFC199_EXPECTED_SEMANTIC_SOURCES.length).toBeGreaterThanOrEqual(4)
    expect(RFC199_EXPECTED_SEMANTIC_READS.agent).toContain('outputs')
  })

  test('projection keeps prompt, secret configuration and runtime paths out', () => {
    const projection = canonicalJson(projectWorkflowValidationContext(rfc199FixtureContext()))
    for (const forbidden of [
      'bodyMd',
      'permission',
      'frontmatterExtra',
      'managedPath',
      'cachedPath',
      'spec',
      'options',
      'SECRET PROMPT',
      '/secret/skill/path',
    ]) {
      expect(projection).not.toContain(forbidden)
    }
  })
})
