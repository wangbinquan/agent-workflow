// RFC-706 — resource-catalog's operation coordinators, agent-launch reservation and package apply lock belong to one
// application (RFC-294 S20, fourth family: resource-catalog; plan §7.1 AC-15).
//
// Why this file exists: before RFC-706 these four objects were module state, so every application of one process shared
// them — the SQLite test pool composes many per process, and an RFC-349 provider switch composes a candidate application
// (on the target database) next to the frozen source (on the source database), both over one application home. Here
// whole applications are composed the way the daemon composes one (`composeDaemonApplication` through the test entry), on
// both engines, and driven over HTTP and the launch participant:
// · one application, two entries share: the HTTP launch arm and the launch participant hold the reservation the agent
//   delete reads; the runtime-test diagnostics, the MCP catalog's writes and the probe use cases wait on the coordinator
//   the application's bundle carries; the plugin catalog's writes queue on one coordinator; two commits of one preview
//   token queue on the engine's lock and the second replays the first's receipt;
// · two applications on two databases holding the same ids (the provider-switch shape: a copied row): a launch in flight
//   on one does not refuse the other's delete, a probe on one neither joins nor supersedes the other's, a plugin write on
//   one does not wait for the other's, a package commit on one does not queue behind the other's;
// · two applications on one database (one physical target): the package commit's exclusion is the durable claim — the
//   second engine answers 409 `bundle-apply-unsettled` while the first is in flight and replays its receipt after.
// The wiring guard is `rfc706-resource-operations-instance-boundary.test.ts`.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import {
  PackageImportReceiptSchema,
  PackagePreviewSchema,
  StartAgentTaskSchema,
} from '@agent-workflow/shared'
import { createFileResourcePackageSkillArtifactOwner } from '@/modules/resource-catalog/composition/postgresqlResourcePackageCatalog'
import type {
  OpenClientFn,
  ProbedMcpClient,
  ProbeOptions,
} from '@/modules/resource-catalog/infrastructure/mcpProbe'
import { encodeZip } from '@/platform/content/zip'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider, type ProviderDatabaseHarness } from './helpers/eachProvider'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import {
  registerProviderHttpApplicationLifetime,
  type ProviderHttpApplication,
  type ProviderHttpApplicationInput,
} from './helpers/providerHttpApplication'

const TOKEN = 'rfc706-two-applications-token'
const LAUNCHING = (name: string) =>
  `agent '${name}' has a task launch in progress; retry after it completes`
const open = registerProviderHttpApplicationLifetime()

type SkillArtifacts = NonNullable<ProviderHttpApplicationInput['resourcePackageSkillArtifacts']>
type PluginInstaller = NonNullable<ProviderHttpApplicationInput['pluginInstaller']>
type WorkspaceUploads = NonNullable<ProviderHttpApplicationInput['workspaceUploads']>

/** A point an operation stops at until the test lets it go on (`pass`) or fail (`fail`). */
function gate() {
  const entered = Promise.withResolvers<void>()
  const decided = Promise.withResolvers<boolean>()
  let arrivals = 0
  return {
    entered: entered.promise,
    get arrivals() {
      return arrivals
    },
    async arrive(): Promise<void> {
      arrivals += 1
      entered.resolve()
      if (!(await decided.promise)) throw new Error('rfc706 gate failed the operation')
    },
    pass: () => decided.resolve(true),
    fail: () => decided.resolve(false),
  }
}
type Gate = ReturnType<typeof gate>

/** Settles to `'pending'` if the promise has not settled after the event loop drained a few times. */
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'settled'> {
  let settled = false
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  )
  for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(1)
  return settled ? 'settled' : 'pending'
}

async function req(app: Hono, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${TOKEN}`)
  if (typeof init.body === 'string') headers.set('content-type', 'application/json')
  return await app.request(path, { ...init, headers })
}
async function json<T>(response: Response | Promise<Response>, status: number): Promise<T> {
  const settled = await response
  const text = await settled.text()
  expect(settled.status, text).toBe(status)
  return (text.length === 0 ? null : JSON.parse(text)) as T
}
async function refusal(response: Response | Promise<Response>) {
  const settled = await response
  const body = (await settled.json()) as { code?: string; message?: string }
  return { status: settled.status, code: body.code, message: body.message }
}

/** Copy one row by id into another database: the provider switch copies the source's rows to the target. */
async function copyRow(
  from: PersistenceDb,
  to: PersistenceDb,
  table: 'agents' | 'mcps' | 'plugins',
  id: string,
): Promise<void> {
  const source = tablesOf(from)[table]
  const target = tablesOf(to)[table]
  const rows = await from.select().from(source).where(eq(source.id, id))
  expect(rows).toHaveLength(1)
  await to.insert(target).values(rows as never)
}

// ── agents ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface AgentRow {
  readonly id: string
  readonly name: string
  readonly updatedAt: number
  readonly aclRevision: number
}
async function createAgent(app: Hono, name: string, uploads: boolean): Promise<AgentRow> {
  return await json<AgentRow>(
    req(app, '/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: 'rfc706 agent',
        outputs: ['agent-result'],
        outputKinds: { 'agent-result': 'string' },
        syncOutputsOnIterate: false,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'do the thing',
        ...(uploads ? { inputs: [{ name: 'doc', kind: 'path<md>' }] } : {}),
      }),
    }),
    201,
  )
}
function deleteAgent(app: Hono, agent: AgentRow): Promise<Response> {
  return req(app, `/api/agents/${agent.id}`, {
    method: 'DELETE',
    body: JSON.stringify({
      confirm: agent.name,
      expectedUpdatedAt: agent.updatedAt,
      expectedAclRevision: agent.aclRevision,
    }),
  })
}
/** The HTTP launch arm, held at the upload step (multipart launches stage their files inside the reservation window). */
function launchOverHttp(app: Hono, agent: AgentRow): Promise<Response> {
  const form = new FormData()
  form.set(
    'payload',
    new Blob(
      [JSON.stringify({ name: 'rfc706 launch', scratch: true, allowClarify: false, inputs: {} })],
      {
        type: 'application/json',
      },
    ),
  )
  form.append('files[doc][]', new Blob(['rfc706 upload']), 'note.md')
  return req(app, `/api/agents/${agent.id}/tasks`, { method: 'POST', body: form })
}
/** The launch participant (scheduled / webhook / event launches), held where its preflight freezes the call closure. */
async function launchThroughParticipant(
  application: ProviderHttpApplication,
  agent: AgentRow,
  held: Gate,
): Promise<unknown> {
  const tasks = application.modules.taskExecution
  const actor = await tasks.hostTasks.resolveActor()
  const real = tasks.hostTasks.resourceAuthorityFor(actor)
  const resources: typeof real.resources = {
    loadAuthorized: (pair, requests) => real.resources.loadAuthorized(pair, requests),
    freezeCallClosure: async (pair, root) => {
      await held.arrive()
      return await real.resources.freezeCallClosure(pair, root)
    },
  }
  return await tasks.launches.launch({
    actor,
    target: {
      kind: 'agent',
      refId: agent.id,
      payload: StartAgentTaskSchema.parse({
        name: 'rfc706 trigger',
        description: 'd',
        scratch: true,
      }),
    },
    invoker: { type: 'scheduled', scheduledTaskId: 'rfc706-schedule' },
    resources: { actor: real.actor, authority: real.authority, resources },
  })
}
function heldUploads(held: Gate): WorkspaceUploads {
  return {
    async bind() {
      await held.arrive()
      throw new Error('rfc706: the upload never lands')
    },
  }
}

// ── MCPs ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface McpRow {
  readonly id: string
  readonly name: string
  readonly operationConfigHash: string
}
const client = (tool: string): ProbedMcpClient => ({
  serverInfo: { name: tool },
  protocolVersion: '2025-06-18',
  capabilities: {},
  listTools: async () => [{ name: tool }],
  listResources: async () => [],
  listResourceTemplates: async () => [],
  listPrompts: async () => [],
  capturedStderr: () => '',
  close: async () => {},
})
/** A probe client factory that reports which application opened it and can hold the first open. */
function prober(tool: string, held?: Gate): { readonly options: ProbeOptions; opens: number } {
  const state = { opens: 0 }
  const openClient: OpenClientFn = async () => {
    state.opens += 1
    if (held !== undefined && state.opens === 1) await held.arrive()
    return { client: client(tool), handshakeMs: 0 }
  }
  return Object.defineProperty({ options: { openClient } }, 'opens', {
    get: () => state.opens,
  }) as { readonly options: ProbeOptions; opens: number }
}
async function createMcp(app: Hono, name: string): Promise<McpRow> {
  return await json<McpRow>(
    req(app, '/api/mcps', {
      method: 'POST',
      body: JSON.stringify({
        name,
        description: 'v1',
        type: 'local',
        config: { command: ['fake'] },
        enabled: true,
      }),
    }),
    201,
  )
}
function probe(app: Hono, id: string, hash: string): Promise<Response> {
  return req(app, `/api/mcps/${id}/probe`, {
    method: 'POST',
    body: JSON.stringify({ expectedConfigHash: hash }),
  })
}

// ── plugins ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface PluginRow {
  readonly id: string
  readonly name: string
  readonly operationConfigHash: string
}
/** An installer that installs nothing on disk; the install of `held` stops at the gate. */
function installer(held?: { readonly spec: string; readonly gate: Gate }): PluginInstaller {
  return {
    async install(pluginId: string, spec: string) {
      if (held !== undefined && spec === held.spec) await held.gate.arrive()
      return {
        sourceKind: 'npm' as const,
        cachedPath: `/rfc706/plugins/${pluginId}/${spec}`,
        resolvedVersion: spec.split('@').at(-1) ?? null,
        cleanup: async () => {},
      }
    },
    async checkForUpdate() {
      return { available: false, latest: '1', identityStatus: 'known' as const }
    },
  }
}

// ── resource packages ───────────────────────────────────────────────────────────────────────────────────────────────────

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)
function skillPackage(slug: string): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(
        `formatVersion: 1\nexportedAt: 0\nroot:\n  slug: ${slug}\n  type: skill\n  name: ${slug}\nresources:\n  - slug: ${slug}\n    type: skill\n    name: ${slug}\nrequirements: {}\nsecrets: []\ndanglingCallRefs: []\n`,
      ),
    },
    {
      path: 'bundle.json',
      bytes: utf8(
        JSON.stringify({
          bundleVersion: 1,
          ops: [
            {
              opId: 'op-1',
              kind: 'skill-create',
              slug,
              payload: {
                name: slug,
                description: 'rfc706 package',
                frontmatterExtra: {},
                bodyMd: '# Guide\n',
                files: [{ path: 'a.txt', ref: `skills/${slug}/files/a.txt` }],
              },
            },
          ],
          rootRef: `local:${slug}`,
        }),
      ),
    },
    { path: `skills/${slug}/files/a.txt`, bytes: utf8('file') },
  ])
}
function packageForm(zip: Uint8Array): FormData {
  const form = new FormData()
  form.set('file', new Blob([Buffer.from(zip)]), 'guide.awpkg.zip')
  return form
}
async function previewPackage(app: Hono, zip: Uint8Array): Promise<string> {
  const preview = PackagePreviewSchema.parse(
    await json(
      req(app, '/api/resource-packages/preview', { method: 'POST', body: packageForm(zip) }),
      200,
    ),
  )
  return preview.previewToken
}
function commitPackage(app: Hono, zip: Uint8Array, slug: string, token: string): Promise<Response> {
  const form = packageForm(zip)
  form.set('previewToken', token)
  form.set(
    'decisions',
    JSON.stringify([{ localSlug: slug, action: 'new', finalName: `${slug}-imported` }]),
  )
  form.set('humanMemberMappings', '[]')
  form.set('secretInputs', '[]')
  return req(app, '/api/resource-packages/commit', { method: 'POST', body: form })
}
/** The application's standalone skill artifact owner, whose staging of `held` stops at the gate. */
function heldSkillArtifacts(db: PersistenceDb, appHome: string, held: Gate): SkillArtifacts {
  const owner = createFileResourcePackageSkillArtifactOwner({ db, appHome })
  return {
    ...owner,
    planCreate(context, input) {
      const plan = owner.planCreate(context, input)
      return {
        artifact: plan.artifact,
        async stage() {
          await held.arrive()
          return await plan.stage()
        },
      }
    },
  }
}

describeEachProvider(
  'RFC-706 resource operations across applications',
  (h) => {
    const homes: string[] = []
    const compose = async (
      harness: ProviderDatabaseHarness,
      input: Partial<ProviderHttpApplicationInput> = {},
    ): Promise<ProviderHttpApplication> => {
      const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc706-'))
      homes.push(appHome)
      return await open(harness.applicationBinding, {
        token: TOKEN,
        dbVersion: 1,
        opencodeVersion: '1.14.25',
        appHome,
        configPath: join(appHome, 'config.json'),
        ...input,
      })
    }
    const cleanup = () => {
      for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
    }

    for (const arm of ['HTTP launch', 'launch participant'] as const)
      for (const holder of ['A', 'B'] as const)
        test(`agent-launch reservation: a ${arm} in flight on ${holder} refuses ${holder}'s delete, not the other's`, async () => {
          try {
            const held = gate()
            const holding = arm === 'HTTP launch' ? { workspaceUploads: heldUploads(held) } : {}
            const harnesses = { A: h, B: h.database(1) }
            const apps = {
              A: await compose(h, holder === 'A' ? holding : {}),
              B: await compose(h.database(1), holder === 'B' ? holding : {}),
            }
            const other = holder === 'A' ? 'B' : 'A'
            await seedTestDefaultOpencodeRuntime(harnesses[holder].db)
            const agent = await createAgent(
              apps[holder].app,
              `rfc706-${arm === 'HTTP launch' ? 'http' : 'trigger'}-${holder.toLowerCase()}`,
              arm === 'HTTP launch',
            )
            await copyRow(harnesses[holder].db, harnesses[other].db, 'agents', agent.id)
            const launching =
              arm === 'HTTP launch'
                ? launchOverHttp(apps[holder].app, agent)
                : launchThroughParticipant(apps[holder], agent, held)
            await held.entered
            // One application, two entries: the arm holds the reservation the bundle carries and the delete reads.
            expect(apps[holder].modules.resourceCatalog.agentLaunches.isLaunching(agent.id)).toBe(
              true,
            )
            expect(apps[other].modules.resourceCatalog.agentLaunches.isLaunching(agent.id)).toBe(
              false,
            )
            expect(await refusal(deleteAgent(apps[holder].app, agent))).toEqual({
              status: 409,
              code: 'agent-launching',
              message: LAUNCHING(agent.name),
            })
            // Two applications (the provider-switch shape: the other database holds a copy): not held there.
            expect((await deleteAgent(apps[other].app, agent)).status).toBe(204)
            held.fail()
            const settled = await Promise.resolve(launching).then(
              (value) => (value instanceof Response ? value.status : 'launched'),
              () => 'rejected',
            )
            expect(settled === 'launched' || settled === 201).toBe(false)
            // The failed launch released it: the delete goes through.
            expect(apps[holder].modules.resourceCatalog.agentLaunches.isLaunching(agent.id)).toBe(
              false,
            )
            expect((await deleteAgent(apps[holder].app, agent)).status).toBe(204)
          } finally {
            cleanup()
          }
        })

    test('MCP coordinator: the diagnostics, the catalog writes and the probe use cases of one application share it', async () => {
      try {
        const a = await compose(h)
        const b = await compose(h.database(1))
        const mcp = await createMcp(a.app, 'rfc706-mcp')
        await copyRow(h.db, h.database(1).db, 'mcps', mcp.id)
        const coordinator = a.modules.resourceCatalog.mcpOperationCoordinator
        expect(coordinator).not.toBe(b.modules.resourceCatalog.mcpOperationCoordinator)
        const hold = Promise.withResolvers<void>()
        const held = coordinator.runExclusive(mcp.id, () => hold.promise)
        const onA = [
          req(a.app, `/api/mcps/${mcp.id}/runtime-test-session`),
          req(a.app, `/api/mcps/${mcp.id}/probe`),
          req(a.app, `/api/mcps/${mcp.id}`, {
            method: 'PUT',
            body: JSON.stringify({
              description: 'v2',
              expectedConfigHash: mcp.operationConfigHash,
            }),
          }),
        ]
        // The other application's same entries do not wait for this application's coordinator.
        const onB = await Promise.all([
          req(b.app, `/api/mcps/${mcp.id}/runtime-test-session`),
          req(b.app, `/api/mcps/${mcp.id}/probe`),
          req(b.app, `/api/mcps/${mcp.id}`, {
            method: 'PUT',
            body: JSON.stringify({
              description: 'v2',
              expectedConfigHash: mcp.operationConfigHash,
            }),
          }),
        ])
        expect(onB.map((response) => response.status)).toEqual([204, 404, 200])
        for (const pending of onA) expect(await stateOf(pending)).toBe('pending')
        hold.resolve()
        await held
        expect((await Promise.all(onA)).map((response) => response.status)).toEqual([204, 404, 200])
      } finally {
        cleanup()
      }
    })

    test('MCP coordinator: a same-hash probe on the other application runs its own, a newer one does not supersede', async () => {
      try {
        const held = gate()
        const onA = prober('tool-a', held)
        const onB = prober('tool-b')
        const a = await compose(h, { mcpProbeOptions: () => onA.options })
        const b = await compose(h.database(1), { mcpProbeOptions: () => onB.options })
        const mcp = await createMcp(a.app, 'rfc706-probe')
        await copyRow(h.db, h.database(1).db, 'mcps', mcp.id)
        const probing = probe(a.app, mcp.id, mcp.operationConfigHash)
        await held.entered
        // Same id and hash on the other application: its own probe, its own receipt, its own row.
        const joined = await json<{ tools: { name: string }[]; configHashUsed: string }>(
          probe(b.app, mcp.id, mcp.operationConfigHash),
          200,
        )
        expect([onB.opens, joined.tools.map((tool) => tool.name)]).toEqual([1, ['tool-b']])
        // A newer probe on the other application (its copy changed) does not supersede this one.
        const changed = await json<McpRow>(
          req(b.app, `/api/mcps/${mcp.id}`, {
            method: 'PUT',
            body: JSON.stringify({
              description: 'v2',
              expectedConfigHash: mcp.operationConfigHash,
            }),
          }),
          200,
        )
        await json(probe(b.app, mcp.id, changed.operationConfigHash), 200)
        expect(await stateOf(probing)).toBe('pending')
        held.pass()
        const finished = await json<{ tools: { name: string }[] }>(probing, 200)
        expect(finished.tools.map((tool) => tool.name)).toEqual(['tool-a'])
        expect(onA.opens).toBe(1)
        const stored = await json<{ tools: { name: string }[] }>(
          req(a.app, `/api/mcps/${mcp.id}/probe`),
          200,
        )
        expect(stored.tools.map((tool) => tool.name)).toEqual(['tool-a'])
      } finally {
        cleanup()
      }
    })

    test('plugin coordinator: a held write queues the same id on its own application only', async () => {
      try {
        const held = gate()
        const a = await compose(h, { pluginInstaller: installer({ spec: 'pkg@2', gate: held }) })
        const b = await compose(h.database(1), { pluginInstaller: installer() })
        const plugin = await json<PluginRow>(
          req(a.app, '/api/plugins', {
            method: 'POST',
            body: JSON.stringify({ name: 'rfc706-plugin', spec: 'pkg@1', enabled: true }),
          }),
          201,
        )
        await copyRow(h.db, h.database(1).db, 'plugins', plugin.id)
        const updating = req(a.app, `/api/plugins/${plugin.id}`, {
          method: 'PUT',
          body: JSON.stringify({ spec: 'pkg@2', expectedConfigHash: plugin.operationConfigHash }),
        })
        await held.entered
        const rename = (app: Hono) =>
          req(app, `/api/plugins/${plugin.id}/rename`, {
            method: 'POST',
            body: JSON.stringify({
              newName: 'rfc706-renamed',
              expectedConfigHash: plugin.operationConfigHash,
            }),
          })
        // The other application's copy renames at once.
        expect((await rename(b.app)).status).toBe(200)
        // This application's rename waits for the held update, then finds the plugin changed.
        const renaming = rename(a.app)
        expect(await stateOf(renaming)).toBe('pending')
        held.pass()
        expect((await updating).status).toBe(200)
        expect(await refusal(renaming)).toMatchObject({
          status: 409,
          code: 'resource-operation-stale',
        })
      } finally {
        cleanup()
      }
    })

    test('package apply lock: one engine queues a preview token, two engines on two databases do not', async () => {
      try {
        const heldA = gate()
        const homeA = mkdtempSync(join(tmpdir(), 'aw-rfc706-pkg-a-'))
        const homeB = mkdtempSync(join(tmpdir(), 'aw-rfc706-pkg-b-'))
        homes.push(homeA, homeB)
        const a = await compose(h, {
          appHome: homeA,
          configPath: join(homeA, 'config.json'),
          resourcePackageSkillArtifacts: heldSkillArtifacts(h.db, homeA, heldA),
        })
        const b = await compose(h.database(1), {
          appHome: homeB,
          configPath: join(homeB, 'config.json'),
        })
        const zip = skillPackage('rfc706-guide')
        const token = await previewPackage(a.app, zip)
        const first = commitPackage(a.app, zip, 'rfc706-guide', token)
        await heldA.entered
        // The same engine: the second commit waits behind the first.
        const second = commitPackage(a.app, zip, 'rfc706-guide', token)
        // Another engine on another database: its own apply, not queued.
        const elsewhere = PackageImportReceiptSchema.parse(
          await json(commitPackage(b.app, zip, 'rfc706-guide', token), 200),
        )
        expect(await stateOf(second)).toBe('pending')
        heldA.pass()
        const receipt = PackageImportReceiptSchema.parse(await json(first, 200))
        // The queued commit replays the durable receipt.
        expect(PackageImportReceiptSchema.parse(await json(second, 200))).toEqual(receipt)
        expect(heldA.arrivals).toBe(1)
        expect(elsewhere.journalId).not.toBe(receipt.journalId)
      } finally {
        cleanup()
      }
    })

    test('package apply on one database: the durable claim decides between two engines', async () => {
      try {
        const held = gate()
        const home = mkdtempSync(join(tmpdir(), 'aw-rfc706-pkg-'))
        homes.push(home)
        const a = await compose(h, {
          appHome: home,
          configPath: join(home, 'a.json'),
          resourcePackageSkillArtifacts: heldSkillArtifacts(h.db, home, held),
        })
        const b = await compose(h, { appHome: home, configPath: join(home, 'b.json') })
        const zip = skillPackage('rfc706-claim')
        const token = await previewPackage(a.app, zip)
        const first = commitPackage(a.app, zip, 'rfc706-claim', token)
        await held.entered
        // The other engine does not queue behind this one: the journal row already claimed answers it.
        expect(await refusal(commitPackage(b.app, zip, 'rfc706-claim', token))).toMatchObject({
          status: 409,
          code: 'bundle-apply-unsettled',
        })
        held.pass()
        const receipt = PackageImportReceiptSchema.parse(await json(first, 200))
        expect(
          PackageImportReceiptSchema.parse(
            await json(commitPackage(b.app, zip, 'rfc706-claim', token), 200),
          ),
        ).toEqual(receipt)
      } finally {
        cleanup()
      }
    })
  },
  { databaseCount: 2 },
)
