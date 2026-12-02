// RFC-633 §8 — the one port the summary reads the projection through. Infrastructure implements
// it in SQL (`infrastructure/statistics/statisticsQueries.ts`); application code never touches a
// table (`rfc616-process-metrics-boundaries`).

import type { ObservationGateDetails, ProcessGateKind } from '@agent-workflow/shared'
import type { HintFacts } from '../../domain/process/hints'
import type { StageAggregates, StageWrapperAggregates } from '../../domain/process/stageSummary'
import type { ProjectedDefinitionRow } from '../../domain/projection/rows'
import type {
  CandidateKey,
  InvokedTotals,
  PartRestriction,
  SampleQuery,
  SampleResult,
  ScopeAlert,
  ScopeNote,
  ScopeUnitRef,
  StageRowRestriction,
  StatisticsScope,
} from './ports'

export interface StageTotalsResult {
  readonly totals: ReadonlyMap<string, StageAggregates>
  readonly allTokens: number
  readonly wrappers: ReadonlyMap<string, StageWrapperAggregates>
}

export interface StageReferencesResult {
  readonly referenced: readonly string[]
  readonly executed: readonly string[]
}

export interface ProjectionQueries {
  samples(query: SampleQuery): Promise<SampleResult>
  stageTotals(input: {
    readonly scope: StatisticsScope
    readonly asOf: number
    readonly loops: ReadonlyMap<
      string,
      { readonly maxIterations: number | null; readonly continuesAtCap: boolean }
    >
    /** Hint-only mode: skips stage quantiles, token joins, waits, and fanout aggregates. */
    readonly hintsOnly?: boolean
  }): Promise<StageTotalsResult>
  stageReferences(scopes: readonly StatisticsScope[]): Promise<StageReferencesResult>
  gateDetails(input: {
    readonly scope: StatisticsScope
    readonly parts: readonly PartRestriction[]
    readonly asOf: number
    readonly people: boolean
    readonly units: number
    /** Configured mindmap top-level categories per stage from the scope's newest workflow definitions. */
    readonly mindmapCategories?: Readonly<Record<string, readonly string[]>>
    /** Hint-only mode: computes only `clarify` and skips `review`, `mindmap`, decision gates, and `people`. */
    readonly clarifyOnly?: boolean
  }): Promise<ObservationGateDetails>
  gateHintFacts(
    scope: StatisticsScope,
    asOf: number,
    kinds: readonly ProcessGateKind[],
  ): Promise<HintFacts['gates']>
  invoked(input: {
    readonly scope: StatisticsScope
    readonly stageKeys: readonly string[] | null
    readonly excludeScopeUnits: boolean
    readonly stageRows?: readonly StageRowRestriction[]
  }): Promise<{
    readonly total: InvokedTotals | null
    readonly byRow: ReadonlyMap<string, InvokedTotals>
  }>
  resolvedAlerts(
    scope: StatisticsScope,
    page: { readonly offset: number; readonly limit: number },
  ): Promise<{ readonly items: readonly ScopeAlert[]; readonly total: number }>
  revisions(scopes: readonly StatisticsScope[]): Promise<{ revision: number; units: number }[]>
  note(scope: StatisticsScope): Promise<ScopeNote>
  newestUnits(scope: StatisticsScope, limit: number): Promise<readonly ScopeUnitRef[]>
  capabilityGroups(
    scope: StatisticsScope,
  ): Promise<readonly { readonly units: number; readonly newest: ScopeUnitRef }[]>
  candidateKeys(input: {
    readonly scope: StatisticsScope
    readonly parts: readonly PartRestriction[]
    readonly dimension: 'agent' | 'model' | 'system'
    readonly asOf: number
  }): Promise<readonly CandidateKey[]>
  attributeKeys(
    scope: StatisticsScope,
    kind: 'origin' | 'owner' | 'version',
  ): Promise<readonly string[]>
  definitions(
    keys: readonly Pick<ProjectedDefinitionRow, 'subjectKind' | 'subjectId' | 'revision'>[],
  ): Promise<readonly ProjectedDefinitionRow[]>
  attributeCounts(
    scope: StatisticsScope,
    kind: 'origin' | 'owner' | 'version',
  ): Promise<ReadonlyMap<string, number>>
  endedGateRounds(scope: StatisticsScope): Promise<ReadonlyMap<string, number>>
}
