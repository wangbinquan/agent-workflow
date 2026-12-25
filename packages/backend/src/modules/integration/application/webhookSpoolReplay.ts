// RFC-712 (design §2.4) — replay the webhook spool through the normal ingress.
//
// A delivery that verified while the application's work admission was closed (a provider switch's freeze) sits in the
// host-level spool. Whichever application serves afterwards — the source after it reopens, the candidate after the
// takeover, or the next daemon start — replays it with the same preparation and recording `receive` uses, in arrival
// order, one admitted work at a time. The entry is removed once the ingress has recorded an outcome (accepted,
// ignored, rejected); a delivery the ingress could not record yet stays for the next pass, and the pass stops there so
// later deliveries do not overtake it. Because live deliveries queue behind a non-empty spool (design gate S1), an
// entry that never records would hold back every later delivery: after `WEBHOOK_SPOOL_QUARANTINE_AFTER` consecutive
// passes it is set aside (`failed/`, kept for an operator) and the pass goes on. A closed admission is not a failure.
// A crash between the recording and the removal replays the entry again: the delivery id (`eventUuid`, migration
// 0138's partial unique index) turns that second recording into a duplicate.
import type { ApplicationWork, ApplicationWorkOutcome } from '@/platform/contracts/applicationWork'
import { createLogger, type Logger } from '@/platform/logging/logger'
import type { WebhookDeliverySpool } from './ports/webhookDeliverySpool'
import type { CodeHostWebhookOutcome, CodeHostWebhookReceiver } from './receiveCodeHostWebhook'

const log = createLogger('webhook-spool')

export interface WebhookSpoolReplayDependencies {
  readonly spool: WebhookDeliverySpool
  /** `null`: this deployment has no direct ingress (nothing is ever spooled then). */
  readonly receiver: Pick<CodeHostWebhookReceiver, 'replaySpooled'> | null
  readonly work: ApplicationWork
}

/** Consecutive passes an entry may fail to record before it is set aside, so it stops holding back later deliveries. */
export const WEBHOOK_SPOOL_QUARANTINE_AFTER = 5

export interface WebhookSpoolReplayResult {
  readonly replayed: number
  /** Entries this pass set aside after `WEBHOOK_SPOOL_QUARANTINE_AFTER` consecutive passes could not record them. */
  readonly quarantined: number
  /** Entries left in the spool by this pass. */
  readonly kept: number
  /** Why the pass stopped early: the admission closed, or an entry could not be recorded yet. */
  readonly stoppedBy: 'closed' | 'not-recorded' | 'failed' | null
}

/** Outcomes that recorded nothing and may succeed on a later pass (they count toward setting the entry aside). */
const NOT_RECORDED: ReadonlySet<CodeHostWebhookOutcome['kind']> = new Set([
  'rate-limited',
  'internal-error',
  'payload-too-large',
])

export interface WebhookSpoolReplay {
  replay(): Promise<WebhookSpoolReplayResult>
}

export function createWebhookSpoolReplay(deps: WebhookSpoolReplayDependencies): WebhookSpoolReplay {
  // Consecutive passes that could not record an entry, by entry id (this replay's own state, one per application).
  const failures = new Map<string, number>()
  return Object.freeze({
    async replay(): Promise<WebhookSpoolReplayResult> {
      const entries = await deps.spool.list()
      const listed = new Set(entries.map((entry) => entry.id))
      for (const id of [...failures.keys()]) if (!listed.has(id)) failures.delete(id)
      const receiver = deps.receiver
      if (entries.length === 0 || receiver === null) {
        return { replayed: 0, quarantined: 0, kept: entries.length, stoppedBy: null }
      }
      let replayed = 0
      let quarantined = 0
      const stop = (stoppedBy: 'closed' | 'not-recorded' | 'failed'): WebhookSpoolReplayResult => ({
        replayed,
        quarantined,
        kept: entries.length - replayed - quarantined,
        stoppedBy,
      })
      /** Count a pass that could not record the entry; true once it has been set aside (the pass goes on). */
      const notRecorded = async (id: string, detail: Record<string, string>): Promise<boolean> => {
        const attempts = (failures.get(id) ?? 0) + 1
        if (attempts < WEBHOOK_SPOOL_QUARANTINE_AFTER) {
          failures.set(id, attempts)
          log.warn('spooled webhook delivery not recorded; kept for the next pass', {
            id,
            attempts,
            ...detail,
          })
          return false
        }
        failures.delete(id)
        await deps.spool.quarantine(id)
        quarantined += 1
        log.error('spooled webhook delivery set aside: consecutive passes could not record it', {
          id,
          attempts,
          ...detail,
        })
        return true
      }
      for (const entry of entries) {
        let outcome: ApplicationWorkOutcome<CodeHostWebhookOutcome>
        try {
          outcome = await deps.work.run(
            'webhook-spool-replay',
            async () => await receiver.replaySpooled(entry.delivery),
          )
        } catch (error) {
          const detail = { error: error instanceof Error ? error.message : String(error) }
          if (await notRecorded(entry.id, detail)) continue
          return stop('failed')
        }
        if (!outcome.admitted) return stop('closed')
        const result = outcome.value
        // A recording deferred by a closed admission is not a failure of the entry.
        if (result.kind === 'deferred') return stop('not-recorded')
        if (NOT_RECORDED.has(result.kind)) {
          if (await notRecorded(entry.id, { outcome: result.kind })) continue
          return stop('not-recorded')
        }
        if (result.kind === 'not-found') {
          log.warn('spooled webhook delivery dropped: its endpoint no longer exists', {
            id: entry.id,
            endpointId: entry.delivery.endpointId,
          })
        }
        failures.delete(entry.id)
        await deps.spool.remove(entry.id)
        replayed += 1
      }
      return { replayed, quarantined, kept: 0, stoppedBy: null }
    },
  })
}

/** One round of the application's replay job: a pass that moved something says so. */
export async function runWebhookSpoolReplayRound(
  replay: WebhookSpoolReplay,
  roundLog: Pick<Logger, 'info'>,
): Promise<void> {
  const result = await replay.replay()
  if (result.replayed > 0 || result.quarantined > 0)
    roundLog.info('webhook spool replay pass', { ...result })
}
