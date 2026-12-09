// RFC-348 D5 (AC-4 / AC-18) — RFC-306 branch ports through the intent seams.
//
// Before this RFC `branchPorts` sat in CreateAgentSchema but not in the intent
// payload: a create could not declare one, the dump never showed one, and an
// intent UPDATE wiped a stored one (resolve always sends `frontmatterExtra`, so
// prepareAgentUpdate took its explicit-extra path and skipped the sidecar
// merge). User ruling ①: omitting `branchPorts` / `outputKinds` / `role` /
// `outputWrapperPortNames` on an update keeps the stored value; `[]` / `{}` /
// `'normal'` / `{}` clear.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { canonicalIntentJson, parseIntentChangeset } from '@agent-workflow/shared'
import type { Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { getAgentById } from '../src/modules/resource-catalog/infrastructure/legacy/agent'
import {
  buildIntentDumpForTest as buildIntentDump,
  intentResourceCatalogBinding,
} from './helpers/intentResourceCatalogBinding'
import { buildAgentFence, type IntentContextManifest } from '@/modules/intent/application/manifest'
import { intentResourceVisibility } from '@/modules/intent/application/resourceCatalog'
import { validateDraftChangeset } from '@/modules/intent/application/resolveChangeset'
import { createIntentSession } from '@/modules/intent/application/session'
import { intentApplyResourceBinding } from './helpers/intentApplyResourceBinding'
import { composeIntentPersistence } from '../src/modules/intent/composition/persistence'
import type { IntentDumpAuxiliaryQueries } from '../src/modules/intent/application/ports/intentAuxiliaryQueries'
import type { IntentPersistence } from '../src/modules/intent/application/ports/intentPersistence'
import { composeIntentContextResourceAuthorizationFactory } from '../src/modules/resource-catalog/composition/intentContextAuthorization'
import { applyIntentChangeset, type ApplyIntentDeps } from './helpers/intentApply'
import { createAgentExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { createRuntimeProfileRows } from '@/modules/runtime-management/composition/runtimeProfileRows'
const OWNER = 'user_owner_bports_000000000'

let db: PersistenceDb
let appHome: string
let persistence: IntentPersistence

const actor: Actor = {
  user: { id: OWNER, username: 'owner', displayName: 'Owner', role: 'user', status: 'active' },
  source: 'session',
  permissions: new Set(['resource-acl:private']),
}

async function seedFixture(harness: ProviderHarness): Promise<void> {
  db = harness.db
  persistence = composeIntentPersistence({
    createRuntimeRows: createRuntimeProfileRows,
    db,
    createAgentExecutionQueries,
    contextAuthorization: composeIntentContextResourceAuthorizationFactory(),
  })
  appHome = mkdtempSync(join(tmpdir(), 'aw-intent-bports-'))
  mkdirSync(join(appHome, 'skills'), { recursive: true })
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: OWNER,
    username: 'owner',
    displayName: 'owner',
    role: 'user',
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as PersistenceTables['users']['$inferInsert'])
}
afterEach(() => {
  rmSync(appHome, { recursive: true, force: true })
})

// RFC-359（AC-6）—— 两句写从 `.run()` 改成 `await`。`.run()` 是 bun:sqlite 的同步执行面；
// 在 PostgreSQL 上它交出的是一个**没人 await 的 Promise**，于是草稿行在 `applyIntentChangeset`
// 读它的时候还没落库，整批用例以 `intent-draft-superseded` 收场。drizzle 的查询构建器是惰性的
// `QueryPromise`，两个引擎上都只有 `.run()` 或 `await` 才会真的执行。
async function installDraft(
  sessionId: string,
  changeset: unknown,
  manifest: IntentContextManifest,
): Promise<{ draftRevision: number; draftHash: string }> {
  const parsed = parseIntentChangeset(JSON.stringify(changeset))
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const canonical = canonicalIntentJson(parsed.changeset)
  const draftHash = `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
  const draftId = ulid()
  const { intentDrafts, intentSessions } = tablesOf(db)
  await insertOne(db, intentDrafts, {
    id: draftId,
    sessionId,
    revision: 1,
    changesetJson: canonical,
    validationJson: '{"errors":[],"credentialFindings":[]}',
    draftHash,
    contextRevision: 0,
    createdAt: Date.now(),
  })
  await db
    .update(intentSessions)
    .set({ currentDraftId: draftId, contextManifestJson: JSON.stringify(manifest) })
    .where(eq(intentSessions.id, sessionId))
  return { draftRevision: 1, draftHash }
}

const deps = (): ApplyIntentDeps => ({
  db,
  appHome,
  actor,
  ...intentApplyResourceBinding(db, actor),
})

const dumpAuxiliary: IntentDumpAuxiliaryQueries = Object.freeze({
  runtimeInventory: Object.freeze({
    async list(): Promise<
      readonly { readonly name: string; readonly protocol: 'opencode'; readonly enabled: boolean }[]
    > {
      return [{ name: 'opencode', protocol: 'opencode', enabled: true }]
    },
    async resolveDefault(): Promise<{ readonly name: string; readonly protocol: 'opencode' }> {
      return { name: 'opencode', protocol: 'opencode' }
    },
  }),
  async loadAgentPorts() {
    return new Map()
  },
  platformInventory: Object.freeze({
    async listRows() {
      return []
    },
  }),
})

function createSession(message: string) {
  const catalog = intentResourceCatalogBinding(db, actor, appHome)
  return createIntentSession(persistence, intentResourceVisibility(catalog), actor, { message })
}

const createOp = (payload: Record<string, unknown>) => ({
  $schema_version: 1,
  ops: [
    {
      opId: 'op-1',
      action: 'create',
      resourceType: 'agent',
      tempRef: '$new:brancher',
      payload: {
        name: 'brancher',
        description: 'routes',
        outputs: ['ok', 'needs_fix'],
        bodyMd: 'You decide.',
        ...payload,
      },
    },
  ],
})

async function createAgent(payload: Record<string, unknown>): Promise<string> {
  const { session } = await createSession('make a router agent')
  const draft = await installDraft(session.id, createOp(payload), [])
  const receipt = await applyIntentChangeset(deps(), {
    sessionId: session.id,
    clientMutationId: ulid(),
    ...draft,
    decisions: [],
  })
  const id = receipt.applied[0]?.resourceId
  if (id === undefined) throw new Error('create did not apply')
  return id
}

async function updateAgent(id: string, payload: Record<string, unknown>): Promise<void> {
  const existing = await getAgentById(db, id)
  if (existing === null) throw new Error('agent missing')
  const { session } = await createSession('tweak the router agent')
  const manifest: IntentContextManifest = [
    {
      handle: 'res#agent#1',
      resourceType: 'agent',
      resourceId: id,
      root: true,
      detail: true,
      fence: buildAgentFence(existing),
      dumpHash: 'x',
    },
  ]
  const changeset = {
    $schema_version: 1,
    ops: [
      {
        opId: 'op-1',
        action: 'update',
        resourceType: 'agent',
        target: 'res#agent#1',
        payload: {
          name: 'brancher',
          description: 'routes (edited)',
          outputs: ['ok', 'needs_fix'],
          bodyMd: 'You decide, carefully.',
          ...payload,
        },
      },
    ],
  }
  const draft = await installDraft(session.id, changeset, manifest)
  await applyIntentChangeset(deps(), {
    sessionId: session.id,
    clientMutationId: ulid(),
    ...draft,
    decisions: [],
  })
}

// RFC-359（AC-6）—— 改成双引擎。此前钉死在 `createInMemoryDb` 上不是因为判据与引擎有关，
// 而是因为 intent apply 的生产签名当时只收 `DbClient`；§5ea 两台引擎合一之后限制没了。
describeEachProvider('RFC-348 agent branchPorts 经 intent 各接缝（双引擎）', (harness) => {
  beforeEach(async () => {
    await seedFixture(harness)
  })

  describe('RFC-348 — agent branchPorts through the intent seams', () => {
    test('create declares branch ports; the draft validator rejects an undeclared one', async () => {
      const id = await createAgent({ branchPorts: ['needs_fix'] })
      const agent = await getAgentById(db, id)
      expect(agent?.branchPorts).toEqual(['needs_fix'])

      const bad = parseIntentChangeset(JSON.stringify(createOp({ branchPorts: ['nope'] })))
      if (!bad.ok) throw new Error(bad.errors.join('; '))
      const report = validateDraftChangeset([], bad.changeset)
      expect(report.errors.join('\n')).toContain('agent-branch-port-undeclared')
      expect(report.errors.join('\n')).toContain('nope')
    })

    test('an update that OMITS the sidecars keeps every stored value (user ruling ①)', async () => {
      const id = await createAgent({
        branchPorts: ['needs_fix'],
        outputKinds: { ok: 'markdown' },
        role: 'aggregator',
        outputWrapperPortNames: { ok: 'done' },
      })
      await updateAgent(id, {})
      const agent = await getAgentById(db, id)
      expect(agent?.description).toBe('routes (edited)')
      expect(agent?.branchPorts).toEqual(['needs_fix'])
      expect(agent?.outputKinds).toEqual({ ok: 'markdown' })
      expect(agent?.role).toBe('aggregator')
      expect(agent?.outputWrapperPortNames).toEqual({ ok: 'done' })
    })

    test('the explicit clear forms still clear: [] / {} / normal / {}', async () => {
      const id = await createAgent({
        branchPorts: ['needs_fix'],
        outputKinds: { ok: 'markdown' },
        role: 'aggregator',
        outputWrapperPortNames: { ok: 'done' },
      })
      await updateAgent(id, {
        branchPorts: [],
        outputKinds: {},
        role: 'normal',
        outputWrapperPortNames: {},
      })
      const agent = await getAgentById(db, id)
      expect(agent?.branchPorts ?? []).toEqual([])
      expect(Object.keys(agent?.outputKinds ?? {})).toEqual([])
      expect(agent?.role === undefined || agent?.role === 'normal').toBe(true)
      expect(Object.keys(agent?.outputWrapperPortNames ?? {})).toEqual([])
    })

    test('a mounted agent dumps its branch ports so the next turn can echo them back', async () => {
      const id = await createAgent({ branchPorts: ['needs_fix'] })
      const dump = await buildIntentDump({
        db,
        actor,
        appHome,
        mounts: [{ resourceType: 'agent', resourceId: id }],
        ...dumpAuxiliary,
      })
      const mounted = dump.seedFiles.find(
        (f) => f.path.startsWith('mounted/') && f.content.includes('brancher'),
      )
      expect(mounted).toBeDefined()
      expect(mounted?.content).toContain('branchPorts:')
      expect(mounted?.content).toContain('needs_fix')
    })
  })

  // impl-gate r2 #1 — "omit = keep" must be checked at DRAFT time against the
  // outputs the update declares, or dropping an output while keeping a stored
  // branch port surfaces only at apply.
  describe('RFC-348 — draft validation sees the stored branch ports of a mounted agent', () => {
    test('an update that drops an output but omits branchPorts is rejected at draft time', async () => {
      const id = await createAgent({ branchPorts: ['needs_fix'] })
      const dump = await buildIntentDump({
        db,
        actor,
        appHome,
        mounts: [{ resourceType: 'agent', resourceId: id }],
        ...dumpAuxiliary,
      })
      expect(dump.agentBranchPorts.get(id)).toEqual(['needs_fix'])
      const handle = dump.manifest.find((e) => e.resourceId === id)?.handle
      if (handle === undefined) throw new Error('mounted agent has no handle')
      const parsed = parseIntentChangeset(
        JSON.stringify({
          $schema_version: 1,
          ops: [
            {
              opId: 'op-1',
              action: 'update',
              resourceType: 'agent',
              target: handle,
              payload: {
                name: 'brancher',
                description: 'routes',
                outputs: ['ok'], // needs_fix dropped
                bodyMd: 'You decide.',
              },
            },
          ],
        }),
      )
      if (!parsed.ok) throw new Error(parsed.errors.join('; '))
      const report = validateDraftChangeset(dump.manifest, parsed.changeset, {
        agentBranchPorts: dump.agentBranchPorts,
      })
      expect(report.errors.join('\n')).toContain('agent-branch-port-undeclared')
      expect(report.errors.join('\n')).toContain('needs_fix')
      expect(report.errors.join('\n')).toContain('the update omits branchPorts')
      // without the context the same draft would pass — the turn engine must supply it
      expect(validateDraftChangeset(dump.manifest, parsed.changeset).errors).toEqual([])
      const engineSource = readFileSync(
        join(import.meta.dir, '..', 'src', 'modules', 'intent', 'application', 'turnEngine.ts'),
        'utf8',
      )
      expect(engineSource).toContain('agentBranchPorts: dump.agentBranchPorts')
    })
  })
})
