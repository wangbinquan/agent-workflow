// RFC-104 — built-in resource read-only lock.
//
// Locks the guarantee that the two framework-seeded DB rows (agent
// `aw-skill-merger`, workflow `aw-skill-fusion`) are read-only: no mutate /
// delete / rename / ACL-change / manual launch / import-overwrite, refused even
// for the strongest actor (the daemon `__system__` ADMIN token — if it's
// blocked, every lesser actor is too, since `assertNotBuiltin` is actor-blind
// and runs BEFORE the owner check). Closes the footgun from the design Q&A:
// changing a built-in's owner/visibility used to un-hide AND unlock it.
//
// The framework-INTERNAL path (fusion → service `startTask`, + seed self-heal)
// is intentionally NOT locked; fusion-engine.test.ts proves it still runs the
// built-ins end to end. Here we pin: the route guards (403 `builtin-readonly`),
// the drift-proof column discriminator, deterministic seed self-heal, and the
// DB-level "≤1 built-in per name" guarantee that de-ambiguates fusionWorkflowId.

import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import {
  agentFixture,
  patchAgentFixture,
  patchWorkflowFixture,
  readAgentFixtures,
  readWorkflowFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { schemaFixtureDb } from './helpers/schemaFixture'
import { describe, expect, test } from 'bun:test'
import type { WorkflowDetail } from '@agent-workflow/shared'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'

import { seedFusionResources } from '../src/modules/knowledge-evolution/application/fusionOrchestration'
import {
  QUARANTINED_FUSION_SKILL_ID,
  SKILL_FUSION_WORKFLOW_ID,
  SKILL_FUSION_WORKFLOW_NAME,
  SKILL_MERGER_AGENT_ID,
  SKILL_MERGER_AGENT_NAME,
  assertNotBuiltin,
  isBuiltinRow,
} from '../src/modules/resource-catalog/domain/systemResources'
import { composeSqliteFusionPersistence } from '../src/modules/knowledge-evolution/composition/fusion'
import { createRuntime } from './helpers/runtimeRegistryApplication'
import { listWorkflows } from '../src/modules/resource-catalog/infrastructure/legacy/workflow'
import { ForbiddenError } from '../src/platform/errors/domainErrors'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { TEST_SQLITE_FUSION_PARTICIPANTS } from './helpers/fusionParticipants'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
const TOKEN = 'a'.repeat(64) // 64-char hex → the __system__ ADMIN daemon actor
const SRC = resolve(import.meta.dir, '..', 'src')

async function buildApp(
  scope: ProviderHttpApplicationScope,
): Promise<{ db: PersistenceDb; app: Hono }> {
  return { db: scope.harness.db, app: (await scope.open()).app }
}

function seedFusionResourcesForDb(db: PersistenceDb): Promise<void> {
  return seedFusionResources(
    composeSqliteFusionPersistence({
      createSkillRows: createFusionSkillRows,
      ...TEST_SQLITE_FUSION_PARTICIPANTS,
      db,
      createWorkflowExecutionQueries,
      appHome: '/tmp',
    }),
  )
}

async function api(app: Hono, path: string, init?: RequestInit): Promise<Response> {
  return app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(init?.headers ?? {}) },
  })
}

function agentPayload(name: string): Record<string, unknown> {
  return {
    name,
    description: 'sample',
    outputs: ['out1'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    bodyMd: '# hi',
  }
}

async function builtinWorkflowId(db: PersistenceDb): Promise<string> {
  const wf = (await listWorkflows(db)).find(
    (w) => w.name === SKILL_FUSION_WORKFLOW_NAME && w.builtin,
  )
  if (!wf) throw new Error('built-in workflow not seeded')
  return wf.id
}

async function builtinAgentId(db: PersistenceDb): Promise<string> {
  const agent = (await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME })).find(
    (row) => row.builtin,
  )
  if (!agent) throw new Error('built-in agent not seeded')
  return agent.id
}

async function expect403Builtin(res: Response): Promise<void> {
  expect(res.status).toBe(403)
  expect(JSON.stringify(await res.json())).toContain('builtin-readonly')
}

async function workflowDetail(app: Hono, id: string): Promise<WorkflowDetail> {
  const res = await api(app, `/api/workflows/${id}`)
  expect(res.status).toBe(200)
  return (await res.json()) as WorkflowDetail
}

async function agentRevision(
  app: Hono,
  id: string,
): Promise<{ expectedUpdatedAt: number; expectedAclRevision: number }> {
  const res = await api(app, `/api/agents/${id}`)
  expect(res.status).toBe(200)
  const agent = (await res.json()) as { updatedAt: number; aclRevision?: number }
  return {
    expectedUpdatedAt: agent.updatedAt,
    expectedAclRevision: agent.aclRevision ?? 0,
  }
}

/** Insert a task row whose workflow is the built-in (mirrors task-collab-launch). */
async function seedTaskOnWorkflow(db: PersistenceDb, wfId: string): Promise<string> {
  const id = ulid()
  await taskFixture(db, {
    id,
    name: 'fixture',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    repoUrl: null,
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    baseCommit: null,
    status: 'interrupted',
    inputs: '{}',
    maxDurationMs: null,
    maxTotalTokens: null,
    startedAt: 0,
    finishedAt: 0,
    errorSummary: null,
    errorMessage: null,
    failedNodeId: null,
    expiresAt: null,
    deletedAt: null,
    schemaVersion: 1,
    ownerUserId: SYSTEM_USER_ID,
  })

  return id
}

describeEachProviderHttpApplication(
  'RFC-104 — route guards refuse mutating a built-in (even as admin)',
  {
    token: TOKEN,
    opencodeVersion: '1.15.0',
    dbVersion: 1,
    tempPrefix: 'aw-rfc104-',
  },
  (scope) => {
    test('Settings resolves the merger through its stable semantic route', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)

      const response = await api(app, '/api/agents/builtins/skill-merger')
      expect(response.status).toBe(200)
      expect((await response.json()) as { id: string; builtin: boolean }).toMatchObject({
        id: SKILL_MERGER_AGENT_ID,
        builtin: true,
      })
      expect((await api(app, `/api/agents/${SKILL_MERGER_AGENT_NAME}`)).status).toBe(404)
    })

    test('agent PUT / DELETE / rename on the built-in → 403 builtin-readonly', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const base = `/api/agents/${await builtinAgentId(db)}`
      const revision = await agentRevision(app, await builtinAgentId(db))

      await expect403Builtin(
        await api(app, base, {
          method: 'PUT',
          body: JSON.stringify({ description: 'hijack', ...revision }),
        }),
      )
      await expect403Builtin(await api(app, base, { method: 'DELETE' }))
      await expect403Builtin(
        await api(app, `${base}/rename`, {
          method: 'POST',
          body: JSON.stringify({ newName: 'x', ...revision }),
        }),
      )

      // The row survived all three attempts, unmodified.
      const row = (await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME }))[0]
      expect(row?.description).toContain('skill-fusion worker')
      expect(row?.builtin).toBe(true)
    })

    // RFC-117: the built-in commit/merger agent (aw-skill-merger) gets a NARROW
    // exemption — a runtime-ONLY patch is allowed (admin) so fusion can be pointed
    // at a runtime profile (the "select a runtime" parity user agents have); any
    // other field, or a mixed patch, is still 403 (RFC-104).
    test('RFC-117: built-in agent accepts a runtime-ONLY patch; mixed/other fields still 403', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      await createRuntime(runtimeRegistryPersistence(db), {
        name: 'oc-haiku',
        protocol: 'opencode',
        model: 'haiku',
      })
      const base = `/api/agents/${await builtinAgentId(db)}`
      const revision = await agentRevision(app, await builtinAgentId(db))

      // runtime-only patch lands.
      const ok = await api(app, base, {
        method: 'PUT',
        body: JSON.stringify({ runtime: 'oc-haiku', ...revision }),
      })
      expect(ok.status).toBe(200)
      const updated = (await ok.clone().json()) as { updatedAt: number; aclRevision?: number }
      expect((await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME }))[0]?.runtime).toBe(
        'oc-haiku',
      )

      // a mixed patch (runtime + another field) is still rejected — no smuggling.
      await expect403Builtin(
        await api(app, base, {
          method: 'PUT',
          body: JSON.stringify({
            runtime: 'oc-haiku',
            description: 'hijack',
            expectedUpdatedAt: updated.updatedAt,
            expectedAclRevision: updated.aclRevision ?? 0,
          }),
        }),
      )
      // built-in description untouched (the mixed patch didn't land).
      expect(
        (await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME }))[0]?.description,
      ).toContain('skill-fusion worker')
    })

    test('workflow PUT / DELETE on the built-in → 403 builtin-readonly', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)
      const workflow = await workflowDetail(app, id)

      await expect403Builtin(
        await api(app, `/api/workflows/${id}`, {
          method: 'PUT',
          body: JSON.stringify({
            expectedVersion: workflow.version,
            clientMutationId: ulid(),
            snapshot: {
              name: workflow.name,
              description: 'hijack',
              definition: workflow.definition,
            },
          }),
        }),
      )
      await expect403Builtin(
        await api(app, `/api/workflows/${id}`, {
          method: 'DELETE',
          body: JSON.stringify({ expectedVersion: workflow.version, clientMutationId: ulid() }),
        }),
      )
      expect((await readWorkflowFixtures(db, { id }))[0]?.builtin).toBe(true)
    })

    test('ACL PUT (owner/visibility/grants) on built-in agent + workflow → 403 (the footgun)', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)

      const agentId = await builtinAgentId(db)
      await expect403Builtin(
        await api(app, `/api/agents/${agentId}/acl`, {
          method: 'PUT',
          body: JSON.stringify({
            visibility: 'private',
            expectedResourceId: agentId,
            expectedAclRevision: 0,
          }),
        }),
      )
      await expect403Builtin(
        await api(app, `/api/workflows/${id}/acl`, {
          method: 'PUT',
          body: JSON.stringify({
            ownerUserId: 'someone',
            visibility: 'private',
            expectedResourceId: id,
            expectedAclRevision: 0,
          }),
        }),
      )
      // Owner + visibility unchanged → still hidden + still resolvable as built-in.
      const wf = (await readWorkflowFixtures(db, { id }))[0]
      expect(wf?.ownerUserId).toBe(SYSTEM_USER_ID)
      expect(wf?.visibility).toBe('public')
    })

    test('POST /api/tasks launching the built-in workflow → 403 builtin-readonly', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)
      const res = await api(app, '/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          name: 'manual-launch-attempt',
          workflowId: id,
          repoUrl: 'https://git.invalid/placeholder.git',
          ref: 'main',
          inputs: {},
        }),
      })
      await expect403Builtin(res)
    })

    // RFC-271 C2 显式改判：裸 YAML 导入端点已下线，这条针对它的内置只读守卫随之
    // 退场。**守卫本身仍在**——`insertWorkflowInTx` / `commitWorkflowSaveInTx` 这两个
    // 持久化原语上的 builtin 判据一字未动，同文件其余用例就在锁它们；配置包导入走的
    // 也正是那两个原语。

    test('the guard does NOT over-block normal (non-built-in) resources', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      await createRuntime(runtimeRegistryPersistence(db), {
        name: 'opencode',
        protocol: 'opencode',
        model: 'openai/gpt-5.6',
      })
      const created = await api(app, '/api/agents', {
        method: 'POST',
        body: JSON.stringify(agentPayload('my-coder')),
      })
      expect(created.status).toBe(201)
      const agent = (await created.json()) as {
        id: string
        updatedAt: number
        aclRevision?: number
      }
      // A normal agent (builtin=false) edits fine — the lock is built-in-only.
      const put = await api(app, `/api/agents/${agent.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          description: 'edited',
          expectedUpdatedAt: agent.updatedAt,
          expectedAclRevision: agent.aclRevision ?? 0,
        }),
      })
      expect(put.status).toBe(200)
    })

    test('POST /api/tasks (multipart) launching the built-in workflow → 403 builtin-readonly', async () => {
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)
      const form = new FormData()
      form.append(
        'payload',
        JSON.stringify({
          name: 'mp',
          workflowId: id,
          repoUrl: 'https://git.invalid/placeholder.git',
          ref: 'main',
          inputs: {},
        }),
      )
      await expect403Builtin(await api(app, '/api/tasks', { method: 'POST', body: form }))
    })

    test('resume / retry of a built-in-workflow task → 403 (no manual exec via resume/retry)', async () => {
      // The only built-in-workflow tasks are fusion engine tasks; the engine drives
      // them via the SERVICE (clarify/review → resumeTask, daemon recovery), never
      // these user-facing routes — so blocking the routes is safe.
      const { db, app } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const taskId = await seedTaskOnWorkflow(db, await builtinWorkflowId(db))
      await expect403Builtin(await api(app, `/api/tasks/${taskId}/resume`, { method: 'POST' }))
      await expect403Builtin(
        await api(app, `/api/tasks/${taskId}/nodes/some-node/retry`, { method: 'POST' }),
      )
    })
  },
)

describe('RFC-104 — assertNotBuiltin / isBuiltinRow are the actor-blind single source', () => {
  test('framework identity registry has no collisions and skills stay outside builtin semantics', () => {
    const reservedIds = [
      SKILL_MERGER_AGENT_ID,
      SKILL_FUSION_WORKFLOW_ID,
      TASK_DEFINITION_HOSTS.agent.id,
      TASK_DEFINITION_HOSTS.workgroup.id,
      QUARANTINED_FUSION_SKILL_ID,
    ]
    expect(new Set(reservedIds).size).toBe(reservedIds.length)
    const db = schemaFixtureDb()
    const { skills } = tablesOf(db)
    expect(Object.hasOwn(skills, 'builtin')).toBe(false)
  })

  test('throws builtin-readonly for builtin=true, no-op otherwise (incl. column-less rows)', () => {
    expect(isBuiltinRow({ builtin: true })).toBe(true)
    expect(isBuiltinRow({ builtin: false })).toBe(false)
    expect(isBuiltinRow({})).toBe(false) // skill/mcp/plugin rows have no column

    expect(() => assertNotBuiltin('agent', { builtin: true })).toThrow(ForbiddenError)
    try {
      assertNotBuiltin('workflow', { builtin: true })
      throw new Error('should have thrown')
    } catch (e) {
      expect(e).toBeInstanceOf(ForbiddenError)
      expect((e as ForbiddenError).code).toBe('builtin-readonly')
    }
    // No-ops — these must not throw (proves skill/mcp/plugin guards are safe).
    expect(() => assertNotBuiltin('skill', {})).not.toThrow()
    expect(() => assertNotBuiltin('workflow', { builtin: false })).not.toThrow()
  })
})

describeEachProviderHttpApplication(
  'RFC-104 — seed self-heal & the ≤1-built-in-per-name guarantee',
  {
    token: TOKEN,
    opencodeVersion: '1.15.0',
    dbVersion: 1,
    tempPrefix: 'aw-rfc104-',
  },
  (scope) => {
    test('owner/visibility drift on the built-in workflow is repaired on re-seed', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)
      // Simulate someone having moved owner + flipped visibility (builtin kept).
      await patchWorkflowFixture(db, { id }, { ownerUserId: ulid(), visibility: 'private' })

      await seedFusionResourcesForDb(db)
      const wf = (await readWorkflowFixtures(db, { id }))[0]
      expect(wf?.ownerUserId).toBe(SYSTEM_USER_ID)
      expect(wf?.visibility).toBe('public')
      expect(wf?.builtin).toBe(true)
    })

    test('built-in flag lost (owner still __system__) is re-adopted on re-seed', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const id = await builtinWorkflowId(db)
      // Migration backfill could miss a row; simulate builtin=0 with owner intact.
      await patchWorkflowFixture(db, { id }, { builtin: false })

      await seedFusionResourcesForDb(db)
      expect((await readWorkflowFixtures(db, { id }))[0]?.builtin).toBe(true)
    })

    test('agent drift with __system__ owner intact (builtin/visibility) is repaired on re-seed', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      // The fixed ID is the authority, so identity-field drift is repaired.
      // A random-ID same-name squatter is still never adopted (covered below).
      await patchAgentFixture(
        db,
        { name: SKILL_MERGER_AGENT_NAME },
        { visibility: 'private', builtin: false },
      )

      await seedFusionResourcesForDb(db)
      const row = (await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME }))[0]
      expect(row?.builtin).toBe(true)
      expect(row?.ownerUserId).toBe(SYSTEM_USER_ID)
      expect(row?.visibility).toBe('public')
    })

    test('re-seed preserves merger customization and repairs only workflow agentId once', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const workflow = (await readWorkflowFixtures(db, { id: SKILL_FUSION_WORKFLOW_ID }))[0]!
      const definition = JSON.parse(workflow.definition) as {
        nodes: Array<Record<string, unknown>>
        custom?: string
      }
      const mergerNode = definition.nodes.find((node) => node['id'] === 'merger')!
      mergerNode['agentId'] = 'drifted-agent-id'
      definition.custom = 'preserve-me'

      await patchAgentFixture(
        db,
        { id: SKILL_MERGER_AGENT_ID },
        {
          runtime: 'custom-runtime',
          bodyMd: 'custom merger instructions',
          dependsOn: JSON.stringify(['custom-dependency']),
          plugins: JSON.stringify(['custom-plugin']),
        },
      )

      await patchWorkflowFixture(
        db,
        { id: SKILL_FUSION_WORKFLOW_ID },
        { definition: JSON.stringify(definition) },
      )

      await seedFusionResourcesForDb(db)
      const agent = (await readAgentFixtures(db, { id: SKILL_MERGER_AGENT_ID }))[0]!
      expect(agent.runtime).toBe('custom-runtime')
      expect(agent.bodyMd).toBe('custom merger instructions')
      expect(JSON.parse(agent.dependsOn)).toEqual(['custom-dependency'])
      expect(JSON.parse(agent.plugins)).toEqual(['custom-plugin'])

      const repaired = (await readWorkflowFixtures(db, { id: SKILL_FUSION_WORKFLOW_ID }))[0]!
      const repairedDefinition = JSON.parse(repaired.definition) as {
        nodes: Array<Record<string, unknown>>
        custom?: string
      }
      expect(repairedDefinition.custom).toBe('preserve-me')
      expect(repairedDefinition.nodes.find((node) => node['id'] === 'merger')?.['agentId']).toBe(
        SKILL_MERGER_AGENT_ID,
      )
      expect(repaired.version).toBe(workflow.version + 1)

      await seedFusionResourcesForDb(db)
      expect(
        (
          await readWorkflowFixtures(db, { id: SKILL_FUSION_WORKFLOW_ID }).then((rows) =>
            rows.map((row) => ({ version: row.version })),
          )
        )[0]?.version,
      ).toBe(repaired.version)
    })

    test('workflow repair never adopts another node by the merger display name', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      const workflow = (await readWorkflowFixtures(db, { id: SKILL_FUSION_WORKFLOW_ID }))[0]!
      const definition = JSON.parse(workflow.definition) as {
        nodes: Array<Record<string, unknown>>
      }
      definition.nodes.push({
        id: 'display-name-impostor',
        kind: 'agent-single',
        agentId: 'user-agent-id',
        agentName: SKILL_MERGER_AGENT_NAME,
      })
      await patchWorkflowFixture(
        db,
        { id: SKILL_FUSION_WORKFLOW_ID },
        { definition: JSON.stringify(definition) },
      )

      await seedFusionResourcesForDb(db)
      const repaired = JSON.parse(
        (
          await readWorkflowFixtures(db, { id: SKILL_FUSION_WORKFLOW_ID }).then((rows) =>
            rows.map((row) => ({ definition: row.definition })),
          )
        )[0]!.definition,
      ) as { nodes: Array<Record<string, unknown>> }
      expect(repaired.nodes.find((node) => node['id'] === 'merger')?.['agentId']).toBe(
        SKILL_MERGER_AGENT_ID,
      )
      expect(
        repaired.nodes.find((node) => node['id'] === 'display-name-impostor')?.['agentId'],
      ).toBe('user-agent-id')
    })

    test('a wrong-name fixed-id occupant fails closed and remains untouched', async () => {
      const { db } = await buildApp(scope)
      await agentFixture(db, {
        id: SKILL_MERGER_AGENT_ID,
        name: 'ordinary-agent',
        builtin: false,
      })

      await expect(seedFusionResourcesForDb(db)).rejects.toThrow(/stable built-in agent id/)
      expect((await readAgentFixtures(db, { id: SKILL_MERGER_AGENT_ID }))[0]).toMatchObject({
        name: 'ordinary-agent',
        builtin: false,
      })
    })

    test('a user same-named workflow (builtin=false) coexists; exactly one built-in remains', async () => {
      const { db } = await buildApp(scope)
      await seedFusionResourcesForDb(db)
      // A user creates/imports their own workflow reusing the reserved name.
      await workflowFixture(db, {
        id: ulid(),
        name: SKILL_FUSION_WORKFLOW_NAME,
        description: 'mine',
        definition: JSON.stringify({
          $schema_version: 4,
          inputs: [],
          nodes: [],
          edges: [],
          outputs: [],
        }),
        ownerUserId: ulid(),
        builtin: false,
      })

      const all = (await listWorkflows(db)).filter((w) => w.name === SKILL_FUSION_WORKFLOW_NAME)
      expect(all.length).toBe(2)
      // fusionWorkflowId selects by builtin=true → exactly one match, unambiguous.
      expect(all.filter((w) => w.builtin).length).toBe(1)

      // The partial unique index forbids a SECOND built-in with the same name.
      expect(async () => {
        return await workflowFixture(db, {
          id: ulid(),
          name: SKILL_FUSION_WORKFLOW_NAME,
          description: 'rogue',
          definition: JSON.stringify({
            $schema_version: 4,
            inputs: [],
            nodes: [],
            edges: [],
            outputs: [],
          }),
          ownerUserId: SYSTEM_USER_ID,
          builtin: true,
        })
      }).toThrow()
    })

    test('reserved-name user row coexists with the system-owned built-in bucket', async () => {
      const { db } = await buildApp(scope)
      // A user grabbed `aw-skill-merger` (builtin=false, user-owned) before the
      // framework's first seed. RFC-223 scopes names by owner, so the user row
      // remains untouched while the framework publishes its own system row.
      const uid = ulid()
      const userAgentId = ulid()
      await agentFixture(db, {
        id: userAgentId,
        name: SKILL_MERGER_AGENT_NAME,
        ownerUserId: uid,
        builtin: false,
      })

      await expect(seedFusionResourcesForDb(db)).resolves.toBeUndefined()
      const rows = await readAgentFixtures(db, { name: SKILL_MERGER_AGENT_NAME })
      expect(rows).toHaveLength(2)
      expect(rows.find((row) => row.id === userAgentId)).toMatchObject({
        builtin: false,
        ownerUserId: uid,
      })
      expect(rows.find((row) => row.id === SKILL_MERGER_AGENT_ID)).toMatchObject({
        builtin: true,
        ownerUserId: SYSTEM_USER_ID,
      })
    })
  },
)

describe('RFC-104 — source-level guard anchors (regression: do not delete the guards)', () => {
  test('launch + resume/retry + ACL guards are present in source', () => {
    const tasksSrc = readFileSync(
      resolve(SRC, 'modules', 'task-execution', 'inbound', 'http', 'taskRoutes.ts'),
      'utf-8',
    )
    // RFC-345 T4a moved the fresh built-in verdict into the task-execution
    // resource snapshot adapter. Both launch transports consume that frozen
    // snapshot through the same launch gate; neither re-reads the workflow.
    const snapshotAdapter = readFileSync(
      resolve(
        SRC,
        'modules',
        'resource-catalog',
        'infrastructure',
        'aggregateAdapters',
        'taskExecutionResourceSnapshots.ts',
      ),
      'utf-8',
    )
    // RFC-467: the adapter takes Resource Catalog's own `assertNotBuiltin` directly instead of through the policy bundle.
    expect(snapshotAdapter).toContain(
      "import { assertNotBuiltin } from '../../domain/systemResources'",
    )
    expect(snapshotAdapter).toContain("    assertNotBuiltin('workflow', row)\n")
    // RFC-663: both launch verbs also take the command's operation context.
    expect(tasksSrc).toContain('operations.launchWorkflow(actor, parsed.data, commandContextOf(c))')
    expect(tasksSrc).toContain(
      'operations.launchMultipart(\n          c.req.raw,\n          requestPrincipalOf<Actor>(c),\n          commandContextOf(c),\n        )',
    )
    // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）改锚：`services/multipartTaskStart.ts` 整份删除。
    // 它那道 `assertWorkflowSnapshotLaunchable`（= 带候选的启动期静态校验）现在由**共用的
    // 启动编排**做——multipart 路由把冻结快照 / 版本围栏 / 静态校验 / 启动输入契约整串
    // 交给启动参与者，内置工作流在冻结资源快照那一步就被 `assertNotBuiltin` 挡住。
    // RFC-682: the multipart launch moved to task-execution's application.
    const sharedMultipart = readFileSync(
      resolve(SRC, 'modules', 'task-execution', 'application', 'taskRoutes', 'taskRouteQueries.ts'),
      'utf-8',
    )
    expect(sharedMultipart).toContain('dependencies.launches.launch(')
    const participant = readFileSync(
      resolve(
        SRC,
        'modules',
        'task-execution',
        'application',
        'launch',
        'taskExecutionLaunchParticipant.ts',
      ),
      'utf-8',
    )
    expect((participant.match(/validateHostWorkflow\(/g) ?? []).length).toBeGreaterThanOrEqual(1)
    // RFC-359 AC-1（第 13 刀）改锚：手动执行门两个引擎合一，SQLite 那份本地实现
    //（`getWorkflow` + `assertNotBuiltin('workflow', workflow)`）删除。同一条判据现在住在
    // 共用实现的 `assertManualExecutionAllowedProjection` 里，问的是 `builtinCandidateWorkflow`
    // 那一行——**两个引擎共用它**，所以锚点改读共用文件。
    // RFC-681: the gate moved to task-execution's application (`application/taskRoutes/taskRouteGates.ts`); the
    // candidate row comes through the commands' read port (`workflowIdentity`, still `builtinCandidateWorkflow` here).
    const manualGate = readFileSync(
      resolve(SRC, 'modules', 'task-execution', 'application', 'taskRoutes', 'taskRouteGates.ts'),
      'utf-8',
    )
    expect(manualGate).toContain('export async function assertManualExecutionAllowedProjection(')
    expect(manualGate).toContain("assertNotBuiltin('workflow', candidate)")
    // The binding the factory's store hands the gate (the commands' tests' read binding has the same text).
    // RFC-682: the composition builds the commands' store (with the read adapter's task detail) and the application's
    // factory takes it as a port; the built-in candidate read is the application's.
    const assembly = readFileSync(
      resolve(SRC, 'modules', 'task-execution', 'composition', 'taskRouteOperations.ts'),
      'utf-8',
    )
    const storeStart = assembly.indexOf('export function composeTaskRouteCommandStore(')
    expect(storeStart).toBeGreaterThan(-1)
    const storeBody = assembly.slice(storeStart, assembly.indexOf('\n}\n', storeStart))
    expect(storeBody).toContain(
      'workflowIdentity: (workflowId) => builtinCandidateWorkflow(detail, workflowId)',
    )
    expect(assembly).toContain('commands: composeTaskRouteCommandStore(dependencies),')
    const factory = readFileSync(
      resolve(
        SRC,
        'modules',
        'task-execution',
        'application',
        'taskRoutes',
        'taskRouteOperations.ts',
      ),
      'utf-8',
    )
    expect(factory).toContain('const store = dependencies.commands')
    expect(sharedMultipart).toContain('export async function builtinCandidateWorkflow(')
    expect(tasksSrc).toContain(
      "operations.resume({\n        actor,\n        taskId: c.req.param('id'),",
    )
    expect(tasksSrc).toContain('operations.retry({')
    // RFC-401 T6 (proposal G5): the test-only YAML import writer (and its builtin overwrite guard) is deleted;
    // no production route imports a workflow through it.
    // RFC-641: the ACL endpoint mount moved into resource-catalog's inbound layer.
    const acl = readFileSync(
      resolve(SRC, 'modules', 'resource-catalog', 'inbound', 'http', 'resourceAclRoutes.ts'),
      'utf-8',
    )
    // RFC-201: the ACL mutation coordinator reloads inside its resource lock;
    // the builtin guard must inspect that fresh row, not the pre-lock snapshot.
    expect(acl).toContain('assertNotBuiltin(cfg.type, fresh)')
  })
})
