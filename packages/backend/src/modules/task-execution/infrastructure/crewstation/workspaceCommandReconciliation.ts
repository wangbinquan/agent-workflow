// RFC-417: the hosted workspace command reconciliation owner, moved verbatim from composition/crewstationExecution.ts.
import type { HostedWorkspaceCommands } from '@/modules/source-control/public/participants'
import { waitOrAborted } from '@/platform/background/interruptibleWait'
import type { Logger } from '@/platform/logging/logger'
import type { HostedSettlementRounds } from './executionSettler'

const SETTLEMENT_INTERVAL_MS = 60_000

/** Commands of earlier owners are settled from their platform result; a long
 * one never delays the next pass (in-flight rows are skipped). */
export function createHostedWorkspaceCommandReconciliation(input: {
  readonly commands: Pick<HostedWorkspaceCommands, 'reconcile'>
  readonly log: Pick<Logger, 'warn'>
}) {
  return {
    id: 'hosted-workspace-command-reconciliation' as const,
    async run(signal: AbortSignal, rounds: HostedSettlementRounds) {
      const reports: Parameters<HostedWorkspaceCommands['reconcile']>[1] = {
        ended: (open) => rounds.ended(open),
        pieceFailed(executionId, failure) {
          input.log.warn('hosted workspace command settlement deferred', {
            executionId,
            reason: failure.message,
          })
          rounds.pieceFailed(executionId, failure)
        },
      }
      while (!signal.aborted) {
        input.commands.reconcile(signal, reports).catch((error: unknown) => {
          input.log.warn('hosted workspace command reconciliation failed', {
            reason: error instanceof Error ? error.message : String(error),
          })
          rounds.failed(error)
        })
        await waitOrAborted(SETTLEMENT_INTERVAL_MS, signal)
      }
    },
  }
}
