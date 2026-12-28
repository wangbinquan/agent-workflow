// RFC-304 §2.5 — who may write a template's scripts and hooks.
//
// The separate group layer (the "binding") is gone (RFC-309 kept one template), and the check that refused a binding write
// carrying scripts or hooks went with RFC-732: nothing called it.
//
// §3.1 (what a matrix cell still needed before it was ready) went with RFC-741: no capability can run any more, and the
// matrix answers `retired` for every cell (`rfc304-code-queries.test.ts`).

import { describe, expect, test } from 'bun:test'
import { canWriteFramework } from '../src/modules/development-automation/domain/capability-templates/templateLayers'

describe('RFC-304 §2.5 — writing a template with scripts and hooks', () => {
  test('writing a framework needs resource write AND scripts:author', () => {
    // Both, not either: resource write alone would let a granted binding owner
    // reach the daemon's surface; scripts:author alone would bypass the ACL.
    expect(canWriteFramework({ hasResourceWrite: true, hasScriptsAuthor: true })).toBe(true)
    expect(canWriteFramework({ hasResourceWrite: true, hasScriptsAuthor: false })).toBe(false)
    expect(canWriteFramework({ hasResourceWrite: false, hasScriptsAuthor: true })).toBe(false)
    expect(canWriteFramework({ hasResourceWrite: false, hasScriptsAuthor: false })).toBe(false)
  })
})

// Parameter resolution moved to `traceCapabilityParams` in the shared package
// and is covered by `packages/shared/tests/rfc304-capability-params.test.ts`.
// There were two implementations of it — this module's `resolveParams`, which
// nothing called, and the shared one, which everything called. Two resolvers
// that never run together can disagree forever without a test noticing.
