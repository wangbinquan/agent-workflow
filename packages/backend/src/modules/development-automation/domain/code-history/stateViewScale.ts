// RFC-304 §11.7 (T66) — the state view on a merge request with 80 rounds.
//
// The numbers from §11.4: 27,000 rounds per repository per half-year, ~400,000
// AI attempt rows. A state view that loads a work item's whole history is fine
// on the first day and unusable by the third month — and it degrades on exactly
// the merge requests people care most about, because the long-lived ones are
// the ones with a history worth reading.
//
// So a page carries the current round plus a window: somebody looking at a work
// item wants what just happened, and older rounds are reached deliberately,
// through the switcher. The bound is a constant rather than inlined so every
// query that applies it agrees on it.

/** Rounds fetched with a work item. */
export const ROUND_WINDOW = 20

interface WindowRequest {
  /** Total rounds the work item has. */
  total: number
  /** Zero-based index of the first round to return, newest-first. */
  offset?: number
  limit?: number
}

interface WindowResult {
  offset: number
  limit: number
  /** True when rounds exist beyond this window. */
  hasMore: boolean
  /** How many are not shown — stated so truncation is never silent. */
  hidden: number
}

/**
 * Which slice of a work item's rounds to load.
 *
 * `hidden` is returned even when zero, so a caller that renders it
 * unconditionally cannot accidentally hide the fact that it truncated. The
 * failure this prevents is a list that looks complete and is not — a reader
 * concluding a merge request had 20 rounds when it had 80.
 */
export function roundWindow(request: WindowRequest): WindowResult {
  const limit = Math.max(1, Math.min(request.limit ?? ROUND_WINDOW, ROUND_WINDOW))
  const offset = Math.max(0, request.offset ?? 0)
  const shown = Math.max(0, Math.min(limit, request.total - offset))
  const hidden = Math.max(0, request.total - offset - shown)
  return { offset, limit, hasMore: hidden > 0, hidden }
}
