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
//
// RFC-747: nobody tries an entry that was set aside again, so it is reported as not received after every pass, also by a
// daemon that started later, until its file is moved back or deleted.
import type { ApplicationWork, ApplicationWorkOutcome } from '@/platform/contracts/applicationWork'
import { createLogger, type Logger } from '@/platform/logging/logger'
import type {
  SpooledWebhookDelivery,
  WebhookDeliverySpool,
  WebhookDeliverySpoolEntry,
} from './ports/webhookDeliverySpool'
import type { WebhookIngressEndpointReads } from './ports/webhookIngressPersistence'
import type { CodeHostWebhookOutcome, CodeHostWebhookReceiver } from './receiveCodeHostWebhook'

const log = createLogger('webhook-spool')

export interface WebhookSpoolReplayDependencies {
  readonly spool: WebhookDeliverySpool
  /** Where the name an administrator gave the endpoint of an unreceived delivery is read. */
  readonly endpoints: Pick<WebhookIngressEndpointReads, 'get'>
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

/** RFC-747: what the last pass leaves behind, each delivery by its endpoint and the time it arrived. */
export interface UnreceivedWebhookDeliveries {
  /** Not recorded by this pass, or set aside earlier. */
  readonly failed: readonly { readonly delivery: string; readonly error: unknown }[]
  /** Not recorded by an earlier pass, and not tried by this one, which stopped before it. */
  readonly open: readonly string[]
}

export interface WebhookSpoolReplay {
  replay(): Promise<WebhookSpoolReplayResult>
  unreceived(): Promise<UnreceivedWebhookDeliveries>
}

interface UnrecordedEntry {
  readonly attempts: number
  readonly delivery: Pick<SpooledWebhookDelivery, 'endpointId' | 'receivedAt'>
  readonly error: unknown
}

export function createWebhookSpoolReplay(deps: WebhookSpoolReplayDependencies): WebhookSpoolReplay {
  // Consecutive passes that could not record an entry, by entry id (this replay's own state, one per application).
  const failures = new Map<string, UnrecordedEntry>()
  let failedInLastPass: ReadonlySet<string> = new Set()
  // What an entry set aside by this replay failed at, and how the unreceived ones are called, by entry id.
  const setAsideReasons = new Map<string, unknown>()
  const names = new Map<string, string>()
  const nameOf = async (
    id: string,
    delivery: Pick<SpooledWebhookDelivery, 'endpointId' | 'receivedAt'> | null,
  ): Promise<string> => {
    const known = names.get(id)
    if (known !== undefined) return known
    const receivedAt = new Date(delivery?.receivedAt ?? Number.NaN)
    let name = id
    if (delivery !== null && !Number.isNaN(receivedAt.getTime())) {
      const endpoint = await deps.endpoints.get(delivery.endpointId)
      name = `${endpoint?.name ?? delivery.endpointId}, ${receivedAt.toISOString()}`
    }
    names.set(id, name)
    return name
  }
  return Object.freeze({
    async replay(): Promise<WebhookSpoolReplayResult> {
      const failedNow = new Set<string>()
      failedInLastPass = failedNow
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
      const notRecorded = async (
        { id, delivery }: WebhookDeliverySpoolEntry,
        error: unknown,
        detail: Record<string, string>,
      ): Promise<boolean> => {
        const attempts = (failures.get(id)?.attempts ?? 0) + 1
        if (attempts < WEBHOOK_SPOOL_QUARANTINE_AFTER) {
          failures.set(id, { attempts, delivery, error })
          failedNow.add(id)
          log.warn('spooled webhook delivery not recorded; kept for the next pass', {
            id,
            attempts,
            ...detail,
          })
          return false
        }
        failures.delete(id)
        await deps.spool.quarantine(id)
        setAsideReasons.set(id, error)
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
          if (await notRecorded(entry, error, detail)) continue
          return stop('failed')
        }
        if (!outcome.admitted) return stop('closed')
        const result = outcome.value
        // A recording deferred by a closed admission is not a failure of the entry.
        if (result.kind === 'deferred') return stop('not-recorded')
        if (NOT_RECORDED.has(result.kind)) {
          const error = new Error(`the delivery was not recorded: ${result.kind}`)
          if (await notRecorded(entry, error, { outcome: result.kind })) continue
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

    async unreceived(): Promise<UnreceivedWebhookDeliveries> {
      const failed: { readonly delivery: string; readonly error: unknown }[] = []
      const open: string[] = []
      for (const [id, { delivery, error }] of failures) {
        const name = await nameOf(id, delivery)
        if (failedInLastPass.has(id)) failed.push({ delivery: name, error })
        else open.push(name)
      }
      const setAside = await deps.spool.setAside()
      for (const { id, delivery } of setAside)
        failed.push({
          delivery: await nameOf(id, delivery),
          error:
            setAsideReasons.get(id) ??
            new Error(
              delivery === null
                ? 'the file cannot be read as a webhook delivery'
                : 'it was set aside before this start of the daemon, whose log has the reason',
            ),
        })
      const present = new Set([...failures.keys(), ...setAside.map(({ id }) => id)])
      for (const known of [setAsideReasons, names])
        for (const id of known.keys()) if (!present.has(id)) known.delete(id)
      return { failed, open }
    },
  })
}

/**
 * One round of the application's replay job: a pass that moved something says so, and every delivery that is still not
 * received is reported by the endpoint and time it is known by.
 */
export async function runWebhookSpoolReplayRound(
  replay: WebhookSpoolReplay,
  deliveryFailed: (delivery: string, error: unknown) => void,
  roundLog: Pick<Logger, 'info'>,
): Promise<{ readonly open: readonly string[] }> {
  const result = await replay.replay()
  if (result.replayed > 0 || result.quarantined > 0)
    roundLog.info('webhook spool replay pass', { ...result })
  const { failed, open } = await replay.unreceived()
  for (const { delivery, error } of failed) deliveryFailed(delivery, error)
  return { open }
}
