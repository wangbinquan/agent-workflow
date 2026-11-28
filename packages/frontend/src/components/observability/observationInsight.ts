// RFC-630 proposal §5.3 (human, one capability) — the data of the text-theme analysis card: the
// newest analysis of one capability's texts over a time range, and asking for a new one. Carried
// over from process-metrics/ProcessInsights.tsx and processClient.ts; the two endpoints are
// unchanged (`observationStatsApi.insight` / `requestInsight`).
//
// The analysis is the only part of the page that calls a model, so it never runs by itself: the
// view is read once, and polled only while an analysis is queued or running.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  ProcessInsightAccepted,
  ProcessInsightView,
  ProcessSubjectKind,
} from '@agent-workflow/shared'
import { OBSERVATION_STATS_QUERY, observationStatsApi } from './observationClient'
import { observationRetry } from './observationQueries'

/** How often the page asks whether a queued or running analysis has finished. */
export const OBSERVATION_INSIGHT_POLL_MS = 2_000

export interface ObservationInsightArgs {
  readonly kind: ProcessSubjectKind
  /** The capability id; `-` for units without a source. */
  readonly capabilityId: string
  readonly window: { readonly from: number; readonly to: number }
}

export function observationInsightKey(args: ObservationInsightArgs) {
  return [
    ...OBSERVATION_STATS_QUERY,
    'insight',
    args.kind,
    args.capabilityId,
    args.window.from,
    args.window.to,
  ] as const
}

/** The newest analysis the viewer may see, watched while one is in flight. */
export function useObservationInsight(args: ObservationInsightArgs) {
  return useQuery<ProcessInsightView>({
    queryKey: observationInsightKey(args),
    queryFn: ({ signal }) =>
      observationStatsApi.insight(args.kind, args.capabilityId, args.window, signal),
    // A 4xx (an unknown capability, nothing to analyse) is an answer, as for the statistics.
    retry: observationRetry,
    // The statistics never poll; only an analysis in flight is watched.
    refetchInterval: (query) => (query.state.data?.active ? OBSERVATION_INSIGHT_POLL_MS : false),
  })
}

/** Ask for a new analysis; the view is read again once the request is accepted. */
export function useRequestObservationInsight(args: ObservationInsightArgs) {
  const client = useQueryClient()
  return useMutation<ProcessInsightAccepted>({
    mutationFn: () => observationStatsApi.requestInsight(args.kind, args.capabilityId, args.window),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: observationInsightKey(args) })
    },
  })
}
