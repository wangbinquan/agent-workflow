// RFC-083 PR-E — one run of an external indexer: what it hands back when the indexer works, fails, says nothing or
// never ends. The indexer is a shell script, so the real child process and the real kill are exercised.
//
// RFC-735: until now only the text of `indexerRunner.ts` was checked ("contains setTimeout", "contains .kill("); removing
// the kill or the time limit turned no test red.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INDEXER_SPECS } from '../src/modules/workspace-insight/domain/deep/indexers'
import { runIndexer } from '../src/modules/workspace-insight/infrastructure/deep/indexerRunner'

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** Runs `scip-typescript` as a script; `$3` is the output path of its `index --output <path>`. */
async function run(script: string, timeoutMs = 20_000) {
  const folder = mkdtempSync(join(tmpdir(), 'aw-indexer-run-'))
  folders.push(folder)
  const bin = join(folder, 'indexer.sh')
  writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const result = await runIndexer({
    spec: INDEXER_SPECS['scip-typescript'],
    bin,
    worktreePath: folder,
    timeoutMs,
  })
  return { folder, result }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('runIndexer', () => {
  test('the bytes the indexer wrote come back; it ran in the worktree', async () => {
    const { folder, result } = await run('printf scip > "$3"; pwd > ran-here')
    expect(result.ok).toBe(true)
    expect(Buffer.from(result.scipBytes ?? []).toString()).toBe('scip')
    expect(existsSync(join(folder, 'ran-here'))).toBe(true)
  })

  test.each([
    ['a non-zero exit', 'printf scip > "$3"; exit 3'],
    ['no output file', 'true'],
    ['an empty output file', ': > "$3"'],
  ])('%s is a failed build', async (_name, script) => {
    expect((await run(script)).result).toEqual({ ok: false, reason: 'build-failed' })
  })

  test('an indexer that does not end is stopped at the time limit, with the processes it started', async () => {
    const started = Date.now()
    const { folder, result } = await run('sleep 60 & echo $! > child; wait', 1_000)
    expect(result).toEqual({ ok: false, reason: 'timeout' })
    expect(Date.now() - started).toBeLessThan(30_000)
    const child = Number(readFileSync(join(folder, 'child'), 'utf8'))
    for (let i = 0; i < 100 && alive(child); i++) await Bun.sleep(50)
    expect(alive(child)).toBe(false)
  })
})
