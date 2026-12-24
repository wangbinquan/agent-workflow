import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W12: both provider compositions must reach the real multipart commit,
// persist a nonempty package, publish its skill files, and replay the durable
// receipt through a fresh catalog. Read assertions also pin ordered snapshots
// and file bytes before the duplicated provider assembly is extracted.

import { agentFixture, readAgentFixtures, readWorkflowFixtures } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { first } from '@/platform/persistence/queryHelpers'
import { afterEach, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { Hono, type MiddlewareHandler } from 'hono'
import {
  CreateAgentSchema,
  PackageImportReceiptSchema,
  PackagePreviewSchema,
  WORKFLOW_SCHEMA_VERSION,
} from '@agent-workflow/shared'

import { buildActor } from './helpers/auth/actor'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createCapabilityTemplatePackageMutationOwner } from '@/modules/development-automation/composition/capabilityTemplateOperations'
import { AuthorityClaimRegistry } from './helpers/operationContext'
import { createMcpTransactionLifecycle } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import {
  composeResourcePackageCatalog,
  composeResourcePackageProvider,
} from '@/modules/resource-catalog/composition/resourcePackageRuntime'
import {
  composeResourcePackageOperations,
  type ComposedResourcePackageCatalog,
  type ResourcePackageReadsComposition,
} from '@/modules/resource-catalog/composition/resourcePackageOperations'
import type { ResourcePackageArtifactReceipt } from '@/modules/resource-catalog/application/package/artifactOwners'
import { createAgentPersistenceValues } from '@/modules/resource-catalog/infrastructure/agentPersistence'
import {
  skillTreeColumns,
  versionTree,
} from '@/modules/resource-catalog/infrastructure/skills/databaseSkillTrees'
import type { ResourcePackageImportDecision } from '@/modules/resource-catalog/application/package/ports'
import { createResourcePackageAtomicApplyOperations } from '@/modules/resource-catalog/infrastructure/resourcePackageAtomicApply'
import { registerResourcePackageRoutes } from '@/modules/resource-catalog/inbound/http/resourcePackageRoutes'
import { createResourcePackageExecutionAdapter } from '@/modules/resource-catalog/application/package/execution'
import { errorHandler } from '@/platform/http/errorResponse'
import { encodeZip } from '@/platform/content/zip'
import { removeTempDirSync } from './fixtures/tempDir'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { standaloneResourcePackageProviderSelections } from './helpers/resourceCatalog'
import { createAccountDirectoryReads } from './helpers/accountDirectoryReads'

import { createRuntimeAvailabilityLookup } from '@/modules/runtime-management/composition/runtimeProfileRows'
const OWNER = 'rfc359-package-owner'
const NOW = 1_788_278_400_000
const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)
const decode = (value: Uint8Array): string => new TextDecoder().decode(value)
const FILES = [
  { path: 'a.txt', bytes: utf8('first file') },
  { path: 'b.txt', bytes: new Uint8Array([0, 1, 127, 255]) },
  { path: 'b/c.txt', bytes: utf8('nested file') },
]

function skillPackage(): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(`formatVersion: 1
exportedAt: 0
root:
  slug: skill-guide
  type: skill
  name: guide
resources:
  - slug: skill-guide
    type: skill
    name: guide
requirements: {}
secrets: []
danglingCallRefs: []
`),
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
              slug: 'skill-guide',
              payload: {
                name: 'guide',
                description: 'resource package provider conformance',
                frontmatterExtra: { license: 'MIT' },
                bodyMd: '# Guide\n\nImported content.\n',
                files: FILES.map((file) => ({
                  path: file.path,
                  ref: `skills/skill-guide/files/${file.path}`,
                })),
              },
            },
          ],
          rootRef: 'local:skill-guide',
        }),
      ),
    },
    ...FILES.map((file) => ({
      path: `skills/skill-guide/files/${file.path}`,
      bytes: file.bytes,
    })),
  ])
}

// RFC-359 §5t：资源包导入的分叉（legacy ↔ postgresql 两套 commit 臂）此前只有 agent / skill
// 两个 kind 有双引擎对拍，而分叉里 `commit{Agent,Skill,Mcp,Plugin,Workflow,Workgroup}
// PackageMutation` 是逐 kind 一条臂——没对拍的 kind 等于两侧各写一份、谁漂了都看不出来。
// 这里把 workflow 与 mcp 两条补上（余下 plugin / workgroup 需要装配安装器与成员映射，随下一波）。
function workflowPackage(revision: number): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(`formatVersion: 1
exportedAt: 0
root:
  slug: package-flow
  type: workflow
  name: package-flow
resources:
  - slug: package-flow
    type: workflow
    name: package-flow
requirements: {}
secrets: []
danglingCallRefs: []
`),
    },
    {
      path: 'bundle.json',
      bytes: utf8(
        JSON.stringify({
          bundleVersion: 1,
          ops: [
            {
              opId: 'op-1',
              kind: 'workflow-create',
              slug: 'package-flow',
              payload: {
                name: 'package-flow',
                description: `flow revision ${revision}`,
                definition: {
                  $schema_version: 1,
                  nodes: [{ id: 'inp', kind: 'input', inputKey: 'docs' }],
                  edges: [],
                },
              },
            },
          ],
          rootRef: 'local:package-flow',
        }),
      ),
    },
  ])
}

function mcpPackage(revision: number): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(`formatVersion: 1
exportedAt: 0
root:
  slug: package-mcp
  type: mcp
  name: package-mcp
resources:
  - slug: package-mcp
    type: mcp
    name: package-mcp
requirements:
  runtimes: []
  codeHosts: []
  executables:
    - /usr/bin/env
  pluginSources: []
  projectSkills: []
  mcpKinds:
    - local
  humanMembers: []
secrets: []
danglingCallRefs: []
`),
    },
    {
      path: 'bundle.json',
      bytes: utf8(
        JSON.stringify({
          bundleVersion: 1,
          ops: [
            {
              opId: 'op-1',
              kind: 'mcp-create',
              slug: 'package-mcp',
              payload: {
                name: 'package-mcp',
                description: `mcp revision ${revision}`,
                type: 'local',
                enabled: true,
                config: { command: ['/usr/bin/env', 'true'], timeoutMs: 1000 },
              },
            },
          ],
          rootRef: 'local:package-mcp',
        }),
      ),
    },
  ])
}

function workgroupPackage(revision: number): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(`formatVersion: 1
exportedAt: 0
root:
  slug: package-group
  type: workgroup
  name: package-group
resources:
  - slug: package-group
    type: workgroup
    name: package-group
requirements: {}
secrets: []
danglingCallRefs: []
`),
    },
    {
      path: 'bundle.json',
      bytes: utf8(
        JSON.stringify({
          bundleVersion: 1,
          ops: [
            {
              opId: 'op-1',
              kind: 'workgroup-create',
              slug: 'package-group',
              payload: {
                name: 'package-group',
                description: `group revision ${revision}`,
                instructions: 'collaborate',
                mode: 'free_collab',
                outputContract: 'files',
                switches: { shareOutputs: true, directMessages: false, blackboard: true },
                maxRounds: 3,
                completionGate: false,
                members: [],
                leaderDisplayName: null,
              },
            },
          ],
          rootRef: 'local:package-group',
        }),
      ),
    },
  ])
}

function agentDependencyPackage(revision: number, dependencies: readonly string[]): Uint8Array {
  return encodeZip([
    {
      path: 'manifest.yaml',
      bytes: utf8(`formatVersion: 1
exportedAt: 0
root:
  slug: dependency-agent
  type: agent
  name: package-dependency-agent
resources:
  - slug: dependency-agent
    type: agent
    name: package-dependency-agent
requirements: {}
secrets: []
danglingCallRefs: []
`),
    },
    {
      path: 'bundle.json',
      bytes: utf8(
        JSON.stringify({
          bundleVersion: 1,
          ops: [
            {
              opId: 'op-1',
              kind: 'agent-create',
              slug: 'dependency-agent',
              payload: {
                name: 'package-dependency-agent',
                description: `dependency revision ${revision}`,
                outputs: ['report'],
                inputs: [],
                syncOutputsOnIterate: true,
                permission: {},
                skills: [],
                dependsOn: dependencies.map((id) => `external:${id}`),
                mcp: [],
                plugins: [],
                frontmatterExtra: { retained: 'sidecar' },
                bodyMd: 'Follow the dependency graph.',
              },
            },
          ],
          rootRef: 'local:dependency-agent',
        }),
      ),
    },
  ])
}

function upload(zip: Uint8Array): FormData {
  const form = new FormData()
  form.set('file', new Blob([Buffer.from(zip)]), 'guide.awpkg.zip')
  return form
}

function writeTree(root: string, entries: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(entries)) {
    const target = join(root, path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content)
  }
}

describeEachProvider('RFC-359 W12 resource package provider commit', (harness: ProviderHarness) => {
  const temporaryRoots: string[] = []

  // 与第一条用例里那对内联的 preview / apply 同形，提出来给后加的 kind 复用（它们各自建
  // 自己的 catalog，所以 catalog 是参数而不是闭包变量）。
  async function previewWith(
    catalog: ComposedResourcePackageCatalog,
    f: Awaited<ReturnType<typeof fixture>>,
    bytes: Uint8Array,
  ) {
    const staged = await catalog.operations.inspect.invoke(
      f.context,
      catalog.transport.stageInspect(f.actor, bytes),
    )
    const view = await catalog.operations.getPreview.invoke(f.context, staged)
    return PackagePreviewSchema.parse(JSON.parse(view.document))
  }

  async function applyWith(
    catalog: ComposedResourcePackageCatalog,
    f: Awaited<ReturnType<typeof fixture>>,
    bytes: Uint8Array,
    previewToken: string,
    decision: ResourcePackageImportDecision,
  ) {
    const result = await catalog.operations.apply.invoke(
      f.context,
      catalog.transport.stageApply(f.actor, {
        bytes,
        previewToken,
        decisions: [decision],
        humanMemberMappings: [],
        secretInputs: [],
      }),
    )
    const view = await catalog.operations.getReceipt.invoke(f.context, result)
    return PackageImportReceiptSchema.parse(JSON.parse(view.document))
  }
  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) removeTempDirSync(root)
  })

  async function fixture() {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-package-provider-'))
    temporaryRoots.push(appHome)
    const actor = buildActor({
      user: {
        id: OWNER,
        username: OWNER,
        displayName: 'Package Owner',
        role: 'admin',
        status: 'active',
      },
      source: 'daemon',
    })
    const { users } = tablesOf(harness.db)
    await insertOne(harness.db, users, {
      ...actor.user,
      createdAt: NOW,
      updatedAt: NOW,
    })
    const authority = new AuthorityClaimRegistry().mintLocalAuthority({
      userId: OWNER,
      source: 'system',
    })
    const context = {
      authority,
      operationId: 'rfc359-package-http',
      correlationId: 'rfc359-package-http',
      now: NOW,
    }
    const box = createSecretBoxFromKey(randomBytes(32))

    // RFC-359 —— 两台 apply 引擎合一后，这里不再按引擎分叉：两个 provider 装同一条组合根。
    function compose(): {
      catalog: ComposedResourcePackageCatalog
      provider: ResourcePackageReadsComposition
    } {
      const db = harness.db
      const provider = composeResourcePackageProvider({
        runtimeLookup: createRuntimeAvailabilityLookup,
        accounts: createAccountDirectoryReads,
        ...standaloneResourcePackageProviderSelections({
          db: db,
          appHome: appHome,
          pluginInstaller: {
            plannedGenerationDirectory() {
              throw new Error('skill fixture must not plan a plugin installation')
            },
            async install() {
              throw new Error('skill fixture must not install a plugin')
            },
          },
        }),
        db,
        appHome,
        authorityResolver: { resolve: () => actor },
        mcpLifecycle: createMcpTransactionLifecycle(),
        capabilityTemplates: createCapabilityTemplatePackageMutationOwner({ db }),
      })
      return {
        provider,
        catalog: composeResourcePackageCatalog({
          provider,
          execution: createResourcePackageExecutionAdapter({
            box,
            provider,
            atomicApply: createResourcePackageAtomicApplyOperations({ db, box }),
          }),
        }),
      }
    }

    function app(catalog: ComposedResourcePackageCatalog): Hono {
      const app = new Hono()
      const injectActor: MiddlewareHandler = async (c, next) => {
        c.set('actor', actor)
        await next()
      }
      app.use('*', injectActor)
      app.onError(errorHandler)
      registerResourcePackageRoutes(app, {
        catalog,
        commandContextFor: () => context,
        queryContextFor: () => context,
      })
      return app
    }

    return { appHome, compose, app, box, actor, context }
  }

  // RFC-359 W20: direct application calls exercise the real package writer and
  // its dependency traversal, without invoking the HTTP adapter in this file.
  test('agent dependency package create, overwrite and replay preserve rows and receipts', async () => {
    const f = await fixture()
    for (const [id, dependsOn] of [
      ['package-graph-leaf', []],
      ['package-graph-a', ['package-graph-leaf']],
      ['package-graph-b', ['package-graph-leaf']],
    ] as const) {
      await agentFixture(
        harness.db,
        createAgentPersistenceValues({
          id,
          agent: CreateAgentSchema.parse({ name: id, dependsOn }),
          ownerUserId: OWNER,
          now: NOW,
        }),
      )
    }
    const { catalog } = f.compose()
    async function preview(bytes: Uint8Array) {
      const result = await catalog.operations.inspect.invoke(
        f.context,
        catalog.transport.stageInspect(f.actor, bytes),
      )
      const view = await catalog.operations.getPreview.invoke(f.context, result)
      return PackagePreviewSchema.parse(JSON.parse(view.document))
    }
    async function apply(
      bytes: Uint8Array,
      previewToken: string,
      decision: ResourcePackageImportDecision,
      target = catalog,
    ) {
      const result = await target.operations.apply.invoke(
        f.context,
        target.transport.stageApply(f.actor, {
          bytes,
          previewToken,
          decisions: [decision],
          humanMemberMappings: [],
          secretInputs: [],
        }),
      )
      const view = await target.operations.getReceipt.invoke(f.context, result)
      return PackageImportReceiptSchema.parse(JSON.parse(view.document))
    }
    const originalDependencies = ['package-graph-b', 'package-graph-a']
    const bytes = agentDependencyPackage(1, originalDependencies)
    const prepared = await preview(bytes)
    const decision = { localSlug: 'dependency-agent', action: 'new' as const }
    const receipt = await apply(bytes, prepared.previewToken, decision)
    if (receipt.root === undefined) throw new Error('package Agent root missing')
    const id = receipt.root.resourceId
    const { resourceBundleApplies } = tablesOf(harness.db)
    const before = (await readAgentFixtures(harness.db, { id }))[0]
    if (before === undefined) throw new Error('package Agent row missing')
    expect(before).toEqual({
      id,
      name: 'package-dependency-agent',
      description: 'dependency revision 1',
      outputs: '["report"]',
      inputs: '[]',
      syncOutputsOnIterate: true,
      runtime: null,
      permission: '{}',
      skills: '[]',
      dependsOn: '["package-graph-b","package-graph-a"]',
      mcp: '[]',
      plugins: '[]',
      frontmatterExtra: '{"retained":"sidecar"}',
      bodyMd: 'Follow the dependency graph.',
      ownerUserId: OWNER,
      visibility: 'private',
      aclRevision: 0,
      builtin: false,
      schemaVersion: 1,
      createdAt: before.createdAt,
      updatedAt: before.createdAt,
    })
    expect(receipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'agent',
        resourceId: id,
        action: 'create',
        name: 'package-dependency-agent',
      },
    ])
    const journalBeforeReplay = await harness.db
      .select()
      .from(resourceBundleApplies)
      .where(eq(resourceBundleApplies.scope, 'package'))
      .orderBy(resourceBundleApplies.id)
    expect(journalBeforeReplay).toHaveLength(1)
    expect(journalBeforeReplay[0]?.state).toBe('committed')
    expect(JSON.parse(journalBeforeReplay[0]?.receiptJson ?? '{}').root).toEqual(receipt.root)
    expect(await apply(bytes, prepared.previewToken, decision, f.compose().catalog)).toEqual(
      receipt,
    )
    expect((await readAgentFixtures(harness.db, { id }))[0]).toEqual(before)
    expect(
      await harness.db
        .select()
        .from(resourceBundleApplies)
        .where(eq(resourceBundleApplies.scope, 'package'))
        .orderBy(resourceBundleApplies.id),
    ).toEqual(journalBeforeReplay)

    const updateBytes = agentDependencyPackage(2, [...originalDependencies].reverse())
    const updatePreview = await preview(updateBytes)
    const updateDecision = {
      localSlug: 'dependency-agent',
      action: 'overwrite' as const,
      targetId: id,
    }
    const updateReceipt = await apply(updateBytes, updatePreview.previewToken, updateDecision)
    const after = (await readAgentFixtures(harness.db, { id }))[0]
    if (after === undefined) throw new Error('updated package Agent row missing')
    expect(after).toEqual({
      ...before,
      description: 'dependency revision 2',
      dependsOn: '["package-graph-a","package-graph-b"]',
      updatedAt: after.updatedAt,
    })
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt)
    expect(updateReceipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'agent',
        resourceId: id,
        action: 'update',
        name: 'package-dependency-agent',
      },
    ])
    expect(
      await apply(updateBytes, updatePreview.previewToken, updateDecision, f.compose().catalog),
    ).toEqual(updateReceipt)
    expect((await readAgentFixtures(harness.db, { id }))[0]).toEqual(after)
    expect(
      await harness.db
        .select()
        .from(resourceBundleApplies)
        .where(eq(resourceBundleApplies.scope, 'package')),
    ).toHaveLength(2)
  })

  test('a committed PostgreSQL receipt crosses the real execution adapter and HTTP response schema', async () => {
    const f = await fixture()
    const { provider } = f.compose()
    // This is the exact persisted receipt shape produced by PostgreSQL atomic
    // apply. Only its completed result is substituted here; the adapter, package
    // parser, catalog application, route, and response schema all run normally.
    const committed: ResourcePackageArtifactReceipt = Object.freeze({
      journalId: 'journal-completed-package',
      applied: Object.freeze([
        Object.freeze({
          operationId: 'op-1',
          resourceType: 'skill',
          resourceId: 'skill-completed-package',
          action: 'create',
          name: 'guide',
        }),
      ]),
      root: Object.freeze({
        resourceType: 'skill',
        resourceId: 'skill-completed-package',
        action: 'create',
        name: 'guide',
      }),
    })
    const before = JSON.stringify(committed)
    let calls = 0
    const catalog = composeResourcePackageOperations({
      resources: provider.resources,
      execution: createResourcePackageExecutionAdapter({
        box: f.box,
        provider: { ...provider, mutationSessionFactory: Object.freeze({}) },
        atomicApply: {
          async apply() {
            calls += 1
            return committed
          },
        },
      }),
    })
    const form = upload(skillPackage())
    form.set('previewToken', 'completed-package-preview')
    form.set('decisions', JSON.stringify([{ localSlug: 'skill-guide', action: 'new' }]))
    const response = await f.app(catalog).request('/api/resource-packages/commit', {
      method: 'POST',
      body: form,
    })
    const body = await response.text()
    expect(response.status, body).toBe(200)
    const receipt = PackageImportReceiptSchema.parse(JSON.parse(body))
    expect(receipt).toEqual({
      journalId: committed.journalId,
      applied: [
        {
          opId: 'op-1',
          resourceType: 'skill',
          resourceId: 'skill-completed-package',
          action: 'create',
          name: 'guide',
        },
      ],
      root: committed.root,
    })
    expect(calls).toBe(1)
    expect(JSON.stringify(committed)).toBe(before)
  })

  test('multipart commit persists skill content and replays the same receipt through a fresh catalog', async () => {
    const f = await fixture()
    const { catalog, provider } = f.compose()
    const app = f.app(catalog)
    const zip = skillPackage()
    const previewResponse = await app.request('/api/resource-packages/preview', {
      method: 'POST',
      body: upload(zip),
    })
    const previewBody = await previewResponse.text()
    expect(previewResponse.status, previewBody).toBe(200)
    const preview = PackagePreviewSchema.parse(JSON.parse(previewBody))
    expect(preview.entries.map((entry) => entry.localSlug)).toEqual(['skill-guide'])

    const commit = async (target: Hono) => {
      const form = upload(zip)
      form.set('previewToken', preview.previewToken)
      form.set(
        'decisions',
        JSON.stringify([{ localSlug: 'skill-guide', action: 'new', finalName: 'imported-guide' }]),
      )
      form.set('humanMemberMappings', '[]')
      form.set('secretInputs', '[]')
      const response = await target.request('/api/resource-packages/commit', {
        method: 'POST',
        body: form,
      })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      return PackageImportReceiptSchema.parse(JSON.parse(body))
    }

    const receipt = await commit(app)
    const { skills, skillVersions, resourceBundleApplies } = tablesOf(harness.db)
    const landed = await harness.db.select().from(skills).where(eq(skills.ownerUserId, OWNER))
    expect(landed).toHaveLength(1)
    const skill = landed[0]!
    expect(skill).toMatchObject({
      name: 'imported-guide',
      description: 'resource package provider conformance',
      contentVersion: 1,
      reservationState: 'ready',
    })
    expect(receipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'skill',
        resourceId: skill.id,
        action: 'create',
        name: 'imported-guide',
      },
    ])
    expect(receipt.root).toEqual({
      resourceType: 'skill',
      resourceId: skill.id,
      name: 'imported-guide',
      action: 'create',
    })
    const tree = await provider.readSkillTree(skill.id)
    expect(tree.frontmatterExtra).toEqual({ license: 'MIT' })
    expect(tree.bodyMd.trim()).toBe('# Guide\n\nImported content.')
    expect(tree.files.map((file) => file.path)).toEqual(FILES.map((file) => file.path))
    expect(tree.files.map((file) => [...file.bytes])).toEqual(FILES.map((file) => [...file.bytes]))
    const versions = await harness.db
      .select()
      .from(skillVersions)
      .where(eq(skillVersions.skillId, skill.id))
    expect(versions).toHaveLength(1)
    for (const file of FILES) {
      expect([
        ...readFileSync(join(f.appHome, 'skills', skill.id, 'versions', 'v1', 'files', file.path)),
      ]).toEqual([...file.bytes])
    }

    expect(await commit(f.app(f.compose().catalog))).toEqual(receipt)
    expect(
      await harness.db.select().from(skills).where(eq(skills.ownerUserId, OWNER)),
    ).toHaveLength(1)
    const journals = await harness.db
      .select()
      .from(resourceBundleApplies)
      .where(eq(resourceBundleApplies.id, receipt.journalId))
    expect(journals).toHaveLength(1)
    expect(journals[0]!.state).toBe('committed')
    expect(JSON.parse(journals[0]!.receiptJson!).root).toEqual(receipt.root)
  })

  test('provider reads preserve explicit ID order, null fields, and authoritative skill file order', async () => {
    const f = await fixture()
    const { provider } = f.compose()
    for (const [id, name] of [
      ['skill-z', 'Zebra'],
      ['skill-a', 'Alpha'],
    ] as const) {
      const { skills } = tablesOf(harness.db)
      await insertOne(harness.db, skills, {
        id,
        name,
        description: '',
        contentRefJson: null,
        contentInlineBytes: null,
        ownerUserId: OWNER,
        visibility: 'private',
        schemaVersion: 1,
        contentVersion: 3,
        aclRevision: 0,
        metaRevision: 0,
        reservationState: 'ready',
        versionState: 'snapshot-authoritative',
        createdAt: NOW,
        updatedAt: NOW,
      })
    }
    expect(
      await provider.resources.findOwnedIdsByName({
        kind: 'skill',
        ownerUserId: OWNER,
        name: 'Alpha',
      }),
    ).toEqual(['skill-a'])
    expect(
      await provider.resources.findOwnedIdsByName({
        kind: 'skill',
        ownerUserId: OWNER,
        name: 'empty',
      }),
    ).toEqual([])
    const rows = await provider.reads.listByIds('skill', ['skill-z', 'skill-a'], {
      orderById: true,
    })
    expect(rows.map((row) => [row.id, row.name])).toEqual([
      ['skill-a', 'Alpha'],
      ['skill-z', 'Zebra'],
    ])
    expect(rows.map((row) => JSON.parse(row.document).contentRefJson)).toEqual([null, null])
    expect(await provider.reads.listByIds('skill', [])).toEqual([])

    writeTree(join(f.appHome, 'skills', 'skill-a', 'files'), {
      'SKILL.md': '---\nname: Alpha\n---\n\nLIVE CONTENT\n',
      'a.txt': 'live file',
    })
    const snapshotPath = 'skills/skill-a/versions/v3/files'
    await insertOne(harness.db, tablesOf(harness.db).skillVersions, {
      id: 'skill-a-v3',
      skillId: 'skill-a',
      versionIndex: 3,
      source: 'editor',
      createdAt: NOW,
      ...skillTreeColumns('skill-a', versionTree(3), 'local-file', snapshotPath),
    })
    writeTree(join(f.appHome, snapshotPath), {
      'SKILL.md': '---\nname: Alpha\nlicense: MIT\n---\n\nSNAPSHOT CONTENT\n',
      'b/c.txt': 'nested snapshot',
      'b.txt': 'second snapshot',
      'a.txt': 'first snapshot',
    })
    const tree = await provider.readSkillTree('skill-a')
    expect(tree.frontmatterExtra).toEqual({ license: 'MIT' })
    expect(tree.bodyMd.trim()).toBe('SNAPSHOT CONTENT')
    expect(tree.files.map((file) => [file.path, decode(file.bytes)])).toEqual([
      ['a.txt', 'first snapshot'],
      ['b.txt', 'second snapshot'],
      ['b/c.txt', 'nested snapshot'],
    ])
  })

  // RFC-359 §5t：workflow 与 mcp 两条 commit 臂的双引擎对拍。判据与 agent 那条同形——
  // **落行 + 回执 + 重放幂等**三件一起看，因为分叉里每个 kind 是各自一条臂，
  // 只验其中一个 kind 证明不了别的 kind 两侧同码同判。
  test('workflow package create and replay persist the same row and receipt on both engines', async () => {
    const f = await fixture()
    const { catalog } = f.compose()
    const bytes = workflowPackage(1)
    const prepared = await previewWith(catalog, f, bytes)
    const decision = { localSlug: 'package-flow', action: 'new' as const }
    const receipt = await applyWith(catalog, f, bytes, prepared.previewToken, decision)
    if (receipt.root === undefined) throw new Error('package Workflow root missing')
    const id = receipt.root.resourceId
    const row = (await readWorkflowFixtures(harness.db, { id }))[0]
    if (row === undefined) throw new Error('package Workflow row missing')
    expect(row).toMatchObject({
      id,
      name: 'package-flow',
      description: 'flow revision 1',
      ownerUserId: OWNER,
      visibility: 'private',
      version: 1,
    })
    // 导入会把定义升到当前 schema 版本——这正是要两个引擎逐字一致的东西（升级发生在共用的
    // 中立代码里，但落库经的是两条各自的 commit 臂）。
    expect(JSON.parse(row.definition)).toEqual({
      $schema_version: WORKFLOW_SCHEMA_VERSION,
      nodes: [{ id: 'inp', kind: 'input', inputKey: 'docs' }],
      edges: [],
      inputs: [],
    })
    expect(receipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'workflow',
        resourceId: id,
        action: 'create',
        name: 'package-flow',
      },
    ])
    // 重放走一份全新装配的 catalog：回执与行都必须逐字不变（journal 认账、不重复写）。
    expect(await applyWith(f.compose().catalog, f, bytes, prepared.previewToken, decision)).toEqual(
      receipt,
    )
    expect((await readWorkflowFixtures(harness.db, { id }))[0]).toEqual(row)
  })

  test('workgroup package create and replay persist the same row and receipt on both engines', async () => {
    const f = await fixture()
    const { catalog } = f.compose()
    const bytes = workgroupPackage(1)
    const prepared = await previewWith(catalog, f, bytes)
    const decision = { localSlug: 'package-group', action: 'new' as const }
    const receipt = await applyWith(catalog, f, bytes, prepared.previewToken, decision)
    if (receipt.root === undefined) throw new Error('package Workgroup root missing')
    const id = receipt.root.resourceId
    const { workgroups } = tablesOf(harness.db)
    const row = await first(harness.db.select().from(workgroups).where(eq(workgroups.id, id)))
    if (row === undefined) throw new Error('package Workgroup row missing')
    expect(row).toMatchObject({
      id,
      name: 'package-group',
      description: 'group revision 1',
      instructions: 'collaborate',
      mode: 'free_collab',
      maxRounds: 3,
      completionGate: false,
      ownerUserId: OWNER,
      visibility: 'private',
      version: 1,
    })
    // 三个开关在库里是三列，不是一个 JSON——两个引擎都要逐列落对。
    expect({
      shareOutputs: row.shareOutputs,
      directMessages: row.directMessages,
      blackboard: row.blackboard,
    }).toEqual({ shareOutputs: true, directMessages: false, blackboard: true })
    expect(receipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'workgroup',
        resourceId: id,
        action: 'create',
        name: 'package-group',
      },
    ])
    expect(await applyWith(f.compose().catalog, f, bytes, prepared.previewToken, decision)).toEqual(
      receipt,
    )
    expect(await first(harness.db.select().from(workgroups).where(eq(workgroups.id, id)))).toEqual(
      row,
    )
  })

  test('mcp package create and replay persist the same row and receipt on both engines', async () => {
    const f = await fixture()
    const { catalog } = f.compose()
    const bytes = mcpPackage(1)
    const prepared = await previewWith(catalog, f, bytes)
    const decision = { localSlug: 'package-mcp', action: 'new' as const }
    const receipt = await applyWith(catalog, f, bytes, prepared.previewToken, decision)
    if (receipt.root === undefined) throw new Error('package MCP root missing')
    const id = receipt.root.resourceId
    const { mcps } = tablesOf(harness.db)
    const row = await first(harness.db.select().from(mcps).where(eq(mcps.id, id)))
    if (row === undefined) throw new Error('package MCP row missing')
    expect(row).toMatchObject({
      id,
      name: 'package-mcp',
      description: 'mcp revision 1',
      type: 'local',
      enabled: true,
      ownerUserId: OWNER,
      visibility: 'private',
    })
    expect(JSON.parse(row.config)).toEqual({
      command: ['/usr/bin/env', 'true'],
      timeoutMs: 1000,
    })
    expect(receipt.applied).toEqual([
      {
        opId: 'op-1',
        resourceType: 'mcp',
        resourceId: id,
        action: 'create',
        name: 'package-mcp',
      },
    ])
    expect(await applyWith(f.compose().catalog, f, bytes, prepared.previewToken, decision)).toEqual(
      receipt,
    )
    expect(await first(harness.db.select().from(mcps).where(eq(mcps.id, id)))).toEqual(row)
  })
})
