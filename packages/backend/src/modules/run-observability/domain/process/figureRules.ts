// RFC-633 §8.3 (T4) — canonical figure rules table (`OBSERVATION_FIGURE_RULES`).
//
// Every statistic rendered on the observation page is declared here once with its sample grain,
// eligibility filter, aggregation method, part-restriction behavior, and reference implementation
// in the in-memory engine so SQL queries and oracle parity tests stay locked to one specification.

export type ObservationFigureCategory =
  | 'unit-sample'
  | 'usage-and-runs'
  | 'part-rule'
  | 'gate'
  | 'hints-and-detail'
  | 'trend'
  | 'type-extra'
  | 'invoked'
  | 'note'

export interface ObservationFigureRule {
  readonly id: string
  readonly category: ObservationFigureCategory
  readonly sample: string
  readonly filter: string
  readonly aggregation: string
  readonly partRule: string
  readonly reference: string
}

export const OBSERVATION_FIGURE_RULES: readonly ObservationFigureRule[] = [
  // --- Unit samples (design §8.3) ---
  {
    id: 'unit.count',
    category: 'unit-sample',
    sample: 'units',
    filter:
      'unit grain: all units in scope; part grain: units with any fact inside the active part',
    aggregation: 'COUNT(DISTINCT unit_id)',
    partRule: 'restricted by active part(s)',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.statuses',
    category: 'unit-sample',
    sample: 'status counts',
    filter: 'all units in scope',
    aggregation: 'COUNT per ProjectedUnitStatus',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.lead-ms',
    category: 'unit-sample',
    sample: 'lead time P50 / P90 / mean',
    filter: 'succeeded units only',
    aggregation: 'orderedRank(0.5, 0.9) and SUM/n over lead_ms',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.time-split',
    category: 'unit-sample',
    sample: 'time split (auto, wait by gate kind, other)',
    filter: 'succeeded units with auto_ms IS NOT NULL',
    aggregation: 'SUM(lead_ms, auto_ms, wait_ms, other_ms, unit-wait.n_wait_ms)',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.per-unit-usage',
    category: 'unit-sample',
    sample: 'per-unit token & cost average',
    filter: 'ended units with has_usage_record = TRUE',
    aggregation: 'SUM(tokens, cost_nano) / COUNT(sample)',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.first-pass',
    category: 'unit-sample',
    sample: 'first-pass rate',
    filter: 'succeeded units with first_pass IS NOT NULL (digital-employee judged by own revision)',
    aggregation: 'SUM(first_pass = TRUE) / COUNT(sample)',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.interventions',
    category: 'unit-sample',
    sample: 'human interventions per ended unit',
    filter: 'ended units only',
    aggregation: 'SUM(own_gate_rounds, manual_retries, intervention_ops) / COUNT(ended)',
    partRule: 'empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },
  {
    id: 'unit.causes-system-stability',
    category: 'unit-sample',
    sample: 'cause split, system work split, stability counters',
    filter: 'all units in scope',
    aggregation:
      'SUM across slices, executions, recoveries, manual retries, limit cancels, repairs',
    partRule: 'causes/system restricted by active part(s); stability empty at part grain',
    reference: 'domain/process/measures.ts:addUnitSamples',
  },

  // --- Usage & executions ---
  {
    id: 'usage.totals',
    category: 'usage-and-runs',
    sample: 'tokens, cost, call counts',
    filter:
      'all projected unit calls + live running/unabsorbed calls via call-place + platform calls',
    aggregation: 'SUM across projected unit/slices + live calls + platform totals',
    partRule: 'model parts read model-slice; other parts read call-slice',
    reference: 'domain/process/measures.ts:measuresOf',
  },
  {
    id: 'runs.counts',
    category: 'usage-and-runs',
    sample: 'run count, ended, failed, retries, interrupted, run duration P50/P90',
    filter: 'all units in scope (duration P50/P90: succeeded units with runs > 0)',
    aggregation: 'SUM of executions or calls; orderedRank over per-unit active/call duration',
    partRule: 'agent/model/system parts count calls; wrapper stage counts own wrapper invocations',
    reference: 'domain/process/parts.ts:partSpecOf',
  },

  // --- Part rules ---
  {
    id: 'part.stage',
    category: 'part-rule',
    sample: 'stage and nested wrapper subtree',
    filter: 'stages under stage key from newest capability definition catalog',
    aggregation: 'executions/runs/slices/gates/wrappers/invoked matching stage set',
    partRule: 'wrapper stage counts own invocations; review gates include relatedStageKey',
    reference: 'domain/process/parts.ts:restrictToPart',
  },
  {
    id: 'part.agent-model-system',
    category: 'part-rule',
    sample: 'agent, model, and system-work slices',
    filter: 'call-slice / model-slice matching key; model rows overlap (countsAdditive = false)',
    aggregation: 'SUM over matching slices; derived runs/gates from matching slices',
    partRule: 'agent keeps related review/clarify gates; model and system keep no gates',
    reference: 'domain/process/parts.ts:restrictToPart',
  },
  {
    id: 'part.cause',
    category: 'part-rule',
    sample: 'execution cause group',
    filter: 'executions, runs, and slices mapped via PROCESS_CAUSE_GROUP_OF',
    aggregation: 'SUM over matching executions and slices; failure codes from kept runs',
    partRule: 'keeps no human gates',
    reference: 'domain/process/parts.ts:restrictToPart',
  },
  {
    id: 'part.failure-codes',
    category: 'part-rule',
    sample: 'top 10 failure codes per scope & leading failure code per stage row',
    filter: 'failed runs with non-null failure code',
    aggregation: 'COUNT grouped by code, top 10 descending',
    partRule:
      'stage reads failure-code rows; agent/model/cause recompute from kept runs; system none',
    reference: 'domain/process/measures.ts:measuresOf',
  },
  {
    id: 'part.two-part-overlay',
    category: 'part-rule',
    sample: 'breakdown under active "only" part filter',
    filter: 'unit restricted by active part first, then intersected with breakdown dimension value',
    aggregation: 'multiset union across breakdown rows (a unit may appear in multiple rows)',
    partRule: 'combinedSpecOf([onlySpec, dimensionSpec])',
    reference: 'domain/process/breakdown.ts:partRows',
  },

  // --- Gates ---
  {
    id: 'gate.rounds',
    category: 'gate',
    sample: 'review, clarify, mindmap, completion, plan-confirm, people',
    filter: 'own (non-inherited), closed, non-void gate rounds across all unit statuses',
    aggregation:
      'wait = closedAt - openedAt; response/handling/rework per round; ratios & per-person medians',
    partRule:
      'follows "only" filter (unit, stage subtree, agent related stages; none for cause/model/system)',
    reference: 'domain/process/gateSummary.ts',
  },

  // --- Hints & capability detail ---
  {
    id: 'hints.across-capabilities',
    category: 'hints-and-detail',
    sample: 'automated diagnostic hints',
    filter: 'capabilities with >= 5 units in scope; ignores active "only" part filter',
    aggregation:
      'at most 1 hint per rule, up to 4 hints total, cached per minute per capability version',
    partRule: 'does not follow "only" part filter',
    reference: 'domain/process/hints.ts:hintsAcrossCapabilities',
  },

  // --- Trend ---
  {
    id: 'trend.buckets',
    category: 'trend',
    sample: 'time-series buckets (1h, 3h, day, week)',
    filter: 'units bucketed by started_at aligned to viewer tzOffset (week starts Monday)',
    aggregation: '16 metrics per bucket point + weekly RFC-616 capability detail trend',
    partRule: 'follows active part(s) and scope filters',
    reference: 'domain/process/buckets.ts',
  },

  // --- Type extras ---
  {
    id: 'extra.wrappers-and-stage-waits',
    category: 'type-extra',
    sample:
      'loop iterations/cap rate, fanout shard failure rate, per-stage wait, mindmap follow-up calls',
    filter: 'wrapper, stage-wait, and mindmap-call fact rows',
    aggregation: 'MAX/AVG/ratio against newest workflow definition limits and categories',
    partRule: 'capability detail ignores "only" part filter',
    reference: 'domain/process/stageSummary.ts',
  },
  {
    id: 'extra.workgroup',
    category: 'type-extra',
    sample:
      'workgroup rounds, member dispatch, roster, human messages, delivery waits, actor split',
    filter: 'wg-round, wg-member, wg-roster facts (raw vs folded member variant by viewer scope)',
    aggregation: 'SUM/AVG/orderedRank over projected workgroup facts',
    partRule: 'capability detail ignores "only" part filter',
    reference: 'application/process/kinds/workgroup.ts',
  },
  {
    id: 'extra.digital-employee',
    category: 'type-extra',
    sample: 'employee outcomes, blocks, approvals, work-item rounds, cycle split',
    filter:
      'de-round, de-block, de-approval facts (each case judged by own revision; catalog from newest)',
    aggregation: 'SUM/ratio/orderedRank over projected employee facts',
    partRule: 'capability detail ignores "only" part filter',
    reference: 'application/process/kinds/employee.ts',
  },

  // --- Invoked tasks ---
  {
    id: 'invoked.tasks',
    category: 'invoked',
    sample: 'tasks invoked by units',
    filter:
      'summary excludes tasks that are themselves units in scope; stage row keeps all invoked tasks',
    aggregation: 'deduplicated by invoked task id (earliest seq stage wins), summed once per task',
    partRule: 'only stage part keeps invoked tasks',
    reference: 'domain/process/unitView.ts',
  },

  // --- Data note ---
  {
    id: 'note.coverage-and-quality',
    category: 'note',
    sample:
      'units, unitsWithoutUsage, unitsWithoutRuntime, runsWithoutCause, coverage, lag, failedUnits',
    filter: 'all units in scope + projection coverage/backlog state',
    aggregation: 'COUNT over observation_units + coverage/backlog metadata',
    partRule: 'unit-level scope counts before part filtering',
    reference: 'application/statistics/summary.ts',
  },
] as const
