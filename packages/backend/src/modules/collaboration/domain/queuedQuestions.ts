/**
 * It was sent and held back, since its node or one in front of it is not through yet. It goes by itself afterwards, and nobody
 * has anything to do for it (RFC-120 §18.5). Whoever takes it out of 待下发 takes the sending back.
 */
export function goesByItself(entry: {
  readonly dispatchedAt: number | null
  readonly stagedAt: number | null
  readonly autoDispatchDeferredAt: number | null
}): boolean {
  return (
    entry.autoDispatchDeferredAt !== null && entry.dispatchedAt === null && entry.stagedAt !== null
  )
}
