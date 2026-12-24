// RFC-370 H6: await storage effects before publishing boot availability. Real
// provider state remains owned by the existing AW workflow.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  SkillLifecycleContentStore,
  SkillSnapshotInspector,
} from '@/modules/resource-catalog/application/skills/lifecycleContentStore'
import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { createManagedSkill, skillContentOf } from './helpers/skillUseCases'
import { reconcileSkillLiveFiles } from '@/modules/resource-catalog/infrastructure/skills/skillLiveReconciliation'
import { runBootSnapshotReverify } from '@/modules/resource-catalog/infrastructure/skills/skillBootReverify'
import { attachSkillBootAvailability } from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import {
  createSkillBootAvailability,
  type SkillBootAvailability,
} from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { createFileSkillLifecycleContentStore } from '@/modules/resource-catalog/infrastructure/local/fileSkillLifecycleContentStore'
import { describeEachProvider } from './helpers/eachProvider'
import { isVerified } from './helpers/skillBootAvailability'

function barrier() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}
async function reached(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([
    gate.pending,
    pending.then(() => {
      throw new Error('effect completed before storage step')
    }),
  ])
}
describeEachProvider('RFC-370 skill lifecycle content', (harness) => {
  let directory: string
  let appHome: string
  let availability: SkillBootAvailability
  let detach: () => void
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'aw-skill-lifecycle-'))
    appHome = join(directory, 'absent-home')
    availability = createSkillBootAvailability()
    detach = attachSkillBootAvailability(harness.db, availability)
  })
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
    detach()
  })
  // Frozen capture/adoption failures and empty-husk disposition are converter cases in rfc370-skill-identity-content.test.ts.

  test('boot composition awaits missing-live restoration and snapshot inspection before availability', async () => {
    const created = await createManagedSkill(
      harness.db,
      { appHome: directory },
      {
        name: 'boot-selected',
        description: '',
        bodyMd: 'local body',
        frontmatterExtra: {},
      },
    )
    const restoreEntered = barrier(),
      restoreReady = barrier(),
      inspectEntered = barrier(),
      inspectReady = barrier()
    const calls: unknown[] = []
    const lifecycle: SkillLifecycleContentStore = {
      async restoreLiveIfMissing(id, version) {
        calls.push({ id, version })
        restoreEntered.release()
        await restoreReady.pending
      },
    }
    const inspector: SkillSnapshotInspector = {
      async inspect(input) {
        calls.push(input)
        inspectEntered.release()
        await inspectReady.pending
        return { ok: true }
      },
    }
    const boot = composeSkillCatalogBoot({
      db: harness.db,
      appHome,
      content: skillContentOf(harness.db, {
        appHome,
        lifecycleContent: lifecycle,
        snapshotInspector: inspector,
      }),
    })
    boot.activateAvailabilityGate()
    const pending = boot.reconcileLiveFiles()
    try {
      await reached(restoreEntered, pending)
      expect(isVerified(availability, created.id)).toBe(false)
    } finally {
      restoreReady.release()
    }
    await pending
    const verifying = boot.reverifySnapshots()
    try {
      await reached(inspectEntered, verifying)
      expect(isVerified(availability, created.id)).toBe(false)
    } finally {
      inspectReady.release()
    }
    expect(await verifying).toEqual({ verified: 1, quarantined: 0 })
    expect(isVerified(availability, created.id)).toBe(true)
    expect(calls[0]).toEqual({ id: created.id, version: 1 })
    expect(calls[1]).toMatchObject({
      skillId: created.id,
      currentVersion: 1,
      versions: [
        {
          version: 1,
          reference: `skills/${created.id}/versions/v1/files`,
          contentHash: expect.any(String),
        },
      ],
    })
    expect(existsSync(appHome)).toBe(false)
  })

  test('boot decisions retain full-history validation, storage failures and restored-content recovery', async () => {
    const created = await createManagedSkill(
      harness.db,
      { appHome: directory },
      {
        name: 'inspect-selected',
        description: '',
        bodyMd: 'body',
        frontmatterExtra: {},
      },
    )
    availability.activate()
    const fail: SkillSnapshotInspector = {
      async inspect() {
        throw new Error('snapshot unavailable')
      },
    }
    expect(await runBootSnapshotReverify(harness.db, { snapshotInspector: fail })).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(isVerified(availability, created.id)).toBe(false)
    const ok: SkillSnapshotInspector = {
      async inspect() {
        return { ok: true }
      },
    }
    expect(await runBootSnapshotReverify(harness.db, { snapshotInspector: ok })).toEqual({
      verified: 1,
      quarantined: 0,
    })
    const { skills } = tablesOf(harness.db)
    await harness.db.update(skills).set({ contentVersion: 2 }).where(eq(skills.id, created.id))
    let inspected = false
    const counted: SkillSnapshotInspector = {
      inspect() {
        inspected = true
        return { ok: true }
      },
    }
    expect(await runBootSnapshotReverify(harness.db, { snapshotInspector: counted })).toEqual({
      verified: 0,
      quarantined: 1,
    })
    expect(inspected).toBe(false)
  })

  test('file lifecycle keeps original snapshot bytes and existing-live edits', async () => {
    const home = join(directory, 'real-home')
    const created = await createManagedSkill(
      harness.db,
      { appHome: home },
      {
        name: 'local-maintenance',
        description: '',
        bodyMd: 'original',
        frontmatterExtra: {},
      },
    )
    const id = created.id,
      live = join(home, 'skills', id, 'files')
    const original = readFileSync(join(live, 'SKILL.md'), 'utf8')
    const content = createFileSkillLifecycleContentStore(home, harness.db)
    const snapshot = join(home, 'skills', id, 'versions', 'v1', 'files', 'SKILL.md')
    expect(readFileSync(snapshot, 'utf8')).toBe(original)
    writeFileSync(join(live, 'SKILL.md'), 'manual edit')
    await reconcileSkillLiveFiles(harness.db, { lifecycleContent: content })
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toBe('manual edit')
    rmSync(live, { recursive: true })
    await reconcileSkillLiveFiles(harness.db, { lifecycleContent: content })
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toBe(original)
  })

  test('live restoration takes each skill as it is when its turn comes, and one failure does not stop the others', async () => {
    const ids: string[] = []
    for (const name of ['one', 'two', 'three'])
      ids.push(
        (
          await createManagedSkill(
            harness.db,
            { appHome: directory },
            { name, description: '', bodyMd: name, frontmatterExtra: {} },
          )
        ).id,
      )
    const { skills } = tablesOf(harness.db)
    const calls: { id: string; version: number }[] = []
    let moved: string | undefined
    await reconcileSkillLiveFiles(harness.db, {
      lifecycleContent: {
        async restoreLiveIfMissing(id, version) {
          calls.push({ id, version })
          if (moved !== undefined) return
          // While the first is looked at, another moves on to its second version and the third is deleted.
          const [other, gone] = ids.filter((candidate) => candidate !== id)
          moved = other!
          await harness.db.update(skills).set({ contentVersion: 2 }).where(eq(skills.id, moved))
          await harness.db.delete(skills).where(eq(skills.id, gone!))
          throw new Error('storage unavailable')
        },
      },
    })
    expect(calls).toEqual([
      { id: expect.any(String), version: 1 },
      { id: moved!, version: 2 },
    ])
  })
})
