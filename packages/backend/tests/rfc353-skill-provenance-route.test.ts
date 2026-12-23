// RFC-353 T9 / T10 — `GET /api/skills/:id/provenance`, asked through the composed application.
//
// Why it exists: the route was declared, bound and listed in the contract registry on 2026-09-04 (7fdada126), and never
// mounted. The skill page asked for it whenever a version was unfolded and got 404 `route-not-found`, for almost four
// months: the projection had its own cases (`rfc353-skill-provenance.test.ts`), the page was tested against a stub, and no
// test sent the request. The general form of that gap, a contract without a mounted route, is closed in
// `architecture/rfc317-route-contract-oracle.test.ts`.
import { beforeEach, expect, test } from 'bun:test'
import { SkillProvenanceSchema } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createSession } from './helpers/auth/sessionStore'
import { agentFixture } from './helpers/model'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const FUSED_AT = 1_700_000_000_000

describeEachProviderHttpApplication(
  'RFC-353 T9 — where each version of a skill came from',
  {
    token: 'a'.repeat(64),
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-skill-provenance-',
  },
  (scope) => {
    let db: PersistenceDb
    let owner: { id: string; token: string }
    let reader: { id: string; token: string }

    async function user(username: string) {
      const created = await createUser(db, {
        username,
        displayName: username,
        role: 'user',
        password: 'longEnoughPassword',
      })
      return { id: created.id, token: (await createSession({ db, userId: created.id })).token }
    }

    const files = (path: string) =>
      contentRowColumns(legacyContentRef('skill-path', 'local-file', path))

    /** A skill of `owner` in three versions: created, fused, edited. */
    async function skill(visibility: 'public' | 'private') {
      const id = ulid()
      const { skills, skillVersions } = tablesOf(db)
      await insertOne(db, skills, {
        id,
        name: `lint-${visibility}`,
        ownerUserId: owner.id,
        visibility,
        contentVersion: 3,
        ...files(`skills/${id}/files/`),
      })
      const versions = [
        { versionIndex: 1, source: 'initial', fusionId: null },
        { versionIndex: 2, source: 'fusion', fusionId: 'fus_1' },
        { versionIndex: 3, source: 'editor', fusionId: null },
      ] as const
      for (const version of versions)
        await insertOne(db, skillVersions, {
          id: ulid(),
          skillId: id,
          ...version,
          ...files(`skills/${id}/versions/v${version.versionIndex}/files/`),
          contentHash: `hash-${version.versionIndex}`,
          authorUserId: owner.id,
          createdAt: FUSED_AT + version.versionIndex,
        })
      return id
    }

    async function memory(row: {
      readonly id: string
      readonly skillId: string
      readonly agentId?: string
    }) {
      const { memories } = tablesOf(db)
      await insertOne(db, memories, {
        id: row.id,
        scopeType: row.agentId === undefined ? 'global' : 'agent',
        scopeId: row.agentId ?? null,
        title: `title of ${row.id}`,
        bodyMd: 'body',
        tags: '[]',
        status: 'fused',
        sourceKind: 'manual',
        fusedIntoSkill: 'lint',
        fusedIntoSkillId: row.skillId,
        fusedIntoSkillVersion: 2,
        fusedFusionId: 'fus_1',
        fusedByUserId: owner.id,
        fusedAt: FUSED_AT,
        createdAt: FUSED_AT,
        version: 1,
      })
    }

    const get = async (as: { token: string }, id: string) =>
      (await scope.open()).app.request(`/api/skills/${id}/provenance`, {
        headers: { Authorization: `Bearer ${as.token}` },
      })

    beforeEach(async () => {
      db = scope.harness.db
      owner = await user('owner')
      reader = await user('reader')
    })

    test('the versions, newest first, each with the memories fused into it', async () => {
      const id = await skill('private')
      await memory({ id: 'm2', skillId: id })
      await memory({ id: 'm1', skillId: id })

      const response = await get(owner, id)
      expect(response.status).toBe(200)
      const fused = (memoryId: string) => ({
        id: memoryId,
        title: `title of ${memoryId}`,
        scopeType: 'global' as const,
        scopeId: null,
      })
      const plain = { fusionId: null, restoredFromVersion: null, memories: [] }
      expect(SkillProvenanceSchema.parse(await response.json())).toEqual({
        skillId: id,
        versions: [
          { versionIndex: 3, source: 'editor', createdAt: FUSED_AT + 3, ...plain },
          {
            versionIndex: 2,
            source: 'fusion',
            fusionId: 'fus_1',
            restoredFromVersion: null,
            createdAt: FUSED_AT + 2,
            memories: [fused('m1'), fused('m2')],
          },
          { versionIndex: 1, source: 'initial', createdAt: FUSED_AT + 1, ...plain },
        ],
      })
    })

    test('a reader gets the memories of scopes open to them; the others leave no trace', async () => {
      const id = await skill('public')
      const agentId = ulid()
      await agentFixture(db, {
        id: agentId,
        name: 'private-agent',
        ownerUserId: owner.id,
        visibility: 'private',
      })
      await memory({ id: 'open', skillId: id })
      await memory({ id: 'of-a-private-agent', skillId: id, agentId })

      const idsFor = async (as: { token: string }) =>
        SkillProvenanceSchema.parse(await (await get(as, id)).json())
          .versions.find((version) => version.versionIndex === 2)
          ?.memories.map((row) => row.id)
      expect(await idsFor(owner)).toEqual(['of-a-private-agent', 'open'])
      expect(await idsFor(reader)).toEqual(['open'])
    })

    test('a skill the reader cannot open answers like one that does not exist', async () => {
      const id = await skill('private')
      for (const asked of [id, ulid()]) {
        const response = await get(reader, asked)
        expect(response.status).toBe(404)
        expect(await response.json()).toMatchObject({ ok: false, code: 'skill-not-found' })
      }
    })
  },
)
