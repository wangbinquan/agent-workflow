// RFC-080 PR-A — source-level guard: the agent-output runtime dispatch points
// must route through the PARAMETRIC registry, never the legacy 3-key HANDLERS
// Record. The legacy helpers (getOutputKindHandler / groupPortsByKind /
// composePerKindRepairBlocks) still exist in outputKinds/index.ts for
// independent unit tests, but if any of these three files starts CALLING them
// again, parametric kinds (path<ext> / list<T> / signal) would throw
// `handler not registered` at dispatch — the exact regression this guards.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

// Call syntax only (open paren) — prose mentions in comments are fine.
const LEGACY_CALLS = [
  'getOutputKindHandler(',
  'groupPortsByKind(',
  'composePerKindRepairBlocks(',
] as const

/** Each dispatch point names the parametric replacement it goes through. */
const LOCKS = {
  '../../shared/src/prompt.ts': { says: ['groupPortsByParsedKind'], never: LEGACY_CALLS },
  '../src/modules/task-execution/application/portOutputValidation.ts': {
    says: ['getHandlerForParsedKind'],
    never: LEGACY_CALLS,
  },
  '../src/modules/task-execution/application/taskAgentRun.ts': {
    says: ['composePerParsedKindRepairBlocks'],
    never: LEGACY_CALLS,
  },
} satisfies Record<string, SourceLock>

describe('RFC-080 runtime migration source guard', () => {
  for (const [path, lock] of Object.entries(LOCKS)) {
    test(`${path} goes through the parametric registry and never the legacy 3-key helpers`, () => {
      expect(brokenClauses(readFileSync(join(import.meta.dir, path), 'utf8'), lock)).toEqual([])
    })
  }

  test('a call of a legacy helper is caught, a comment that names it is not', () => {
    const lock = LOCKS['../../shared/src/prompt.ts']
    expect(blindClauses(LOCKS)).toEqual([])
    expect(
      brokenClauses('for (const group of groupPortsByKind(ports)) render(group)', lock),
    ).toEqual(['missing: groupPortsByParsedKind', 'forbidden: groupPortsByKind('])
    expect(brokenClauses('groupPortsByParsedKind(ports) // was groupPortsByKind', lock)).toEqual([])
  })
})
