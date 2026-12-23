import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { createMemoriesRealtimeTopic } from '@/modules/memory/composition'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { withO2Closure } from './helpers/o2Closure'
// RFC-223 PR-9 (T16) — cross-tenant same-name adversarial coverage.
//
// This suite deliberately exercises the real id-canonical consumers that were
// not already covered together:
//   - rename → same-name recreate → resume still runs the frozen agent id;
//   - fusion apply/restore mutates only the selected same-name skill id;
//   - MCP probe opens and persists only the requested same-name MCP id;
//   - review sibling resolution and deferred-dispatch override stamping use the
//     frozen agent id when two owners share one display name.
//
// Existing strong coverage is intentionally not duplicated:
//   - portable import 0/1/N + stale mapping: the production agent / package import queries
//     (`rfc223-import-refs.test.ts` locked the test-only YAML import writer and went with it, RFC-401 T6)
import {
  nodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
//   - five-type transfer collision + workflow exception:
//     rfc223-owner-transfer.test.ts

import { TEST_SKILL_RESTORE_MEMBERSHIP } from './helpers/skillRestoreMembership'
import { createResumeEngine } from './helpers/resumeEngine'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import {
  resolveEffectiveAccountPermissions,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import {
  approveFusion,
  createFusion as createFusionWithAuthority,
  getFusion,
  reconcileFusion,
  type FusionDeps,
} from '../src/modules/knowledge-evolution/application/fusionOrchestration'
import type {
  ProbedMcpClient,
  ProbeOptions,
} from '../src/modules/resource-catalog/infrastructure/mcpProbe'
import { buildSiblingOutputsBlock } from './helpers/reviewUseCases'
import {
  createManagedSkill,
  type SkillFsOptions,
} from '../src/modules/resource-catalog/infrastructure/legacy/skill'
import {
  getSkillVersionContent,
  restoreSkillVersion,
} from '../src/modules/resource-catalog/infrastructure/legacy/skillVersion'
import { buildFrontierMintPlan } from './helpers/questionUseCases'
import { abortAllActiveTasks } from './helpers/taskDriverRegistry'
import { getTask } from './helpers/taskDetailRead'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import {
  TEST_REPOSITORY_SCOPE_AUTHORIZATION,
  resourceScopeAuthority,
  TEST_RESOURCE_SCOPE_AUTHORIZATION,
} from './helpers/resourceScopeAuthority'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { composeMemoryCatalogOperations } from '../src/modules/memory/infrastructure/memoryCatalogOperations'
import { composeFusionOperationsFor } from '../src/modules/knowledge-evolution/composition/fusion'
import { composeTestFusionTasks } from './helpers/fusionTaskBundle'
import { createFileFusionWorkspaceEffects } from '../src/modules/source-control/composition'
import { TEST_SQLITE_FUSION_PARTICIPANTS } from './helpers/fusionParticipants'
import { createAgent, renameAgent } from './helpers/model/resourceWrites'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()
const openTestApplication = registerProviderHttpApplicationLifetime()

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')
const TOKEN = 'rfc223-pr9-token'

// RFC-538: the probe options ride on each application (its MCP probe environment reads them per probe).
let probeOptions: ProbeOptions | undefined
function setProbeOptions(options: ProbeOptions | undefined): void {
  probeOptions = options
}
const TEST_TIMEOUT_MS = 30_000

type TestFusionDeps = FusionDeps & { readonly db: DbClient }

function createFusion(
  input: Parameters<typeof createFusionWithAuthority>[0],
  deps: TestFusionDeps,
  actor: Actor,
  launchInitiator: Parameters<typeof createFusionWithAuthority>[3],
) {
  return createFusionWithAuthority(input, deps, resourceScopeAuthority(actor), launchInitiator)
}

const ADMIN_ACTOR: Actor = {
  user: {
    id: '__system__',
    username: '__system__',
    displayName: 'System',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
  permissions: resolveEffectiveAccountPermissions({ role: 'admin', additionalPermissions: [] }),
}

async function seedUser(db: DbClient, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role: 'user',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
}

function agentInput(
  name: string,
  bodyMd: string,
  opts: {
    outputs?: string[]
    outputKinds?: Record<string, string>
    syncOutputsOnIterate?: boolean
  } = {},
) {
  return {
    name,
    description: '',
    outputs: opts.outputs ?? [],
    ...(opts.outputKinds === undefined ? {} : { outputKinds: opts.outputKinds }),
    syncOutputsOnIterate: opts.syncOutputsOnIterate ?? true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd,
  }
}

async function checkedGit(cwd: string, args: string[]): Promise<void> {
  const result = await runGit(cwd, args)
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args.join(' ')} failed`)
  }
}

async function waitForTaskTerminal(db: DbClient, taskId: string): Promise<string> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const row = (
      await readTaskFixtures(db, { id: taskId }).then((rows) =>
        rows.map((row) => ({ status: row.status })),
      )
    )[0]
    if (row !== undefined && ['done', 'failed', 'canceled', 'interrupted'].includes(row.status)) {
      return row.status
    }
    await Bun.sleep(20)
  }
  throw new Error(`task '${taskId}' did not become terminal`)
}

// RFC-254 T32: a COMMAND ARRAY (`[bun, script.ts]`), not a fake executable —
// same clarify-stub shape as fusion-engine.test.ts and the same reason: a bash
// file is not executable on Windows (EFTYPE), and this stub must PARSE argv to
// recover the nonce, so a `.cmd` shim cannot stand in.
function makeClarifyStub(dir: string): string[] {
  const path = join(dir, 'stub-opencode.ts')
  writeFileSync(
    path,
    `const argv = Bun.argv.slice(2)
if (argv[0] === '--version') {
  console.log('stub-opencode 1.14.99')
  process.exit(0)
}
if (argv[0] === 'run') {
  const nonce = /nonce="([^"]*)"/.exec(argv.join('\\n'))?.[1] ?? ''
  const open = nonce.length > 0 ? \`<workflow-clarify nonce="\${nonce}">\` : '<workflow-clarify>'
  const questions =
    '{"questions":[{"id":"q1","title":"Proceed?","kind":"single","options":[{"label":"yes"},{"label":"no"}]}]}'
  const text = \`\${open}\${questions}</workflow-clarify>\`
  console.log(JSON.stringify({ type: 'text', ts: Math.floor(Date.now() / 1000), text }))
  process.exit(0)
}
process.exit(1)
`,
  )
  return [process.execPath, path]
}

function approvedGlobalMemory(db: DbClient, title: string): string {
  const id = ulid()
  const { memories } = tablesOf(db)
  insertOne(db, memories, {
    id,
    scopeType: 'global',
    scopeId: null,
    title,
    bodyMd: `body of ${title}`,
    tags: '[]',
    status: 'approved',
    sourceKind: 'manual',
    createdAt: Date.now(),
    version: 1,
  })
  return id
}

function fakeProbeClient(): ProbedMcpClient {
  return {
    serverInfo: { name: 'fake', version: '1.0' },
    protocolVersion: '2024-11-05',
    capabilities: {},
    listTools: async () => [{ name: 'selected-tool' }],
    listResources: async () => [],
    listResourceTemplates: async () => [],
    listPrompts: async () => [],
    capturedStderr: () => '',
    close: async () => {},
  }
}

async function apiReq(app: Hono, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${TOKEN}`)
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return app.request(path, { ...init, headers })
}

afterEach(() => {
  abortAllActiveTasks('rfc223-pr9-test-cleanup')
  setProbeOptions(undefined)
}, TEST_TIMEOUT_MS)

describe('RFC-223 PR-9 cross-tenant same-name adversarial suite', () => {
  test(
    'rename + same-name recreate + resume executes the frozen agent id, never the replacement',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'aw-rfc223-pr9-resume-'))
      const appHome = join(root, 'home')
      const repoPath = join(appHome, 'repo')
      const capturePath = join(root, 'captured-inline-config.json')
      mkdirSync(appHome, { recursive: true })
      mkdirSync(repoPath, { recursive: true })

      const previousOutputs = process.env.MOCK_OPENCODE_OUTPUTS
      const previousCapture = process.env.MOCK_OPENCODE_CAPTURE_CONFIG_JSON_TO
      try {
        await checkedGit(repoPath, ['init', '-q', '-b', 'main'])
        await checkedGit(repoPath, ['config', 'user.email', 't@t.test'])
        await checkedGit(repoPath, ['config', 'user.name', 't'])
        writeFileSync(join(repoPath, 'README.md'), '# RFC-223 PR-9\n')
        await checkedGit(repoPath, ['add', '.'])
        await checkedGit(repoPath, ['commit', '-q', '-m', 'init'])

        const db = createInMemoryDb()
        await seedUser(db, 'owner-a')
        await seedUser(db, 'owner-b')

        const original = await createAgent(
          db,
          agentInput('shared-runner', 'TENANT_A_PROMPT', { outputs: ['out'] }),
          { ownerUserId: 'owner-a' },
        )
        const definition: WorkflowDefinition = {
          $schema_version: 4,
          inputs: [],
          nodes: [
            {
              id: 'worker',
              kind: 'agent-single',
              agentId: original.id,
              agentName: 'shared-runner',
              promptTemplate: 'work',
            } as WorkflowNode,
          ],
          edges: [],
          outputs: [],
        }
        const workflowId = ulid()
        await workflowFixture(db, {
          id: workflowId,
          name: 'frozen-id',
          definition: JSON.stringify(definition),
        })
        const taskId = ulid()
        await taskFixture(db, {
          id: taskId,
          name: 'frozen-id',
          workflowId,
          workflowSnapshot: JSON.stringify(definition),
          repoPath,
          worktreePath: repoPath,
          baseBranch: 'main',
          branch: `agent-workflow/${taskId}`,
          status: 'failed',
          inputs: '{}',
          startedAt: Date.now(),
          finishedAt: Date.now(),
          sourceAgentName: 'shared-runner',
          sourceAgentId: original.id,
        })

        await renameAgent(db, original.id, { newName: 'renamed-runner' })
        const replacement = await createAgent(
          db,
          agentInput('shared-runner', 'TENANT_B_PROMPT', { outputs: ['out'] }),
          { ownerUserId: 'owner-b' },
        )
        expect(replacement.id).not.toBe(original.id)

        scopedEnv.set('MOCK_OPENCODE_OUTPUTS', JSON.stringify({ out: 'done' }))
        scopedEnv.set('MOCK_OPENCODE_CAPTURE_CONFIG_JSON_TO', capturePath)
        await createResumeEngine(db, {
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          runConfig: {
            db,
            appHome,
            binaryOverride: ['bun', 'run', MOCK_OPENCODE],
            defaultNodeRetries: 0,
            defaultPerNodeTimeoutMs: 5_000,
          },
        }).resume(taskId)
        expect(await waitForTaskTerminal(db, taskId)).toBe('done')

        const config = JSON.parse(readFileSync(capturePath, 'utf-8')) as {
          agent?: Record<string, { prompt?: string }>
        }
        expect(config.agent?.['renamed-runner']?.prompt).toContain('TENANT_A_PROMPT')
        expect(config.agent?.['shared-runner']).toBeUndefined()
        expect(JSON.stringify(config)).not.toContain('TENANT_B_PROMPT')
      } finally {
        if (previousOutputs === undefined) scopedEnv.unset('MOCK_OPENCODE_OUTPUTS')
        else scopedEnv.set('MOCK_OPENCODE_OUTPUTS', previousOutputs)
        if (previousCapture === undefined) {
          scopedEnv.unset('MOCK_OPENCODE_CAPTURE_CONFIG_JSON_TO')
        } else {
          scopedEnv.set('MOCK_OPENCODE_CAPTURE_CONFIG_JSON_TO', previousCapture)
        }
        rmSync(root, { recursive: true, force: true })
      }
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'fusion apply and restore stay on the selected id when two owners share the skill name',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'aw-rfc223-pr9-fusion-'))
      const appHome = join(root, 'home')
      const db = createInMemoryDb()
      await seedTestDefaultOpencodeRuntime(db)
      const schedulerDriver = createTaskExecutionTestTopology({
        db,
        driver: 'real',
      }).schedulerDriver
      const deps: TestFusionDeps = {
        db,
        operations: composeFusionOperationsFor({
          createSkillRows: createFusionSkillRows,
          ...TEST_SQLITE_FUSION_PARTICIPANTS,
          db,
          createWorkflowExecutionQueries,
          appHome,
          memories: composeMemoryCatalogOperations({
            realtime: createMemoriesRealtimeTopic(),
            accounts: createAccountDirectoryReads,
            db,
            contexts: createIdentityAccessRuntime({
              db,
              runtimeTests: composeDisabledOwnerRuntimeTests(),
            }).contexts,
            authorization: TEST_RESOURCE_SCOPE_AUTHORIZATION,
            repositoryScopes: TEST_REPOSITORY_SCOPE_AUTHORIZATION,
          }),
          tasks: composeTestFusionTasks({
            db,
            appHome,
            schedulerDriver,
            binaryOverride: makeClarifyStub(root),
            workspaces: createFileFusionWorkspaceEffects({ appHome }),
          }),
        }),
        completionMode: 'await-settle',
      }
      const fsOpts: SkillFsOptions = { appHome }

      try {
        await seedUser(db, 'owner-a')
        await seedUser(db, 'owner-b')
        const skillA = await createManagedSkill(
          db,
          fsOpts,
          {
            name: 'shared-skill',
            description: 'A',
            bodyMd: 'TENANT_A_SKILL',
            frontmatterExtra: {},
          },
          { ownerUserId: 'owner-a' },
        )
        const skillB = await createManagedSkill(
          db,
          fsOpts,
          {
            name: 'shared-skill',
            description: 'B',
            bodyMd: 'TENANT_B_SKILL',
            frontmatterExtra: {},
          },
          { ownerUserId: 'owner-b' },
        )
        const memoryId = approvedGlobalMemory(db, 'tenant-a-rule')

        const fusion = await createFusion(
          { skillId: skillA.id, memoryIds: [memoryId], intent: 'apply only to A' },
          deps,
          ADMIN_ACTOR,
          'api',
        )
        expect(fusion.skillId).toBe(skillA.id)
        const task = await getTask(db, fusion.currentTaskId!)
        expect(task).not.toBeNull()
        const worktree = task!.worktreePath
        writeFileSync(
          join(worktree, 'SKILL.md'),
          '---\nname: shared-skill\ndescription: A\n---\nTENANT_A_FUSED',
        )
        mkdirSync(join(worktree, '.agent-workflow', 'fusion'), { recursive: true })
        writeFileSync(
          join(worktree, '.agent-workflow', 'fusion', 'result.json'),
          JSON.stringify({
            incorporatedMemoryIds: [memoryId],
            skipped: [],
            changelog: 'A only',
          }),
        )
        const { memories } = tablesOf(db)
        await patchTaskFixture(db, { id: task!.id }, { status: 'done', finishedAt: Date.now() })

        await reconcileFusion(deps, fusion.id)
        const ready = await getFusion(deps, fusion.id)
        expect(ready).toMatchObject({
          skillId: skillA.id,
          skillName: 'shared-skill',
          status: 'awaiting_approval',
        })
        const done = await approveFusion(deps, fusion.id, ADMIN_ACTOR)
        expect(done).toMatchObject({
          skillId: skillA.id,
          skillName: 'shared-skill',
          status: 'done',
          appliedSkillVersion: 2,
        })
        expect((await getSkillVersionContent(db, fsOpts, skillA.id, 2)).content.bodyMd).toContain(
          'TENANT_A_FUSED',
        )
        expect((await getSkillVersionContent(db, fsOpts, skillB.id, 1)).content.bodyMd).toContain(
          'TENANT_B_SKILL',
        )
        expect(
          await first(
            db
              .select({
                status: memories.status,
                skillId: memories.fusedIntoSkillId,
              })
              .from(memories)
              .where(eq(memories.id, memoryId)),
          ),
        ).toEqual({ status: 'fused', skillId: skillA.id })

        await restoreSkillVersion(
          db,
          fsOpts,
          skillA.id,
          1,
          '__system__',
          TEST_SKILL_RESTORE_MEMBERSHIP,
          'PR-9 restore',
        )
        expect(
          await first(
            db
              .select({
                status: memories.status,
                skillId: memories.fusedIntoSkillId,
              })
              .from(memories)
              .where(eq(memories.id, memoryId)),
          ),
        ).toEqual({ status: 'approved', skillId: null })
        expect((await getSkillVersionContent(db, fsOpts, skillB.id, 1)).content.bodyMd).toContain(
          'TENANT_B_SKILL',
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'admin probe opens and persists the selected same-name MCP id only',
    async () => {
      const db = createInMemoryDb()
      await seedUser(db, 'owner-a')
      await seedUser(db, 'owner-b')
      const mcpA = ulid()
      const mcpB = ulid()
      const { mcps } = tablesOf(db)
      await insertOne(db, mcps, {
        id: mcpA,
        name: 'shared-mcp',
        ownerUserId: 'owner-a',
        type: 'local',
        config: JSON.stringify({ command: ['tenant-a-command'] }),
      })
      await insertOne(db, mcps, {
        id: mcpB,
        name: 'shared-mcp',
        ownerUserId: 'owner-b',
        type: 'local',
        config: JSON.stringify({ command: ['tenant-b-command'] }),
      })
      const app = (
        await openTestApplication(
          { provider: 'sqlite', db },
          {
            secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
            token: TOKEN,
            configPath: '/tmp/aw-rfc223-pr9-config-never-used.json',
            opencodeVersion: '1.14.25',
            dbVersion: 1,
            mcpProbeOptions: () => probeOptions,
          },
        )
      ).app
      const detail = await apiReq(app, `/api/mcps/${mcpB}`)
      expect(detail.status).toBe(200)
      const expectedConfigHash = ((await detail.json()) as { operationConfigHash: string })
        .operationConfigHash
      const openedIds: string[] = []
      setProbeOptions({
        openClient: async (mcp) => {
          openedIds.push(mcp.id)
          return { client: fakeProbeClient(), handshakeMs: 1 }
        },
      })

      const probed = await apiReq(app, `/api/mcps/${mcpB}/probe`, {
        method: 'POST',
        body: JSON.stringify({ expectedConfigHash }),
      })
      expect(probed.status).toBe(200)
      expect(await probed.json()).toMatchObject({
        mcpId: mcpB,
        mcpName: 'shared-mcp',
        status: 'ok',
      })
      expect(openedIds).toEqual([mcpB])

      const selected = await apiReq(app, `/api/mcps/${mcpB}/probe`)
      expect(selected.status).toBe(200)
      expect(await selected.json()).toMatchObject({ mcpId: mcpB })
      const untouched = await apiReq(app, `/api/mcps/${mcpA}/probe`)
      expect(untouched.status).toBe(404)
      expect(await untouched.json()).toMatchObject({ code: 'probe-not-found' })

      const list = (await (await apiReq(app, '/api/mcps/probes')).json()) as Array<{
        mcpId: string
        mcpName: string
      }>
      expect(list).toEqual([expect.objectContaining({ mcpId: mcpB, mcpName: 'shared-mcp' })])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'review sibling lookup follows the frozen id, not the first same-name agent row',
    async () => {
      const db = createInMemoryDb()
      await seedUser(db, 'owner-a')
      await seedUser(db, 'owner-b')
      // Insert B first so any accidental name+limit(1) lookup deterministically
      // selects the wrong tenant and makes this test red.
      await createAgent(
        db,
        agentInput('shared-reviewer', 'TENANT_B', {
          outputs: [],
          syncOutputsOnIterate: false,
        }),
        { ownerUserId: 'owner-b' },
      )
      const agentA = await createAgent(
        db,
        agentInput('shared-reviewer', 'TENANT_A', {
          outputs: ['proposal', 'design'],
          outputKinds: { proposal: 'markdown_file', design: 'markdown_file' },
          syncOutputsOnIterate: true,
        }),
        { ownerUserId: 'owner-a' },
      )
      const definition: WorkflowDefinition = {
        $schema_version: 4,
        inputs: [],
        nodes: [
          {
            id: 'writer',
            kind: 'agent-single',
            agentId: agentA.id,
            agentName: 'shared-reviewer',
          } as WorkflowNode,
        ],
        edges: [],
        outputs: [],
      }
      const workflowId = ulid()
      const { docVersions } = tablesOf(db)
      await workflowFixture(db, {
        id: workflowId,
        name: 'review-id-isolation',
        definition: JSON.stringify(definition),
      })
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: 'review-id-isolation',
        workflowId,
        workflowSnapshot: JSON.stringify(definition),
        repoPath: '/tmp/rfc223-review',
        worktreePath: '/tmp/rfc223-review',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'awaiting_review',
        inputs: '{}',
        startedAt: Date.now(),
      })
      const reviewNodeRunId = ulid()
      await nodeRunFixture(db, {
        id: reviewNodeRunId,
        taskId,
        nodeId: 'review-proposal',
        status: 'awaiting_review',
        retryIndex: 0,
        iteration: 0,
        reviewIteration: 0,
        startedAt: Date.now(),
      })
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId,
        reviewNodeId: 'review-proposal',
        reviewNodeRunId,
        sourceNodeId: 'writer',
        sourcePortName: 'proposal',
        versionIndex: 1,
        reviewIteration: 0,
        ...contentRowColumns(
          legacyContentRef('review-body-path', 'local-file', 'reviews/proposal.md'),
        ),
        sourceFilePath: 'docs/proposal.md',
        createdAt: 1,
      })

      const block = await buildSiblingOutputsBlock(
        withO2Closure({
          db,
          appHome: '/tmp/rfc223-review-home',
          taskId,
          upstreamNodeId: 'writer',
          targetPortName: 'design',
        }),
      )
      expect(block).toContain('- proposal: docs/proposal.md')
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'borrow/deferred-dispatch mint stamps the selected same-name target agent id',
    async () => {
      const db = createInMemoryDb()
      await seedUser(db, 'owner-a')
      await seedUser(db, 'owner-b')
      const agentA = await createAgent(db, agentInput('shared-member', 'A'), {
        ownerUserId: 'owner-a',
      })
      const agentB = await createAgent(db, agentInput('shared-member', 'B'), {
        ownerUserId: 'owner-b',
      })
      const definition: WorkflowDefinition = {
        $schema_version: 4,
        inputs: [],
        nodes: [
          {
            id: 'home',
            kind: 'agent-single',
            agentId: agentA.id,
            agentName: 'shared-member',
          } as WorkflowNode,
          {
            id: 'target',
            kind: 'agent-single',
            agentId: agentB.id,
            agentName: 'shared-member',
          } as WorkflowNode,
        ],
        edges: [],
        outputs: [],
      }
      const workflowId = ulid()
      await workflowFixture(db, {
        id: workflowId,
        name: 'borrow-id-isolation',
        definition: JSON.stringify(definition),
      })
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: 'borrow-id-isolation',
        workflowId,
        workflowSnapshot: JSON.stringify(definition),
        repoPath: '/tmp/rfc223-borrow',
        worktreePath: '/tmp/rfc223-borrow',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'running',
        inputs: '{}',
        startedAt: Date.now(),
      })
      await nodeRunFixture(db, {
        id: ulid(),
        taskId,
        nodeId: 'home',
        status: 'done',
        retryIndex: 0,
        iteration: 0,
        startedAt: 1,
        finishedAt: 2,
      })

      const plan = await buildFrontierMintPlan(
        db,
        taskExecutionParticipants,
        taskId,
        'home',
        'target',
        'cross-clarify-answer',
        definition,
        undefined,
      )
      expect(plan.input.overrides?.config?.agentOverrideName).toBe('shared-member')
      expect(plan.input.overrides?.config?.agentOverrideId).toBe(agentB.id)
      expect(plan.input.overrides?.config?.agentOverrideId).not.toBe(agentA.id)
    },
    TEST_TIMEOUT_MS,
  )
})
