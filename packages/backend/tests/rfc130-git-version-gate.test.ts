// RFC-130 D7 — git >= 2.38 boot gate wiring. Why this file exists:
//
// 2026-07-05 a real deployment (daemon host running git < 2.38) failed every
// task at merge-back with the cryptic
//   `merge-back-failed: git merge-tree: usage: git merge-tree <base-tree> <branch1> <branch2>`
// — pre-2.38 `git merge-tree` has no option parsing at all (v2.34.1
// builtin/merge-tree.c: `if (argc != 4) usage(merge_tree_usage)`), so
// RFC-130's `--write-tree` merge-back dies AFTER the agent already ran and
// burned its tokens. RFC-130 design.md §5.2/D7 decreed "git < 2.38 → daemon
// refuses to START", and gitVersion.ts carried `supportsMergeTreeWriteTree`
// since T1 (459f3ae) — but the flag had ZERO production consumers and
// `detectGitCapabilities()` was never called at boot (which also left the
// RFC-034 submodule-caps cache permanently null). This file locks the wiring:
// the pure gate, the doctor floor (2.5.0 → 2.38.0), that the standalone
// deployment asks it before it starts, and that the merge back runs on the floor.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { evaluateGitCheck } from '../src/modules/system-operations/domain/doctorDiagnostics'
import {
  __setCachedGitCapabilitiesForTesting,
  detectGitCapabilities,
  getCachedGitCapabilities,
  MIN_GIT_VERSION,
  mergeTreeGateError,
} from '../src/platform/workspace/local/gitVersion'
import { capabilitiesFromVersion, parseGitVersion } from '../src/platform/contracts/gitVersion'
import { composeStandaloneProfile } from '../src/bootstrap/standalone'
import { checkHostGit } from '../src/modules/source-control/infrastructure/local/hostGitCheck'

describe('mergeTreeGateError — RFC-130 D7 boot gate (pure)', () => {
  test('git 2.34.1 (Ubuntu 22.04, the incident shape) → refusal names found version + floor', () => {
    const err = mergeTreeGateError(capabilitiesFromVersion(parseGitVersion('git version 2.34.1')))
    expect(err).not.toBeNull()
    expect(err).toContain(MIN_GIT_VERSION)
    expect(err).toContain('git version 2.34.1')
    expect(err).toContain('merge-tree --write-tree')
  })

  test('git 2.37.9 (last pre-flag minor) → refused', () => {
    expect(
      mergeTreeGateError(capabilitiesFromVersion(parseGitVersion('git version 2.37.9'))),
    ).not.toBeNull()
  })

  test('git 2.38.0 (exact floor) and modern Apple git → pass', () => {
    expect(
      mergeTreeGateError(capabilitiesFromVersion(parseGitVersion('git version 2.38.0'))),
    ).toBeNull()
    expect(
      mergeTreeGateError(
        capabilitiesFromVersion(parseGitVersion('git version 2.50.1 (Apple Git-155)')),
      ),
    ).toBeNull()
  })

  test('git missing / unparseable (null version) → refused with floor named', () => {
    const err = mergeTreeGateError(capabilitiesFromVersion(null))
    expect(err).not.toBeNull()
    expect(err).toContain(MIN_GIT_VERSION)
  })
})

// 2.38 has `merge-tree --write-tree`, but takes the base of the merge as an option only since 2.40. The merge back used
// that option, so the gate let 2.38 and 2.39 (Debian 12 has 2.39.5) in, and there every node failed at its merge back,
// after its agent had run: the incident above once more. Whoever needs something newer raises the floor.
test('the merge back asks git for nothing that the floor does not have', () => {
  const root = resolve(import.meta.dir, '../src/modules/source-control')
  const callers = [...new Bun.Glob('**/*.ts').scanSync(root)]
    .map((file) => ({
      file: file.replaceAll('\\', '/'),
      text: readFileSync(resolve(root, file), 'utf8'),
    }))
    .filter(({ text }) => text.includes("'merge-tree'"))
  expect(callers.map(({ file }) => file).sort()).toEqual([
    'application/conflictMerge.ts',
    'infrastructure/local/gitRepository.ts',
  ])
  expect(callers.filter(({ text }) => text.includes('--merge-base'))).toEqual([])
})

describe('doctor evaluateGitCheck — floor raised 2.5.0 → 2.38.0', () => {
  test('git 2.34.1 → ok:false naming the 2.38.0 floor (old doctor called this healthy)', () => {
    const r = evaluateGitCheck('git version 2.34.1\n')
    expect(r.ok).toBe(false)
    expect(r.message).toContain(MIN_GIT_VERSION)
  })

  test('modern git → ok:true', () => {
    const r = evaluateGitCheck('git version 2.50.1 (Apple Git-155)\n')
    expect(r.ok).toBe(true)
    expect(r.message).toContain(MIN_GIT_VERSION)
  })

  test('unparseable output → ok:false', () => {
    expect(evaluateGitCheck('hg version 5.0').ok).toBe(false)
  })
})

describe('boot wiring (source locks + real probe)', () => {
  // RFC-739: a deployment states what it checks on its host. What this check answers for an old or a missing git is
  // rfc394-deployment-profile's; that a refusal ends the start before the database is prepared, rfc394-start-sequence's.
  test('git is the first thing the standalone deployment checks on its host', () => {
    expect(composeStandaloneProfile().hostChecks[0]).toBe(checkHostGit)
  })

  test('doctor checkGit routes through evaluateGitCheck (no private 2.5.0 floor left)', () => {
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '../src/modules/system-operations/infrastructure/local/doctorDiagnostics.ts',
      ),
      'utf8',
    )
    expect(src).toContain('evaluateGitCheck(out)')
    // The old private floor (`compareSemver(v, '2.5.0') < 0`) must not return;
    // docstrings may still MENTION 2.5.0 as history, so lock the code shape.
    expect(src).not.toContain('compareSemver(')
  })

  test('detectGitCapabilities probes the real PATH git and populates the cache', async () => {
    const prev = getCachedGitCapabilities()
    try {
      const caps = await detectGitCapabilities()
      // Dev/CI floors are >= 2.38 by policy now; a failure here means the
      // environment running the suite is itself below the platform floor.
      expect(caps.version).not.toBeNull()
      expect(caps.supportsMergeTreeWriteTree).toBe(true)
      expect(getCachedGitCapabilities()).toEqual(caps)
    } finally {
      __setCachedGitCapabilitiesForTesting(prev)
    }
  })
})
