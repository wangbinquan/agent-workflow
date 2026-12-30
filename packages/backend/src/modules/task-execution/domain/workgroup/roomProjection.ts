// Provider-neutral workgroup room projection.
//
// These helpers deliberately consume closed, data-only snapshots. SQLite and
// PostgreSQL room adapters therefore share one history/current-run/budget
// grammar without either provider importing the other's infrastructure.

import {
  attributeWorkgroupHostRun,
  parseMsgShardKey,
  uniqueAgentMembersOf,
  WORKGROUP_TURN_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID,
  type WorkgroupHostRunRoster,
  type WorkgroupMemberCurrentRun,
  type WorkgroupMode,
  type WorkgroupRunEntry,
  type WorkgroupRunKind,
} from '@agent-workflow/shared'

/**
 * RFC-229 — authoritative direct parent for a message turn. The turn's shard
 * freezes maxMsgId, so fresh and adopted continuations resolve identically.
 *
 * RFC-411: moved here from the turn context (now task-execution); the room projection is its only caller.
 */
export function resolveMessageTurnTriggerId(
  memberId: string,
  maxMsgId: string | null,
  messages: readonly {
    id: string
    authorMemberId: string | null
    mentionMemberIds: readonly string[]
  }[],
): string | null {
  if (maxMsgId === null || maxMsgId.length === 0 || maxMsgId === '0') return null
  let best: string | null = null
  for (const message of messages) {
    if (message.id > maxMsgId) continue
    if (message.authorMemberId === memberId) continue
    if (!message.mentionMemberIds.includes(memberId)) continue
    if (best === null || message.id > best) best = message.id
  }
  return best
}

/**
 * RFC-570: the run-selection fact this projection reads off a host run — its own shape. Task Execution computes the
 * selection and hands rows carrying its full projection; the mint order is all the room and budget grammar uses.
 */
export interface WorkgroupRoomRunSelection {
  readonly sequence: number
}

/** Minimal host-run snapshot consumed by the room projection. */
export interface WorkgroupRoomHostRun {
  readonly selection: WorkgroupRoomRunSelection
  readonly seq: number
  readonly id: string
  readonly nodeId: string
  readonly shardKey: string | null
  readonly status: string
  readonly rerunCause: string | null
  readonly startedAt?: number | null
  readonly finishedAt?: number | null
  /** Structured failure code; human error text never drives projection. */
  readonly failureCode?: string | null
  /** Display-only snapshot. Attribution always uses agentOverrideId. */
  readonly agentOverrideName?: string | null
  readonly agentOverrideId?: string | null
  /** Authoritative round ordinal. Historical/unadopted rows may omit it. */
  readonly wgRound?: number | null
}

export interface WorkgroupRoomAssignment {
  readonly id: string
  /** Mutable current assignee; historical attribution never depends on it. */
  readonly assigneeMemberId: string | null
}

export interface WorkgroupRoomMessage {
  readonly id: string
  readonly mentionMemberIds: readonly string[]
  readonly authorMemberId: string | null
  /** Historical fixtures may omit the round. */
  readonly round?: number
}

export interface WorkgroupRoomMember {
  readonly id: string
  readonly memberType: 'agent' | 'human'
  readonly displayName?: string
  readonly agentName?: string | null
  /** Canonical agent id frozen at launch. */
  readonly agentId?: string | null
}

export interface StoredWorkgroupTemplateMetadata {
  readonly key: string
  readonly params: Readonly<Record<string, unknown>>
}

/**
 * Rolling-wire decoder. Unknown future keys remain representable so clients
 * can fall back to the durable body text.
 */
export function parseStoredTemplateMetadata(
  key: string | null,
  paramsJson: string | null,
): StoredWorkgroupTemplateMetadata | null {
  if (key === null || paramsJson === null || !/^[A-Za-z0-9._-]{1,64}$/.test(key)) return null
  try {
    const params = JSON.parse(paramsJson) as unknown
    if (params === null || typeof params !== 'object' || Array.isArray(params)) return null
    return { key, params: params as Record<string, unknown> }
  } catch {
    return null
  }
}

interface ClassifiedRun {
  readonly run: WorkgroupRoomHostRun
  readonly kind: WorkgroupRunKind
  readonly memberId: string
  readonly maxMsgId: string | null
}

// RFC-616: the attribution rule itself lives in shared (`workgroupHostRun.ts`) so process metrics
// read the same one; this projection only pairs the result with its run snapshot.
function classify(run: WorkgroupRoomHostRun, roster: WorkgroupHostRunRoster): ClassifiedRun | null {
  const attribution = attributeWorkgroupHostRun(run, roster)
  return attribution === null ? null : { run, ...attribution }
}

function isBetter(
  candidate: WorkgroupRunEntry,
  incumbent: WorkgroupRunEntry,
  hostRuns: readonly WorkgroupRoomHostRun[],
): boolean {
  const candidateRunning = candidate.status === 'running'
  const incumbentRunning = incumbent.status === 'running'
  return candidateRunning !== incumbentRunning
    ? candidateRunning
    : hostRuns.find((run) => run.id === candidate.nodeRunId)!.selection.sequence >
        hostRuns.find((run) => run.id === incumbent.nodeRunId)!.selection.sequence
}

function noteOf(run: WorkgroupRoomHostRun): WorkgroupRunEntry['note'] {
  return run.failureCode === 'clarify-forbidden' ? 'clarify-suppressed' : null
}

/**
 * Full execution history, ascending by node-run mint order. Removed members retain a
 * tombstone memberId with displayName=null.
 */
export function deriveWorkgroupRunHistory(
  members: readonly WorkgroupRoomMember[],
  leaderMemberId: string | null,
  hostRuns: readonly WorkgroupRoomHostRun[],
  assignments: readonly WorkgroupRoomAssignment[],
  messages: readonly WorkgroupRoomMessage[],
  opts: { readonly openClarifySourceRunIds?: ReadonlySet<string> } = {},
): WorkgroupRunEntry[] {
  const assignmentIds = new Set(assignments.map((assignment) => assignment.id))
  const nameOf = new Map(members.map((member) => [member.id, member.displayName ?? null]))
  const roster: WorkgroupHostRunRoster = {
    leaderMemberId,
    assignmentIds,
    uniqueAgentMemberById: uniqueAgentMembersOf(members),
  }

  const classified: ClassifiedRun[] = []
  for (const run of hostRuns) {
    const entry = classify(run, roster)
    if (entry !== null) classified.push(entry)
  }
  classified.sort((left, right) => left.run.selection.sequence - right.run.selection.sequence)

  const leaderRoundOfLegacy = (runId: string): number => {
    let maxRound = 0
    for (const message of messages) {
      if (message.id < runId && (message.round ?? 0) > maxRound) maxRound = message.round ?? 0
    }
    return maxRound + 1
  }
  const open = opts.openClarifySourceRunIds

  return classified.map((entry) => {
    const round =
      entry.kind === 'leader-round'
        ? (entry.run.wgRound ?? leaderRoundOfLegacy(entry.run.id))
        : null
    return {
      nodeRunId: entry.run.id,
      memberId: entry.memberId,
      displayName: nameOf.get(entry.memberId) ?? null,
      kind: entry.kind,
      status: open?.has(entry.run.id) === true ? 'awaiting_human' : entry.run.status,
      round,
      startedAt: entry.run.startedAt ?? null,
      finishedAt: entry.run.finishedAt ?? null,
      triggerMessageId:
        entry.kind === 'message-turn'
          ? resolveMessageTurnTriggerId(entry.memberId, entry.maxMsgId, messages)
          : null,
      assignmentId: entry.kind === 'assignment' ? entry.run.shardKey : null,
      note: noteOf(entry.run),
    }
  })
}

/** Current session run per member, projected from the same full history. */
export function deriveMemberCurrentRuns(
  members: readonly WorkgroupRoomMember[],
  leaderMemberId: string | null,
  hostRuns: readonly WorkgroupRoomHostRun[],
  assignments: readonly WorkgroupRoomAssignment[],
  messages: readonly WorkgroupRoomMessage[],
  opts: { readonly openClarifySourceRunIds?: ReadonlySet<string> } = {},
): Record<string, WorkgroupMemberCurrentRun | null> {
  const history = deriveWorkgroupRunHistory(
    members,
    leaderMemberId,
    hostRuns,
    assignments,
    messages,
    opts,
  )
  const winners = new Map<string, WorkgroupRunEntry>()
  for (const entry of history) {
    const incumbent = winners.get(entry.memberId)
    if (incumbent === undefined || isBetter(entry, incumbent, hostRuns))
      winners.set(entry.memberId, entry)
  }

  const current: Record<string, WorkgroupMemberCurrentRun | null> = {}
  for (const member of members) {
    const entry = member.memberType === 'agent' ? winners.get(member.id) : undefined
    current[member.id] =
      entry === undefined
        ? null
        : {
            nodeRunId: entry.nodeRunId,
            status: entry.status,
            kind: entry.kind,
            triggerMessageId: entry.triggerMessageId,
          }
  }
  return current
}

/**
 * The members whose question from a message turn is still open, or answered without the answer having been sent; each
 * once. The question of a card shows in the status of the card, but a message turn holds none, so nothing else in the
 * ledger tells that the group owes somebody an answer. Whoever has left the group since is listed too; the engine leaves
 * them out (`membersOwedAnAnswer`).
 */
export function messageTurnAskerIdsOf(
  hostRuns: readonly Readonly<Pick<WorkgroupRoomHostRun, 'id' | 'nodeId' | 'shardKey'>>[],
  askingNodeRunIds: ReadonlySet<string>,
): readonly string[] {
  const askerIds = new Set<string>()
  for (const run of hostRuns) {
    if (run.nodeId !== WORKGROUP_TURN_MEMBER_NODE_ID || !askingNodeRunIds.has(run.id)) continue
    const messageTurn = parseMsgShardKey(run.shardKey ?? '')
    if (messageTurn !== null) askerIds.add(messageTurn.memberId)
  }
  return [...askerIds]
}

/** Minimal host-ledger row consumed by the round-budget projection. */
export interface RoundLedgerRow {
  readonly selection: WorkgroupRoomRunSelection
  readonly nodeId: string
  readonly shardKey: string | null
  readonly status: string
  readonly rerunCause: string | null
  readonly wgRound: number | null
}

export type RoundedWorkgroupMode = 'leader_worker' | 'free_collab'

export function roundedModeOf(mode: WorkgroupMode): RoundedWorkgroupMode | null {
  return mode === 'leader_worker' || mode === 'free_collab' ? mode : null
}

type TurnRuns = [first: RoundLedgerRow, ...retries: RoundLedgerRow[]]

/** A turn is one run, and the protocol retries that follow it on its shard. */
function turnsOf(rows: readonly RoundLedgerRow[]): readonly TurnRuns[] {
  const turns: TurnRuns[] = []
  const latest = new Map<string, TurnRuns>()
  const inOrder = [...rows].sort(
    (left, right) => left.selection.sequence - right.selection.sequence,
  )
  for (const row of inOrder) {
    const shard = JSON.stringify([row.nodeId, row.shardKey ?? ''])
    const current = row.rerunCause === 'wg-protocol-retry' ? latest.get(shard) : undefined
    if (current !== undefined) {
      current.push(row)
      continue
    }
    const started: TurnRuns = [row]
    latest.set(shard, started)
    turns.push(started)
  }
  return turns
}

/**
 * Used round budget, shared by room projections and the turn engine. A turn that a restart cut short has used none of
 * it: the same turn is taken again by a run of its own. Until 2026-12 a leader's did count, so that a restart in the
 * last round ended the task with `max_rounds`.
 */
export function deriveBudgetUsed(
  mode: RoundedWorkgroupMode,
  rows: readonly RoundLedgerRow[],
): number {
  const used = turnsOf(rows).filter((turn) =>
    turn.every((run) => run.status !== 'canceled' && run.status !== 'interrupted'),
  )
  if (mode === 'leader_worker') {
    let maxRound = 0
    let unstamped = 0
    for (const [first] of used) {
      if (first.nodeId !== WORKGROUP_TURN_LEADER_NODE_ID) continue
      if (first.wgRound !== null) maxRound = Math.max(maxRound, first.wgRound)
      else if (first.rerunCause !== 'wg-gate') unstamped++
    }
    return maxRound + unstamped
  }
  return used.filter(
    ([first]) =>
      first.nodeId === WORKGROUP_TURN_MEMBER_NODE_ID && first.rerunCause !== 'wg-protocol-retry',
  ).length
}
