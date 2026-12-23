// RFC-395 II-a A2: seed historical stash objects for surviving resume/review/GC behavior.
import { runGit } from '@/platform/execution/local/gitProcess'
import type { Logger } from '@/platform/logging/logger'

/** The ref a task from before RFC-130 pinned a node run's stash with. Nothing writes these any more and the GC still
 * deletes them, so the name is spelled out here: existing repositories hold it. */
export function snapshotRefName(taskId: string, nodeRunId: string): string {
  return `refs/agent-workflow/snapshots/${taskId}/${nodeRunId}`
}

export async function legacyStashSnapshotFixture(
  path: string,
  options?: { pinRef?: string; log?: Logger },
): Promise<string> {
  const snapshot = await runGit(path, ['stash', 'create'])
  if (snapshot.exitCode !== 0) throw new Error(snapshot.stderr)
  const sha = snapshot.stdout.trim()
  if (sha !== '' && options?.pinRef !== undefined) {
    const pin = await runGit(path, ['update-ref', options.pinRef, sha])
    if (pin.exitCode !== 0) throw new Error(pin.stderr)
  }
  return sha
}
