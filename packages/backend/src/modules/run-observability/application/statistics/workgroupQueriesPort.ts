// RFC-633 §8.3 (workgroup row of the rule table) — what the workgroup statistics read from the
// projection, and the layout of the workgroup's own fact rows, which the assembler writes
// (`application/projection/workgroupAssembly.ts`) and the SQL reads
// (`infrastructure/statistics/workgroupQueries.ts`). One layout, here, so the two cannot drift.
//
// The rows (design §3.2 `wg-round` / `wg-member` / `wg-roster`):
//
//   wg-round  `unit`          the unit's own round and assignment totals (one per unit)
//   wg-round  `<round>`       one round of leader dispatch: its assignments, span and tokens
//   wg-round  `source:<s>`    assignments by who made them (leader, human, self_claim)
//   wg-member `<stage>`       one member stage of the unit: assignments, questions, protocol
//                             retries, and whether the unit's roster lists it
//   wg-roster `member:<id>`   one roster member (design §2.2 #6): its stage in the view, type,
//                             account, names and position
//   wg-roster `room`          the room: configuration changes, people's messages, the round limit
//
// Rows keyed by member stage differ between the two views of design §2.2 #7 (human members folded
// into `member-human` for an account without `tasks:read:all`); the projector writes those once
// per view (`k_variant`), every query reads the viewer's view.

import type { WorkgroupMode } from '@agent-workflow/shared'
import type { QuantileAggregate } from '../../domain/process/measureAggregates'
import type { FactValues } from '../../domain/projection/rows'
import type { StatisticsScope } from './ports'

/** The column a `FactValues` property is stored in (`nValue2` → `n_value2`). */
export const factColumn = (property: keyof FactValues): string =>
  property.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

/** Row key of the unit's own `wg-round` row. */
export const WG_UNIT_ROW = 'unit'
/** Row key prefix of the `wg-round` rows of assignments by source. */
export const WG_SOURCE_ROW_PREFIX = 'source:'
/** Row key of the room's `wg-roster` row. */
export const WG_ROOM_ROW = 'room'
/** Row key prefix of the `wg-roster` rows of members. */
export const WG_MEMBER_ROW_PREFIX = 'member:'
/** `k_status` of a unit row whose unit hit its round limit. */
export const WG_CAPPED = 'capped'

/** `wg-round` `unit`. */
export const WG_UNIT = {
  /** Rounds the leader ran; null when no round count applies (`WorkgroupUnitExtras.rounds`). */
  rounds: 'nRounds',
  /** `WG_CAPPED` when the unit hit its round limit. */
  capped: 'kStatus',
  /** Assignments of every source. */
  assignments: 'nValue',
  /** Tokens the leader's turns spent (`leaderTokens`). */
  leaderTokens: 'nTokens',
  /** Turns re-run because their output broke the turn protocol, outside platform work. */
  protocolRetries: 'nRuns',
} as const satisfies Record<string, keyof FactValues>

/** `wg-round` `<round>` (`k_round` is the round). */
export const WG_ROUND = {
  assignments: 'nValue',
  /** First start and last finish of the round's turns. */
  startedAt: 'tStart',
  finishedAt: 'tEnd',
  tokens: 'nTokens',
  leaderTokens: 'nValue2',
} as const satisfies Record<string, keyof FactValues>

/** `wg-round` `source:<s>`. */
export const WG_SOURCE = {
  /** `leader`, `human` or `self_claim`. */
  source: 'kCode',
  assignments: 'nValue',
} as const satisfies Record<string, keyof FactValues>

/** `wg-member` `<stage>`. */
export const WG_MEMBER = {
  stage: 'kStage',
  /** Position of the stage in the unit's roster; null: the roster does not list it. */
  rosterPosition: 'nOrdinal',
  /** Assignments handed to the stage. */
  assignments: 'nValue',
  /** The unit's own, non-void clarify rounds asked at the stage. */
  clarifyRounds: 'nValue2',
  protocolRetries: 'nValue3',
} as const satisfies Record<string, keyof FactValues>

/** `wg-roster` `member:<id>`. */
export const WG_ROSTER = {
  /** The member's stage in this view: `leader`, `member:<id>`, `member-human`. */
  stage: 'kStage',
  memberId: 'kMember',
  memberType: 'kMemberType',
  /** A human member's account (not in the folded view). */
  account: 'kAccount',
  agentId: 'kAgent',
  /** The member's display name as the roster has it (null: none). */
  displayName: 'kAgentName',
  /** Position in the roster. */
  position: 'nOrdinal',
  /** `{ agentName, roleNote }`. */
  extra: 'jExtra',
} as const satisfies Record<string, keyof FactValues>

/** `wg-roster` `room`. */
export const WG_ROOM = {
  /** Revisions of the running configuration after the first. */
  configChanges: 'nValue',
  /** Chat and dispatch messages written by people. */
  humanMessages: 'nValue2',
  /** Round limit (leader dispatch) or member-run limit (free collaboration); null: none. */
  maxRounds: 'nRounds',
} as const satisfies Record<string, keyof FactValues>

/**
 * The first time a stage is met in the units of a scope, newest unit first: a member of a unit's
 * roster (`part` 0, in roster order), or a stage the unit's facts refer to (`part` 1–5: executions,
 * call slices, gate rounds, wrappers, invoked tasks, each in assembly order). The roster rule of
 * `loadWorkgroupUnits` rebuilds the catalogue from these.
 */
export interface WorkgroupStageOccurrence {
  readonly stage: string
  /** 1 for the newest unit of the scope. */
  readonly unitRank: number
  readonly part: number
  readonly position: number
  readonly memberId: string | null
  readonly memberType: 'agent' | 'human' | null
  readonly displayName: string | null
  readonly agentName: string | null
  readonly roleNote: string | null
}

export interface WorkgroupRosterRead {
  readonly occurrences: readonly WorkgroupStageOccurrence[]
  /**
   * The first leader name of the rosters, newest unit first, that is neither empty nor the stage's
   * key: what a nameless leader is named after (`loadWorkgroupUnits`).
   */
  readonly leaderName: string | null
}

/** What `workgroupMetrics` and the summary add up over the units of a scope. */
export interface WorkgroupUnitSums {
  readonly units: number
  readonly ended: number
  /** Ended units with a round count: their rounds, and how many. */
  readonly roundsSum: number
  readonly roundsUnits: number
  /** Ended units that hit their round limit. */
  readonly capped: number
  /** Assignments of the ended units. */
  readonly assignments: number
  /** Units of the token sample under leader dispatch: the leader's tokens and all their tokens. */
  readonly ledLeaderTokens: number
  readonly ledTokens: number
  /** Units under leader dispatch. */
  readonly ledUnits: number
  readonly protocolRetries: number
  /** Executions outside platform work: what protocol retries are a share of. */
  readonly hostRuns: number
  /** Assignments of the ended units by who made them. */
  readonly sources: { readonly leader: number; readonly human: number; readonly self: number }
  readonly humanMessages: number
  readonly configChanges: number
  /** Ended units of free collaboration: how many, the member runs they used, and their limits. */
  readonly freeCollab: {
    readonly units: number
    readonly usedRuns: number
    readonly limitSum: number
    readonly limitUnits: number
  }
  /** Clarify rounds of the ended units asked by the leader and by the others. */
  readonly clarify: { readonly leader: number; readonly member: number }
  /** The mode of the newest unit that has one. */
  readonly newestMode: WorkgroupMode | null
}

/** One round of leader dispatch, over the ended units that reached it. */
export interface WorkgroupRoundSums {
  readonly round: number
  readonly assignments: number
  readonly tokens: number
  readonly leaderTokens: number
  /** Spans of the units whose round has a start and a finish. */
  readonly durationSum: number
  readonly durationUnits: number
}

export interface WorkgroupRoundsRead {
  /** Ended units of leader dispatch that ran rounds, by how many rounds they ran. */
  readonly unitsByRounds: ReadonlyMap<number, number>
  readonly rounds: ReadonlyMap<number, WorkgroupRoundSums>
}

/** One member stage over the units of a scope (`memberRows`). */
export interface WorkgroupMemberSums {
  /** Units whose roster lists the stage. */
  readonly present: number
  /** Of those units: assignments and clarify rounds at the stage. */
  readonly assignments: number
  readonly clarifyRounds: number
  /** Of every unit: protocol retries at the stage. */
  readonly protocolRetries: number
}

/** Tokens by who spent them (`actorSlices`). */
export type WorkgroupActor = 'leader' | 'member' | 'system' | 'unattributed'

export interface WorkgroupQueries {
  /** The roster occurrences of the units of a scope (design §2.2 #6). */
  roster(scope: StatisticsScope): Promise<WorkgroupRosterRead>
  /** The sums of the units of a scope: one group (`''`), or one per capability (`type:capability`). */
  unitSums(
    scope: StatisticsScope,
    by: 'none' | 'capability',
  ): Promise<ReadonlyMap<string, WorkgroupUnitSums>>
  rounds(scope: StatisticsScope): Promise<WorkgroupRoundsRead>
  members(scope: StatisticsScope): Promise<ReadonlyMap<string, WorkgroupMemberSums>>
  /** Closed, valid deliveries of human members: all of them, and by member stage. */
  deliveries(scope: StatisticsScope): Promise<{
    readonly all: QuantileAggregate
    readonly byStage: ReadonlyMap<string, QuantileAggregate>
  }>
  /** Tokens and cost by actor, running calls included up to `asOf`. */
  actors(
    scope: StatisticsScope,
    asOf: number,
  ): Promise<ReadonlyMap<WorkgroupActor, { readonly tokens: number; readonly costNano: number }>>
}
