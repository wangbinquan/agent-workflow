// RFC-633 §12 — "统计暂不可用": the answer of a statistics read while its reader cannot read (a read
// Worker that ended and is being replaced, readers paused with their session, or closed). It is a
// 503: the page says the statistics are temporarily unavailable and asks again later.

import { DomainError } from '@/platform/errors/domainErrors'

export const OBSERVATION_STATISTICS_UNAVAILABLE_CODE = 'observation-statistics-unavailable'

/** Why the reader cannot read now. */
export type StatisticsUnavailableReason = 'restarting' | 'paused' | 'closed'

export function statisticsUnavailable(reason: StatisticsUnavailableReason): DomainError {
  return new DomainError(
    OBSERVATION_STATISTICS_UNAVAILABLE_CODE,
    `Statistics are temporarily unavailable (the statistics reader is ${reason})`,
    'unavailable',
    { reason },
  )
}

export function isStatisticsUnavailable(error: unknown): error is DomainError {
  return error instanceof DomainError && error.code === OBSERVATION_STATISTICS_UNAVAILABLE_CODE
}
