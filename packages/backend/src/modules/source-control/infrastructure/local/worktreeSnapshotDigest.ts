// RFC-258 §2.3 — the per-repo worktree snapshot digest that keys the SCIP
// index cache. Gate F-01: this is DELIBERATELY NOT the structural-diff
// `contentDigest` — that one hashes the SYMBOL MANIFEST (a body-only edit or a
// change in a file outside the diff leaves it unchanged), which would serve
// stale definitions/references. This digest covers HEAD + the porcelain status
// text + the CONTENT of every dirty/untracked file, so any byte-level worktree
// change invalidates.
//
// RFC-730 — it is also the snapshot identity a running task's call-graph index is
// keyed by, read while the task's agent works in the same worktree: the status
// takes no optional lock (git would briefly hold `index.lock` to write a refreshed
// index back, and the agent's own `git add` / `git commit` would fail on it), and a
// large file is hashed as a stream (the daemon's event loop keeps turning).

import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { runGit } from '@/platform/execution/local/gitProcess'

/** A larger file is hashed as a stream (chunks of the same size). */
const STREAMED_ABOVE_BYTES = 1024 * 1024

async function contentHash(path: string, size: number): Promise<Buffer> {
  const hash = createHash('sha256')
  if (size <= STREAMED_ABOVE_BYTES) return hash.update(readFileSync(path)).digest()
  for await (const chunk of createReadStream(path, { highWaterMark: STREAMED_ABOVE_BYTES }))
    hash.update(chunk as Buffer)
  return hash.digest()
}

/** Files reported dirty/untracked by `status --porcelain -z`. */
function dirtyPaths(porcelainZ: string): string[] {
  const out: string[] = []
  const records = porcelainZ.split('\u0000')
  for (let i = 0; i < records.length; i++) {
    const entry = records[i] ?? ''
    if (entry.length < 4) continue
    out.push(entry.slice(3))
    // R/C records are followed by a bare ORIG-path z-record — consume it here
    // so it is never mis-sliced as a status row (impl-gate P2-6).
    const x = entry[0]
    if (x === 'R' || x === 'C') i += 1
  }
  return out
}

export async function worktreeSnapshotDigest(worktreePath: string): Promise<string> {
  const head = (await runGit(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
  // -uall: an untracked DIRECTORY otherwise reports one `?? dir/` row and the
  // files inside it would never contribute content prints — a stale-graph
  // hole (impl-gate P0-3, the F-01 failure mode through a different door).
  const porcelain = (
    await runGit(worktreePath, ['status', '--porcelain', '-uall', '-z'], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
    })
  ).stdout
  const h = createHash('sha256')
  h.update(head)
  h.update('\u0000')
  h.update(porcelain)
  for (const rel of dirtyPaths(porcelain)) {
    const abs = join(worktreePath, rel)
    try {
      const st = statSync(abs)
      if (!st.isFile()) continue
      h.update(rel)
      h.update('\u0000')
      // Content hash, not mtime: an editor rewriting identical bytes must not
      // churn the key, and a content change with a preserved mtime must.
      h.update(await contentHash(abs, st.size))
    } catch {
      // vanished mid-scan — the porcelain text (already hashed) captured it
    }
  }
  return h.digest('hex').slice(0, 16)
}
