// RFC-719 T1 — identity oracles for the platform vocabulary move (RFC-294 S21 step 1).
//
// Why this exists: RFC-719 takes business vocabulary out of `platform/operations` and `platform/websocket` (the API
// docs' `tasks` row and REST example, the WebSocket revocation reasons) and renames 13 in-process compatibility
// operation ids. None of that may change what a client sees. These oracles were written BEFORE the change and ran green
// on the pre-change code; the expected values are hand-written (never generated from the code under test):
// ① `GET /api/docs/api` per role: the matrix rows in order, each row's verbs, and the four client snippets;
// ② the WebSocket revalidation matrix: per trigger × credential (re-resolves / revoked) × delivery (sent / dropped /
//    throws) → control frames, closes, stats and the `ws-revalidate` log label; the three port methods;
// ③ the 13 renamed operations: each (method, path) is still bound by the same MCP tools with the same permission
//    points — whatever its id is called;
// ④ (added with the change, the runtime half of the RFC-719 guard's prefix rule) every id the composed catalog
//    declares has a prefix registered in `architecture/operationIdPrefixes.ts`.
// Only the `trigger()` adapter below changed with RFC-719 (reason strings became owner-defined triggers).
import { describe, expect, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { createSession } from './helpers/auth/sessionStore'
import { MCP_TOOL_SURFACE } from './helpers/mcpToolSurface'
import { OPERATION_ID_PREFIXES, operationIdPrefix } from './architecture/operationIdPrefixes'
import { captureOperationCatalogForTests } from '@/platform/operations/catalog'
import { createLogger, type Logger } from '@/platform/logging/logger'
import {
  AUTHORITY_REVALIDATION,
  createWebSocketConnections,
  WS_CLOSE_AUTH_REVOKED,
} from '@/platform/websocket/connections'
import type { RevalidationTrigger } from '@/platform/websocket/revalidation'
import { RESOURCE_ACL_REVALIDATION } from '@/modules/resource-catalog/composition/resourceAcl'
import { TASK_MEMBERS_REVALIDATION } from '@/modules/collaboration/composition'

// ---------------------------------------------------------------------------
// ① API docs

const MATRIX_ROWS = {
  user: [
    'agents:create,update,delete',
    'skills:create,update,delete',
    'mcps:create,update,delete,execute',
    'plugins:create,update,delete,execute',
    'workflows:create,update,delete,execute',
    'workgroups:create,update,delete',
    'scheduled-tasks:create,update,delete,execute',
    'capability-templates:create,update,delete',
    'memory:create,update,delete',
    'tasks:update,execute',
  ],
  manager: [
    'agents:create,update,delete',
    'skills:create,update,delete',
    'mcps:create,update,delete,execute',
    'plugins:create,update,delete,execute',
    'workflows:create,update,delete,execute',
    'workgroups:create,update,delete',
    'scheduled-tasks:create,update,delete,execute',
    'repos:create,update,delete,execute',
    'capability-templates:create,update,delete',
    'memory:create,update,delete',
    'tasks:update,execute',
  ],
  admin: [
    'agents:create,update,delete',
    'skills:create,update,delete',
    'mcps:create,update,delete,execute',
    'plugins:create,update,delete,execute',
    'workflows:create,update,delete,execute',
    'workgroups:create,update,delete',
    'scheduled-tasks:create,update,delete,execute',
    'repos:create,update,delete,execute',
    'capability-templates:create,update,delete',
    'memory:create,update,delete',
    'tasks:update,delete,execute',
  ],
} as const

const SNIPPETS = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    language: 'bash',
    code: 'claude mcp add --transport http agent-workflow http://host:7777/api/mcp \\\n  --header "Authorization: Bearer <your-token>"',
  },
  {
    id: 'opencode',
    label: 'opencode',
    language: 'json',
    code: '{\n  "mcp": {\n    "agent-workflow": {\n      "type": "remote",\n      "url": "http://host:7777/api/mcp",\n      "headers": {\n        "Authorization": "Bearer <your-token>"\n      },\n      "oauth": false,\n      "enabled": true\n    }\n  }\n}',
  },
  {
    id: 'generic',
    label: 'Any MCP client',
    language: 'json',
    code: '{\n  "mcpServers": {\n    "agent-workflow": {\n      "type": "streamable-http",\n      "url": "http://host:7777/api/mcp",\n      "headers": {\n        "Authorization": "Bearer <your-token>"\n      }\n    }\n  }\n}',
  },
  {
    id: 'curl',
    label: 'curl (REST)',
    language: 'bash',
    code: 'curl -H "Authorization: Bearer <your-token>" \\\n  http://host:7777/api/tasks',
  },
]

describeEachProviderHttpApplication(
  'RFC-719 ① GET /api/docs/api per role: matrix rows, verbs and client snippets unchanged',
  { token: 'b'.repeat(64), opencodeVersion: null, dbVersion: 1, tempPrefix: 'aw-rfc719-docs-' },
  (scope) => {
    test('user / manager / admin', async () => {
      const { app } = await scope.open()
      for (const role of ['user', 'manager', 'admin'] as const) {
        const user = await createUser(scope.harness.db, {
          username: `rfc719-${role}`,
          displayName: role,
          role,
          password: 'pw12345678',
        })
        const { token } = await createSession({ db: scope.harness.db, userId: user.id })
        const response = await app.request('/api/docs/api', {
          headers: { Authorization: `Bearer ${token}`, Host: 'host:7777' },
        })
        expect(response.status).toBe(200)
        const docs = (await response.json()) as {
          role: string
          grantablePermissions: Array<{
            resource: string
            verbs: Array<{ verb: string; permission: string }>
          }>
          snippets: unknown
          mcp: unknown
        }
        expect(docs.role).toBe(role)
        expect(
          docs.grantablePermissions.map(
            (row) => `${row.resource}:${row.verbs.map((entry) => entry.verb).join(',')}`,
          ),
        ).toEqual([...MATRIX_ROWS[role]])
        for (const row of docs.grantablePermissions)
          for (const entry of row.verbs)
            expect(entry.permission).toBe(`${row.resource}:${entry.verb}`)
        expect(docs.snippets).toEqual(SNIPPETS)
        expect(docs.mcp).toEqual({
          endpoint: '/api/mcp',
          transport: 'Streamable HTTP (stateless)',
          auth: 'Bearer <personal access token>',
        })
      }
    }, 120_000)

    test('RFC-719 ④ (runtime half): every id the composed catalog declares has a registered prefix', async () => {
      await scope.open()
      const checkpoint = captureOperationCatalogForTests()
      const declared = checkpoint.declarationsById.map(([, declaration]) => declaration)
      expect(declared.length).toBeGreaterThanOrEqual(500)
      const prefixes = new Set(declared.map((declaration) => operationIdPrefix(declaration.id)))
      expect(
        [...prefixes].filter((prefix) => prefix === null || !(prefix in OPERATION_ID_PREFIXES)),
      ).toEqual([])
      // Aliases keep a retired route-derived id (RFC-346); route-derived ids are the platform's.
      expect(
        declared
          .filter((declaration) => declaration.implementation === 'alias')
          .filter((declaration) => !declaration.id.startsWith('legacy-http.')),
      ).toEqual([])
      // No dead registration: every registered prefix is used (the MCP transport's local ids are tool bindings).
      expect(
        Object.keys(OPERATION_ID_PREFIXES).filter(
          (prefix) => prefix !== 'mcp' && !prefixes.has(prefix),
        ),
      ).toEqual([])
    }, 120_000)
  },
)

// ---------------------------------------------------------------------------
// ② WebSocket revalidation matrix

/** The revocations a write point can raise today (the identity-access four, the two owners', the transport's). */
const LABELS = [
  'session-revoked',
  'sessions-revoked-bulk',
  'pat-revoked',
  'bootstrap-completed',
  'resource-acl-changed',
  'task-members-changed',
  'authority-changed',
] as const
type Label = (typeof LABELS)[number]

/**
 * RFC-719 T1 adapter — the only part that changed with RFC-719. Before the change a revocation was its reason string;
 * now identity-access's labels are plain triggers (bootstrap wraps them), resource-catalog and collaboration define
 * theirs, and the account fence's is the transport's own.
 */
const TRIGGERS: Readonly<Record<Label, RevalidationTrigger>> = {
  'session-revoked': { reason: 'session-revoked' },
  'sessions-revoked-bulk': { reason: 'sessions-revoked-bulk' },
  'pat-revoked': { reason: 'pat-revoked' },
  'bootstrap-completed': { reason: 'bootstrap-completed' },
  'resource-acl-changed': RESOURCE_ACL_REVALIDATION,
  'task-members-changed': TASK_MEMBERS_REVALIDATION,
  'authority-changed': AUTHORITY_REVALIDATION,
}
const trigger = (label: Label): RevalidationTrigger => TRIGGERS[label]

interface Probe {
  readonly ws: ServerWebSocket<never>
  readonly sent: unknown[]
  readonly closes: Array<{ code: number; reason: string }>
}

function probe(
  resolves: boolean,
  delivery: 'sent' | 'dropped' | 'throws',
  authorityRevision: number | null = 7,
): Probe {
  const sent: unknown[] = []
  const closes: Array<{ code: number; reason: string }> = []
  const actor = {
    user: { id: 'u-719' },
    source: 'session',
    permissions: new Set(),
    ...(authorityRevision === null ? {} : { authorityRevision }),
  }
  const data = {
    channel: { kind: 'rfc719-probe' },
    spec: { revalidation: { cache: { kind: 'none' } } },
    lifecycle: undefined,
    actor,
    authority: 'A',
    credentials: {
      revalidationKey: () => 'k',
      reresolve: async () => (resolves ? { actor, authority: 'A' } : null),
    },
    credential: 'c',
    closing: false,
    revalidating: false,
    upgradeEpoch: 0,
    unsubscribe: () => {},
    visibilityCache: new Map(),
  }
  const ws = {
    data,
    send(payload: string) {
      sent.push(JSON.parse(payload))
      if (delivery === 'throws') throw new Error('send failed')
      return delivery === 'dropped' ? 0 : payload.length
    },
    close(code: number, reason: string) {
      closes.push({ code, reason })
    },
  } as unknown as ServerWebSocket<never>
  return { ws, sent, closes }
}

function recordingLog(): { readonly log: Logger; readonly lines: string[] } {
  const lines: string[] = []
  const base = createLogger('ws.revalidate')
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`)
    }
  const log: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => base,
  }
  return { log, lines }
}

/** Hand-written: the control frame a surviving connection receives, and the close an undelivered frame causes. */
const FRAME: Partial<Record<Label, unknown>> = {
  'resource-acl-changed': { type: 'resource-acl.changed' },
  'authority-changed': { type: 'authority.changed', revision: 7 },
}
const UNDELIVERED: Partial<Record<Label, { dropped: string; throws: string }>> = {
  'authority-changed': {
    dropped: 'authority-notification-dropped',
    throws: 'authority-notification-failed',
  },
}

describe('RFC-719 ② WebSocket revalidation: frames, closes and log labels per trigger', () => {
  for (const label of LABELS)
    for (const delivery of ['sent', 'dropped', 'throws'] as const) {
      test(`${label} × credential re-resolves × frame ${delivery}`, async () => {
        const { log, lines } = recordingLog()
        const connections = createWebSocketConnections({ log })
        const live = probe(true, delivery)
        connections.track(live.ws as never)
        const target = label === 'authority-changed' ? { userId: 'u-719', revision: 3 } : undefined
        const stats = await connections.revalidateAll(trigger(label), 1, target)
        expect(stats).toEqual({ scanned: 1, closedAuth: 0, closedGate: 0, refreshed: 1 })
        expect(live.sent).toEqual(FRAME[label] === undefined ? [] : [FRAME[label]])
        const closeReason = delivery === 'sent' ? undefined : UNDELIVERED[label]?.[delivery]
        expect(live.closes).toEqual(
          closeReason === undefined ? [] : [{ code: WS_CLOSE_AUTH_REVOKED, reason: closeReason }],
        )
        expect(lines).toEqual([])
      })
      test(`${label} × credential revoked × frame ${delivery}`, async () => {
        const { log, lines } = recordingLog()
        const connections = createWebSocketConnections({ log })
        const live = probe(false, delivery)
        connections.track(live.ws as never)
        const stats = await connections.revalidateAll(trigger(label), 1)
        expect(stats).toEqual({ scanned: 1, closedAuth: 1, closedGate: 0, refreshed: 0 })
        expect(live.sent).toEqual([])
        expect(live.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revoked' }])
        expect(lines).toEqual([
          `info ws-revalidate ${JSON.stringify({ reason: label, scanned: 1, closedAuth: 1, closedGate: 0, refreshed: 0 })}`,
        ])
      })
    }

  test('the port: revokedAndWait / revoked carry the trigger; authorityChanged sends the transport frame', async () => {
    for (const label of LABELS.filter((candidate) => candidate !== 'authority-changed')) {
      const { log, lines } = recordingLog()
      const connections = createWebSocketConnections({ log })
      const kept = probe(true, 'sent')
      connections.track(kept.ws as never)
      await connections.revalidation.revokedAndWait(trigger(label))
      const revoked = probe(false, 'sent')
      connections.track(revoked.ws as never)
      connections.revalidation.revoked(trigger(label))
      for (let spin = 0; spin < 50 && revoked.closes.length === 0; spin++) await Bun.sleep(1)
      expect([label, kept.sent]).toEqual([
        label,
        FRAME[label] === undefined ? [] : [FRAME[label], FRAME[label]],
      ])
      expect(revoked.closes).toEqual([{ code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revoked' }])
      expect(connections.epoch()).toBe(2)
      expect(lines).toEqual([
        `info ws-revalidate ${JSON.stringify({ reason: label, scanned: 2, closedAuth: 1, closedGate: 0, refreshed: 1 })}`,
      ])
    }
    const { log } = recordingLog()
    const connections = createWebSocketConnections({ log })
    const kept = probe(true, 'sent')
    connections.track(kept.ws as never)
    connections.revalidation.authorityChanged('u-719', 9)
    for (let spin = 0; spin < 50 && kept.sent.length === 0; spin++) await Bun.sleep(1)
    expect(kept.sent).toEqual([{ type: 'authority.changed', revision: 7 }])
    const dropped = probe(true, 'dropped')
    connections.track(dropped.ws as never)
    connections.revalidation.authorityChanged('u-719', 10)
    for (let spin = 0; spin < 50 && dropped.closes.length === 0; spin++) await Bun.sleep(1)
    expect(dropped.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'authority-notification-dropped' },
    ])
  })

  test('authority frame revision: the principal’s, else the targeted revision, else 0', async () => {
    for (const [principalRevision, target, revision] of [
      [7, { userId: 'u-719', revision: 3 }, 7],
      [null, { userId: 'u-719', revision: 3 }, 3],
      [null, undefined, 0],
    ] as const) {
      const connections = createWebSocketConnections({ log: recordingLog().log })
      const live = probe(true, 'sent', principalRevision)
      connections.track(live.ws as never)
      await connections.revalidateAll(trigger('authority-changed'), 1, target)
      expect([principalRevision, target?.revision, live.sent]).toEqual([
        principalRevision,
        target?.revision,
        [{ type: 'authority.changed', revision }],
      ])
    }
  })

  test('a failed pass closes every frozen socket auth-revalidation-failed and logs the label', async () => {
    const { log, lines } = recordingLog()
    const connections = createWebSocketConnections({ log })
    const live = probe(true, 'sent')
    ;(live.ws.data as unknown as { spec: unknown }).spec = undefined
    connections.track(live.ws as never)
    await expect(
      connections.revalidation.revokedAndWait(trigger('task-members-changed')),
    ).rejects.toThrow()
    expect(live.closes).toEqual([
      { code: WS_CLOSE_AUTH_REVOKED, reason: 'auth-revalidation-failed' },
    ])
    expect(lines.map((line) => line.replace(/"err":"[^"]*"/, '"err":"E"'))).toEqual([
      'warn ws-revalidate-threw {"reason":"task-members-changed","err":"E"}',
    ])
  })
})

// ---------------------------------------------------------------------------
// ③ the renamed operations: same routes, same tools, same permissions

/** (method, path) → the MCP tools binding it (hand-written from the HEAD surface). */
const RENAMED_ROUTES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['GET', '/api/workgroup-tasks/pending', ['list_pending_gates']],
  ['GET', '/api/workgroup-tasks/:taskId/room', ['get_workgroup_room']],
  ['POST', '/api/workgroup-tasks/:taskId/messages', ['post_workgroup_message']],
  ['POST', '/api/workgroup-tasks/:taskId/confirm', ['confirm_workgroup_step']],
  ['POST', '/api/workgroup-tasks/:taskId/dw-confirm', ['confirm_workgroup_dynamic_workflow']],
  ['POST', '/api/workgroup-tasks/:taskId/dw-save-as-workflow', ['save_workgroup_dynamic_workflow']],
  [
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    ['deliver_workgroup_assignment'],
  ],
  ['POST', '/api/workgroup-tasks/:taskId/assignments/:id/cancel', ['cancel_workgroup_assignment']],
  ['GET', '/api/fusions', ['list_fusions', 'list_pending_gates']],
  ['GET', '/api/fusions/:id', ['get_fusion']],
  ['POST', '/api/fusions/:id/approve', ['approve_fusion']],
  ['POST', '/api/fusions/:id/reject', ['reject_fusion']],
  ['POST', '/api/fusions/:id/cancel', ['cancel_fusion']],
]

/** The permission points each of those tools requires (hand-written from the HEAD surface). */
const TOOL_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  list_pending_gates: [],
  get_workgroup_room: [],
  post_workgroup_message: ['tasks:execute'],
  confirm_workgroup_step: ['tasks:execute'],
  confirm_workgroup_dynamic_workflow: ['tasks:execute'],
  save_workgroup_dynamic_workflow: ['tasks:execute', 'workflows:create'],
  deliver_workgroup_assignment: ['tasks:execute'],
  cancel_workgroup_assignment: ['tasks:execute'],
  list_fusions: [],
  get_fusion: [],
  approve_fusion: ['skills:update', 'memory:update'],
  reject_fusion: ['tasks:execute'],
  cancel_fusion: ['tasks:execute'],
}

describe('RFC-719 ③ the 13 renamed compatibility operations keep their routes and MCP tools', () => {
  test('each (method, path) is bound by the same tools through one id; the tools keep their permissions', () => {
    for (const [method, path, tools] of RENAMED_ROUTES) {
      const binding = MCP_TOOL_SURFACE.tools
        .filter((tool) =>
          Object.values(tool.operations).some((ref) => ref.method === method && ref.path === path),
        )
        .map((tool) => tool.name)
        .sort()
      expect([method, path, binding]).toEqual([method, path, [...tools].sort()])
      const ids = new Set(
        MCP_TOOL_SURFACE.tools.flatMap((tool) =>
          Object.values(tool.operations)
            .filter((ref) => ref.method === method && ref.path === path)
            .map((ref) => ref.id),
        ),
      )
      expect([method, path, ids.size]).toEqual([method, path, 1])
    }
    for (const [name, permissions] of Object.entries(TOOL_PERMISSIONS)) {
      const tool = MCP_TOOL_SURFACE.tools.find((candidate) => candidate.name === name)
      const actual: readonly string[] | undefined = tool?.permissions
      expect([name, actual]).toEqual([name, permissions])
    }
  })
})
