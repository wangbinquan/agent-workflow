// What a round of a graph Case started on, as that round kept it before its tool ran. The next round judges by it what was
// left behind, and a repair goes back to it.
import { stableIdentityComponent } from '@/platform/contracts/gitRef'
import type { EmployeeWorkspacePersistence } from '../ports/employeeWorkspacePersistence'
import type { GraphStoredRecord } from '../ports/graphDesignStore'
import type { SerializedProtectedRootSnapshot } from '../protectedSnapshot'

export interface GraphRoundStart {
  /** The commit the workspace was based on; scenes of earlier versions do not say it. */
  readonly baselineSha: string | null
  /** The folder of its copy of the workspace, below `checkpoints`. */
  readonly checkpoint: string
  readonly checkpointDigest: string
  readonly business: readonly (readonly [string, string])[]
  /** Null for a round of merge request care: which places it may write is for its own adapter to say. */
  readonly protected: SerializedProtectedRootSnapshot | null
}

/** The prepared attempts of a round, the first one first. Every later one carries what the first one stored. */
export function roundScenes(
  records: readonly GraphStoredRecord[],
  roundId: string,
): GraphStoredRecord[] {
  const attempt = (record: GraphStoredRecord) => Number(record.id.split(':').at(-1))
  return records
    .filter((record) => record.kind === 'scene' && record.id.startsWith(`scene:${roundId}:`))
    .sort((a, b) => attempt(a) - attempt(b))
}

export type GraphRoundStarts = ReturnType<typeof createGraphRoundStarts>

/** Null when the round never got as far as its tool, or worked in a copy of its own like the repair of a conflict. */
export function createGraphRoundStarts(
  careRounds: Pick<EmployeeWorkspacePersistence, 'roundState'>,
) {
  return async (
    records: readonly GraphStoredRecord[],
    roundId: string,
  ): Promise<GraphRoundStart | null> => {
    const scene = roundScenes(records, roundId)[0]
    if (scene) {
      const stored = JSON.parse(scene.payloadJson) as Pick<
        GraphRoundStart,
        'checkpointDigest' | 'business'
      > & {
        readonly baselineSha?: string
        readonly protected: SerializedProtectedRootSnapshot
      }
      return {
        baselineSha: stored.baselineSha ?? null,
        checkpoint: stableIdentityComponent(roundId),
        checkpointDigest: stored.checkpointDigest,
        business: stored.business,
        protected: stored.protected,
      }
    }
    const care = await careRounds.roundState(roundId, 0)
    if (!care) return null
    const { business, conflict } = JSON.parse(care.preStateJson) as Pick<
      GraphRoundStart,
      'business'
    > & { readonly conflict?: unknown }
    return conflict === undefined
      ? {
          baselineSha: care.baselineSha,
          checkpoint: roundId,
          checkpointDigest: care.checkpointDigest,
          business,
          protected: null,
        }
      : null
  }
}
