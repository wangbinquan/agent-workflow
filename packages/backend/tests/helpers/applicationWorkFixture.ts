// RFC-712: the application work admission halves the provider-session fakes and admission fixtures need.
import { createApplicationWork } from '@/platform/background/applicationWork'
import type { ApplicationWork, ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import type {
  SpooledWebhookDelivery,
  WebhookDeliverySpool,
} from '@/modules/integration/application/ports/webhookDeliverySpool'

/** RFC-713: an open application work admission for a composition that never freezes (its own instance each call). */
export function openApplicationWork(): ApplicationWork {
  return createApplicationWork().work
}

/** The application-work steps of a fake managed provider session (one admission per fake session by default). */
export function fakeSessionApplicationWork(
  control: ApplicationWorkControl = createApplicationWork().control,
) {
  return {
    closeApplicationWork: () => control.close(),
    drainApplicationWork: (deadline: number) => control.drain(deadline),
    reopenApplicationWork: () => control.reopen(),
  }
}

/** The migration admission's application-work options over one admission. */
export function fakeAdmissionApplicationWork(
  control: ApplicationWorkControl = createApplicationWork().control,
) {
  return {
    closeApplicationWork: () => control.close(),
    drainApplicationWork: ({ deadline }: { readonly deadline: number }) => control.drain(deadline),
    reopenApplicationWork: () => control.reopen(),
  }
}

/** An in-memory webhook spool for compositions whose cases never spool (and for spool-order cases). */
export function memoryWebhookDeliverySpool(): WebhookDeliverySpool & {
  readonly entries: Map<string, SpooledWebhookDelivery>
  /** Entries the replay set aside (`failed/` in the local spool). */
  readonly quarantined: Map<string, SpooledWebhookDelivery>
} {
  const entries = new Map<string, SpooledWebhookDelivery>()
  const quarantined = new Map<string, SpooledWebhookDelivery>()
  let sequence = 0
  return {
    entries,
    quarantined,
    async write(delivery) {
      sequence += 1
      const id = `M${String(sequence).padStart(25, '0')}`
      entries.set(id, delivery)
      return id
    },
    async list() {
      return [...entries.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, delivery]) => ({ id, delivery }))
    },
    async remove(id) {
      entries.delete(id)
    },
    async hasEntries() {
      return entries.size > 0
    },
    async quarantine(id) {
      const entry = entries.get(id)
      if (entry === undefined) return
      entries.delete(id)
      quarantined.set(id, entry)
    },
  }
}
