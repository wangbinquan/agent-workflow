// Approving or rejecting a candidate. The cards of the queue and the comparison each hold their
// own, so that a refusal is shown where the click was.

import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Memory, MemoryCandidatePromote } from '@agent-workflow/shared'
import { api, type ApiError } from '@/api/client'
import { broadSurface, MEMORY_QUERY_KEYS } from '@/hooks/useMemoryWs'

export function usePromoteCandidate() {
  const qc = useQueryClient()
  return useMutation<Memory, ApiError, { id: string; body: MemoryCandidatePromote }>({
    mutationFn: async ({ id, body }) => {
      const res = await api.post<{ memory: Memory }>(
        `/api/memories/${encodeURIComponent(id)}/promote`,
        body,
      )
      return res.memory
    },
    // After a refusal as well: it says that what the page shows is no longer so.
    onSettled: (_memory, _error, { id, body }) => {
      const named = body.action === 'approve_and_supersede' ? [id, ...body.supersedeIds] : [id]
      for (const queryKey of [...broadSurface(), ...named.map(MEMORY_QUERY_KEYS.detail)]) {
        void qc.invalidateQueries({ queryKey })
      }
    },
  })
}
