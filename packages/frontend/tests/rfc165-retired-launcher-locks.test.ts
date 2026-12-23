// LOCKS: RFC-165 §11.26 (PR-3期) — the legacy launcher surfaces stay retired.
//
//   1. The wizard's request-building layer never re-introduces the three
//      retired wire keys (repoPath / baseBranch / fetchBeforeLaunch). Scoped
//      to the builder modules, mirroring the backend's allowlist philosophy
//      (rfc165-banned-locks.test.ts) — display-only i18n copy is out of scope.
//   2. The router carries both redirects (old bookmarks keep working); /tasks/new
//      is the only launch surface.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf-8')

const LOCKS = {
  // Allowed only inside comments describing the retirement — never as an object key being stamped onto a body.
  requestBuilder: {
    never: [
      [/\brepoPath:\s/, 'const body = { repoPath: path }'],
      [/\bbaseBranch:\s/, 'const body = { baseBranch: branch }'],
      [/\bfetchBeforeLaunch\b/, 'const body = { fetchBeforeLaunch }'],
    ],
  },
  router: {
    says: [
      "path: '/workflows/$id/launch'",
      "path: '/workgroups/launch'",
      /redirect\(\{\s*\n?\s*to: '\/tasks\/new'/,
      // RFC-199: the retired workflow URL is also the exact editor handoff;
      // its validated `version=N` becomes the wizard's workflowVersion fence.
      'version?: unknown',
      'workflowLaunchWizardSearch(params.id, launchSearch)',
    ],
  },
} satisfies Record<string, SourceLock>

describe('RFC-165 §11.26 — retired launcher locks', () => {
  test.each(['lib/task-wizard.ts', 'lib/launch-repo-source.ts', 'routes/tasks.new.tsx'])(
    '%s never stamps the retired wire keys',
    (rel) => {
      expect(brokenClauses(read(rel), LOCKS.requestBuilder)).toEqual([])
    },
  )

  test('router redirects both legacy URLs into the wizard', () => {
    expect(brokenClauses(read('router.tsx'), LOCKS.router)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
