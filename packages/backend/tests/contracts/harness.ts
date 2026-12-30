import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-054 W1-2 — shared harness for the API contract suite.
//
// Builds a fully-seeded in-memory app with the daemon token already mapped
// to a `__system__` admin actor (via multiAuth's daemonBuf path), plus a
// minimum set of fixture rows (agent / workflow / task / nodeRun / skill /
// memory / mcp / plugin / user) so happy-path specs in the registry can
// target real ids without each re-seeding.
//
// Shared by:
//   - packages/backend/tests/api-contract.test.ts                               (drives the registry)
//   - packages/backend/tests/architecture/rfc317-route-contract-oracle.test.ts  (registry ↔ mounted routes)

import { agentFixture, nodeRunFixture, taskFixture, workflowFixture } from '../helpers/model'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { registerProviderHttpApplicationLifetime } from '../helpers/providerHttpApplication'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

import type { Hono } from 'hono'
import { ulid } from 'ulid'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createInMemoryDb } from '../helpers/sqliteDatabase'
import type { DbClient } from '../../src/platform/persistence/sqlite/databaseClient'
import {
  composeDatabaseMigrationModule,
  createFileDatabaseConfiguration,
} from '../../src/modules/system-operations/composition/databaseMigration'
import { getWorkflow } from '../../src/modules/resource-catalog/infrastructure/workflowPersistence'
import { createUser } from '../helpers/userFixture'
import { seedCompleteStatisticsCoverage } from '../helpers/statisticsCoverage'
const openTestApplication = registerProviderHttpApplicationLifetime()

export const DAEMON_TOKEN = 'a'.repeat(64)

export interface ContractHarness {
  app: Hono
  db: DbClient
  /** Path-param substitution map for the canonical seeded fixture. */
  fixtures: SeededFixtures
  /** Temp dir set as AGENT_WORKFLOW_HOME-like path. */
  homePath: string
}

export interface SeededFixtures {
  testUsername: string
  testUserId: string
  agentId: string
  agentName: string
  skillId: string
  skillName: string
  mcpId: string
  mcpName: string
  pluginName: string
  pluginId: string
  workgroupId: string
  workflowId: string
  workflowVersion: number
  workflowSnapshotHash: string
  taskId: string
  scheduledTaskId: string
  nodeRunId: string
  memoryId: string
}

/** Build a harness with all baseline seeds in place. */
export async function buildContractHarness(): Promise<ContractHarness> {
  const db = createInMemoryDb()
  const secretBox = createSecretBoxFromKey(randomBytes(32))
  const homePath = mkdtempSync(join(tmpdir(), 'aw-contract-'))
  // Pre-seed a minimal config.json so /api/config has something to GET. The
  // path lives under our temp home so PUT /api/config does not splatter the
  // developer's real home.
  const configPath = join(homePath, 'config.json')
  const sqlitePath = join(homePath, 'db.sqlite')
  writeFileSync(configPath, JSON.stringify({ $schema_version: 1 }), 'utf-8')
  const sqlite = (db as unknown as { readonly $client: { serialize(): Uint8Array } }).$client
  writeFileSync(sqlitePath, sqlite.serialize())
  const databaseMigration = composeDatabaseMigrationModule({
    schemaHistory: persistenceSchemaBinding.history,
    contract: getLogicalSchemaContract(),
    gateOperationDigests,
    sqlitePath,
    operationsRoot: join(homePath, 'database-migrations'),
    generationPointerPath: join(homePath, 'database-generation.json'),
    configuration: createFileDatabaseConfiguration(configPath),
    // RFC-539: the harness's migration snapshots count on a tracker of their own.
    fileSnapshots: createFileSnapshotTracker(),
    admission: {
      async freezeAndDrain() {
        throw new Error('contract-harness-database-migration-admission')
      },
      async reopenSqlite() {},
      async activatePostgresql() {
        throw new Error('contract-harness-database-migration-admission')
      },
      async openPostgresqlAdmission() {
        throw new Error('contract-harness-database-migration-admission')
      },
    },
  })

  const app = (
    await openTestApplication(
      { provider: 'sqlite', db },
      {
        token: DAEMON_TOKEN,
        configPath,
        opencodeVersion: '1.15.5',
        dbVersion: 28,
        secretBox,
        databaseMigration,
        appHome: homePath,
      },
    )
  ).app

  // RFC-036 — one real user (id stable for `/api/users/:id` & PAT/identity
  // endpoints). Password matches the auth-routes.test.ts convention.
  await createUser(db, {
    username: 'alice',
    displayName: 'Alice',
    role: 'admin',
    password: 'correctPassword123',
  })
  // RFC-633: the statistics of the empty database are complete (what the daemon's first
  // background round writes; the harness runs no background job).
  await seedCompleteStatisticsCoverage(db)
  const { users, mcps, plugins, workgroups, scheduledTasks, memories } = tablesOf(db),
    { skills } = tablesOf(db)
  const aliceRows = await db.select().from(users)
  const alice = aliceRows.find((u) => u.username === 'alice')
  if (!alice) throw new Error('contract harness: failed to seed alice')

  const agentName = 'contract-agent'
  const skillName = 'contract-skill'
  const mcpName = 'contract-mcp'
  const pluginName = 'contract-plugin'
  const agentId = ulid()
  const skillId = ulid()
  const mcpId = ulid()
  const pluginId = ulid()
  const workgroupId = ulid()
  const workflowId = ulid()
  const taskId = ulid()
  const scheduledTaskId = ulid()
  const nodeRunId = ulid()
  const memoryId = ulid()

  const now = Date.now()
  await agentFixture(db, {
    id: agentId,
    name: agentName,
    description: 'contract-suite seed',
    outputs: JSON.stringify(['answer']),
  })
  await insertOne(db, skills, {
    id: skillId,
    name: skillName,
    description: 'contract-suite seed',
    ...contentRowColumns(
      legacyContentRef('skill-path', 'local-file', 'skills/contract-skill/files/'),
    ),
  })
  await insertOne(db, mcps, {
    id: mcpId,
    name: mcpName,
    description: 'contract-suite seed',
    type: 'local',
    config: JSON.stringify({ command: ['echo'] }),
    enabled: true,
  })
  await insertOne(db, plugins, {
    id: pluginId,
    name: pluginName,
    description: 'contract-suite seed',
    spec: 'fake-plugin@0.0.1',
    optionsJson: '{}',
    sourceKind: 'npm',
    cachedPath: join(homePath, 'plugins', pluginId),
    resolvedVersion: '0.0.1',
    installedAt: now,
    enabled: true,
  })
  await insertOne(db, workgroups, {
    id: workgroupId,
    name: 'contract-workgroup',
    description: 'contract-suite seed',
    instructions: '',
    mode: 'free_collab',
    ownerUserId: alice.id,
    createdAt: now,
    updatedAt: now,
  })
  await workflowFixture(db, {
    id: workflowId,
    name: 'contract-workflow',
    description: 'contract-suite seed',
    definition: JSON.stringify({
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
        {
          id: 'agent_1',
          kind: 'agent-single',
          agentId,
          agentName,
          promptTemplate: '{{topic}}',
          position: { x: 320, y: 0 },
        },
        {
          id: 'out_1',
          kind: 'output',
          ports: [{ name: 'answer', bind: { nodeId: 'agent_1', portName: 'answer' } }],
          position: { x: 640, y: 0 },
        },
      ],
      edges: [],
    }),
  })
  await taskFixture(db, {
    id: taskId,
    name: 'contract-task',
    workflowId,
    workflowSnapshot: '{}',
    repoPath: homePath,
    worktreePath: join(homePath, 'worktree'),
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'done',
    inputs: JSON.stringify({ topic: 'hello' }),
    startedAt: now,
    finishedAt: now,
    ownerUserId: alice.id,
  })
  await insertOne(db, scheduledTasks, {
    id: scheduledTaskId,
    name: 'contract-schedule',
    ownerUserId: alice.id,
    launchPayload: JSON.stringify({
      workflowId,
      name: 'contract-schedule-run',
      scratch: true,
      inputs: { topic: 'hello' },
    }),
    scheduleSpec: JSON.stringify({ kind: 'daily', at: '09:00', timezone: 'UTC' }),
    enabled: true,
    nextRunAt: now + 60_000,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  })
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'agent_1',
    status: 'done',
    promptText: 'hello',
  })
  await insertOne(db, memories, {
    id: memoryId,
    scopeType: 'global',
    scopeId: null,
    title: 'contract-memory',
    bodyMd: 'a memory for the contract suite',
    status: 'approved',
    sourceKind: 'manual',
    createdAt: now,
  })
  const workflow = await getWorkflow(db, workflowId)
  if (workflow === null) throw new Error('contract harness: failed to seed workflow')

  return {
    app,
    db,
    homePath,
    fixtures: {
      testUsername: 'alice',
      testUserId: alice.id,
      agentId,
      agentName,
      skillId,
      skillName,
      mcpId,
      mcpName,
      pluginName,
      pluginId,
      workgroupId,
      workflowId,
      workflowVersion: workflow.version,
      workflowSnapshotHash: workflow.snapshotHash,
      taskId,
      scheduledTaskId,
      nodeRunId,
      memoryId,
    },
  }
}

/** Substitute `:name` placeholders in a path template against params.
 *
 *  Examples:
 *    fillPath('/api/agents/:id', { id: '01HAGENTID000000000000000' })
 *      → '/api/agents/01HAGENTID000000000000000'
 *    fillPath('/api/tasks/:id/node-runs/:nodeRunId', { id: 't', nodeRunId: 'n' })
 *      → '/api/tasks/t/node-runs/n'
 */
export function fillPath(template: string, params: Record<string, string>): string {
  let out = template
  for (const [k, v] of Object.entries(params)) {
    out = out.replace(`:${k}`, encodeURIComponent(v))
  }
  return out
}

/** Send a request without auth header. Used for the 401 baseline test. */
export async function reqUnauthorized(app: Hono, method: string, path: string): Promise<Response> {
  return app.request(path, { method })
}

/** Send a request with the daemon token (maps to system admin actor). */
export async function reqAsAdmin(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${DAEMON_TOKEN}`,
    ...(extraHeaders ?? {}),
  }
  const init: RequestInit = { method, headers }
  if (body !== undefined) {
    if (!headers['content-type'] && !headers['Content-Type']) {
      headers['content-type'] = 'application/json'
    }
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  return app.request(path, init)
}
