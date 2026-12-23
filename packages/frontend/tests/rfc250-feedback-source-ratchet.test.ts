// RFC-250 T28 — blocker/advisory feedback must keep using the shared semantic
// surfaces. A bare `.error-banner` has neither the NoticeBanner role contract
// nor FeedbackStack spacing and must not return at these audited callsites.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src')

function read(relative: string): string {
  return readFileSync(path.join(src, relative), 'utf8')
}

const LOCKS = {
  surfaces: {
    says: [/<(?:ErrorBanner|NoticeBanner)(?:\s|>)/, /<FeedbackStack(?:\s|>)/],
    never: [
      [/className=["'{`]error-banner(?:\s|["'}])/, '<p className="error-banner">{message}</p>'],
    ],
  },
  readiness: { says: [/<NoticeBanner\s+tone="warning"/, /<NoticeBanner\s+tone="error"/] },
} satisfies Record<string, SourceLock>

describe('RFC-250 shared feedback source ratchet', () => {
  test.each(['components/AgentForm.tsx', 'routes/workgroups.detail.tsx'])(
    '%s has no bare error-banner and uses shared feedback surfaces',
    (relative) => {
      expect(brokenClauses(read(relative), LOCKS.surfaces)).toEqual([])
    },
  )

  test('workgroup advisory readiness uses NoticeBanner warning semantics', () => {
    expect(brokenClauses(read('routes/workgroups.detail.tsx'), LOCKS.readiness)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
