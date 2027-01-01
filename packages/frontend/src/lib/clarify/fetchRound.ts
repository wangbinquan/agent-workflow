// RFC-750 §5.2 — how a page fetches its round when the queue of the round asks for it
// (`ClarifyRoundOpenOptions.fetchRound`). The page shows what it brings, too.

import type { ClarifyRound } from '@agent-workflow/shared'
import type { QueryClient } from '@tanstack/react-query'
import { api } from '@/api/client'
import { CLARIFY_QUERY_KEYS } from '@/lib/query-keys'

export async function fetchClarifyRoundAgain(
  client: QueryClient,
  nodeRunId: string,
): Promise<ClarifyRound> {
  const queryKey = CLARIFY_QUERY_KEYS.detail(nodeRunId)
  // A request that is under way may have been answered before the news.
  await client.cancelQueries({ queryKey, exact: true })
  return client.fetchQuery({
    queryKey,
    // Without a signal: a query that is canceled because its page has gone would resolve with the
    // data it had before.
    queryFn: () => api.get<ClarifyRound>(`/api/clarify/${nodeRunId}`),
    staleTime: 0,
  })
}
