// RFC-395 II-a A4: both skill adapters carry exact bytes; their historical BOM text views intentionally differ.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { createDatabaseSkillContent } from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'
import { createSkillMutationParticipant } from '@/modules/resource-catalog/infrastructure/skills/skillMutationParticipant'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'
import { skillTextView } from '@/modules/resource-catalog/application/skills/textView'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type { SkillVersionPublication } from '@/modules/resource-catalog/application/skills/versionContentStore'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { describeEachProvider } from './helpers/eachProvider'

const cases = [
  ['bom', Buffer.from([0xef, 0xbb, 0xbf, 0x61])],
  ['nul', Buffer.from([97, 0, 98])],
  ['invalid-utf8', Buffer.from([0xff, 0xc0, 0xaf])],
  ['empty', Buffer.alloc(0)],
] as const

describeEachProvider('A4 skill bytes', (harness) => {
  /** The commit between a version's files and their publication: the rows that say where the store keeps them. */
  const commit = (
    store: SkillContentBinding,
    publication: SkillVersionPublication,
    contentHash: string,
  ) =>
    databaseSessionFor(harness.db).transaction(async (tx) => {
      const participant = createSkillMutationParticipant(tx)
      const { skillId, version } = publication
      const written = {
        contentKind: store.contentKind,
        contentHash,
        authorUserId: null,
        now: version,
      }
      if (version === 1)
        await participant.create({
          ...written,
          id: skillId,
          name: `bytes-${store.contentKind}`,
          description: '',
          ownerUserId: null,
        })
      else
        await participant.version({
          ...written,
          skillId,
          versionIndex: version,
          fence: {},
          source: 'editor',
          summary: null,
          fusionId: null,
          restoredFromVersion: null,
          advance: 'always',
        })
    })

  for (const [name, bytes] of cases)
    test(`${name}: creation, reads, version writes and snapshots retain bytes in both adapters`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'rfc395-a4-skills-'))
      try {
        const database = createDatabaseSkillContent({ db: harness.db })
        const file = createFileSkillContentBinding(harness.db, home)
        for (const store of [database, file]) {
          const skillId = ulid()
          const created = store.versionContent.plan({ skillId, version: 1, publicationId: ulid() })
          const first = await store.versionContent.stage(
            created,
            {
              kind: 'replace-files',
              mainContent: bytes,
              files: [{ path: 'data', content: bytes }],
            },
            false,
          )
          await store.versionContent.captureVersion(created)
          await commit(store, created, first.contentHash)
          await store.versionContent.publish(created, first.contentHash)
          const ref = { id: skillId, name, contentVersion: 1 }
          expect(Buffer.from(await store.content.readMain(ref))).toEqual(bytes)
          expect(Buffer.from(await store.content.readFile(ref, 'data'))).toEqual(bytes)
          expect(
            Buffer.from((await store.versionReader.readSnapshot({ skillId, version: 1 })).main!),
          ).toEqual(bytes)
          expect(
            Buffer.from((await store.versionReader.readTree({ skillId, version: 1 })).get('data')!),
          ).toEqual(bytes)
          const plan = store.versionContent.plan({ skillId, version: 2, publicationId: ulid() })
          const staged = await store.versionContent.stage(
            plan,
            { kind: 'write-file', path: 'written', content: bytes },
            false,
          )
          await store.versionContent.captureVersion(plan)
          await commit(store, plan, staged.contentHash)
          await store.versionContent.publish(plan, staged.contentHash)
          expect(
            Buffer.from(await store.content.readFile({ ...ref, contentVersion: 2 }, 'written')),
          ).toEqual(bytes)
          const mainPlan = store.versionContent.plan({ skillId, version: 3, publicationId: ulid() })
          const mainStage = await store.versionContent.stage(
            mainPlan,
            { kind: 'write-main', content: bytes },
            false,
          )
          await store.versionContent.captureVersion(mainPlan)
          await commit(store, mainPlan, mainStage.contentHash)
          await store.versionContent.publish(mainPlan, mainStage.contentHash)
          const actual = await store.content.readMain({ ...ref, contentVersion: 3 })
          expect(Buffer.from(actual)).toEqual(bytes)
          expect(skillTextView(actual, store.content)).toBe(
            store === database ? new TextDecoder().decode(bytes) : bytes.toString('utf8'),
          )
        }
        expect(skillTextView(cases[0][1], database.content)).toBe('a')
        expect(skillTextView(cases[0][1], file.content)).toBe('\ufeffa')
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
})
