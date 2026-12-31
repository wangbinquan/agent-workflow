// How a case makes the merge of one node break off: git finds a lock in the folder it is to merge into. What was done there is
// not known then, and the folder stays locked for the rest of the drive (RFC-328).
import { expect } from 'bun:test'
import { join } from 'node:path'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eventually } from './eventually'
import { ACTED, SOONER, type Step } from './questionTurns'
import type { RestartScene } from './restartScene'
import { adds, jam, type Scene } from './wrapperScenes'

/** How the task is told what has happened: git names the file that is in its way. */
export const LOCKED = expect.stringContaining('index.lock') as unknown as string

/** What is said of a task that has failed because the merge of this node did: that it is the merge, and why. */
export const unmergedAt = (node: string) => ({
  status: 'failed',
  failedNodeId: node,
  errorSummary: expect.stringMatching(
    new RegExp(`^merge failed: ${node} — .*index\\.lock`, 's'),
  ) as unknown as string,
})

/** Waits until something that a task was doing has broken off. The drive may have ended by then, which closes it. */
export const untilItBrokeOff = (db: PersistenceDb) =>
  eventually(
    async () =>
      (await db.select().from(tablesOf(db).taskExecutionEffectAttempts)).map(({ state }) => state),
    (states) => states.includes('recovery-required') || states.includes('outcome-unknown'),
    { what: 'something has broken off', timeoutMs: 60_000 },
  )

/** The one whose merge breaks off ends before the others, which end once it has. Later it does its work without that. */
export const one = [{ ...adds('x'), waitFile: SOONER }, adds('x')] satisfies Step[]
export const atWork = (names: string): Step => ({ ...adds(names), waitFile: ACTED })

/**
 * The first merge into this folder breaks off while the task's `turn`th turn is at work. The folder is free again before the
 * others end. `first`: what happens in the task before that, `then`: and what after it.
 */
export const breaksOff = (
  f: Scene,
  turn: number,
  {
    folder = async () => f.worktree,
    first,
    then,
  }: {
    readonly folder?: () => Promise<string>
    readonly first?: () => Promise<unknown>
    readonly then?: () => Promise<unknown>
  } = {},
) =>
  f.duringTurn(turn, async () => {
    await first?.()
    const release = await jam(await folder())
    f.letGo()
    await untilItBrokeOff(f.db)
    release()
    await then?.()
  })

/**
 * Of a task whose agents are held by hand: the merge of this work into `folder`, which is the task's, breaks off. The folder is
 * free again afterwards.
 */
export async function breaksOffByHand(
  f: RestartScene,
  work: number,
  answer: Readonly<Record<string, string>>,
  folder = join(f.root, 'worktrees', f.taskId),
): Promise<void> {
  const release = await jam(folder)
  f.work.finish(work, answer)
  await untilItBrokeOff(f.db)
  release()
}
