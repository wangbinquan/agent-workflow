import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { bootDeclaration } from './helpers/daemonProgramSource'
// RFC-170 §invariant④ / §10 (T-BOOT) — managed snapshot integrity reverify +
// the boot availability gate (RFC-652: the session instance's `isAvailable`). A durable 'snapshot-authoritative' flag is
// NOT enough (G6-4): a snapshot corrupted offline must be caught THIS boot and
// quarantined, never signed/injected.

import { describeEachProvider } from './helpers/eachProvider'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  afterStep,
  commitSkillVersion,
  createManagedSkill,
  listSkills,
  skillContentOf,
} from './helpers/skillUseCases'
import { getSkill } from './helpers/resourceLookup'
import {
  runBootSnapshotReverify,
  verifyManagedSnapshot,
} from '../src/modules/resource-catalog/infrastructure/skills/skillBootReverify'
import { attachSkillBootAvailability } from '../src/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import {
  createSkillBootAvailability,
  type SkillBootAvailability,
} from '../src/modules/resource-catalog/domain/skills/skillBootAvailability'

import { hashDir } from '../src/modules/resource-catalog/infrastructure/local/skillTreeHash'
import { skillVersionRelPath } from '../src/platform/content/locations/skill'
import {
  skillFilesAbs,
  skillVersionAbs,
} from '../src/modules/resource-catalog/infrastructure/local/skillPaths'
import { isVerified } from './helpers/skillBootAvailability'

async function versionStateOf(db: PersistenceDb, id: string): Promise<string> {
  const { skills } = tablesOf(db)
  return (await db.select({ v: skills.versionState }).from(skills).where(eq(skills.id, id)))[0]!.v
}

function snapshotSkillMd(appHome: string, skillId: string, v: number): string {
  return join(appHome, 'skills', skillId, 'versions', `v${v}`, 'files', 'SKILL.md')
}

describeEachProvider('RFC-170 T-BOOT — the boot re-hash of skill snapshots', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let fsOpts: { readonly appHome: string }
  let availability: SkillBootAvailability
  let detach: (() => void) | undefined
  /** RFC-652: a new boot is a new instance attached to the database (the old reset cleared the set + deactivated). */
  const boot = () => {
    detach?.()
    availability = createSkillBootAvailability()
    detach = attachSkillBootAvailability(db, availability)
  }

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-boot-verify-'))
    fsOpts = { appHome }
    db = harness.db
    boot()
    availability.activate()
    await createManagedSkill(db, fsOpts, {
      name: 'foo',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
  })
  afterEach(() => {
    rmSync(appHome, { recursive: true, force: true })
    detach?.()
    detach = undefined
  })

  test('a freshly-created managed skill is snapshot-authoritative + boot-verified', async () => {
    const skill = await getSkill(db, 'foo')
    expect(await versionStateOf(db, skill!.id)).toBe('snapshot-authoritative') // set by commitSkillVersion
    expect(isVerified(availability, skill!.id)).toBe(true) // marked after publish
  })

  test('the gate is INACTIVE by default (returns available, no test breakage)', async () => {
    const skill = await getSkill(db, 'foo')
    boot() // clear the set + deactivate
    // Even with an empty set, an inactive gate does not restrict.
    expect(availability.isAvailable({ id: skill!.id })).toBe(true)
  })

  test('once ACTIVE, a managed skill needs authoritative + boot-verified', async () => {
    const skill = await getSkill(db, 'foo')
    boot()
    availability.activate() // gate ON, set empty
    const row = {
      id: skill!.id,
      versionState: 'snapshot-authoritative',
    }
    expect(availability.isAvailable(row)).toBe(false) // authoritative but NOT in set
    expect(
      await verifyManagedSnapshot(db, skillContentOf(db, fsOpts), {
        id: skill!.id,
        name: 'foo',
        contentVersion: 1,
      }),
    ).toBe('verified')
    expect(availability.isAvailable(row)).toBe(true) // now verified → available
  })

  test('verifyManagedSnapshot QUARANTINES a tampered snapshot (hash mismatch)', async () => {
    const skill = await getSkill(db, 'foo')
    // Tamper the snapshot SKILL.md → hash no longer matches content_hash.
    writeFileSync(snapshotSkillMd(appHome, skill!.id, 1), '---\nname: foo\n---\nTAMPERED', 'utf-8')
    expect(
      await verifyManagedSnapshot(db, skillContentOf(db, fsOpts), {
        id: skill!.id,
        name: 'foo',
        contentVersion: 1,
      }),
    ).toBe('quarantined')
    expect(await versionStateOf(db, skill!.id)).toBe('quarantined')
    expect(isVerified(availability, skill!.id)).toBe(false)
  })

  test('runBootSnapshotReverify verifies the good + quarantines the tampered', async () => {
    await createManagedSkill(db, fsOpts, {
      name: 'bar',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
    const bar = await getSkill(db, 'bar')
    boot()
    // Corrupt bar's snapshot; foo stays intact.
    writeFileSync(snapshotSkillMd(appHome, bar!.id, 1), '---\nname: bar\n---\nCORRUPT', 'utf-8')
    const r = await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))
    expect(r.verified).toBe(1)
    expect(r.quarantined).toBe(1)
    const foo = await getSkill(db, 'foo')
    expect(isVerified(availability, foo!.id)).toBe(true)
    // bar's row is quarantined (getSkill still returns it — it filters reservation,
    // not version_state; the gate is what hides it).
    expect(
      availability.isAvailable({
        id: foo!.id,
        versionState: 'snapshot-authoritative',
      }),
    ).toBe(true)
  })

  test('a quarantined skill that was never published stays set aside, whatever its snapshot says', async () => {
    const foo = (await getSkill(db, 'foo'))!
    const { skills } = tablesOf(db)
    const row = () => db.select().from(skills).where(eq(skills.id, foo.id))
    await db
      .update(skills)
      .set({ reservationState: 'reserving', versionState: 'quarantined' })
      .where(eq(skills.id, foo.id))
    boot()
    let inspected = 0
    const inspector = {
      inspect: () => {
        inspected += 1
        return { ok: true as const }
      },
    }
    expect(await runBootSnapshotReverify(db, { snapshotInspector: inspector })).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(inspected).toBe(0)
    expect((await row())[0]).toMatchObject({
      reservationState: 'reserving',
      versionState: 'quarantined',
    })
    expect(isVerified(availability, foo.id)).toBe(false)
  })

  test('when ACTIVE, getSkill + listSkills hide a quarantined managed skill', async () => {
    await createManagedSkill(db, fsOpts, {
      name: 'bar',
      description: 'd',
      bodyMd: 'b',
      frontmatterExtra: {},
    })
    const bar = await getSkill(db, 'bar')
    boot()
    writeFileSync(snapshotSkillMd(appHome, bar!.id, 1), '---\nname: bar\n---\nCORRUPT', 'utf-8')
    await runBootSnapshotReverify(db, skillContentOf(db, fsOpts)) // foo → verified, bar → quarantined, gate ON
    // foo (verified) is visible; bar (quarantined) is hidden by the gate.
    expect(await getSkill(db, 'foo')).not.toBeNull()
    expect(await getSkill(db, 'bar')).toBeNull()
    const names = (await listSkills(db)).map((s) => s.name)
    expect(names).toContain('foo')
    expect(names).not.toContain('bar')
  })

  test('production activation hides persisted skills until their per-skill verification', async () => {
    const skill = await getSkill(db, 'foo')
    availability.activate()
    expect(await getSkill(db, 'foo')).toBeNull()
    expect(isVerified(availability, skill!.id)).toBe(false)

    expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
      verified: 1,
      quarantined: 0,
    })
    expect(await getSkill(db, 'foo')).not.toBeNull()
  })

  test('every historical version is verified, not only current', async () => {
    const skill = await getSkill(db, 'foo')
    await commitSkillVersion(
      db,
      fsOpts,
      skill!.id,
      (staging) => writeFileSync(join(staging, 'SKILL.md'), 'v2'),
      { source: 'editor', authorUserId: '__system__' },
    )
    writeFileSync(snapshotSkillMd(appHome, skill!.id, 1), 'corrupt-old-v1')
    availability.activate()

    expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(await versionStateOf(db, skill!.id)).toBe('quarantined')
  })

  test('live files must match the current committed snapshot', async () => {
    const skill = await getSkill(db, 'foo')
    writeFileSync(join(skillFilesAbs(appHome, skill!.id), 'SKILL.md'), 'live-only-tamper')
    availability.activate()

    expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(isVerified(availability, skill!.id)).toBe(false)
  })

  test('an extra symlink is quarantined even though the historical hash is unchanged', async () => {
    const skill = await getSkill(db, 'foo')
    const snapshot = skillVersionAbs(appHome, skill!.id, 1)
    const before = hashDir(snapshot)
    const external = join(appHome, 'external-secret')
    writeFileSync(external, 'secret')
    symlinkSync(external, join(snapshot, 'extra-link'))
    expect(hashDir(snapshot)).toBe(before) // legacy hash deliberately skips it
    availability.activate()

    expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(await versionStateOf(db, skill!.id)).toBe('quarantined')
  })

  test('one skill I/O failure is quarantined without preventing later healthy rows', async () => {
    const bad = await getSkill(db, 'foo')
    const good = await createManagedSkill(db, fsOpts, {
      name: 'later-good',
      description: 'd',
      bodyMd: 'good',
      frontmatterExtra: {},
    })
    const external = join(appHome, 'external-versions')
    mkdirSync(external)
    rmSync(join(appHome, 'skills', bad!.id, 'versions'), { recursive: true, force: true })
    symlinkSync(external, join(appHome, 'skills', bad!.id, 'versions'), 'dir')
    availability.activate()

    expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
      verified: 1,
      quarantined: 1,
    })
    expect(isVerified(availability, bad!.id)).toBe(false)
    expect(isVerified(availability, good.id)).toBe(true)
  })

  test('verification retries a fresh generation instead of quarantining a concurrent commit', async () => {
    const skill = await getSkill(db, 'foo')
    availability.activate()
    let bumped = false
    expect(
      await verifyManagedSnapshot(
        db,
        afterStep(skillContentOf(db, fsOpts), 'snapshotInspector', 'inspect', async () => {
          if (bumped) return
          bumped = true
          await commitSkillVersion(
            db,
            fsOpts,
            skill!.id,
            (staging) => writeFileSync(join(staging, 'SKILL.md'), 'concurrent-v2'),
            { source: 'editor', authorUserId: '__system__' },
          )
        }),
        { id: skill!.id, name: skill!.name, contentVersion: 1 },
      ),
    ).toBe('verified')
    const { skills } = tablesOf(db)
    expect(
      await first(
        db.select({ version: skills.contentVersion }).from(skills).where(eq(skills.id, skill!.id)),
      ),
    ).toEqual({ version: 2 })
    expect(await versionStateOf(db, skill!.id)).toBe('snapshot-authoritative')
    expect(isVerified(availability, skill!.id)).toBe(true)
  })

  for (const anomaly of ['gap', 'future'] as const) {
    test(`version history ${anomaly} is quarantined before admission`, async () => {
      const skill = await getSkill(db, 'foo')
      if (anomaly === 'gap') {
        await commitSkillVersion(
          db,
          fsOpts,
          skill!.id,
          (staging) => writeFileSync(join(staging, 'SKILL.md'), 'v2'),
          { source: 'editor', authorUserId: '__system__' },
        )
        const { skillVersions } = tablesOf(db)
        await db.delete(skillVersions).where(
          eq(
            skillVersions.id,
            (
              await db
                .select({
                  id: skillVersions.id,
                  versionIndex: skillVersions.versionIndex,
                })
                .from(skillVersions)
                .where(eq(skillVersions.skillId, skill!.id))
            ).find((row) => row.versionIndex === 1)!.id,
          ),
        )
      } else {
        const v1 = skillVersionAbs(appHome, skill!.id, 1)
        const v2 = skillVersionAbs(appHome, skill!.id, 2)
        cpSync(v1, v2, { recursive: true })
        const { skillVersions } = tablesOf(db)
        await insertOne(db, skillVersions, {
          id: ulid(),
          skillId: skill!.id,
          versionIndex: 2,
          ...contentRowColumns(
            legacyContentRef('skill-path', 'local-file', skillVersionRelPath(skill!.id, 2)),
          ),
          source: 'editor',
          authorUserId: '__system__',
          contentHash: hashDir(v2),
        })
      }
      availability.activate()
      expect(await runBootSnapshotReverify(db, skillContentOf(db, fsOpts))).toEqual({
        verified: 0,
        quarantined: 1,
      })
    })
  }

  // RFC-170 T9 — the runtime injection predicate + resolver gate.
  test('isInjectable: managed needs verified when active; external/inactive pass', async () => {
    const skill = await getSkill(db, 'foo')
    // Inactive → always injectable.
    expect(availability.isInjectable({ id: skill!.id, sourceKind: 'managed' })).toBe(true)
    boot()
    availability.activate()
    expect(availability.isInjectable({ id: skill!.id, sourceKind: 'managed' })).toBe(false) // unverified
    availability.markVerified(skill!.id)
    expect(availability.isInjectable({ id: skill!.id, sourceKind: 'managed' })).toBe(true) // verified
    // Project (repo-local self-discovered) skills are not snapshot-gated here.
    expect(availability.isInjectable({ id: 'p', sourceKind: 'project' })).toBe(true)
  })

  // Initial-version adoption and post-conversion availability are exercised with
  // B's converter and the runtime reader in rfc395-skill-target-recovery.test.ts.
})

test('resolveInjection fails closed on a non-injectable managed skill (source lock)', async () => {
  // RFC-282 B2 — the resolver moved to services/execution/resolveInjection.ts
  // and the gate flipped from a THROW (task-level attribution via runScope)
  // to a typed failure (node-level, like every sibling fence) — registered
  // §7-7 change; behavior lock in rfc282-b2-resolve-injection.test.ts.
  // RFC-467: the resolver (the RFC-349 behaviour oracle) moved to the test helpers.
  const src = readFileSync(
    resolve(import.meta.dir, 'helpers', 'legacyTaskExecutionInjectionResolver.ts'),
    'utf8',
  )
  // The pre-spawn resolver still gates managed skills on the injection
  // predicate (fail-closed) …
  expect(src).toMatch(/isInjectable\(\{ id: row\.id, sourceKind: 'managed' \}\)/)
  // … and refuses with the quarantine code carrying the row's name.
  expect(src).toMatch(/kind: 'failed'/)
  expect(src).toMatch(/SkillQuarantinedError\(row\.name\)/)
})

test('post-ready boot reverify does not repeat the epoch-1 backfill', () => {
  expect(bootDeclaration('resource-reverify')).toMatchObject({
    phase: 'post-ready',
    failure: 'tracked-detached',
  })
  const src = readFileSync(
    resolve(import.meta.dir, '..', 'src', 'bootstrap', 'daemonApplication.ts'),
    'utf8',
  )
  expect(src).toContain('reverifySkillSnapshotsAtBoot(skillCatalogBoot, log)')
  // RFC-739: what the step does is in the catalog's file.
  const step = readFileSync(
    resolve(
      import.meta.dir,
      '../src/modules/resource-catalog/application/skills/skillCatalogBootParticipant.ts',
    ),
    'utf8',
  )
  for (const text of [src, step]) expect(text).not.toContain('backfillLegacyVersions')
})
