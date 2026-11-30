// RFC-633 design §4 step 2–3, §2.2 #5–#7, §3.2 (`wg-round` / `wg-member` / `wg-roster`) — the
// workgroup assembler and what the projector flattens from it, without a database.
//
// Locks:
//   - the facts are the in-memory engine's own (`loadWorkgroupUnits`), in both member views: as an
//     account that may read every task sees them, and with the human members folded into
//     `member-human` (design §2.2 #7), and the loader reads each fact once for the two runs;
//   - the calls are read as they had ended at the snapshot (`endedAtOrBefore`);
//   - the `wg-*` rows carry what the summary adds up (rounds, sources, the room, the member
//     stages, the roster with member type and account, design §2.2 #6), in the layout of
//     `workgroupQueriesPort.ts`;
//   - the projector writes a row both views have alike once (`k_variant` ''), any other once per
//     view (`raw`, `folded`): a folded human member keeps no name, account or note;
//   - the unit row carries the mode (`workgroup_mode`, #5) and the listing extras (`type_json`).
import { describe, expect, test } from 'bun:test'
import type { ProcessWorkgroupAssignmentRow } from '@/platform/contracts/processFacts'
import type {
  ProjectionOutcome,
  ProjectionStore,
} from '@/modules/run-observability/application/projection/ports'
import { employeeAssembler } from '@/modules/run-observability/application/projection/employeeAssembly'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import {
  cachedSources,
  rosterFacts,
  workgroupAssembler,
} from '@/modules/run-observability/application/projection/workgroupAssembly'
import { loadWorkgroupUnits } from '@/modules/run-observability/application/process/kinds/workgroup'
import type { ProcessSources } from '@/modules/run-observability/application/process/sources'
import {
  WG_UNIT_ROW,
  factColumn,
} from '@/modules/run-observability/application/statistics/workgroupQueriesPort'
import type { ProjectedFactRow } from '@/modules/run-observability/domain/projection/rows'
import {
  callSlice,
  fakeProcessSources,
  gateRound,
  nodeRun,
  taskUnit,
  usageRow,
  type FakeProcessData,
} from './helpers/processMetricsFakes'

const H = 3_600_000
const SNAPSHOT = 100 * H
const LEADER = '__wg_leader__'
const MEMBER = '__wg_member__'

function assignment(
  over: Partial<ProcessWorkgroupAssignmentRow> & { taskId: string; assignmentId: string },
): ProcessWorkgroupAssignmentRow {
  return {
    round: 1,
    source: 'leader',
    assigneeMemberId: null,
    status: 'done',
    createdAt: 0,
    updatedAt: 0,
    deliveredAt: null,
    deliveredByUserId: null,
    ...over,
  }
}

/** A led group with an agent leader, an agent member and a person; a free collaboration beside it. */
function scenario(): Partial<FakeProcessData> {
  return {
    usageSince: 0,
    tasks: [
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'w1',
          subjectKind: 'workgroup',
          subjectId: 'wg-1',
          subjectName: 'Squad',
          subjectRevision: null,
          engineKind: 'workgroup-turns',
          startedAt: 10 * H,
          finishedAt: 20 * H,
          autoMs: 4 * H,
        }),
      },
      {
        kind: 'workgroup',
        row: taskUnit({
          taskId: 'w2',
          subjectKind: 'workgroup',
          subjectId: 'wg-2',
          subjectName: 'Pair',
          subjectRevision: null,
          engineKind: 'workgroup-turns',
          status: 'running',
          startedAt: 30 * H,
          finishedAt: null,
          autoMs: null,
        }),
      },
    ],
    rosters: [
      {
        taskId: 'w1',
        mode: 'leader_worker',
        leaderMemberId: 'm-lead',
        members: [
          {
            id: 'm-lead',
            memberType: 'agent',
            displayName: 'planner',
            agentId: 'ag-plan',
            agentName: 'planner',
            userId: null,
            roleNote: 'leads',
          },
          {
            id: 'm-a',
            memberType: 'agent',
            displayName: null,
            agentId: 'ag-code',
            agentName: 'coder',
            userId: null,
            roleNote: 'backend',
          },
          {
            id: 'm-h',
            memberType: 'human',
            displayName: 'Zhang Wei',
            agentId: null,
            agentName: null,
            userId: 'zhang',
            roleNote: 'product',
          },
        ],
        maxRounds: 10,
        pauseReason: null,
        configRevision: 3,
        planRejections: 0,
      },
      {
        taskId: 'w2',
        mode: 'free_collab',
        leaderMemberId: null,
        members: [
          {
            id: 'm-x',
            memberType: 'agent',
            displayName: 'solo',
            agentId: 'ag-x',
            agentName: 'solo',
            userId: null,
            roleNote: null,
          },
        ],
        maxRounds: 5,
        pauseReason: null,
        configRevision: 1,
        planRejections: 0,
      },
    ],
    assignments: [
      assignment({ taskId: 'w1', assignmentId: 'as-1', round: 1, assigneeMemberId: 'm-a' }),
      assignment({
        taskId: 'w1',
        assignmentId: 'as-2',
        round: 1,
        source: 'human',
        assigneeMemberId: 'm-h',
        status: 'delivered',
        createdAt: 12 * H,
        updatedAt: 14 * H,
        deliveredAt: 14 * H,
        deliveredByUserId: 'zhang',
      }),
      assignment({
        taskId: 'w1',
        assignmentId: 'as-3',
        round: 2,
        source: 'self_claim',
        assigneeMemberId: 'm-a',
      }),
    ],
    nodeRuns: [
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'l1',
        nodeId: LEADER,
        rerunCause: 'wg-leader-round',
        wgRound: 1,
        startedAt: 10 * H,
        finishedAt: 10.5 * H,
      }),
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'a1',
        nodeId: MEMBER,
        rerunCause: 'wg-assignment',
        wgRound: 1,
        shardKey: 'as-1',
        agentOverrideId: 'ag-code',
        startedAt: 10.5 * H,
        finishedAt: 12 * H,
      }),
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'l2',
        nodeId: LEADER,
        rerunCause: 'wg-leader-round',
        wgRound: 2,
        startedAt: 14 * H,
        finishedAt: 14.5 * H,
      }),
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'l2r',
        nodeId: LEADER,
        rerunCause: 'wg-protocol-retry',
        wgRound: 2,
        startedAt: 14.5 * H,
        finishedAt: 15 * H,
      }),
      nodeRun({
        taskId: 'w1',
        nodeRunId: 'a3',
        nodeId: MEMBER,
        rerunCause: 'wg-assignment',
        wgRound: 2,
        shardKey: 'as-3',
        agentOverrideId: 'ag-code',
        startedAt: 15 * H,
        finishedAt: 16 * H,
      }),
      nodeRun({
        taskId: 'w2',
        nodeRunId: 'x1',
        nodeId: MEMBER,
        rerunCause: 'wg-message-turn',
        shardKey: 'msg:m-x:0001',
        startedAt: 30 * H,
        finishedAt: 31 * H,
      }),
    ],
    gateRuns: [
      {
        taskId: 'w1',
        nodeRunId: 'gate-1',
        kind: 'completion',
        openedAt: 17 * H,
        closedAt: 18 * H,
        round: 2,
        canceled: false,
      },
    ],
    gateDecisions: [{ taskId: 'w1', at: 18 * H, userId: 'bob', approved: true }],
    gateRounds: [
      gateRound({
        taskId: 'w1',
        kind: 'clarify',
        stageNodeId: '__wg_clarify__',
        relatedNodeId: MEMBER,
        askingShardKey: 'as-1',
        gateNodeRunId: 'cq-1',
        instanceKey: `${MEMBER}|as-1`,
        openedAt: 11 * H,
        closedAt: 11.5 * H,
        outcome: 'continue',
        deciderUserId: 'bob',
        measures: { questions: 2 },
      }),
    ],
    humanMessages: new Map([
      ['w1', 3],
      ['w2', 1],
    ]),
    usage: [
      usageRow({ taskId: 'w1', nodeRunId: 'l1', tokens: 100 }),
      usageRow({ taskId: 'w1', nodeRunId: 'a1', tokens: 500 }),
      usageRow({ taskId: 'w1', nodeRunId: 'l2', tokens: 60 }),
      usageRow({ taskId: 'w1', nodeRunId: 'l2r', tokens: 40 }),
      usageRow({ taskId: 'w1', nodeRunId: 'a3', tokens: 50 }),
      usageRow({ taskId: 'w1', purpose: 'system', systemKind: 'memory-distiller', tokens: 30 }),
    ],
    callSlices: [callSlice({ taskId: 'w2', nodeRunId: 'x1', input: 70, costNano: 700 })],
  }
}

/** Every read of the fact ports, by port, method and arguments. */
function countingSources(sources: ProcessSources): {
  readonly sources: ProcessSources
  readonly reads: Map<string, number>
  readonly calls: { method: string; args: unknown[] }[]
} {
  const reads = new Map<string, number>()
  const calls: { method: string; args: unknown[] }[] = []
  const wrap = <T extends object>(name: string, port: T): T =>
    new Proxy(port, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const key = `${name}.${String(property)}:${JSON.stringify(args)}`
          reads.set(key, (reads.get(key) ?? 0) + 1)
          calls.push({ method: `${name}.${String(property)}`, args })
          return (value as (...input: unknown[]) => unknown).apply(target, args)
        }
      },
    })
  return {
    sources: {
      tasks: wrap('tasks', sources.tasks),
      workgroups: wrap('workgroups', sources.workgroups),
      gates: wrap('gates', sources.gates),
      employees: wrap('employees', sources.employees),
      events: wrap('events', sources.events),
      alerts: wrap('alerts', sources.alerts),
      calls: wrap('calls', sources.calls),
      operations: wrap('operations', sources.operations),
      identities: wrap('identities', sources.identities),
      workflowNames: wrap('workflowNames', sources.workflowNames),
    },
    reads,
    calls,
  }
}

/** The projector over the fake facts, with a store that keeps what it was asked to write. */
async function projected(sources: ProcessSources, unitIds: readonly string[]) {
  let written: readonly ProjectionOutcome[] = []
  const store = {
    async existing() {
      return new Map()
    },
    async write(outcomes: readonly ProjectionOutcome[]) {
      written = outcomes
      return { changedScopes: new Set<string>(), written: outcomes.length, failed: 0 }
    },
  } as unknown as ProjectionStore
  const projector = createProjector({
    sources,
    store,
    assemblers: {
      workflow: workflowAssembler,
      workgroup: workgroupAssembler,
      employee: employeeAssembler,
    },
    clock: () => SNAPSHOT,
  })
  await projector.project(
    unitIds.map((unitId) => ({
      unitId,
      unitKind: 'task' as const,
      claimedSeq: 1,
      reason: 'transition' as const,
      rowState: 'placeholder' as const,
      lastProjectedAt: null,
      archivedAt: null,
      deletedAt: null,
      hasArchivedHosts: false,
      failures: 0,
    })),
  )
  const facts = new Map<string, readonly ProjectedFactRow[]>()
  const units = new Map<string, Extract<ProjectionOutcome, { kind: 'projected' }>>()
  for (const outcome of written)
    if (outcome.kind === 'projected') {
      facts.set(outcome.claimed.unitId, outcome.projected.facts)
      units.set(outcome.claimed.unitId, outcome)
    }
  return { facts, units, written }
}

const rowsOfKind = (rows: readonly ProjectedFactRow[], kind: string) =>
  rows.filter((row) => row.kind === kind)

describe('RFC-633 workgroup assembly', () => {
  test('both member views are the in-memory engine’s own facts, every fact read once', async () => {
    const { sources } = fakeProcessSources(scenario())
    const counted = countingSources(sources)
    const rows = (await sources.tasks.projectionLookup(['w1', 'w2'])).flatMap((lookup) =>
      lookup.kind === 'unit' ? [lookup.unit] : [],
    )
    const assemblies = await workgroupAssembler.assemble(counted.sources, rows, SNAPSHOT)
    const raw = await loadWorkgroupUnits(sources, rows, 'full', { people: true })
    const folded = await loadWorkgroupUnits(sources, rows, 'full', { people: false })
    expect(assemblies.map((item) => item.unitId)).toEqual(['w1', 'w2'])
    assemblies.forEach((assembly, index) => {
      expect(assembly.unitKind).toBe('task')
      expect(assembly.facts).toEqual(raw.facts[index]!)
      expect(assembly.folded?.facts).toEqual(folded.facts[index]!)
    })
    // The two runs of the loader share their reads: no fact is read twice.
    for (const [key, count] of counted.reads) expect([key, count]).toEqual([key, 1])
    // The calls are read as they had ended at the snapshot.
    const slices = counted.calls.filter((call) => call.method === 'calls.callSlices')
    expect(slices.length).toBe(1)
    expect(slices[0]!.args[1]).toEqual({ endedAtOrBefore: SNAPSHOT })
    // The human member is its own stage in the raw view and folded in the other.
    const stagesOf = (facts: (typeof assemblies)[number]['facts']) =>
      new Set(facts.gates.map((gate) => gate.stageKey))
    expect(stagesOf(assemblies[0]!.facts).has('member:m-h')).toBe(true)
    expect(stagesOf(assemblies[0]!.folded!.facts).has('member-human')).toBe(true)
    expect(stagesOf(assemblies[0]!.folded!.facts).has('member:m-h')).toBe(false)
  })

  test('the unit, its rounds, its sources and its room, in the port layout', async () => {
    const { sources } = fakeProcessSources(scenario())
    const rows = (await sources.tasks.projectionLookup(['w1'])).flatMap((lookup) =>
      lookup.kind === 'unit' ? [lookup.unit] : [],
    )
    const [assembly] = await workgroupAssembler.assemble(sources, rows, SNAPSHOT)
    const byKey = new Map(assembly!.kindFacts.map((row) => [`${row.kind}/${row.rowKey}`, row]))
    // Two leader rounds; one protocol retry; the leader's tokens are its three turns'.
    expect(byKey.get(`wg-round/${WG_UNIT_ROW}`)!.values).toEqual({
      nRounds: 2,
      kStatus: null,
      nValue: 3,
      nTokens: 200,
      nRuns: 1,
    })
    expect(byKey.get('wg-round/1')!.values).toMatchObject({
      kRound: 1,
      nValue: 2,
      tStart: 10 * H,
      tEnd: 12 * H,
      nTokens: 600,
      nValue2: 100,
    })
    expect(byKey.get('wg-round/2')!.values).toMatchObject({
      kRound: 2,
      nValue: 1,
      tStart: 14 * H,
      tEnd: 16 * H,
      nTokens: 150,
      nValue2: 100,
    })
    expect(byKey.get('wg-round/source:leader')!.values).toEqual({ kCode: 'leader', nValue: 1 })
    expect(byKey.get('wg-round/source:human')!.values).toEqual({ kCode: 'human', nValue: 1 })
    expect(byKey.get('wg-round/source:self')!.values).toEqual({ kCode: 'self', nValue: 1 })
    // Configuration revision 3 is two changes; three messages; a limit of ten rounds.
    expect(byKey.get('wg-roster/room')!.values).toEqual({ nValue: 2, nValue2: 3, nRounds: 10 })
    expect(assembly!.workgroupMode).toBe('leader_worker')
    expect(assembly!.typeJson).toEqual({
      rounds: 2,
      assignments: 3,
      completionRejections: 0,
      capped: false,
      rework: [],
      mode: 'leader_worker',
      maxRounds: 10,
    })
    expect(assembly!.terminalAt).toBe(20 * H)
    expect(assembly!.hostTaskIds).toEqual([])
    expect(assembly!.definitions).toEqual([])
  })

  test('member stages per view: roster position, assignments, questions and protocol retries', async () => {
    const { sources } = fakeProcessSources(scenario())
    const rows = (await sources.tasks.projectionLookup(['w1'])).flatMap((lookup) =>
      lookup.kind === 'unit' ? [lookup.unit] : [],
    )
    const [assembly] = await workgroupAssembler.assemble(sources, rows, SNAPSHOT)
    const members = (facts: readonly { kind: string; rowKey: string; values: object }[]) =>
      Object.fromEntries(
        facts.filter((row) => row.kind === 'wg-member').map((row) => [row.rowKey, row.values]),
      )
    expect(members(assembly!.kindFacts)).toEqual({
      leader: { kStage: 'leader', nOrdinal: 0, nValue: 0, nValue2: 0, nValue3: 1 },
      'member:m-a': { kStage: 'member:m-a', nOrdinal: 1, nValue: 2, nValue2: 1, nValue3: 0 },
      'member:m-h': { kStage: 'member:m-h', nOrdinal: 2, nValue: 1, nValue2: 0, nValue3: 0 },
    })
    expect(members(assembly!.folded!.kindFacts)).toEqual({
      leader: { kStage: 'leader', nOrdinal: 0, nValue: 0, nValue2: 0, nValue3: 1 },
      'member:m-a': { kStage: 'member:m-a', nOrdinal: 1, nValue: 2, nValue2: 1, nValue3: 0 },
      'member-human': { kStage: 'member-human', nOrdinal: 2, nValue: 1, nValue2: 0, nValue3: 0 },
    })
  })

  test('the roster keeps member type and account; a folded person keeps neither name nor note', async () => {
    const { data } = fakeProcessSources(scenario())
    const roster = data.rosters.find((row) => row.taskId === 'w1')!
    const raw = rosterFacts(roster, true)
    expect(raw.map((row) => [row.rowKey, row.values])).toEqual([
      [
        'member:m-lead',
        {
          kStage: 'leader',
          kMember: 'm-lead',
          kMemberType: 'agent',
          kAccount: null,
          kAgent: 'ag-plan',
          kAgentName: 'planner',
          nOrdinal: 0,
          jExtra: { agentName: 'planner', roleNote: 'leads' },
        },
      ],
      [
        'member:m-a',
        {
          kStage: 'member:m-a',
          kMember: 'm-a',
          kMemberType: 'agent',
          kAccount: null,
          kAgent: 'ag-code',
          kAgentName: null,
          nOrdinal: 1,
          jExtra: { agentName: 'coder', roleNote: 'backend' },
        },
      ],
      [
        'member:m-h',
        {
          kStage: 'member:m-h',
          kMember: 'm-h',
          kMemberType: 'human',
          kAccount: 'zhang',
          kAgent: null,
          kAgentName: 'Zhang Wei',
          nOrdinal: 2,
          jExtra: { agentName: null, roleNote: 'product' },
        },
      ],
    ])
    const folded = rosterFacts(roster, false)
    expect(folded[2]!.values).toEqual({
      kStage: 'member-human',
      kMember: 'm-h',
      kMemberType: 'human',
      kAccount: null,
      kAgent: null,
      kAgentName: null,
      nOrdinal: 2,
      jExtra: null,
    })
    // Outside leader dispatch the stored leader is a member like the others.
    expect(rosterFacts({ ...roster, mode: 'free_collab' }, true)[0]!.values).toMatchObject({
      kStage: 'member:m-lead',
    })
    // No roster, no rows; a member listed twice is one row.
    expect(rosterFacts(undefined, true)).toEqual([])
    expect(
      rosterFacts({ ...roster, members: [...roster.members, roster.members[1]!] }, true).length,
    ).toBe(3)
  })

  test('the projector writes a row both views share once, the others once per view', async () => {
    const { sources } = fakeProcessSources(scenario())
    const { facts, units } = await projected(sources, ['w1', 'w2'])
    const w1 = facts.get('w1')!
    const variantsOf = (kind: string, rowKey: string) =>
      w1
        .filter((row) => row.kind === kind && row.rowKey === rowKey)
        .map((row) => row.kVariant)
        .sort()
    // The unit's own numbers do not depend on the view.
    for (const row of [...rowsOfKind(w1, 'wg-round'), ...w1.filter((r) => r.rowKey === 'room')])
      expect([row.rowKey, row.kVariant]).toEqual([row.rowKey, ''])
    expect(variantsOf('wg-member', 'leader')).toEqual([''])
    expect(variantsOf('wg-member', 'member:m-a')).toEqual([''])
    expect(variantsOf('wg-member', 'member:m-h')).toEqual(['raw'])
    expect(variantsOf('wg-member', 'member-human')).toEqual(['folded'])
    expect(variantsOf('wg-roster', 'member:m-lead')).toEqual([''])
    expect(variantsOf('wg-roster', 'member:m-h')).toEqual(['folded', 'raw'])
    // The person's delivery waits on their own stage, or on the folded one.
    const delivery = w1.filter((row) => row.kind === 'gate-round' && row.kGateKind === 'delivery')
    expect(delivery.map((row) => [row.kStage, row.kVariant]).sort()).toEqual([
      ['member-human', 'folded'],
      ['member:m-h', 'raw'],
    ])
    expect(variantsOf('stage-wait', 'member:m-h')).toEqual(['raw'])
    expect(variantsOf('stage-wait', 'member-human')).toEqual(['folded'])
    // Each view reads one complete set: no row twice, none missing.
    const view = (variant: 'raw' | 'folded') =>
      w1.filter((row) => row.kVariant === '' || row.kVariant === variant)
    for (const variant of ['raw', 'folded'] as const) {
      const keys = view(variant).map((row) => `${row.kind}\u0000${row.rowKey}`)
      expect(new Set(keys).size).toBe(keys.length)
    }
    // The unit row: its mode and listing extras.
    const unit = units.get('w1')!.projected.unit
    expect(unit.workgroupMode).toBe('leader_worker')
    expect(unit.type).toBe('workgroup')
    expect(unit.capability).toBe('wg-1')
    expect(unit.subjectNameFrozen).toBe('Squad')
    expect((unit.typeJson as { rounds: number }).rounds).toBe(2)
    // A free collaboration that has not ended: no round count, its own room.
    const w2 = facts.get('w2')!
    const unitRow = w2.find((row) => row.kind === 'wg-round' && row.rowKey === WG_UNIT_ROW)!
    expect(unitRow[factColumnProperty('n_rounds')]).toBeNull()
    expect(units.get('w2')!.projected.unit.workgroupMode).toBe('free_collab')
    expect(units.get('w2')!.projected.unit.terminalAt).toBeNull()
  })

  test('the read-once ports pass every argument through and answer a repeated read from memory', async () => {
    const { sources } = fakeProcessSources(scenario())
    const counted = countingSources(sources)
    const cached = cachedSources(counted.sources)
    const first = await cached.workgroups.rosters(['w1'])
    const again = await cached.workgroups.rosters(['w1'])
    const other = await cached.workgroups.rosters(['w2'])
    expect(again).toBe(first)
    expect(other.map((row) => row.taskId)).toEqual(['w2'])
    expect(counted.calls.filter((call) => call.method === 'workgroups.rosters').length).toBe(2)
    // A pure, synchronous read is not remembered but still answered.
    expect(cached.employees.transitions([])).toEqual([])
  })
})

/** The `FactValues` property of a column (the inverse of `factColumn`), for the assertions above. */
function factColumnProperty(column: string): keyof ProjectedFactRow {
  const property = column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
  if (factColumn(property as Parameters<typeof factColumn>[0]) !== column)
    throw new Error(`not a fact column: ${column}`)
  return property as keyof ProjectedFactRow
}
