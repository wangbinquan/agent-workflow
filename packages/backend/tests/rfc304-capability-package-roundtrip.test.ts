// RFC-304 T17a — a capability template travels between groups as a zip.
//
// The design's promise is that the department's script framework and the
// group's binding move between instances as an RFC-271 config package. Every
// piece of that shipped except one: the two types are in
// `BUNDLE_RESOURCE_TYPES`, the wire has all four ops with payload schemas, the
// closure walks binding→framework, the import applier writes both rows, and the
// import permission map demands `scripts:author` on top of create for a
// framework (importing one is host code execution on the destination).
//
// The serializer had no case for either type. So a package whose root was a
// capability template produced no create op at all, and the exporter rejected
// its own output — `bundle-dangling-root: rootRef points at
// local:capability_framework-…, which no create op declares`. There was also no
// export route, which is why nobody had ever seen that error: the feature was
// complete in both directions except for the step that puts the rows on the
// wire, and unreachable besides.
//
// This drives the whole trip: export from one database, import into another,
// and check the far end can actually use what arrived.

import { agentFixture, type AgentFixtureSpec } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import { opSlug, resourceTypeOfOp } from '../src/modules/resource-catalog/domain/bundlePlan'
import { translateDecisions } from '../src/modules/resource-catalog/application/package/commit'
import { parseResourcePackage } from '../src/modules/resource-catalog/application/package/parse'
import { randomBytes } from 'node:crypto'
import { buildActor } from './helpers/auth/actor'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { removeTempDirSync } from './fixtures/tempDir'
import { commitResourcePackageForTest } from './helpers/resourcePackageApply'
import { buildPackagePreview } from './helpers/resourcePackageProvider'
import { exportResourcePackage } from './helpers/resourcePackageProvider'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'

const tempDirs: string[] = []

function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rfc304-pkg-'))
  tempDirs.push(dir)
  return dir
}

const ACTOR = {
  user: { id: 'u1', username: 'u1', displayName: 'U1', role: 'admin', status: 'active' },
  source: 'daemon',
  permissions: new Set<string>([
    'capability-templates:read',
    'capability-templates:read',
    'agents:read',
    'resource-acl:private',
  ]),
} as never

async function seedSource(db: PersistenceDb): Promise<{ templateId: string }> {
  const { users, capabilityTemplates } = tablesOf(db)
  await insertOne(db, users, {
    id: 'u1',
    username: 'u1',
    displayName: 'U1',
    role: 'admin',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  } as PersistenceTables['users']['$inferInsert'])

  const agentId = ulid()
  await agentFixture(db, {
    id: agentId,
    name: 'department-reviewer',
    description: 'reviews',
    bodyMd: 'Review it.',
    outputs: '["findings"]',
    ownerUserId: 'u1',
    visibility: 'private',
    createdAt: 1,
    updatedAt: 1,
  } as AgentFixtureSpec)

  // RFC-309 — one template carries both halves. The pair this replaced existed
  // so a package had to pull the framework along with the binding; there is
  // nothing left to dangle.
  const templateId = ulid()
  await insertOne(db, capabilityTemplates, {
    id: templateId,
    name: 'team ci-fix',
    description: 'scripts and slots in one row',
    capability: 'ci-fix',
    scriptsJson: JSON.stringify({ collect: { language: 'node', script: 'console.log(1)' } }),
    hooksJson: '[]',
    paramSchemaJson: '[]',
    paramDefaultsJson: JSON.stringify({ maxAttempts: 3 }),
    agentBySlotJson: JSON.stringify({ reviewer: agentId }),
    promptBySlotJson: JSON.stringify({ reviewer: 'be strict' }),
    paramsJson: JSON.stringify({ maxAttempts: 2 }),
    ownerUserId: 'u1',
    visibility: 'private',
    createdAt: 1,
    updatedAt: 1,
  } as PersistenceTables['capabilityTemplates']['$inferInsert'])

  return { templateId }
}

const exportOf = async (db: PersistenceDb, type: string, id: string) =>
  await exportResourcePackage(db, ACTOR, { type, id } as never, {
    appHome: freshHome(),
    exportedAt: 1,
  })

function registerProviderInstanceCase(
  name: string,
  databaseCount: number,
  register: (freshDb: () => PersistenceDb) => void,
): void {
  describeEachProvider(
    name,
    (harness) => {
      describe('instance lifetime', () => {
        let nextDatabase = 0
        beforeEach(() => {
          nextDatabase = 0
        })
        afterEach(() => {
          for (const dir of tempDirs.splice(0)) removeTempDirSync(dir)
        })
        register(() => harness.database(nextDatabase++).db)
      })
    },
    { databaseCount },
  )
}

describe('RFC-304 T17a → RFC-309 — exporting a capability template', () => {
  registerProviderInstanceCase(
    'a template becomes a package with ONE create op for itself',
    1,
    (freshDb) => {
      test('a template becomes a package with ONE create op for itself', async () => {
        // Before the serializer knew this type, the export failed on its own output
        // check: a root with no create op is a dangling root. RFC-309 makes it one
        // op instead of two, because a template is one row.
        const db = freshDb()
        const { templateId } = await seedSource(db)

        const parsed = await parseResourcePackage(
          (await exportOf(db, 'capability_template', templateId)).zip,
        )
        const kinds = parsed.bundle.ops.map((op) => op.kind)
        expect(kinds).toContain('capability-template-create')
        // And the pair it replaced is not produced any more: two ways to write the
        // same row is how the two drift.
        expect(kinds).not.toContain('capability-framework-create')
        expect(kinds).not.toContain('capability-binding-create')
      })
    },
  )

  registerProviderInstanceCase(
    'the script bodies travel — that is what the far end needs',
    1,
    (freshDb) => {
      test('the script bodies travel — that is what the far end needs', async () => {
        // A package that carried the name and dropped them would import a template
        // that resolves to nothing and fails at round time with "the template's
        // scripts could not be resolved".
        const db = freshDb()
        const { templateId } = await seedSource(db)

        const parsed = await parseResourcePackage(
          (await exportOf(db, 'capability_template', templateId)).zip,
        )
        const op = parsed.bundle.ops.find((o) => o.kind === 'capability-template-create')
        const payload = (op as { payload: Record<string, unknown> }).payload

        expect(payload.capability).toBe('ci-fix')
        expect(JSON.stringify(payload.scripts)).toContain('console.log(1)')
        expect(payload.paramDefaults).toEqual({ maxAttempts: 3 })
      })
    },
  )

  registerProviderInstanceCase('the agents travel by REFERENCE, not by id', 1, (freshDb) => {
    test('the agents travel by REFERENCE, not by id', async () => {
      // A raw id would name a row that exists only on the source instance. The
      // `frameworkRef` this test used to also check is gone with the merge — the
      // scripts are in the same payload now, so there is no second row to point
      // at and no way for that pointer to dangle at the far end.
      const db = freshDb()
      const { templateId } = await seedSource(db)

      const parsed = await parseResourcePackage(
        (await exportOf(db, 'capability_template', templateId)).zip,
      )
      const op = parsed.bundle.ops.find((o) => o.kind === 'capability-template-create')
      const payload = (op as { payload: Record<string, unknown> }).payload

      expect(JSON.stringify(payload.agentBySlot)).toMatch(/local:|external:/)
      expect(JSON.stringify(payload.agentBySlot)).not.toContain('01')
      // No dangling pointer to another template: the closure has nothing left to
      // pull in but the agents.
      expect(payload.frameworkRef).toBeUndefined()
    })
  })

  registerProviderInstanceCase('the whole configuration travels in one payload', 1, (freshDb) => {
    test('the whole configuration travels in one payload', async () => {
      // The half that used to be the binding's — the boundary is not in the
      // payload any more, it is the `scripts:author` check the import path runs
      // when the payload actually carries script bodies.
      const db = freshDb()
      const { templateId } = await seedSource(db)

      const parsed = await parseResourcePackage(
        (await exportOf(db, 'capability_template', templateId)).zip,
      )
      const op = parsed.bundle.ops.find((o) => o.kind === 'capability-template-create')
      const payload = (op as { payload: Record<string, unknown> }).payload

      expect(payload.promptBySlot).toEqual({ reviewer: 'be strict' })
      expect(payload.params).toEqual({ maxAttempts: 2 })
    })
  })

  registerProviderInstanceCase(
    'a reused destination agent is rewritten and lowered into the imported template',
    2,
    (freshDb) => {
      test('a reused destination agent is rewritten and lowered into the imported template', async () => {
        const source = freshDb()
        const { templateId } = await seedSource(source)
        const parsed = await parseResourcePackage(
          (await exportOf(source, 'capability_template', templateId)).zip,
        )
        const templateOp = parsed.bundle.ops.find(
          (op) => resourceTypeOfOp(op) === 'capability_template',
        )
        const agentOp = parsed.bundle.ops.find((op) => resourceTypeOfOp(op) === 'agent')
        const templateSlug = templateOp === undefined ? null : opSlug(templateOp)
        const agentSlug = agentOp === undefined ? null : opSlug(agentOp)
        expect(templateSlug).not.toBeNull()
        expect(agentSlug).not.toBeNull()

        const destinationAgentId = ulid()
        const translated = translateDecisions(
          parsed,
          [
            { localSlug: templateSlug!, action: 'new', finalName: 'imported ci-fix' },
            { localSlug: agentSlug!, action: 'reuse', targetId: destinationAgentId },
          ],
          new Map(),
        )
        const translatedTemplate = translated.ops.find(
          (op) => resourceTypeOfOp(op) === 'capability_template',
        )
        expect((translatedTemplate?.payload as { agentBySlot?: unknown }).agentBySlot).toEqual({
          reviewer: `external:${destinationAgentId}`,
        })

        // ② 落地：真的把包导进去。RFC-359（plan §5dy）——通用 bundle 引擎那一层
        //    `lowerBundlePayloads` 随合一退役，`external:<id>` → 原始 id 的解析现在由统一
        //    apply 引擎的 capability-template 臂自己做。判据因此从「lower 出来的 payload」
        //    改成**落库那一行**：更强，而且走的是用户真会走的那条路。
        const destination = freshDb()
        const { users, capabilityTemplates } = tablesOf(destination)
        await insertOne(destination, users, {
          id: 'u1',
          username: 'u1',
          displayName: 'U1',
          role: 'admin',
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
        } as PersistenceTables['users']['$inferInsert'])
        await agentFixture(destination, {
          id: destinationAgentId,
          name: 'department-reviewer',
          description: 'destination agent',
          bodyMd: 'Review it.',
          outputs: '["findings"]',
          ownerUserId: null,
          visibility: 'public',
          createdAt: 1,
          updatedAt: 1,
        } as AgentFixtureSpec)

        const appHome = freshHome()
        const box = createSecretBoxFromKey(randomBytes(32))
        const importActor = buildActor({
          user: { id: 'u1', username: 'u1', displayName: 'U1', role: 'admin', status: 'active' },
          source: 'daemon',
        })
        const preview = await buildPackagePreview(destination, importActor, parsed, {
          box,
          importId: ulid(),
        })
        await commitResourcePackageForTest({ db: destination, appHome, box }, importActor, {
          pkg: parsed,
          previewToken: preview.previewToken,
          decisions: [
            { localSlug: templateSlug!, action: 'new', finalName: 'imported ci-fix' },
            { localSlug: agentSlug!, action: 'reuse', targetId: destinationAgentId },
          ],
        })

        const landed = await destination
          .select()
          .from(capabilityTemplates)
          .where(eq(capabilityTemplates.name, 'imported ci-fix'))
        expect(landed).toHaveLength(1)
        expect(JSON.parse(landed[0]?.agentBySlotJson ?? '{}')).toEqual({
          reviewer: destinationAgentId,
        })
      })
    },
  )
})

describe('RFC-304 T17a — the far end', () => {
  registerProviderInstanceCase(
    'the package parses on a machine that has never seen the source',
    1,
    (freshDb) => {
      test('the package parses on a machine that has never seen the source', async () => {
        // The destination's parser is the same code as the exporter's own final
        // check, so this is the honest version of "it will import": a package that
        // parses clean here is one the import path will accept.
        const source = freshDb()
        const { templateId } = await seedSource(source)
        const pkg = await exportOf(source, 'capability_template', templateId)

        const parsed = await parseResourcePackage(pkg.zip)
        expect(parsed.bundle.rootRef).toMatch(/^local:/)
        // One template resource plus the agent it uses — which is what the import
        // preview lists for the operator before anything is written. RFC-309: this
        // used to be two template resources, and the pair could arrive incomplete.
        const types = parsed.manifest.resources.map((r) => r.type).sort()
        expect(types).toContain('capability_template')
        expect(types.filter((t) => t === 'capability_template')).toHaveLength(1)

        const { capabilityTemplates } = tablesOf(source)
        // And the source row is untouched by having been exported.
        const [stillThere] = await source
          .select()
          .from(capabilityTemplates)
          .where(eq(capabilityTemplates.id, templateId))
        expect(stillThere?.name).toBe('team ci-fix')
      })
    },
  )
})
