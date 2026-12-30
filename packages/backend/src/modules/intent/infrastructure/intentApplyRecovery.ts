import { createAtomicApplyClaimStore } from '@/platform/atomic-apply/infrastructure/claimStore'
import { atomicApplyRecoveryClaims } from '@/platform/atomic-apply/lease'
import type { AtomicApplyRecoveryScene } from '@/platform/contracts/atomicApply'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Logger } from '@/platform/logging/logger'
import {
  INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE,
  INTENT_APPLY_DIAGNOSTICS,
} from '../application/journalConvergence'
import { createIntentApplyJournal } from './intentApplyJournal'
import { intentApplyArtifactCodecs } from './intentApplyArtifactCodec'
import type { IntentApplyArtifactLifecycle, IntentApplyRecoveryArtifact } from './intentApplyEngine'

export class IntentApplyArtifactDecodeError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'IntentApplyArtifactDecodeError'
  }
}

interface IntentApplyRecoveryInput {
  readonly db: PersistenceDb
  readonly artifacts: IntentApplyArtifactLifecycle
  readonly log: Logger
  readonly now?: () => number
}

export function createIntentApplyRecoveryScene(
  input: IntentApplyRecoveryInput,
): AtomicApplyRecoveryScene<'intent'> {
  const journal = createIntentApplyJournal(input.db)

  /** The last one staged goes first; one that cannot be undone does not keep the others. */
  async function compensateAll(
    journalId: string,
    artifacts: readonly IntentApplyRecoveryArtifact[],
  ): Promise<readonly unknown[]> {
    const errors: unknown[] = []
    for (const artifact of [...artifacts].reverse()) {
      try {
        await input.artifacts.compensate(artifact)
      } catch (error) {
        errors.push(error)
        input.log.warn(INTENT_APPLY_DIAGNOSTICS.convergeCompensationFailed, {
          journalId,
          kind: artifact.kind,
          err: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return errors
  }

  return {
    key: 'intent',
    ...(input.now === undefined ? {} : { now: input.now }),
    list: journal.list,
    // RFC-401 T4：恢复先接管 claim，写回以接管令牌 fencing。
    ...atomicApplyRecoveryClaims(journal, createAtomicApplyClaimStore('intent')),
    async recover(row, action) {
      let artifacts
      try {
        artifacts = intentApplyArtifactCodecs.decode(row.preparedArtifactsJson)
      } catch (cause) {
        throw new IntentApplyArtifactDecodeError(cause)
      }
      const errors =
        action === 'roll-forward'
          ? await input.artifacts.rollForward(artifacts, input.log)
          : await compensateAll(row.id, artifacts)
      if (errors.length > 0) throw errors[0]
    },
    errors: {
      abandoned: 'daemon-restart before commit',
      retryable: (error, action) =>
        error instanceof IntentApplyArtifactDecodeError
          ? `retryable: artifact decode failed: ${error.message}`
          : action === 'roll-forward'
            ? INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE
            : 'retryable: compensation incomplete',
    },
    warnScene(error) {
      input.log.warn(INTENT_APPLY_DIAGNOSTICS.convergeLeftRetryable, {
        err: error instanceof Error ? error.message : String(error),
      })
    },
    warn(error, row, action) {
      input.log.warn(
        error instanceof IntentApplyArtifactDecodeError
          ? INTENT_APPLY_DIAGNOSTICS.journalArtifactCorrupt
          : action === 'compensate'
            ? INTENT_APPLY_DIAGNOSTICS.convergeLeftRetryable
            : INTENT_APPLY_DIAGNOSTICS.artifactRollForwardRetryable,
        {
          journalId: row.id,
          state: row.state,
          err: error instanceof Error ? error.message : String(error),
        },
      )
    },
  }
}
