// RFC-304 §11.3 (T61) — where a delivery stopped, as a fact rather than a guess.
//
// The situation this exists for: an administrator says "review stopped working
// on this repository". The three other things to check all fail to answer:
//
//   the capability matrix — described the CONFIG, never whether anything ran;
//                           since RFC-741 every cell answers `retired`.
//   last trigger time     — says nothing arrived, but not whether the webhook
//                           was never sent, was sent and dropped by routing, or
//                           arrived and is queued behind a lease.
//   "send a test event"   — if it takes a shortcut past the real path, a green
//                           test proves only that the shortcut works.
//
// Each of those is a different fix — reconfigure the hook, correct the routing,
// wait or raise a quota — and without the chain the administrator is guessing
// between them.
//
// So every delivery records the step it reached. The value of the record is
// almost entirely in the FAILURE steps carrying a reason: "dropped" alone moves
// the question rather than answering it.

/** The steps a delivery passes through, in this order. */
export type DeliveryStep =
  /** The daemon received an ingress request and authenticated it. */
  | 'received'
  /** It matched a configured capability cell. */
  | 'matched'
  /** Routing chose a capability, or deliberately chose none. */
  | 'routed'
  /** Waiting on the merge-request lease or a global concurrency quota. */
  | 'queued'
  /** A round was opened and its task started. */
  | 'round'
  /** The round finished and its result reached the code host. */
  | 'published'

export type DeliveryOutcome =
  /** Still moving, or finished successfully at `step`. */
  | { kind: 'ok'; step: DeliveryStep }
  /**
   * Stopped on purpose. NOT a failure — a healthy platform drops most
   * deliveries, and colouring them red trains an administrator to ignore the
   * colour that means something is broken.
   */
  | { kind: 'dropped'; step: DeliveryStep; reason: string }
  /** Stopped because something went wrong. */
  | { kind: 'failed'; step: DeliveryStep; reason: string }
