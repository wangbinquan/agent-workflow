// RFC-747 — a webhook that arrived and could not be taken in yet, as the settings page names it. One machine finds it in the
// spool (`webhookSpoolReplay.ts`), a hosted deployment in the inbox of the platform's events (`crewStationEventIngress.ts`).

/** What a pass leaves behind, by name: the endpoint and, in the spool, the file; in the inbox, when it arrived. */
export interface UnreceivedWebhookDeliveries {
  /** Not taken in by this pass, or set aside earlier. */
  readonly failed: readonly { readonly delivery: string; readonly error: unknown }[]
  /** Not taken in by an earlier pass, and not tried by this one. */
  readonly open: readonly string[]
}

/** Names every delivery that could not be taken in; answers with the ones that wait for another try. */
export function tellUnreceived(
  { failed, open }: UnreceivedWebhookDeliveries,
  notReceived: (delivery: string, error: unknown) => void,
): Pick<UnreceivedWebhookDeliveries, 'open'> {
  for (const { delivery, error } of failed) notReceived(delivery, error)
  return { open }
}

export const eventDeliveryName = (endpoint: string, arrivedAt: Date): string =>
  `${endpoint}, ${arrivedAt.toISOString()}`
