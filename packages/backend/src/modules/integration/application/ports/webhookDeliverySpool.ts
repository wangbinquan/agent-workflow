// RFC-712 (design §2.4) — the durable spool of verified code-host deliveries that arrived while the application's work
// admission was closed (a provider switch's freeze). Host-level: one directory under the application home, shared by
// the switch's source and candidate applications, so whichever application serves afterwards replays it.

/** One prepared delivery, exactly what the normal ingress needs to prepare and verify it again on replay. */
export interface SpooledWebhookDelivery {
  readonly version: 1
  readonly provider: string
  readonly urlToken: string
  /** The endpoint the delivery verified against when it was spooled (diagnostics; replay looks it up again). */
  readonly endpointId: string
  /** The adapter's allowlisted request headers, by lower-case name (absent headers omitted). */
  readonly headers: Readonly<Record<string, string>>
  /** The raw body bytes, base64 (a GitHub signature is computed over the bytes). */
  readonly bodyBase64: string
  /** Epoch milliseconds the delivery reached the daemon. */
  readonly receivedAt: number
}

export interface WebhookDeliverySpoolEntry {
  /** Orders entries by arrival (a monotonic ULID). */
  readonly id: string
  /** The name an operator finds the entry's file by. */
  readonly file: string
  readonly delivery: SpooledWebhookDelivery
}

/** Which entry it is, without what was delivered. */
export interface SpooledWebhookName extends Pick<WebhookDeliverySpoolEntry, 'id' | 'file'> {
  /** The endpoint the delivery came to; null when the file cannot be read as a delivery. */
  readonly endpointId: string | null
}

export interface WebhookDeliverySpool {
  /** Write one delivery durably (temporary file, fsync, rename, directory fsync) and return its id. */
  write(delivery: SpooledWebhookDelivery): Promise<string>
  /**
   * Every complete entry in arrival order. An unreadable or malformed entry is reported and set aside (`failed/`), never
   * deleted — left in place it would never replay yet keep `hasEntries` true, holding every live delivery in the spool.
   */
  list(): Promise<readonly WebhookDeliverySpoolEntry[]>
  /** Remove one entry; removing an absent entry is not an error. */
  remove(id: string): Promise<void>
  /**
   * Whether at least one complete entry waits. While one does, the ingress spools live deliveries behind it too, so the
   * replay stays the only, ordered writer (design §0 item 4, design gate S1).
   */
  hasEntries(): Promise<boolean>
  /**
   * Set aside an entry the replay could not record in several consecutive passes (`failed/`, kept for an operator and
   * no longer replayed), so it stops holding back every later delivery. Quarantining an absent entry is not an error.
   */
  quarantine(id: string): Promise<void>
  /**
   * RFC-747: everything in `failed/`, in arrival order. Nothing tries it again while it lies there: an operator who moves
   * a file one level up has it replayed again; one who deletes it is done with it.
   */
  setAside(): Promise<readonly SpooledWebhookName[]>
}
