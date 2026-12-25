// RFC-712 (RFC-294 P1, R43; RFC-349 I6) — a provider switch's freeze covers the work that writes after the HTTP reply.
//
// Both engines, a real HTTP application and the real migration admission wired to the application's work admission
// the way the daemon wires it (the session's third admission pair). The oracle is the statement recorder from `frozen`
// until the work is released and has settled: no insert / update / delete / replace may reach the source. Before
// RFC-712 an MCP tool executing on its response stream wrote `plugins` and `token_audit` into the frozen source (the
// freeze took 0 ms), and a webhook delivery was neither counted nor refused.
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { runEventCenterCycle } from '@/modules/event-center/composition'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { composeLocalWebhookDeliverySpool } from '@/modules/integration/composition/webhookIngress'
import type { WebhookDispatcher } from '@/modules/integration/application/ports/webhookDispatcher'
import { PROVIDER_SESSION_PAUSE_ABORT_REASON } from '@agent-workflow/shared'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { createUser } from './helpers/userFixture'
import { createPat } from './helpers/auth/patStore'
import { taskFixture, workflowFixture } from './helpers/model'
import { workInFlight } from './helpers/applicationWorkFixture'

const TOKEN = 'rfc712-switch-token'
const SECRET = 'rfc712-webhook-secret'
const box = createSecretBoxFromKey(Buffer.alloc(32, 12))
const open = registerProviderHttpApplicationLifetime()
// Application homes outlive their applications' disposal (which restores the home's config file), so they are removed
// once every case has run.
const homes: string[] = []
afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const WRITE = /^(insert|update|delete|replace)\b/i
function writesOf(statements: ReadonlyArray<{ readonly sql: string }>): string[] {
  return statements
    .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
    .filter((sql) => WRITE.test(sql))
    .map((sql) => sql.slice(0, 70))
}

interface SwitchFixture {
  readonly app: ProviderHttpApplication
  readonly admission: ReturnType<typeof createDatabaseMigrationDaemonAdmission>
  readonly fetch: (request: Request) => Promise<Response>
  readonly installEntered: Promise<void>
  readonly releaseInstall: () => void
  readonly dispatched: string[]
  readonly pat: string
  readonly ownerId: string
  readonly appHome: string
}

async function openSwitchFixture(
  h: ProviderHarness,
  options: {
    readonly appHome?: string
    readonly holdDispatch?: Promise<void>
    readonly dispatched?: string[]
    /** The background pause the session would run (task execution's driver pause, for a task case). */
    readonly pause?: (app: ProviderHttpApplication) => Promise<void>
  } = {},
): Promise<SwitchFixture> {
  const appHome = options.appHome ?? mkdtempSync(join(tmpdir(), 'aw-rfc712-switch-'))
  if (!homes.includes(appHome)) homes.push(appHome)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const dispatched = options.dispatched ?? []
  const dispatcher: WebhookDispatcher = {
    dispatchSubscription: async (input: unknown) => {
      await options.holdDispatch
      dispatched.push(JSON.stringify((input as { deliveryId?: string }).deliveryId ?? 'event'))
    },
  } as unknown as WebhookDispatcher
  // The admission is built before the application it drains (as bootstrap builds it before the initial session).
  const composed: { app?: ProviderHttpApplication } = {}
  const work = () => {
    if (composed.app === undefined) throw new Error('application not composed yet')
    return composed.app.applicationWork
  }
  // The daemon's wiring: the migration admission reaches the serving application's work admission through the
  // session controller; here the one application stands for the controller's `current()`.
  const admission = createDatabaseMigrationDaemonAdmission({
    initialProvider: h.capabilities.provider,
    initialGenerationId: 'g1',
    closeApplicationWork: () => work().close(),
    drainApplicationWork: ({ deadline }) => work().drain(deadline),
    reopenApplicationWork: () => work().reopen(),
    pauseBackgroundWriters: async () => {
      if (composed.app !== undefined) await options.pause?.(composed.app)
    },
    switchProviderComposition: async () => {},
    resumeBackgroundWriters: async () => {
      composed.app?.runtime.taskExecution.executionModule.resume()
      work().reopen()
    },
  })
  const app = await open(h.applicationBinding, {
    token: TOKEN,
    dbVersion: 1,
    opencodeVersion: '1.14.25',
    appHome,
    configPath: join(appHome, 'config.json'),
    secretBox: box,
    webhookDispatcher: dispatcher,
    sourceWriteWindow: { writable: () => admission.live().phase === 'open' },
    pluginInstaller: {
      async install(pluginId: string, spec: string) {
        entered.resolve()
        await release.promise
        return {
          sourceKind: 'npm' as const,
          cachedPath: `/rfc712/${pluginId}/${spec}`,
          resolvedVersion: '1',
          cleanup: async () => {},
        }
      },
      async checkForUpdate() {
        return { available: false, latest: '1', identityStatus: 'known' as const }
      },
    },
  })
  composed.app = app
  const owner = await createUser(h.db, {
    username: `rfc712-${ulid().toLowerCase()}`,
    displayName: 'RFC-712',
    role: 'admin',
    password: 'pw12345678',
  })
  const pat = (
    await createPat({
      db: h.db,
      userId: owner.id,
      name: 'rfc712',
      scopes: ['plugins:read', 'plugins:create', 'plugins:update', 'plugins:delete'],
      purpose: 'general',
    })
  ).token
  return {
    app,
    admission,
    fetch: (request) =>
      admission.runBusinessRequest(request, async () => await app.app.fetch(request)),
    installEntered: entered.promise,
    releaseInstall: () => release.resolve(),
    dispatched,
    pat,
    ownerId: owner.id,
    appHome,
  }
}

function mcpCall(pat: string, name: string, args: Record<string, unknown>): Request {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${pat}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
}

const PLUGIN_CREATE = {
  kind: 'plugins',
  method: 'create',
  body: { name: 'rfc712-plugin', spec: 'pkg@1' },
}

async function pluginRows(h: ProviderHarness): Promise<number> {
  const { plugins } = tablesOf(h.db)
  return (await h.db.select().from(plugins)).length
}

async function mcpAuditRows(h: ProviderHarness): Promise<number> {
  const { tokenAudit } = tablesOf(h.db)
  return (await h.db.select().from(tokenAudit)).length
}

const freezeInput = (timeoutMs: number) => ({
  operationId: 'op-712',
  sourceGenerationId: 'g1',
  timeoutMs,
})

describeEachProvider('RFC-712 a provider switch drains after-reply work', (h) => {
  test('MCP: a write tool released during the drain lands before frozen; nothing writes afterwards', async () => {
    const fx = await openSwitchFixture(h)
    const responding = fx.fetch(mcpCall(fx.pat, 'resource_write', PLUGIN_CREATE))
    await fx.installEntered
    const auditBefore = await mcpAuditRows(h)
    setTimeout(() => fx.releaseInstall(), 150)
    const started = Date.now()
    await fx.admission.migration.freezeAndDrain(freezeInput(5_000))
    const drainMs = Date.now() - started
    expect(fx.admission.live().phase).toBe('frozen')
    const recording = h.recordStatements()
    const text = await (await responding).text()
    await Bun.sleep(100)
    recording.stop()
    console.log(JSON.stringify({ engine: h.capabilities.provider, case: 'mcp-drained', drainMs }))
    expect(writesOf(recording.statements)).toEqual([])
    expect(text).toContain('rfc712-plugin')
    expect(await pluginRows(h)).toBe(1)
    // The tool's audit row landed inside the drain (no longer `void`, not dropped by the drain's write window).
    expect(await mcpAuditRows(h)).toBe(auditBefore + 1)
    expect(drainMs).toBeGreaterThanOrEqual(100)
    fx.releaseInstall()
  })

  test('MCP: a write tool held past the deadline fails the freeze retryably and the source reopens', async () => {
    const fx = await openSwitchFixture(h)
    const responding = fx.fetch(mcpCall(fx.pat, 'resource_write', PLUGIN_CREATE))
    await fx.installEntered
    const failure = await fx.admission.migration.freezeAndDrain(freezeInput(200)).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({
      code: 'database-admission-drain-timeout',
      details: { activeBusinessRequests: 0, applicationWork: { 'mcp-tool': 1 } },
    })
    expect(fx.admission.live().phase).toBe('open')
    const later = await fx.fetch(mcpCall(fx.pat, 'describe_capabilities', {}))
    expect(await later.text()).toContain('toolsAvailable')
    fx.releaseInstall()
    expect(await (await responding).text()).toContain('rfc712-plugin')
    expect(await pluginRows(h)).toBe(1)
    fx.releaseInstall()
  })

  test('MCP: a tool that starts after the admission closed gets the maintenance error and writes nothing', async () => {
    const fx = await openSwitchFixture(h)
    const auditBefore = await mcpAuditRows(h)
    // The HTTP gates admitted the request just before the freeze; its tool starts after the close. (Released after a
    // moment so a tool that did run — the regression — finishes and fails the assertions below instead of hanging.)
    fx.app.applicationWork.close()
    setTimeout(() => fx.releaseInstall(), 300)
    const recording = h.recordStatements()
    const response = await fx.app.app.fetch(mcpCall(fx.pat, 'resource_write', PLUGIN_CREATE))
    const text = await response.text()
    await Bun.sleep(50)
    recording.stop()
    expect(text).toContain('database-maintenance')
    expect(text).toContain('"isError":true')
    expect(writesOf(recording.statements).filter((sql) => !/user_pats/.test(sql))).toEqual([])
    expect(await pluginRows(h)).toBe(0)
    expect(await mcpAuditRows(h)).toBe(auditBefore)
  })

  test('MCP: watch_task returns its latest snapshot early when the freeze closes the admission', async () => {
    const fx = await openSwitchFixture(h)
    const workflowId = ulid()
    await workflowFixture(h.db, {
      id: workflowId,
      name: 'wf',
      definition: JSON.stringify({ schemaVersion: 1, name: 'wf', nodes: [], edges: [] }),
      version: 1,
      ownerUserId: fx.ownerId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const taskId = ulid()
    await taskFixture(h.db, {
      executionLineageId: taskId,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
      ]),
      id: taskId,
      name: 'watched',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/rfc712-wt',
      worktreePath: '/tmp/rfc712-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      baseCommit: null,
      status: 'running',
      inputs: '{}',
      ownerUserId: fx.ownerId,
      startedAt: Date.now(),
    })
    const watching = fx.fetch(mcpCall(fx.pat, 'watch_task', { id: taskId }))
    const response = await watching
    const body = response.text()
    await Bun.sleep(300)
    const started = Date.now()
    await fx.admission.migration.freezeAndDrain(freezeInput(5_000))
    const drainMs = Date.now() - started
    const text = await Promise.race([body, Bun.sleep(3_000).then(() => 'still blocking after 3s')])
    console.log(JSON.stringify({ engine: h.capabilities.provider, case: 'watch-task', drainMs }))
    expect(text).toContain('stillRunning')
    expect(text).toContain('true')
    expect(text).not.toContain('"isError":true')
    expect(drainMs).toBeLessThan(2_000)
  })

  async function seedWebhook(fx: SwitchFixture) {
    const { webhookEndpoints, webhookTriggers } = tablesOf(h.db)
    const workflowId = ulid()
    await workflowFixture(h.db, {
      id: workflowId,
      name: 'webhook-wf',
      description: '',
      definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
      version: 1,
      ownerUserId: fx.ownerId,
      visibility: 'private',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await insertOne(h.db, webhookEndpoints, {
      id: 'ep-712',
      name: 'gl',
      provider: 'gitlab',
      urlToken: 'aw_whk_rfc712',
      secretEnc: box.seal(SECRET),
      enabled: true,
    })
    await insertOne(h.db, webhookTriggers, {
      id: 'trigger-712',
      name: 'on-push',
      endpointId: 'ep-712',
      ownerUserId: fx.ownerId,
      repoScope: JSON.stringify({ kind: 'all' }),
      eventTypes: JSON.stringify(['push']),
      ignoreUsernames: JSON.stringify([]),
      launchKind: 'workflow',
      launchRefId: workflowId,
      launchPayload: JSON.stringify({ inputs: {} }),
      autoRegisterRepos: false,
    })
  }

  const pushDelivery = (uuid: string) =>
    new Request('http://localhost/webhooks/gitlab/aw_whk_rfc712', {
      method: 'POST',
      headers: {
        'x-gitlab-token': SECRET,
        'x-gitlab-event': 'Push Hook',
        'x-gitlab-event-uuid': uuid,
      },
      body: JSON.stringify({
        object_kind: 'push',
        ref: 'refs/heads/main',
        after: 'abc123',
        user_username: 'dev',
        project: {
          path_with_namespace: 'platform/rfc712',
          git_http_url: 'https://gitlab.example.test/platform/rfc712.git',
          git_ssh_url: 'git@gitlab.example.test:platform/rfc712.git',
        },
      }),
    })

  async function deliveryRows(uuid: string) {
    const { webhookDeliveries } = tablesOf(h.db)
    return await h.db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.endpointId, 'ep-712'), eq(webhookDeliveries.eventUuid, uuid)))
  }

  async function waitFor(check: () => Promise<boolean>, ms = 4_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error('waitFor timeout')
      await Bun.sleep(20)
    }
  }

  test('webhook: a delivery during the freeze is answered deferred, writes nothing, and replays exactly once after the reopen', async () => {
    const fx = await openSwitchFixture(h)
    await seedWebhook(fx)
    await fx.admission.migration.freezeAndDrain(freezeInput(5_000))
    const recording = h.recordStatements()
    const response = await fx.fetch(pushDelivery('uuid-frozen'))
    const body = await response.json()
    await Bun.sleep(50)
    recording.stop()
    expect(response.status).toBe(200)
    expect(body).toEqual({ status: 'deferred' })
    expect(writesOf(recording.statements)).toEqual([])
    const spool = composeLocalWebhookDeliverySpool(fx.appHome)
    expect(await spool.list()).toHaveLength(1)
    expect(await deliveryRows('uuid-frozen')).toEqual([])

    await fx.admission.migration.reopenSqlite({ operationId: 'op-712', sourceGenerationId: 'g1' })
    expect(await fx.app.runtime.webhookSpoolReplay.replay()).toEqual({
      replayed: 1,
      quarantined: 0,
      kept: 0,
      stoppedBy: null,
    })
    await waitFor(async () => fx.dispatched.length >= 1)
    await Bun.sleep(100)
    expect(await spool.list()).toEqual([])
    expect(await deliveryRows('uuid-frozen')).toHaveLength(1)
    expect(fx.dispatched).toHaveLength(1)

    // A crash between the recording's commit and the file removal: the same entry replays again.
    const [row] = await deliveryRows('uuid-frozen')
    await spool.write({
      version: 1,
      provider: 'gitlab',
      urlToken: 'aw_whk_rfc712',
      endpointId: 'ep-712',
      headers: {
        'x-gitlab-token': SECRET,
        'x-gitlab-event': 'Push Hook',
        'x-gitlab-event-uuid': 'uuid-frozen',
      },
      bodyBase64: Buffer.from(await pushDelivery('uuid-frozen').text()).toString('base64'),
      receivedAt: Date.now(),
    })
    expect((await fx.app.runtime.webhookSpoolReplay.replay()).replayed).toBe(1)
    await Bun.sleep(150)
    const rows = await deliveryRows('uuid-frozen')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(row!.id)
    expect(rows[0]!.attemptCount).toBe(2)
    expect(fx.dispatched).toHaveLength(1)
  })

  test('webhook: a second application on the same home (the takeover) replays the spool exactly once', async () => {
    const source = await openSwitchFixture(h)
    await seedWebhook(source)
    await source.admission.migration.freezeAndDrain(freezeInput(5_000))
    expect(await (await source.fetch(pushDelivery('uuid-takeover'))).json()).toEqual({
      status: 'deferred',
    })
    const dispatched: string[] = []
    const candidate = await openSwitchFixture(h, { appHome: source.appHome, dispatched })
    // The source stays frozen; the candidate serves and its replay handle runs.
    const [first, second] = await Promise.all([
      candidate.app.runtime.webhookSpoolReplay.replay(),
      Bun.sleep(1).then(() => candidate.app.runtime.webhookSpoolReplay.replay()),
    ])
    expect(first.replayed + second.replayed).toBeGreaterThanOrEqual(1)
    await waitFor(async () => dispatched.length >= 1)
    await Bun.sleep(150)
    expect(await deliveryRows('uuid-takeover')).toHaveLength(1)
    expect(dispatched).toHaveLength(1)
    expect(source.dispatched).toEqual([])
    expect(await composeLocalWebhookDeliverySpool(source.appHome).list()).toEqual([])
  })

  test('notification: an in-flight notification is drained before frozen', async () => {
    const hold = Promise.withResolvers<void>()
    const fx = await openSwitchFixture(h, { holdDispatch: hold.promise })
    await seedWebhook(fx)
    const response = await fx.fetch(pushDelivery('uuid-notify'))
    expect(response.status).toBe(200)
    // The response does not wait for the detached effects (the last-delivery touch, the nudge): wait until only the
    // held notification is left instead of assuming they settle within a fixed sleep (implementation gate N-4).
    for (let turn = 0; turn < 1_000; turn += 1) {
      const live = await workInFlight(fx.app.applicationWork)
      if (live['event-notify'] === 1 && Object.keys(live).length === 1) break
      await Bun.sleep(2)
    }
    expect(await workInFlight(fx.app.applicationWork)).toEqual({ 'event-notify': 1 })
    setTimeout(() => hold.resolve(), 150)
    const started = Date.now()
    await fx.admission.migration.freezeAndDrain(freezeInput(5_000))
    const drainMs = Date.now() - started
    const recording = h.recordStatements()
    await Bun.sleep(150)
    recording.stop()
    console.log(JSON.stringify({ engine: h.capabilities.provider, case: 'notify', drainMs }))
    expect(drainMs).toBeGreaterThanOrEqual(100)
    expect(fx.dispatched).toHaveLength(1)
    expect(writesOf(recording.statements)).toEqual([])
    hold.resolve()
  })

  test('notification: one skipped while closed is delivered exactly once by the serving event center', async () => {
    const fx = await openSwitchFixture(h)
    await seedWebhook(fx)
    // The freeze closes the admission while the recording runs: after its observation, before its notification.
    const commands = fx.app.runtime.eventCenter.commands as {
      observe: (input: unknown) => Promise<unknown>
    }
    const observe = commands.observe
    commands.observe = async (input) => {
      const receipt = await observe(input)
      fx.app.applicationWork.close()
      return receipt
    }
    const response = await fx.fetch(pushDelivery('uuid-skipped'))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'received' })
    await Bun.sleep(150)
    expect(fx.dispatched, 'the notification was skipped, not run').toEqual([])
    const { eventDeliveries } = tablesOf(h.db)
    const pending = await h.db
      .select()
      .from(eventDeliveries)
      .where(eq(eventDeliveries.state, 'pending'))
    expect(pending.length).toBeGreaterThanOrEqual(1)
    // The serving application (here also a second one on the same home racing it) delivers the durable row.
    const other = await openSwitchFixture(h, { appHome: fx.appHome, dispatched: fx.dispatched })
    fx.app.applicationWork.reopen()
    const cycle = ({ app }: typeof fx) =>
      runEventCenterCycle({
        worker: app.runtime.eventCenter.worker,
        sources: app.runtime.eventSources,
        log: { warn: () => undefined },
      })
    await Promise.all([cycle(fx), cycle(other)])
    expect(fx.dispatched).toHaveLength(1)
    await cycle(other)
    expect(fx.dispatched).toHaveLength(1)
  })

  test('task execution: two script nodes running at the pause both settle before the pause returns; nothing writes after frozen', async () => {
    const fx = await openSwitchFixture(h, {
      async pause(app) {
        const module = app.runtime.taskExecution.executionModule
        const tickets = await module.pause(PROVIDER_SESSION_PAUSE_ABORT_REASON)
        await Promise.all(tickets.map((ticket) => module.runtimeRegistry.awaitStopped(ticket)))
      },
    })
    const workflowId = ulid()
    await workflowFixture(h.db, {
      id: workflowId,
      name: `rfc712-${workflowId}`,
      definition: JSON.stringify({
        $schema_version: 5,
        inputs: [],
        // Two parallel nodes: `fast` dies on the pause's TERM at once; `slow` traps it and exits a moment later, so its
        // abort path (terminal row, process-effect settlement) runs after its sibling's.
        nodes: [
          { id: 'fast', kind: 'script', language: 'bash', script: 'sleep 30', readonly: false },
          {
            id: 'slow',
            kind: 'script',
            language: 'bash',
            script: "trap 'sleep 0.6; exit 0' TERM; sleep 30 & wait",
            readonly: false,
          },
        ],
        edges: [],
      }),
      version: 1,
      visibility: 'public',
    })
    const launched = await fx.fetch(
      new Request('http://localhost/api/tasks', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workflowId, name: 'rfc712 script', scratch: true, inputs: {} }),
      }),
    )
    expect(launched.status).toBe(201)
    const taskId = ((await launched.json()) as { id: string }).id
    const { tasks, nodeRuns } = tablesOf(h.db)
    const nodeStatuses = async () =>
      (
        await h.db
          .select({ nodeId: nodeRuns.nodeId, status: nodeRuns.status })
          .from(nodeRuns)
          .where(eq(nodeRuns.taskId, taskId))
      )
        .map((row) => `${row.nodeId}:${row.status}`)
        .sort()
    await waitFor(
      async () => (await nodeStatuses()).join(',') === 'fast:running,slow:running',
      10_000,
    )
    // Both scripts are past their start (the trap is armed).
    await Bun.sleep(300)
    const started = Date.now()
    await fx.admission.migration.freezeAndDrain(freezeInput(10_000))
    const freezeMs = Date.now() - started
    const recording = h.recordStatements()
    await Bun.sleep(1_000)
    recording.stop()
    console.log(JSON.stringify({ engine: h.capabilities.provider, case: 'script-pause', freezeMs }))
    expect(writesOf(recording.statements)).toEqual([])
    expect(await nodeStatuses()).toEqual(['fast:interrupted', 'slow:interrupted'])
    expect(
      (await h.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)))[0]
        ?.status,
    ).toBe('interrupted')
  }, 60_000)
})
