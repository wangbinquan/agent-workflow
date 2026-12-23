// RFC-199 B3 — what the validation receipt hashes.
//
// A receipt hash is only trustworthy when every live inventory field read by validation is represented by
// projectWorkflowValidationContext, and when nothing private is. The first half is a scan of the whole TypeScript program
// and runs in `architecture/rfc629-shared-program-guards.test.ts` on the program that file already builds (RFC-705 T2c);
// this file holds the second half.

import { canonicalJson } from '@agent-workflow/shared'
import { describe, expect, test } from 'bun:test'
import { projectWorkflowValidationContext } from '../src/modules/resource-catalog/domain/workflowValidator'
import { rfc199FixtureContext } from './helpers/rfc199ValidationContextRatchet'

describe('RFC-199 validation-context projection', () => {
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
