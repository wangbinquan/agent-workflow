// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-269 regression — exact production chain for the reported race:
// webhook dispatcher -> startExecution -> initial task INSERT -> scheduler ->
// code-host-call. The HTTP peer is local, but no launch/scheduler seam is
// mocked. If trigger context ever returns to a post-launch UPDATE, the node's
// one-time task snapshot sees NULL and this test fails before sending a request.
import { createConfiguredCodeHostConnectionRows } from '@/modules/integration/composition/configuredCodeHostConnectionRows'
import { readTaskFixtures, readNodeRunFixtures } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryWrite } from '@/platform/persistence/queryHelpers'
import { expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { useScopedEnv } from './helpers/scopedEnv'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import {
  WORKFLOW_SCHEMA_VERSION,
  canonicalIntentJson,
  parseIntentChangeset,
  type CodeHostEvent,
} from '@agent-workflow/shared'
import { readNodeRunPrompt } from './helpers/nodeRunPromptRead'
import { buildActor } from './helpers/auth/actor'
import { createSecretBox } from '@/platform/crypto/secretBox'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createCodeHostConnectionsService } from '../src/modules/integration/infrastructure/codeHost/connections'
import { composeRepositoryTransportCredentials } from '../src/modules/source-control/composition'
import { DrizzleRepositoryTransportCredentialRepository as SQLiteRepositoryTransportCredentialRepository } from '../src/modules/source-control/infrastructure/repositoryTransportCredentialRepository'
import { watchExecutionTerminal } from './helpers/executionTerminal'
import { validateDraftChangeset } from '@/modules/intent/application/resolveChangeset'
import { createIntentSession } from './helpers/intentSession'
import { createIntentPersistence } from '../src/modules/intent/infrastructure/intentPersistence'
import type { DirectAuthenticatedAuthority } from '../src/modules/identity-access/public/participants'
import type { ResourceRequestContext } from '../src/modules/resource-catalog/public/participants'
import { composeRuntimeRegistryOperations } from './helpers/runtimeRegistryComposition'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { composeWebhookDispatchCore } from '../src/modules/integration/composition/webhookDispatch'
import { createWebhookCachedRepositoryLookup } from '../src/modules/source-control/composition'
import { createWebhookDispatchExecutionRuntime } from '../src/modules/integration/infrastructure/webhookDispatchRuntime'
import {
  integrationTriggerWebhookAuthorityDependencies,
  scheduledTaskRuntime,
} from './helpers/integrationTriggerResourceBinding'
import { composeTaskExecutionTestRuntime } from './helpers/taskExecutionTestTopology'
import {
  createSqliteWebhookTaskExecutionParticipant,
  noDigitalEmployeeWorkStart,
} from './helpers/webhookTaskExecution'
import { createUser } from './helpers/userFixture'
import { createWebhookDispatcher } from '../src/modules/integration/application/webhookDispatch'
import { Paths } from '../src/platform/configuration/installationPaths'
import { intentApplyResourceBinding } from './helpers/intentApplyResourceBinding'
import { createWorkflow } from './helpers/model/resourceWrites'
import { applyIntentChangeset } from './helpers/intentApply'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createRuntimeProfileRows } from '@/modules/runtime-management/composition/runtimeProfileRows'
const TOKEN = 'aw-rfc269-local-fixture-token' // gitleaks:allow
const INTENT_RUNTIME = 'rfc292-intent-opencode'

ensureMinDefaultTimeout(20_000)
const scopedEnv = useScopedEnv()

function makeStubOpencode(dir: string): string {
  const path = join(dir, 'stub-opencode.sh')
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -e
if [[ "$1" == "--version" ]]; then echo 'stub-opencode 1.18.3'; exit 0; fi
if [[ "$1" == "run" ]]; then
  NONCE=$(printf '%s' "$*" | sed -n 's/.*nonce="\\([^"]*\\)".*/\\1/p' | head -n 1)
  OPEN='<workflow-output>'; if [[ -n "$NONCE" ]]; then OPEN='<workflow-output nonce="'"$NONCE"'">'; fi
  printf '{"type":"text","timestamp":0,"part":{"type":"text","text":"%s<port name=\\"result\\">done</port></workflow-output>"}}\\n' "$OPEN"
  exit 0
fi
exit 1
`,
  )
  chmodSync(path, 0o755)
  return path
}

function installIntentDraft(
  db: DbClient,
  sessionId: string,
  changeset: unknown,
): { draftRevision: number; draftHash: string } {
  const parsed = parseIntentChangeset(JSON.stringify(changeset))
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const report = validateDraftChangeset([], parsed.changeset)
  if (report.errors.length > 0) throw new Error(report.errors.join('; '))
  const canonical = canonicalIntentJson(parsed.changeset)
  const draftHash = `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
  const draftId = ulid()
  const { intentDrafts, intentSessions } = tablesOf(db)
  insertOne(db, intentDrafts, {
    id: draftId,
    sessionId,
    revision: 1,
    changesetJson: canonical,
    validationJson: '{"errors":[],"credentialFindings":[]}',
    draftHash,
    contextRevision: 0,
    createdAt: Date.now(),
  })
  queryWrite(
    db
      .update(intentSessions)
      .set({ currentDraftId: draftId, contextManifestJson: '[]' })
      .where(eq(intentSessions.id, sessionId)),
  )
  return { draftRevision: 1, draftHash }
}

test('webhook trigger vars are visible to the first code-host scheduler read', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc269-webhook-code-host-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)
  const seen: Array<{ path: string; token: string | null }> = []
  // RFC-312 门禁实撞（2026-08-19）：这里原先走「node 探一个临时端口 → close() →
  // 再拿这个号 Bun.serve」，probe 关闭到重新绑定之间有真实窗口，4 个并发 shard 下
  // 会被别的进程抢走——本用例因此偶发红在 `code-host-http-error … HTTP 503`，而本文件
  // 的桩对任何请求都只回 201、根本产不出 503（判据：503 来自占了同一端口的别人）。
  // 原注释称「Bun 1.3.13 在 macOS 上拒绝 Bun.serve({ port: 0 })」——**实测已不成立**
  // （同版本 bun 上 `Bun.serve({port:0})` 正常返回分配到的端口），故改为让 Bun 自己要
  // 端口、下游一律读 `server.port`：绑定与占用不可分割，窗口从根上消失。
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      seen.push({ path: url.pathname, token: request.headers.get('private-token') })
      return Response.json({ id: 1 }, { status: 201 })
    },
  })

  try {
    const configPath = join(appHome, 'config.json')
    writeFileSync(configPath, JSON.stringify({ $schema_version: 1 }))
    const db = createInMemoryDb()
    const box = createSecretBox(Paths.secretKeyFile)
    const repositoryTransport = composeRepositoryTransportCredentials(
      new SQLiteRepositoryTransportCredentialRepository(db, createConfiguredCodeHostConnectionRows),
      box,
    ).adminConnections
    await createCodeHostConnectionsService({ repositoryTransport, secretBox: box }).upsert(
      'gitlab',
      {
        baseUrl: `http://127.0.0.1:${server.port}/api/v4`,
        token: TOKEN,
      },
    )

    const owner = await createUser(db, {
      username: 'rfc269-context-owner',
      email: 'rfc269-context-owner@example.test',
      displayName: 'RFC 269 Context Owner',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    const actor = buildActor({
      user: {
        id: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: owner.role,
        status: owner.status,
      },
      source: 'session',
    })
    const workflow = await createWorkflow(
      db,
      {
        name: 'rfc269-context-call',
        description: '',
        definition: {
          $schema_version: 5,
          inputs: [],
          nodes: [
            {
              id: 'call',
              kind: 'code-host-call',
              provider: 'gitlab',
              action: 'comment.create',
              params: {
                project: '{{trigger.webhook.project_id}}',
                mr: '{{trigger.webhook.mr_iid}}',
                body: 'context arrived',
              },
            },
          ],
          edges: [],
        } as never,
      },
      { ownerUserId: owner.id, actor },
    )

    const { webhookEndpoints, webhookTriggers, webhookDeliveries } = tablesOf(db)
    await insertOne(db, webhookEndpoints, {
      id: 'ep-rfc269-context',
      name: 'RFC 269 context endpoint',
      provider: 'gitlab',
      urlToken: 'aw_whk_rfc269_context',
      secretEnc: box.seal('webhook-secret'),
      enabled: true,
    })
    const endpoint = (
      await db
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, 'ep-rfc269-context'))
        .limit(1)
    )[0]!
    await insertOne(db, webhookTriggers, {
      id: 'tr-rfc269-context',
      name: 'context call',
      endpointId: endpoint.id,
      ownerUserId: owner.id,
      repoScope: JSON.stringify({ kind: 'all' }),
      eventTypes: JSON.stringify(['mr_opened']),
      ignoreUsernames: JSON.stringify([]),
      launchKind: 'workflow',
      launchRefId: workflow.id,
      launchPayload: JSON.stringify({ inputs: {}, scratch: true }),
      autoRegisterRepos: false,
    })

    const event: CodeHostEvent = {
      provider: 'gitlab',
      eventUuid: ulid(),
      eventType: 'mr_opened',
      repoPath: 'platform/api',
      repoHttpUrl: 'https://gitlab.invalid/platform/api.git',
      repoSshUrl: 'git@gitlab.invalid:platform/api.git',
      mrIid: '42',
      projectId: '77',
      author: { username: 'developer' },
      raw: {},
    }
    const deliveryId = ulid()
    await insertOne(db, webhookDeliveries, {
      id: deliveryId,
      endpointId: endpoint.id,
      eventUuid: event.eventUuid,
      status: 'received',
      eventType: event.eventType,
      repoPath: event.repoPath,
    })

    const identityDependencies = integrationTriggerWebhookAuthorityDependencies(
      db,
      createIdentityAccessRuntime({ runtimeTests: composeDisabledOwnerRuntimeTests(), db }),
    )
    const taskExecutionRuntime = composeTaskExecutionTestRuntime(db, {
      codeHostConnections: createCodeHostConnectionsService({
        repositoryTransport,
        secretBox: box,
      }),
    })
    const dispatcher = createWebhookDispatcher({
      ...composeWebhookDispatchCore(
        db,
        createWebhookCachedRepositoryLookup({ db, secretBox: box }),
        scheduledTaskRuntime(db).operations,
        createTaskTriggerQueries(db),
      ),
      ...createWebhookDispatchExecutionRuntime({
        digitalEmployeeWorkStart: noDigitalEmployeeWorkStart,
        taskExecutions: createSqliteWebhookTaskExecutionParticipant({
          db,
          configPath,
          secretBox: box,
          schedulerDriver: taskExecutionRuntime.schedulerDriver,
          identityAccess: identityDependencies.identityAccess,
        }),
      }),
      ...identityDependencies,
      getDefaultRuntime: async () => null,
    })
    await dispatcher.dispatch({ deliveryId, endpoint, event })

    const task = (
      await readTaskFixtures(db, { webhookTriggerId: 'tr-rfc269-context' }, { limit: 1 })
    )[0]!
    const terminal = await watchExecutionTerminal(db, task.id, { pollMs: 10 })
    expect(terminal).toMatchObject({ kind: 'outcome', outcome: { status: 'done' } })
    expect(seen).toEqual([
      {
        path: '/api/v4/projects/77/merge_requests/42/notes',
        token: TOKEN,
      },
    ])
  } finally {
    server.stop(true)
    scopedEnv.restore()
    rmSync(appHome, { recursive: true, force: true })
  }
})

test('RFC-292 Intent-generated workflow reaches webhook agent prompt without root-input flattening', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc292-intent-webhook-agent-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', appHome)

  try {
    const configPath = join(appHome, 'config.json')
    writeFileSync(configPath, JSON.stringify({ $schema_version: 1 }))
    const db = createInMemoryDb()
    await composeRuntimeRegistryOperations(db).createRuntime({
      name: INTENT_RUNTIME,
      protocol: 'opencode',
      binaryPath: makeStubOpencode(appHome),
      model: 'openai/gpt-5.6',
    })
    const owner = await createUser(db, {
      username: 'rfc292-intent-owner',
      email: 'rfc292-intent-owner@example.test',
      displayName: 'RFC 292 Intent Owner',
      role: 'admin',
      password: 'longEnoughPassword',
    })
    const actor = buildActor({
      user: {
        id: owner.id,
        username: owner.username,
        displayName: owner.displayName,
        role: owner.role,
        status: owner.status,
      },
      source: 'session',
    })
    const { session } = await createIntentSession(
      createIntentPersistence(db, createAgentExecutionQueries, createRuntimeProfileRows),
      {
        currentAuthority: {
          authority: Object.freeze({}) as ResourceRequestContext,
          actor: actor as DirectAuthenticatedAuthority,
        },
        visible: async () => true,
      },
      actor,
      { message: 'Create a webhook-driven agent workflow.' },
    )
    const changeset = {
      $schema_version: 1,
      ops: [
        {
          opId: 'op-1',
          action: 'create',
          resourceType: 'agent',
          tempRef: '$new:webhook-worker',
          payload: {
            name: 'rfc292-webhook-worker',
            description: 'Handles webhook comments.',
            outputs: ['result'],
            bodyMd: 'Handle the event.',
            runtime: INTENT_RUNTIME,
          },
        },
        {
          opId: 'op-2',
          action: 'create',
          resourceType: 'workflow',
          tempRef: '$new:webhook-flow',
          payload: {
            name: 'rfc292-intent-webhook-flow',
            description: 'Intent-generated webhook workflow.',
            definition: {
              $schema_version: WORKFLOW_SCHEMA_VERSION,
              inputs: [],
              nodes: [
                {
                  id: 'worker',
                  kind: 'agent-single',
                  agentRef: '$new:webhook-worker',
                  promptTemplate: 'Webhook comment: {{trigger.webhook.comment_text}}',
                },
              ],
              edges: [],
            },
          },
        },
      ],
    }
    const draft = installIntentDraft(db, session.id, changeset)
    const receipt = await applyIntentChangeset(
      { db, appHome, actor, ...intentApplyResourceBinding(actor) },
      {
        sessionId: session.id,
        clientMutationId: ulid(),
        ...draft,
        decisions: [],
      },
    )
    const workflowId = receipt.applied.find((entry) => entry.opId === 'op-2')?.resourceId
    expect(workflowId).toBeString()
    const { workflows, webhookEndpoints, webhookTriggers, webhookDeliveries } = tablesOf(db)
    const workflow = (
      await db
        .select()
        .from(workflows)
        .where(eq(workflows.id, workflowId ?? ''))
        .limit(1)
    )[0]!
    const definition = JSON.parse(workflow.definition) as {
      inputs: unknown[]
      nodes: Array<{ promptTemplate?: string }>
    }
    expect(definition.inputs).toEqual([])
    expect(definition.nodes[0]?.promptTemplate).toBe(
      'Webhook comment: {{trigger.webhook.comment_text}}',
    )

    const box = createSecretBox(Paths.secretKeyFile)
    await insertOne(db, webhookEndpoints, {
      id: 'ep-rfc292-intent-agent',
      name: 'RFC 292 Intent agent endpoint',
      provider: 'gitlab',
      urlToken: 'aw_whk_rfc292_intent_agent',
      secretEnc: box.seal('webhook-secret'),
      enabled: true,
    })
    const endpoint = (
      await db
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, 'ep-rfc292-intent-agent'))
        .limit(1)
    )[0]!
    await insertOne(db, webhookTriggers, {
      id: 'tr-rfc292-intent-agent',
      name: 'Intent agent context',
      endpointId: endpoint.id,
      ownerUserId: owner.id,
      repoScope: JSON.stringify({ kind: 'all' }),
      eventTypes: JSON.stringify(['note']),
      ignoreUsernames: JSON.stringify([]),
      launchKind: 'workflow',
      launchRefId: workflowId!,
      launchPayload: JSON.stringify({ inputs: {}, scratch: true }),
      templateSyntaxVersion: 2,
      autoRegisterRepos: false,
    })

    const event: CodeHostEvent = {
      provider: 'gitlab',
      eventUuid: ulid(),
      eventType: 'note',
      repoPath: 'platform/intent',
      repoHttpUrl: 'https://gitlab.invalid/platform/intent.git',
      repoSshUrl: 'git@gitlab.invalid:platform/intent.git',
      commentText: 'fix-the-trigger-regression',
      author: { username: 'developer' },
      raw: {},
    }
    const deliveryId = ulid()
    await insertOne(db, webhookDeliveries, {
      id: deliveryId,
      endpointId: endpoint.id,
      eventUuid: event.eventUuid,
      status: 'received',
      eventType: event.eventType,
      repoPath: event.repoPath,
    })
    const identityDependencies = integrationTriggerWebhookAuthorityDependencies(
      db,
      createIdentityAccessRuntime({ runtimeTests: composeDisabledOwnerRuntimeTests(), db }),
    )
    const taskExecutionRuntime = composeTaskExecutionTestRuntime(db)
    const dispatcher = createWebhookDispatcher({
      ...composeWebhookDispatchCore(
        db,
        createWebhookCachedRepositoryLookup({ db, secretBox: box }),
        scheduledTaskRuntime(db).operations,
        createTaskTriggerQueries(db),
      ),
      ...createWebhookDispatchExecutionRuntime({
        digitalEmployeeWorkStart: noDigitalEmployeeWorkStart,
        taskExecutions: createSqliteWebhookTaskExecutionParticipant({
          db,
          configPath,
          secretBox: box,
          schedulerDriver: taskExecutionRuntime.schedulerDriver,
          identityAccess: identityDependencies.identityAccess,
        }),
      }),
      ...identityDependencies,
      getDefaultRuntime: async () => INTENT_RUNTIME,
    })
    await dispatcher.dispatch({ deliveryId, endpoint, event })

    const task = (
      await readTaskFixtures(db, { webhookTriggerId: 'tr-rfc292-intent-agent' }, { limit: 1 })
    )[0]!
    const terminal = await watchExecutionTerminal(db, task.id, { pollMs: 10 })
    expect(terminal).toMatchObject({ kind: 'outcome', outcome: { status: 'done' } })
    expect(JSON.parse(task.inputs)).toEqual({})
    expect(JSON.parse(task.triggerContextJson!)).toMatchObject({
      trigger: {
        webhook: {
          event_type: 'note',
          comment_text: 'fix-the-trigger-regression',
        },
      },
    })
    expect(JSON.parse(task.triggerContextJson!)).not.toHaveProperty('comment_text')
    const run = (await readNodeRunFixtures(db, { taskId: task.id }, { limit: 1 }))[0]!
    expect(await readNodeRunPrompt(run, join(appHome, 'runs'))).toContain(
      'fix-the-trigger-regression',
    )
    expect(await readNodeRunPrompt(run, join(appHome, 'runs'))).not.toContain(
      '{{trigger.webhook.comment_text}}',
    )
  } finally {
    scopedEnv.restore()
    rmSync(appHome, { recursive: true, force: true })
  }
})
