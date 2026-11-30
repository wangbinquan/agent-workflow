// RFC-633 §8.3 — the workgroup kind of a summary read from the projection: the member catalogue
// (design §2.2 #6), the workgroup's own summary (`kinds/workgroup.ts` `workgroupSummary`, RFC-616's
// shape), its hints, and the columns only workgroups have on a breakdown by capability. Every
// number is summed in SQL over every unit of the scope (`WorkgroupQueries`) and finished here by
// the rules of the in-memory engine.
//
//   - the catalogue: the rosters of the window's units, newest unit first, before a run-attribute
//     filter; a member is named by the newest roster that lists it, a nameless leader by the newest
//     roster that names it; the stages the units' facts refer to are met in between, unit by unit;
//   - the mode: the newest unit's that has one, after the filter (#5);
//   - the members, rounds, budget and the people's share: `memberRows`, `roundRows`,
//     `workgroupSummary`, over the units after the filter, in the viewer's view (#7).

import {
  PROCESS_SYSTEM_STAGES,
  PROCESS_UNATTRIBUTED_STAGE,
  type ObservationCapabilityExtra,
  type ProcessClarifySummary,
  type ProcessDecisionGate,
  type ProcessHint,
  type ProcessMemberRole,
  type ProcessMetricId,
  type ProcessSystemStage,
  type ProcessTimeSplit,
  type ProcessWorkgroupActorSlice,
  type ProcessWorkgroupMemberRow,
  type ProcessWorkgroupRoundRow,
  type ProcessWorkgroupSummary,
} from '@agent-workflow/shared'
import type { HintFacts } from '../../domain/process/hints'
import { hintsOf } from '../../domain/process/hints'
import {
  EMPTY_QUANTILE,
  statOfQuantile,
  type MeasureAggregates,
} from '../../domain/process/measureAggregates'
import { UNIT_MEASURES } from '../../domain/process/measures'
import type { ProcessStage } from '../../domain/process/model'
import { stageRowsOfAggregates } from '../../domain/process/stageSummary'
import { systemStage } from '../../domain/process/stages'
import { ratio } from '../../domain/process/stats'
import { HUMANS_STAGE, LEADER_STAGE } from '../process/kinds/workgroup'
import { clarifyHintFacts, stageHintFacts, topWaitOf } from '../process/summaryBase'
import {
  EMPTY_AGGREGATES,
  baseSummaryOf,
  commonMetricsOf,
  timeSplitOfAggregates,
  waitShareOfAggregates,
} from './baseSummary'
import type { KindInput, KindStatistics } from './kinds'
import type { StageTotalsResult } from './projectionQueries'
import type {
  WorkgroupMemberSums,
  WorkgroupQueries,
  WorkgroupRosterRead,
  WorkgroupRoundsRead,
  WorkgroupUnitSums,
} from './workgroupQueriesPort'

export interface WorkgroupCatalogue {
  /** Leader, members and other stages seen, in the order the in-memory engine meets them. */
  readonly stages: readonly ProcessStage[]
  /** Role and role note by member stage (`WorkgroupCapabilityLoad.members`). */
  readonly members: ReadonlyMap<
    string,
    { readonly role: ProcessMemberRole; readonly roleNote: string | null }
  >
}

/**
 * Design §2.2 #6 — the member catalogue, rebuilt from where each stage is first met
 * (`loadWorkgroupUnits`): a roster member takes the name and note of the newest roster listing it,
 * the leader the newest real name any roster gives it; a stage the facts refer to first is named
 * by its key; platform work keeps its own kind, after every member.
 */
export function workgroupCatalogueOf(read: WorkgroupRosterRead): WorkgroupCatalogue {
  const first = [...read.occurrences].sort(
    (a, b) => a.unitRank - b.unitRank || a.part - b.part || a.position - b.position,
  )
  const stages: ProcessStage[] = []
  const members = new Map<string, { role: ProcessMemberRole; roleNote: string | null }>()
  const note = (key: string, label: string, role: ProcessMemberRole, roleNote: string | null) => {
    stages.push({
      key,
      label,
      kind: role === 'unattributed' ? 'unattributed' : role,
      parentKey: null,
      order: stages.length,
      removed: false,
    })
    members.set(key, { role, roleNote })
  }
  // A leader noted without a name (or under its own key) takes the newest name a roster gives it.
  const leaderLabel = (name: string | null) =>
    name !== null && name !== LEADER_STAGE ? name : (read.leaderName ?? LEADER_STAGE)
  for (const entry of first) {
    const key = entry.stage
    if (entry.part === 0) {
      if (key === LEADER_STAGE) note(key, leaderLabel(entry.displayName), 'leader', entry.roleNote)
      else if (key === HUMANS_STAGE) note(key, key, 'member-human', null)
      else
        note(
          key,
          entry.displayName ?? entry.agentName ?? entry.memberId ?? key,
          entry.memberType === 'human' ? 'member-human' : 'member-agent',
          entry.roleNote,
        )
      continue
    }
    if ((PROCESS_SYSTEM_STAGES as readonly string[]).includes(key))
      stages.push(systemStage(key as ProcessSystemStage, 1_000_000 + stages.length))
    else if (key === LEADER_STAGE) note(key, leaderLabel(null), 'leader', null)
    else note(key, key, key === PROCESS_UNATTRIBUTED_STAGE ? 'unattributed' : 'member-agent', null)
  }
  return { stages, members }
}

/** `workgroupMetrics` from the sums. */
export function workgroupMetricsOf(
  sums: WorkgroupUnitSums,
): Partial<Record<ProcessMetricId, number | null>> {
  return {
    roundsPerUnit: sums.roundsUnits > 0 ? sums.roundsSum / sums.roundsUnits : null,
    roundCapRate: ratio(sums.capped, sums.ended),
    assignmentsPerUnit: sums.ended > 0 ? sums.assignments / sums.ended : null,
    coordinationShare: ratio(sums.ledLeaderTokens, sums.ledTokens),
    protocolRetryRate: ratio(sums.protocolRetries, sums.hostRuns),
  }
}

/** `workgroupCapabilityExtra` from the sums. */
export function workgroupCapabilityExtraOf(sums: WorkgroupUnitSums): ObservationCapabilityExtra {
  const metrics = workgroupMetricsOf(sums)
  return {
    mode: sums.newestMode,
    roundsPerUnit: metrics.roundsPerUnit ?? null,
    assignmentsPerUnit: metrics.assignmentsPerUnit ?? null,
    coordinationShare: metrics.coordinationShare ?? null,
  }
}

/** `roundRows`: one row per round up to the last any unit reached. */
export function workgroupRoundRowsOf(read: WorkgroupRoundsRead): ProcessWorkgroupRoundRow[] {
  const last = [...read.unitsByRounds.keys()].reduce((max, rounds) => Math.max(max, rounds), 0)
  const rows: ProcessWorkgroupRoundRow[] = []
  for (let round = 1; round <= last; round++) {
    let reached = 0
    for (const [rounds, units] of read.unitsByRounds) if (rounds >= round) reached += units
    const sums = read.rounds.get(round)
    const tokens = sums?.tokens ?? 0
    rows.push({
      round,
      units: reached,
      assignmentsMean: ratio(sums?.assignments ?? 0, reached),
      durationMs:
        sums === undefined || sums.durationUnits === 0
          ? null
          : Math.round(sums.durationSum / sums.durationUnits),
      tokens: reached ? Math.round(tokens / reached) : null,
      leaderTokenShare: ratio(sums?.leaderTokens ?? 0, tokens),
    })
  }
  return rows
}

/** `actorSlices`: every unit's tokens by who spent them. */
export function workgroupActorsOf(
  read: Awaited<ReturnType<WorkgroupQueries['actors']>>,
  hasLeader: boolean,
): ProcessWorkgroupActorSlice[] {
  return (['leader', 'member', 'system', 'unattributed'] as const)
    .map((actor) => ({
      actor,
      tokens: read.get(actor)?.tokens ?? 0,
      costNano: read.get(actor)?.costNano ?? 0,
    }))
    .filter(
      (slice) =>
        slice.tokens > 0 || slice.actor === 'member' || (slice.actor === 'leader' && hasLeader),
    )
}

/** `memberRows`: the catalogue's stages outside platform work, with what each member did. */
export function workgroupMemberRowsOf(input: {
  readonly catalogue: WorkgroupCatalogue
  readonly stages: readonly ProcessStage[]
  readonly totals: StageTotalsResult
  readonly members: ReadonlyMap<string, WorkgroupMemberSums>
  readonly deliveries: Awaited<ReturnType<WorkgroupQueries['deliveries']>>
}): ProcessWorkgroupMemberRow[] {
  const rows = stageRowsOfAggregates({
    stages: input.stages,
    totals: input.totals.totals,
    allTokens: input.totals.allTokens,
    wrappers: input.totals.wrappers,
  })
  return rows
    .filter((row) => !row.key.startsWith('system:'))
    .map((row): ProcessWorkgroupMemberRow => {
      const member = input.catalogue.members.get(row.key)
      const role: ProcessMemberRole =
        member?.role ?? (row.key === PROCESS_UNATTRIBUTED_STAGE ? 'unattributed' : 'member-agent')
      const sums = input.members.get(row.key)
      const present = sums?.present ?? 0
      return {
        key: row.key,
        name: typeof row.label === 'string' && row.label !== row.key ? row.label : null,
        role,
        roleNote: member?.roleNote ?? null,
        assignmentsPerUnit: role === 'leader' ? null : ratio(sums?.assignments ?? 0, present),
        durationMs: row.durationMs,
        tokensPerUnit: role === 'member-human' ? null : row.tokensPerUnit,
        failureRate: row.failureRate,
        protocolRetryRate: ratio(
          sums?.protocolRetries ?? 0,
          input.totals.totals.get(row.key)?.runs ?? 0,
        ),
        clarifyPerUnit: ratio(sums?.clarifyRounds ?? 0, present),
        deliveryMs: statOfQuantile(input.deliveries.byStage.get(row.key) ?? EMPTY_QUANTILE),
      }
    })
    .filter(
      (row) =>
        row.role === 'leader' ||
        row.role === 'member-human' ||
        row.durationMs.n > 0 ||
        (row.assignmentsPerUnit ?? 0) > 0 ||
        (row.tokensPerUnit ?? 0) > 0,
    )
}

/** The hints of one workgroup (`workgroupSummary`'s `hintsOf` call). */
function workgroupHints(input: {
  readonly aggregates: MeasureAggregates
  readonly time: ProcessTimeSplit
  readonly metrics: Partial<Record<ProcessMetricId, number | null>>
  readonly totals: StageTotalsResult
  readonly gates: HintFacts['gates']
  readonly clarify: ProcessClarifySummary | null
  readonly completion: ProcessDecisionGate | null
  readonly deliveries: Awaited<ReturnType<WorkgroupQueries['deliveries']>>
}): ProcessHint[] {
  const { aggregates, time } = input
  const topWait = topWaitOf(time)
  const deliveryWait = time.waits.find((wait) => wait.kind === 'delivery')?.ms ?? 0
  const delivery = statOfQuantile(input.deliveries.all)
  const completion = input.completion
  return hintsOf({
    kind: 'workgroup',
    units: aggregates.units,
    succeededUnits: aggregates.statuses.succeeded,
    waitShare: waitShareOfAggregates(aggregates),
    topWaitKind: topWait.kind,
    topWaitShare: topWait.share,
    gates: input.gates,
    stages: stageHintFacts(input.totals.totals),
    reworkTokenShare: null,
    reworkTokens: 0,
    reworkCostNano: 0,
    clarify: clarifyHintFacts(input.clarify),
    firstPassRate: commonMetricsOf(aggregates).firstPassRate ?? null,
    firstPassUnits: aggregates.firstPass.sample,
    coordinationShare: input.metrics.coordinationShare ?? null,
    completion:
      completion === null
        ? null
        : {
            rounds: completion.rounds,
            rejectRate: completion.rejectRate,
            extraRounds: completion.extraRoundsAfterReject,
          },
    delivery:
      delivery.n === 0
        ? null
        : { p50: delivery.p50, waitShare: time.leadMs ? deliveryWait / time.leadMs : null },
    blocked: null,
  })
}

const HINT_GATES = ['delivery', 'completion', 'plan-confirm', 'clarify'] as const

/** The workgroup kind, reading the projection through its queries. */
export function createWorkgroupStatistics(queries: WorkgroupQueries): KindStatistics {
  // One read of the rosters per summary: the catalogue and the members' roles come from it.
  const catalogues = new WeakMap<KindInput, Promise<WorkgroupCatalogue>>()
  const catalogueOf = (input: KindInput): Promise<WorkgroupCatalogue> => {
    let found = catalogues.get(input)
    if (found === undefined) {
      // The window's units before a run-attribute filter (`loadWorkgroupUnits` reads the load).
      found = queries.roster(input.unfiltered).then(workgroupCatalogueOf)
      catalogues.set(input, found)
    }
    return found
  }
  const sumsOf = async (scope: KindInput['scope']) =>
    (await queries.unitSums(scope, 'none')).get('')!

  return {
    async stages(input) {
      return (await catalogueOf(input)).stages
    },

    async detail(input, stages) {
      const { scope, asOf } = input
      const projection = input.queries
      const [catalogue, sums, baselineSums, totals, members, deliveries, actors, rounds] =
        await Promise.all([
          catalogueOf(input),
          sumsOf(scope),
          input.baseline === null ? Promise.resolve(null) : sumsOf(input.baseline),
          projection.stageTotals({ scope, asOf, loops: new Map() }),
          queries.members(scope),
          queries.deliveries(scope),
          queries.actors(scope, asOf),
          queries.rounds(scope),
        ])
      const metrics = workgroupMetricsOf(sums)
      const [result, gates, gateHints] = await Promise.all([
        baseSummaryOf({
          queries: projection,
          frame: input.frame,
          scope,
          baseline: input.baseline,
          metrics,
          baselineMetrics: baselineSums === null ? null : workgroupMetricsOf(baselineSums),
          hints: [],
          // A workgroup has no revision picker (`revisionUnits: []`).
          revisionScopes: [],
        }),
        projection.gateDetails({ scope, parts: [], asOf, people: input.people, units: sums.units }),
        projection.gateHintFacts(scope, asOf, HINT_GATES),
      ])
      const { base } = result
      const hints = workgroupHints({
        aggregates: result.current,
        time: base.time,
        metrics,
        totals,
        gates: gateHints,
        clarify: gates.clarify,
        completion: gates.completion,
        deliveries,
      })
      const mode = sums.newestMode
      const ended = sums.ended
      const clarify = gates.clarify
      const detail: ProcessWorkgroupSummary = {
        ...base,
        hints,
        kind: 'workgroup',
        mode,
        actors: workgroupActorsOf(actors, sums.ledUnits > 0),
        rounds: mode === 'leader_worker' ? workgroupRoundRowsOf(rounds) : [],
        budget:
          sums.freeCollab.units === 0
            ? null
            : {
                usedMean: sums.freeCollab.usedRuns / sums.freeCollab.units,
                limitMean:
                  sums.freeCollab.limitUnits > 0
                    ? sums.freeCollab.limitSum / sums.freeCollab.limitUnits
                    : null,
              },
        assignmentSources: {
          leader: ratio(sums.sources.leader, ended),
          human: ratio(sums.sources.human, ended),
          self: ratio(sums.sources.self, ended),
        },
        members: workgroupMemberRowsOf({ catalogue, stages, totals, members, deliveries }),
        human: {
          messagesPerUnit: ratio(sums.humanMessages, ended),
          directAssignmentsPerUnit: ratio(sums.sources.human, ended),
          configChangesPerUnit: ratio(sums.configChanges, ended),
          deliveryMs: statOfQuantile(deliveries.all),
        },
        completion: gates.completion,
        planConfirm: gates.planConfirm,
        clarify,
        clarifyByAsker:
          clarify === null
            ? null
            : {
                leader: ratio(sums.clarify.leader, ended),
                member: ratio(sums.clarify.member, ended),
              },
      }
      return { detail, hints }
    },

    async hints(input) {
      const { scope, asOf } = input
      const projection = input.queries
      const [sums, totals, deliveries, samples, gates, gateHints] = await Promise.all([
        sumsOf(scope),
        projection.stageTotals({ scope, asOf, loops: new Map() }),
        queries.deliveries(scope),
        projection.samples({
          scope,
          parts: [],
          spec: UNIT_MEASURES,
          grouping: { kind: 'none' },
          asOf,
        }),
        projection.gateDetails({ scope, parts: [], asOf, people: false, units: 0 }),
        projection.gateHintFacts(scope, asOf, HINT_GATES),
      ])
      const aggregates = samples.groups.get('') ?? EMPTY_AGGREGATES
      return workgroupHints({
        aggregates,
        time: timeSplitOfAggregates(aggregates),
        metrics: workgroupMetricsOf(sums),
        totals,
        gates: gateHints,
        clarify: gates.clarify,
        completion: gates.completion,
        deliveries,
      })
    },

    async capabilityExtras(_queries, scope) {
      const sums = await queries.unitSums(scope, 'capability')
      return new Map([...sums].map(([key, value]) => [key, workgroupCapabilityExtraOf(value)]))
    },
  }
}
