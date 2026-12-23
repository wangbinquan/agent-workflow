// RFC-064 PR-B T17 — source-code grep guards.
//
// Locks the post-unification source-level invariants:
//   C3: `crossClarifyIteration` / `cross_clarify_iteration` absent from
//       packages/backend/src/, packages/shared/src/, packages/frontend/src/
//       (the migration 0035 SQL file is the only allowed occurrence — it
//       references the dropped column name in its DROP statement).
//   C4: self and cross clarify rounds are opened by one kind-generalized
//       function in collaboration's application.
//   C9-747dcae: the stop directive is per-node state; the shared per-round
//       `applyLatestDirective` local of RFC-100 does not come back.

import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'
import { nonInteractiveGitEnv } from '../src/platform/execution/local/gitProcess'
import { AGENT_MECHANICS_SOURCE } from './helpers/executionMechanismSources'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const GIT_TIMEOUT_MS = 10_000
const SRC_PATHS = ['packages/backend/src', 'packages/shared/src', 'packages/frontend/src']

/** `path:line:text` of every line that names `identifier`. */
function linesNaming(identifier: string): string[] {
  try {
    const args = ['grep', '--line-number', '--fixed-strings', '-e', identifier, '--', ...SRC_PATHS]
    const out = execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      env: nonInteractiveGitEnv(),
    })
    return out.split('\n').filter((l) => l.length > 0)
  } catch (error) {
    // git grep exits non-zero when there are no matches; that's the green case.
    if ((error as { status?: number }).status === 1) return []
    throw error
  }
}

/** Is this line of code, not a comment, an access to the field or an object key of that name? */
function usesField(hit: string, field: string): boolean {
  const code = hit.replace(/^[^:]+:\d+:/, '')
  return !/^\s*(?:\*|\/\/)/.test(code) && new RegExp(`\\.${field}\\b|\\b${field}\\s*:`).test(code)
}

describe('RFC-064 C3 — cross-clarify counter absent from live source code', () => {
  // Property / field ACCESSES rather than the bare identifier, so historical commentary that names
  // the dropped column doesn't trip the guard. Migration 0035 names the column in its DROP
  // statement — that's in db/migrations/, outside the src/ trees.
  for (const field of ['crossClarifyIteration', 'cross_clarify_iteration']) {
    test(`no code reads or sets ${field}`, () => {
      expect(linesNaming(field).filter((hit) => usesField(hit, field))).toEqual([])
    })
  }

  test('an access and a key count, a comment and a longer name do not', () => {
    const lines = [
      'a.ts:1:  const round = run.crossClarifyIteration + 1',
      'a.ts:2:  insert({ crossClarifyIteration: 0 })',
      'a.ts:3:  // this used to mirror run.crossClarifyIteration',
      'a.ts:4:   * crossClarifyIteration: the dropped counter',
      'a.ts:5:  const next = run.crossClarifyIterationLabel',
    ]
    expect(lines.filter((line) => usesField(line, 'crossClarifyIteration'))).toEqual(
      lines.slice(0, 2),
    )
  })

  test('the search itself sees the three source trees', () => {
    expect(linesNaming('clarifyIteration').length).toBeGreaterThan(10)
  })
})

// RFC-064 C6 — `isFresherForCutoff` is gone under RFC-070 along with the rest
// of the iteration-cutoff code path (see RFC-070 §3 / migration 0036). The
// freshness-comparator role is no longer needed because aging is now per-row
// state (`consumed_by_..._run_id IS NULL`), not a numeric cutoff. The grep
// guard that locked the 3-layer sort key would now fail vacuously; the
// `rfc070-aging-stamp-grep-guards.test.ts` C-group locks the new contract.

const LOCKS = {
  // RFC-132 (PR-C §7): the round-grouped injectors + their per-round directive plumbing are gone. The standing
  // continue/stop directive is the per-node clarify state (nodeDirective / nodeStopOverride).
  directiveIsPerNode: {
    says: ['const nodeStopOverride = nodeDirective === '],
    never: ['applyLatestDirective'],
  },
  // RFC-217 T9 merged clarify.ts + crossClarify.ts into one kind-generalized create; RFC-684 moved it to
  // collaboration's application (`clarify/openRound.ts`).
  oneRoundCreate: { says: ['export async function createClarifyRound'] },
} satisfies Record<string, SourceLock>

describe('RFC-064 C9 / C4 — the unified clarify runtime', () => {
  test('C9: the agent node carries no per-round applyLatestDirective local', () => {
    expect(brokenClauses(AGENT_MECHANICS_SOURCE, LOCKS.directiveIsPerNode)).toEqual([])
  })

  test('C4: collaboration owns the one create of a clarify round', () => {
    const src = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/backend/src/modules/collaboration/application/clarify/openRound.ts',
      ),
      'utf8',
    )
    expect(brokenClauses(src, LOCKS.oneRoundCreate)).toEqual([])
  })

  test('each clause catches the text that breaks it', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
