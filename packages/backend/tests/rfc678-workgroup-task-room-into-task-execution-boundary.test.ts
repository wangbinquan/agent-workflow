// RFC-678 — the workgroup task room in task-execution (RFC-294 S15): the operations keep their refs, route metadata and MCP
// tools, and 83 recorded calls answer what they answered before the move, on both engines. The move itself (old places, whose
// tables) is held by the general rules: the exact top level, the DAG and the table ownership ledger.
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import goldens from './fixtures/rfc678-workgroup-task-room-goldens.json'
import mcpSurface from './fixtures/rfc672-mcp-surface.json'
import { describeEachProvider } from './helpers/eachProvider'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { taskMembershipSubquery } from './helpers/taskMembershipFacts'
import {
  recordRoomGolden,
  ROOM_GOLDEN_COMMAND_CONTEXT,
  ROOM_GOLDEN_SCENARIOS,
  type RoomComposer,
  type RoomGoldenRecord,
} from './helpers/workgroupTaskRoomGoldens'
import { composeMcpToolSurface } from '@/bootstrap/mcpToolContributions'
import { composeWorkgroupTaskRoomClarifyParticipantFactory } from '@/modules/collaboration/composition/workgroupTaskRoomClarify'
import {
  createWorkgroupRoomAgentVisibility,
  createWorkgroupTaskRoomDynamicWorkflow,
} from '@/modules/resource-catalog/composition'
import { mountWorkgroupTaskRoutes } from '@/modules/task-execution/composition'
import {
  WORKGROUP_ROOM_MCP_TOOLS,
  WORKGROUP_TASK_OPERATION_REFS,
} from '@/modules/task-execution/composition/mcp'
import {
  composeWorkgroupTaskRoom,
  createWorkgroupTaskRoomActiveUsers,
} from '@/modules/task-execution/composition/workgroupTaskRoom'
import { composeWorkgroupTaskRoomTaskParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import type {
  WorkgroupTaskRoomActiveUserDirectory,
  WorkgroupTaskRoomAgentVisibilityInTx,
  WorkgroupTaskRoomDynamicWorkflowOperations,
} from '@/modules/task-execution/application/ports/workgroupTaskRoom'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'

// Compile time: the resource-catalog implementations and the active-user adapter satisfy task-execution's ports.
const _visibility =
  createWorkgroupRoomAgentVisibility satisfies WorkgroupTaskRoomAgentVisibilityInTx
const _dynamic = createWorkgroupTaskRoomDynamicWorkflow satisfies (
  input: Parameters<typeof createWorkgroupTaskRoomDynamicWorkflow>[0],
) => WorkgroupTaskRoomDynamicWorkflowOperations
const _activeUsers = createWorkgroupTaskRoomActiveUsers satisfies (
  input: Parameters<typeof createWorkgroupTaskRoomActiveUsers>[0],
) => WorkgroupTaskRoomActiveUserDirectory
void [_visibility, _dynamic, _activeUsers]

// ---------------------------------------------------------------------------------------------------------------------
// ⑥ operation refs and route metadata, as at HEAD
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The eight refs at HEAD d661055b (resource-catalog's `inbound/http/operationRefs.ts`): key, id, method, path — with
 * RFC-719's ids (`collaboration.*` → `task-execution.*`, the rest of each name unchanged).
 */
const HEAD_REFS = [
  [
    'workgroupPendingList',
    'task-execution.list-pending-workgroups.v1',
    'GET',
    '/api/workgroup-tasks/pending',
  ],
  [
    'workgroupRoomGet',
    'task-execution.get-workgroup-room.v1',
    'GET',
    '/api/workgroup-tasks/:taskId/room',
  ],
  [
    'workgroupMessagePost',
    'task-execution.post-workgroup-message.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/messages',
  ],
  [
    'workgroupStepConfirm',
    'task-execution.confirm-workgroup-step.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/confirm',
  ],
  [
    'workgroupDynamicWorkflowConfirm',
    'task-execution.confirm-dynamic-workflow.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/dw-confirm',
  ],
  [
    'workgroupDynamicWorkflowSave',
    'task-execution.save-dynamic-workflow.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
  ],
  [
    'workgroupAssignmentDeliver',
    'task-execution.deliver-workgroup-assignment.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
  ],
  [
    'workgroupAssignmentCancel',
    'task-execution.cancel-workgroup-assignment.v1',
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
  ],
] as const

/**
 * The ten routes' metadata at HEAD d661055b (`allRouteMeta()` of the composed application, sorted by method and path),
 * with RFC-719's operation ids.
 */
const HEAD_ROUTES = [
  {
    method: 'GET',
    path: '/api/workgroup-tasks/:taskId/room',
    operation: {
      id: 'task-execution.get-workgroup-room.v1',
      method: 'GET',
      path: '/api/workgroup-tasks/:taskId/room',
    },
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'Workgroup task room state',
  },
  {
    method: 'GET',
    path: '/api/workgroup-tasks/pending',
    operation: {
      id: 'task-execution.list-pending-workgroups.v1',
      method: 'GET',
      path: '/api/workgroup-tasks/pending',
    },
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'List workgroup tasks awaiting input',
  },
  {
    method: 'GET',
    path: '/api/workgroup-tasks/pending-count',
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'Count of workgroup tasks awaiting input',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
    operation: {
      id: 'task-execution.cancel-workgroup-assignment.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
    },
    observe: {
      action: 'workgroup.cancel-assignment',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Cancel an assignment',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    operation: {
      id: 'task-execution.deliver-workgroup-assignment.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    },
    observe: {
      action: 'workgroup.deliver',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Deliver an assignment',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/confirm',
    operation: {
      id: 'task-execution.confirm-workgroup-step.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/confirm',
    },
    observe: {
      action: 'workgroup.confirm',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Confirm a workgroup task step',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-confirm',
    operation: {
      id: 'task-execution.confirm-dynamic-workflow.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/dw-confirm',
    },
    observe: {
      action: 'workgroup.plan-confirm',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Confirm a generated dynamic workflow',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
    operation: {
      id: 'task-execution.save-dynamic-workflow.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
    },
    permissions: ['tasks:execute', 'workflows:create'],
    tokenAccess: 'allow',
    summary: 'Persist a dynamic workflow as a real workflow resource',
  },
  {
    method: 'POST',
    path: '/api/workgroup-tasks/:taskId/messages',
    operation: {
      id: 'task-execution.post-workgroup-message.v1',
      method: 'POST',
      path: '/api/workgroup-tasks/:taskId/messages',
    },
    observe: {
      action: 'workgroup.message',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    executionGroup: 'task',
    permissions: ['tasks:execute'],
    tokenAccess: 'allow',
    summary: 'Post a room message',
  },
  {
    method: 'PUT',
    path: '/api/workgroup-tasks/:taskId/config',
    observe: {
      action: 'workgroup.config',
      subject: { kind: 'task', param: 'taskId' },
      mode: 'each',
    },
    permissions: ['tasks:update'],
    tokenAccess: 'never',
    summary: 'Update workgroup task config (members / switches)',
  },
]

describe('RFC-678 ⑥ the eight operation refs and the ten routes, as at HEAD', () => {
  beforeEach(() => {
    useScopedRouteRegistry({ reset: true })
  })

  test('task-execution’s refs are HEAD’s; ids take task-execution’s prefix (RFC-719, was `collaboration.`)', () => {
    expect(
      Object.entries(WORKGROUP_TASK_OPERATION_REFS).map(([name, ref]) => [
        name,
        ref.id,
        ref.method,
        ref.path,
      ]),
    ).toEqual(HEAD_REFS.map((row) => [...row]))
  })

  test('mounting the binding declares HEAD’s route metadata', () => {
    const stub: unknown = new Proxy(function stubbed() {}, {
      get: (_target, property) => (property === 'then' ? undefined : stub),
      apply: () => stub,
    })
    mountWorkgroupTaskRoutes(new Hono(), stub as never)
    expect(
      allRouteMeta()
        .filter((meta) => meta.path.startsWith('/api/workgroup-tasks'))
        .map((meta) => JSON.parse(JSON.stringify(meta)) as { method: string; path: string })
        .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`)),
    ).toEqual(HEAD_ROUTES)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑦ the MCP tools
// ---------------------------------------------------------------------------------------------------------------------

/**
 * HEAD d661055b's `tests/fixtures/rfc672-mcp-surface.json` rows for the room's tools: name, list hash, dispatch hash.
 * RFC-719 renamed the room's ids to task-execution's prefix; the dispatch rows record the operation id, so their
 * dispatch hashes are RFC-719's (list hashes unchanged).
 */
const HEAD_MCP_ROWS = [
  [
    'get_workgroup_room',
    '47f5cd94e6d253cdead81b22ae1f62079b6e5ab5795de8536c3e3bfa6df9dfd6',
    '304f5056ff6380515c3525b3d5d0af3e0ff59a51ffa2384c32845faf54b6b78e',
  ],
  [
    'post_workgroup_message',
    '8786ff74ae5b81ecfb177ee1276e446d8a9f0001d383dfacf436db3ee82ee04b',
    'c76e4f16275c78f826cb85bd4c8069b30529f896f1ecd69650821aafca0b2df9',
  ],
  [
    'confirm_workgroup_step',
    'cbeded5c4b0cfc7e78998e25769a928089c49e4efd2d022a12355371809c1bc7',
    '65fc4b07cdad758262bd48984226ca91babccd514e54ead49d7ff02cae193feb',
  ],
  [
    'confirm_workgroup_dynamic_workflow',
    'f7169f720782dc8c2714aa6f88fbe8b3d40e3da322124f9fe751efd531646142',
    '8085b23c4a5f379a5831fd0b1fb7421e9d3c575f370357d04c53d5791b2e7e20',
  ],
  [
    'save_workgroup_dynamic_workflow',
    '993f128ff84c5a4b34d8edd6e4fb4f25e3da792661cfa9369cb9af064839ef4a',
    'a302906b643eaa6cfa68c94abcb9d8d6655a602baaddf3a963582d263d3d6a48',
  ],
  [
    'deliver_workgroup_assignment',
    '7aa3313d834b4c892bf5564bdd054e4ebbdd71b000ac432e8910ae18ca449c3b',
    'b8a5cd275ab7ef706f9da88fd37e5f4061807f30374b5c3d981cbe3b8f454205',
  ],
  [
    'cancel_workgroup_assignment',
    'eadb1987f292b9d17881fd8e7438a84a4837cc07fafd1139ce7427f2a9f587be',
    '6bef33ff973f917dadb0fe99c01eb85cf7e7243e0926abff9a92477a5a01a74b',
  ],
] as const

describe('RFC-678 ⑦ the seven MCP tools', () => {
  test('the fixture rows changed owner only (the list and dispatch hashes rfc672 checks against the live surface are HEAD’s)', () => {
    const rows = mcpSurface.tools.filter((tool) =>
      HEAD_MCP_ROWS.some(([name]) => name === tool.name),
    )
    expect(rows.map((tool) => [tool.name, tool.owner, tool.list, tool.dispatch])).toEqual(
      HEAD_MCP_ROWS.map(([name, list, dispatch]) => [name, 'task-execution', list, dispatch]),
    )
    expect(mcpSurface.tools.filter((tool) => tool.owner === 'resource-catalog')).toEqual([])
  })

  test('task-execution contributes them, in HEAD’s `tools/list` slot, bound to its refs', () => {
    expect(Object.keys(WORKGROUP_ROOM_MCP_TOOLS)).toEqual(HEAD_MCP_ROWS.map(([name]) => name))
    const names = composeMcpToolSurface().tools.map((tool) => tool.name)
    expect(names).toEqual(mcpSurface.tools.map((tool) => tool.name))
    const at = names.indexOf('save_clarify_draft')
    expect(names.slice(at, at + 9)).toEqual([
      'save_clarify_draft',
      ...HEAD_MCP_ROWS.map(([name]) => name),
      'list_fusions',
    ])
    const ids = new Set<string>(HEAD_REFS.map(([, id]) => id))
    for (const tool of Object.values(WORKGROUP_ROOM_MCP_TOOLS))
      for (const ref of Object.values(
        (tool as { operations?: Record<string, { id: string }> }).operations ?? {},
      ))
        expect([tool.name, ids.has(ref.id)]).toEqual([tool.name, true])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// ⑧ behaviour on both engines: the HEAD goldens
// ---------------------------------------------------------------------------------------------------------------------

interface GoldenRow {
  readonly label: string
  readonly result: unknown
  readonly events: unknown[]
  readonly identities: unknown[]
  readonly taskStatus: unknown[]
  readonly roomRows: string
  readonly engines: Record<string, { roomStatements: string | null; eventAt: number[] }>
}
const GOLDENS = goldens.scenarios as unknown as Record<string, GoldenRow[]>

/** The room as bootstrap composes it (participant factories from the test bindings). */
const composeLikeBootstrap =
  (agentVisibility: WorkgroupTaskRoomAgentVisibilityInTx): RoomComposer =>
  (dependencies) =>
    composeWorkgroupTaskRoom({
      work: openApplicationWork(),
      ...dependencies,
      dynamicWorkflow: dependencies.dynamicWorkflow as never,
      broadcast: dependencies.broadcast as never,
      agentVisibility,
      taskParticipantFactory: composeWorkgroupTaskRoomTaskParticipantFactory({
        memberTaskIds: taskMembershipSubquery,
        seedMembers: TEST_MEMBER_ADMISSION.seedMembers,
        collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
      }),
    }) as never

/** A record in the fixture's shape (its engine-specific part under `engine`). */
function asGolden(record: RoomGoldenRecord): unknown {
  const events = record.events as Array<{ at: number }>
  return {
    label: record.label,
    result: record.result,
    events: events.map(({ at: _at, ...rest }) => rest),
    identities: record.identities,
    taskStatus: record.taskStatus,
    roomRows: record.roomRows,
    engine: { roomStatements: record.roomStatements, eventAt: events.map((event) => event.at) },
  }
}
/**
 * RFC-722: the one difference from HEAD's fixture — a room event's correlation ref is the command context's correlation
 * id (HEAD: the call's event group id) and its causation ref the command's operation id (HEAD: null, not recorded). The
 * operation ref, the event group id and its ordinal stay HEAD's.
 */
const fromFixture = (row: GoldenRow, engine: string): unknown => {
  const { engines, identities, ...rest } = row
  return {
    ...rest,
    identities: identities.map((identity) => {
      const recorded = identity as Readonly<Record<string, unknown>>
      if (recorded.correlationRef !== recorded.eventGroupId)
        throw new Error(`HEAD fixture: correlation ref is not the event group id (${row.label})`)
      return {
        ...recorded,
        correlationRef: ROOM_GOLDEN_COMMAND_CONTEXT.operation.correlationId,
        causationRef: ROOM_GOLDEN_COMMAND_CONTEXT.operation.operationId,
      }
    }),
    engine: engines[engine],
  }
}

describeEachProvider('RFC-678 ⑧ the moved room against the HEAD goldens', (harness) => {
  test('the fixture covers every scenario (83 calls, both engines)', () => {
    expect(Object.keys(GOLDENS)).toEqual(ROOM_GOLDEN_SCENARIOS.map((scenario) => scenario.name))
    expect(Object.values(GOLDENS).flat()).toHaveLength(83)
  })
  for (const scenario of ROOM_GOLDEN_SCENARIOS)
    test(
      scenario.name,
      async () => {
        const engine = String(harness.capabilities.provider)
        const records = await recordRoomGolden(
          harness,
          composeLikeBootstrap(createWorkgroupRoomAgentVisibility),
          scenario,
        )
        expect(records.map((record) => asGolden(record))).toEqual(
          GOLDENS[scenario.name]!.map((row) => fromFixture(row, engine)),
        )
      },
      60_000,
    )

  test('negative control: a room whose agent check lets a hidden agent through is told apart', async () => {
    const engine = String(harness.capabilities.provider)
    const scenario = ROOM_GOLDEN_SCENARIOS.find((candidate) => candidate.name === 'updateConfig')!
    const permissive: WorkgroupTaskRoomAgentVisibilityInTx = (tx) => {
      const real = createWorkgroupRoomAgentVisibility(tx)
      return {
        async resolveAddedAgents(authority, ids) {
          const all = await real.resolveAddedAgents(
            { ...authority, permissions: new Set(['resource-acl:bypass']) } as never,
            ids,
          )
          return all
        },
      }
    }
    const records = await recordRoomGolden(harness, composeLikeBootstrap(permissive), scenario)
    const observed = records.map((record) => asGolden(record))
    const expected = GOLDENS.updateConfig!.map((row) => fromFixture(row, engine))
    const differing = observed
      .map((row, index) => (JSON.stringify(row) === JSON.stringify(expected[index]) ? null : index))
      .filter((index) => index !== null)
    expect(differing.length).toBeGreaterThan(0)
    expect(
      (observed[3] as { result: { code?: string } }).result.code,
      'hidden + missing → only the missing one is refused',
    ).toBe('acl-missing-refs')
    expect(JSON.stringify(observed[3])).not.toContain('ag-hidden')
  }, 60_000)
})
