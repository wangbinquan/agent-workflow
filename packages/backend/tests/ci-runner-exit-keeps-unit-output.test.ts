// Why this test exists (2026-12-06, RFC-660 CI run 47651674605): the backend CI runners printed each worker unit's output
// only after the unit ended, then left with `process.exit(code)` when a unit failed. Bun drops what is still queued on a
// pipe at `process.exit` (a 5 MB write reached the reader as 131,072 bytes), so the log of shard 2/4 stopped in the
// middle of a failed 267-file unit and never showed its two `(fail)` lines; the failure had to be found by rebuilding
// the unit locally. The runners now set `process.exitCode` and let the process end once the output is written — the
// same way their success path already ends. Since 2026-12-25 the shard runner prints output as it comes
// (`ci-shard-unit-process.test.ts`); a unit's last lines are still on the pipe when it leaves, so the rule stays.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dir, '..', '..', '..')
const RUNNERS = [
  'scripts/ci/run-backend-shard.ts',
  'scripts/ci/run-backend-file-list.ts',
  'scripts/ci/run-backend-frontend-contract-tests.ts',
] as const

function mainBlock(path: string): string {
  const text = readFileSync(resolve(repoRoot, path), 'utf8')
  const start = text.lastIndexOf('if (import.meta.main) {')
  expect(start, `${path} has an import.meta.main entry block`).toBeGreaterThan(-1)
  // Full-line comments may explain the rule (and name the call it replaces); only code is checked.
  return text.slice(start).replace(/^\s*\/\/.*$/gm, '')
}

describe('CI runners keep a failed unit output in the log', () => {
  test.each(RUNNERS)('%s sets the exit code instead of calling process.exit', (path) => {
    const block = mainBlock(path)
    expect(block).not.toMatch(/process\.exit\s*\(/)
    expect(block).toMatch(/process\.exitCode\s*=/)
  })

  test('a large write followed by process.exitCode reaches the reader whole, with the code', async () => {
    const size = 1_000_000
    const child = Bun.spawn(
      [process.execPath, '-e', `process.stdout.write('x'.repeat(${size})); process.exitCode = 3`],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [out, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(out.length).toBe(size)
    expect(exitCode).toBe(3)
  })
})
