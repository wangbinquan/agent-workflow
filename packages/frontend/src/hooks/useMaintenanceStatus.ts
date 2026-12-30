import { useQuery } from '@tanstack/react-query'
import { ReadMaintenanceStatusSchema } from '@agent-workflow/shared'
import { api } from '@/api/client'

export const MAINTENANCE_STATUS_QUERY_KEY = ['maintenance', 'status'] as const

/** The background maintenance, and every background job that keeps failing (RFC-747), read again every five seconds. */
export function useMaintenanceStatus() {
  return useQuery({
    queryKey: MAINTENANCE_STATUS_QUERY_KEY,
    queryFn: async ({ signal }) =>
      ReadMaintenanceStatusSchema.parse(
        await api.get<unknown>('/api/maintenance/status', undefined, signal),
      ),
    refetchInterval: 5_000,
  })
}
