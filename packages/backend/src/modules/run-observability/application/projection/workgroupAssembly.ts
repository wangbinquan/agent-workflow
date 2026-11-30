// RFC-633 §4 step 2 — workgroup tasks, assembled for the projection by `loadWorkgroupUnits` (the
// in-memory engine's own loader), with the calls as they had ended at the snapshot.
//
// A workgroup's facts have two views (design §2.2 #7): as an account that may read every task sees
// them, and with the human members folded into `member-human`, as any other account sees them. The
// loader is run once per view over the same reads (`cachedSources`: the second run reads nothing),
// and the projector writes the rows that differ once per view.
//
// What depends on more than one unit is not decided here: the member catalogue is rebuilt when it is
// read from the `wg-roster` rows of the window's units (design §2.2 #6), the mode a page names is
// the newest unit's (`workgroup_mode`, #5). The rows' layout is `workgroupQueriesPort.ts`.

import type {
  ProcessTaskUnitRow,
  ProcessWorkgroupRosterRow,
} from '@/platform/contracts/processFacts'
import type { KindFactInput } from '../../domain/projection/flatten'
import { stableJson } from '../../domain/projection/rowDiff'
import type { FactValues } from '../../domain/projection/rows'
import {
  HUMANS_STAGE,
  LEADER_STAGE,
  isLed,
  loadWorkgroupUnits,
  memberStage,
  type WorkgroupUnitExtras,
} from '../process/kinds/workgroup'
import { chunked, type ProcessSources } from '../process/sources'
import {
  WG_CAPPED,
  WG_MEMBER,
  WG_MEMBER_ROW_PREFIX,
  WG_ROOM,
  WG_ROOM_ROW,
  WG_ROSTER,
  WG_ROUND,
  WG_SOURCE,
  WG_SOURCE_ROW_PREFIX,
  WG_UNIT,
  WG_UNIT_ROW,
} from '../statistics/workgroupQueriesPort'
import type { TaskKindAssembler, UnitAssembly } from './assembly'
import { terminalAtOf } from './workflowAssembly'

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as { readonly then?: unknown }).then === 'function'

/** A port whose reads are remembered by their arguments. */
function remembered<T extends object>(port: T): T {
  const memo = new Map<string, unknown>()
  return new Proxy(port, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const key = `${String(property)}\u0000${stableJson(args)}`
        if (memo.has(key)) return memo.get(key)
        const result: unknown = (value as (...input: unknown[]) => unknown).apply(target, args)
        // Only reads are remembered: every fact read returns a promise.
        if (isThenable(result)) memo.set(key, result)
        return result
      }
    },
  })
}

/**
 * The fact ports for one assembly, every read remembered by its arguments: the engine is run more
 * than once over the same rows (once per member view; once more for what a case's rows came
 * from), and each read reaches the database once. Reads only — an assembly writes nothing.
 */
export function cachedSources(sources: ProcessSources): ProcessSources {
  return {
    tasks: remembered(sources.tasks),
    workgroups: remembered(sources.workgroups),
    gates: remembered(sources.gates),
    employees: remembered(sources.employees),
    events: remembered(sources.events),
    alerts: remembered(sources.alerts),
    calls: remembered(sources.calls),
    operations: remembered(sources.operations),
    identities: remembered(sources.identities),
    workflowNames: remembered(sources.workflowNames),
  }
}

/** Protocol retries of the unit outside platform work (`workgroup.ts` `protocolRetriesOf`). */
function protocolRetriesOf(extra: WorkgroupUnitExtras): number {
  let total = 0
  for (const [stageKey, count] of extra.protocolRetries)
    if (!stageKey.startsWith('system:')) total += count
  return total
}

/** The rows both views have alike: the unit's totals, its rounds, its sources, its room. */
function sharedFacts(extra: WorkgroupUnitExtras): KindFactInput[] {
  const unit: FactValues = {
    [WG_UNIT.rounds]: extra.rounds,
    [WG_UNIT.capped]: extra.capped ? WG_CAPPED : null,
    [WG_UNIT.assignments]: extra.assignments ?? 0,
    [WG_UNIT.leaderTokens]: extra.leaderTokens,
    [WG_UNIT.protocolRetries]: protocolRetriesOf(extra),
  }
  const rows: KindFactInput[] = [{ kind: 'wg-round', rowKey: WG_UNIT_ROW, values: unit }]
  for (const [round, totals] of extra.roundTotals) {
    rows.push({
      kind: 'wg-round',
      rowKey: String(round),
      values: {
        kRound: round,
        [WG_ROUND.assignments]: totals.assignments,
        [WG_ROUND.startedAt]: totals.startedAt,
        [WG_ROUND.finishedAt]: totals.finishedAt,
        [WG_ROUND.tokens]: totals.tokens,
        [WG_ROUND.leaderTokens]: totals.leaderTokens,
      },
    })
  }
  for (const source of ['leader', 'human', 'self'] as const) {
    const count = extra.assignmentsBySource[source]
    if (count === 0) continue
    rows.push({
      kind: 'wg-round',
      rowKey: `${WG_SOURCE_ROW_PREFIX}${source}`,
      values: { [WG_SOURCE.source]: source, [WG_SOURCE.assignments]: count },
    })
  }
  rows.push({
    kind: 'wg-roster',
    rowKey: WG_ROOM_ROW,
    values: {
      [WG_ROOM.configChanges]: extra.configChanges,
      [WG_ROOM.humanMessages]: extra.humanMessages,
      [WG_ROOM.maxRounds]: extra.maxRounds,
    },
  })
  return rows
}

/** The member stages of one view: what was handed to, asked at and re-run at each. */
function memberFacts(extra: WorkgroupUnitExtras): KindFactInput[] {
  const roster = [...extra.stages]
  const stages = new Set<string>([
    ...roster,
    ...extra.assignmentsByStage.keys(),
    ...extra.clarifyByStage.keys(),
    ...extra.protocolRetries.keys(),
  ])
  return [...stages].map((stage): KindFactInput => {
    const position = roster.indexOf(stage)
    return {
      kind: 'wg-member',
      rowKey: stage,
      values: {
        [WG_MEMBER.stage]: stage,
        [WG_MEMBER.rosterPosition]: position < 0 ? null : position,
        [WG_MEMBER.assignments]: extra.assignmentsByStage.get(stage) ?? 0,
        [WG_MEMBER.clarifyRounds]: extra.clarifyByStage.get(stage) ?? 0,
        [WG_MEMBER.protocolRetries]: extra.protocolRetries.get(stage) ?? 0,
      },
    }
  })
}

/**
 * The roster of one view, member by member, with the stage the member's work sits on there
 * (`loadWorkgroupUnits` `stageOfMember`): a folded human member keeps no name, account or note.
 */
export function rosterFacts(
  roster: ProcessWorkgroupRosterRow | undefined,
  people: boolean,
): KindFactInput[] {
  if (roster === undefined) return []
  const led = isLed(roster.mode)
  const seen = new Set<string>()
  const rows: KindFactInput[] = []
  roster.members.forEach((member, position) => {
    // A member listed twice is one member: the first entry names it.
    if (seen.has(member.id)) return
    seen.add(member.id)
    const stage =
      led && member.id === roster.leaderMemberId
        ? LEADER_STAGE
        : member.memberType === 'human' && !people
          ? HUMANS_STAGE
          : memberStage(member.id)
    const hidden = stage === HUMANS_STAGE
    rows.push({
      kind: 'wg-roster',
      rowKey: `${WG_MEMBER_ROW_PREFIX}${member.id}`,
      values: {
        [WG_ROSTER.stage]: stage,
        [WG_ROSTER.memberId]: member.id,
        [WG_ROSTER.memberType]: member.memberType,
        [WG_ROSTER.account]: hidden ? null : member.userId,
        [WG_ROSTER.agentId]: member.agentId,
        [WG_ROSTER.displayName]: hidden ? null : member.displayName,
        [WG_ROSTER.position]: position,
        [WG_ROSTER.extra]: hidden
          ? null
          : { agentName: member.agentName, roleNote: member.roleNote },
      },
    })
  })
  return rows
}

/** What the unit list reads of a workgroup unit (`rowExtrasOf`), and the unit's own settings. */
function typeJsonOf(extra: WorkgroupUnitExtras) {
  return {
    rounds: extra.rounds,
    assignments: extra.assignments,
    completionRejections: extra.completionRejections,
    capped: extra.capped,
    rework: [],
    mode: extra.mode,
    maxRounds: extra.maxRounds,
  }
}

export const workgroupAssembler: TaskKindAssembler = {
  async assemble(sources, rows: readonly ProcessTaskUnitRow[], snapshotAt) {
    if (rows.length === 0) return []
    const cached = cachedSources(sources)
    // One view after the other: the second run is answered by the first one's reads.
    const raw = await loadWorkgroupUnits(cached, rows, 'full', {
      people: true,
      endedAtOrBefore: snapshotAt,
    })
    const folded = await loadWorkgroupUnits(cached, rows, 'full', {
      people: false,
      endedAtOrBefore: snapshotAt,
    })
    const rosters = new Map(
      (
        await chunked(
          rows.map((row) => row.taskId),
          (chunk) => cached.workgroups.rosters(chunk),
        )
      ).map((row) => [row.taskId, row]),
    )
    return rows.map((row, index): UnitAssembly => {
      const extra = raw.extras.get(row.taskId)!
      const foldedExtra = folded.extras.get(row.taskId)!
      const roster = rosters.get(row.taskId)
      const shared = sharedFacts(extra)
      return {
        unitId: row.taskId,
        unitKind: 'task',
        facts: raw.facts[index]!,
        terminalAt: terminalAtOf(row),
        workgroupMode: extra.mode,
        typeJson: typeJsonOf(extra),
        hostTaskIds: [],
        hostPlaces: new Map(),
        // The in-memory engine reads follow-up generation of workflow units only.
        followups: [],
        kindFacts: [...shared, ...memberFacts(extra), ...rosterFacts(roster, true)],
        definitions: [],
        folded: {
          facts: folded.facts[index]!,
          kindFacts: [...shared, ...memberFacts(foldedExtra), ...rosterFacts(roster, false)],
        },
      }
    })
  },
}
