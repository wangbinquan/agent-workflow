import { registerContentObjectInTx } from '@/platform/content/infrastructure/contentStore'
// RFC-370 v3 V5 — hosted database backups and their catalog. Locks: a backup
// is one archive published through the neutral journal in the transaction that
// makes the catalog row ready; workspaces are refused (C10); prune and failure
// only release catalog references (maintenance unpins behind the horizon).
// RFC-718: the verify downloads and reads the archive back (it used to be a
// `stat`); the read-back, heartbeat and delete cases are in
// `rfc718-hosted-backup-alignment.test.ts`.
// RFC-747 (design §3.7): the catalog also says how often the scheduled backup has failed since the last one that was made; the
// daemon counts on from there when it starts. A backup that the end of its daemon cut short was interrupted and did not fail:
// a deployment that is updated every night would have been told of three failed backups after three nights (gate, P-6).
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { createHostedBackupCatalog } from '@/modules/system-operations/infrastructure/crewstation/databaseBackupCatalog'
import {
  HOSTED_BACKUP_OWNER,
  parseHostedBackupReference,
  type HostedBackupSidecar,
} from '@/modules/system-operations/infrastructure/crewstation/databaseBackupFormat'
import {
  createHostedDatabaseBackups,
  HOSTED_BACKUP_HISTORY_MS,
  HostedBackupWorktreesUnsupportedError,
} from '@/modules/system-operations/infrastructure/crewstation/databaseBackups'
import {
  createHostedObjectPublications,
  hostedPublicationId,
} from '@/platform/content/infrastructure/hostedObjectPublications'
import type { PostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { describeEachProvider } from './helpers/eachProvider'
import { rejectionOf } from './helpers/rejectionOf'
import { objectFixture } from './helpers/rfc370Objects'
import { writeHostedBackupArchive } from './helpers/hostedBackupArchive'

const SPACE = '01a13e6d-3e00-7000-9e3c-00000000aaaa'

describeEachProvider('RFC-370 hosted database backups', (harness) => {
  function fixture(options: { failArchive?: boolean; protectedIds?: string[] } = {}) {
    const objects = objectFixture()
    let failArchive = options.failArchive ?? false
    let epoch = 1,
      timestamp = 10_000_000
    const fence = {
      current: () => ({ epoch, leaseId: `lease-${epoch}`, instanceId: `slot-${epoch}` }),
      async assertHeld(_tx: unknown, expected: { epoch: number }) {
        if (expected.epoch !== epoch) throw new Error('fence-lost')
      },
    }
    const journal = createHostedObjectPublications({
      db: harness.db,
      fence,
      objects: objects.objects,
      now: () => timestamp,
    })
    const directories: string[] = []
    const contract = getLogicalSchemaContract()
    const backups = createHostedDatabaseBackups({
      schemaHistory: persistenceSchemaBinding.history,
      db: harness.db,
      fence,
      publications: journal.publications,
      objects: objects.objects,
      installation: 'project/service',
      objectSpaceId: SPACE,
      keyFingerprint: 'f'.repeat(64),
      contract,
      openSource: async () => ({}) as PostgresqlLogicalSource,
      workflows: { exportWorkflows: async () => 0 },
      assertBornHosted: async () => undefined,
      protectedBackupIds: async () => options.protectedIds ?? [],
      now: () => timestamp,
      async buildArchive(request) {
        if (failArchive) throw new Error('archive-export-failed')
        const directory = mkdtempSync(join(tmpdir(), 'rfc370-backup-test-'))
        directories.push(directory)
        const sidecar: HostedBackupSidecar = {
          format: 'aw-hosted-database-backup-v2',
          backupId: request.backupId,
          kind: request.kind,
          installation: request.installation,
          objectSpaceId: request.objectSpaceId,
          keyFingerprint: request.keyFingerprint,
          createdAt: request.createdAt,
          snapshotAt: request.createdAt + 5,
          schemaDigest: contract.digest,
          sourceGenerationId: 'dbg_hosted_backup_test',
          contents: { workflows: 3, skills: 2 },
        }
        // RFC-718: the object is read back before ready, so the archive is a real one.
        const path = await writeHostedBackupArchive(directory, sidecar)
        return { path, sidecar, dispose: () => rmSync(directory, { recursive: true, force: true }) }
      },
    })
    const catalog = createHostedBackupCatalog({
      db: harness.db,
      objects: objects.objects,
      protectedBackupIds: async () => options.protectedIds ?? [],
      now: () => timestamp,
    })
    return {
      ...objects,
      journal,
      backups,
      catalog,
      advance: (ms: number) => {
        timestamp += ms
      },
      rotate: () => {
        epoch++
      },
      failArchives: (fails = true) => {
        failArchive = fails
      },
      rows: () => {
        const { hostedDatabaseBackups } = tablesOf(harness.db)
        return harness.db.select().from(hostedDatabaseBackups)
      },
      publication: async (id: string) => {
        const { contentPublications } = tablesOf(harness.db)
        return (
          await harness.db
            .select()
            .from(contentPublications)
            .where(eq(contentPublications.id, hostedPublicationId(HOSTED_BACKUP_OWNER, id)))
        )[0]
      },
    }
  }

  test('workspaces are refused with an explicit hosted reason before any row exists (C10)', async () => {
    const f = fixture()
    const error = await f.backups.backup.request({ includeWorktrees: true }).then(
      () => null,
      (value: unknown) => value,
    )
    expect(error).toBeInstanceOf(HostedBackupWorktreesUnsupportedError)
    expect(error).toMatchObject({
      code: 'hosted-backup-worktrees-unsupported',
      category: 'validation',
    })
    expect(await f.rows()).toEqual([])
  })

  test('a backup publishes one archive object and becomes ready in the same transaction', async () => {
    const f = fixture()
    const receipt = await f.backups.backup.request({ includeWorktrees: false })
    const object = parseHostedBackupReference(receipt.path)
    const [row] = await f.rows()
    expect(row).toMatchObject({
      state: 'ready',
      activeSlot: null,
      objectId: object.id,
      sha256: object.sha256,
      sizeBytes: object.size,
      schemaDigest: getLogicalSchemaContract().digest,
      sourceGenerationId: 'dbg_hosted_backup_test',
    })
    expect(JSON.parse(row!.contentsJson!)).toEqual({ workflows: 3, skills: 2 })
    expect(receipt.contents).toEqual({ workflows: 3, skills: 2, db: true, config: true })
    // The archive pin is a deterministic lifetime: a restored catalog re-adopts it.
    expect(await f.publication(row!.id)).toMatchObject({ state: 'ready', attempt: row!.id })
    expect(f.pins).toHaveLength(1)
  })

  test('one building slot: a concurrent request is refused, a failed archive releases its slot', async () => {
    const f = fixture()
    const { hostedDatabaseBackups } = tablesOf(harness.db)
    await insertOne(harness.db, hostedDatabaseBackups, {
      id: '01a13e6d-3e00-7000-9e3c-0000000000c1',
      epoch: 1,
      kind: 'manual',
      state: 'building',
      activeSlot: 'global',
      createdAt: 1,
      // RFC-718: a live builder's heartbeat (an expired one is failed: rfc718-hosted-backup-alignment.test.ts).
      updatedAt: 10_000_000,
    })
    await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toMatchObject({
      code: 'backup-in-progress',
    })
    // A building row of an earlier execution epoch can never complete, and a
    // failed archive export releases its own slot.
    f.rotate()
    f.failArchives()
    await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toThrow(
      'archive-export-failed',
    )
    const states = (await f.rows()).map((row) => row.state).sort()
    expect(states).toEqual(['failed', 'failed'])
    expect(f.pins).toEqual([])
  })

  test('RFC-747: the scheduled backups that failed since the last one that was made are told', async () => {
    const DAY_MS = 86_400_000
    const f = fixture()
    const request = (kind: 'manual' | 'scheduled') =>
      f.backups.backup.request({ includeWorktrees: false, kind })
    const nextDay = () => {
      f.advance(DAY_MS)
      return request('scheduled')
    }
    const failures = () => f.backups.backup.scheduledFailures()
    expect(await failures()).toBeNull()

    f.failArchives()
    await rejectionOf(nextDay())
    await rejectionOf(nextDay())
    await rejectionOf(request('manual'))
    // The catalog keeps no reason.
    expect(await failures()).toEqual({
      failures: 2,
      firstFailedAt: 10_000_000 + DAY_MS,
      lastFailedAt: 10_000_000 + 2 * DAY_MS,
      reason: null,
    })

    f.failArchives(false)
    await nextDay()
    expect(await failures()).toBeNull()
    // Retired later, it had been made all the same.
    await f.backups.retire((await f.rows()).find((row) => row.state === 'ready')!.id)
    expect(await failures()).toBeNull()

    f.failArchives()
    await rejectionOf(nextDay())
    expect(await failures()).toMatchObject({ failures: 1 })
  })

  test('RFC-747: a scheduled backup that the end of its daemon cut short is no failure; one that got stuck in this one is', async () => {
    const f = fixture()
    const { hostedDatabaseBackups } = tablesOf(harness.db)
    /** One that is being made: the daemon of `epoch` wrote its last sign of life at `at`. */
    const beingMade = (id: string, epoch: number, at: number) =>
      insertOne(harness.db, hostedDatabaseBackups, {
        id: `01a13e6d-3e00-7000-9e3c-0000000000${id}`,
        epoch,
        kind: 'scheduled',
        state: 'building',
        activeSlot: 'global',
        createdAt: at,
        updatedAt: at,
      })
    const failures = () => f.backups.backup.scheduledFailures()
    f.failArchives()
    await rejectionOf(f.backups.backup.request({ includeWorktrees: false, kind: 'scheduled' }))
    expect(await failures()).toMatchObject({ failures: 1 })

    f.advance(1)
    await beingMade('e1', 1, 10_000_001)
    f.rotate()
    await f.backups.maintenance.prune({ retentionCount: 7, retentionDays: 7 })
    expect((await f.rows()).map((row) => row.state)).toEqual(['failed', 'failed'])
    expect(await failures()).toMatchObject({ failures: 1 })

    // This daemon is still there, and the backup has given no sign of life for a day.
    await beingMade('e2', 2, 10_000_002)
    f.advance(86_400_000)
    await f.backups.maintenance.prune({ retentionCount: 7, retentionDays: 7 })
    expect(await failures()).toMatchObject({ failures: 2 })
  })

  test('prune releases catalog references only; the newest and the restore source are kept', async () => {
    const restoreSource = '01a13e6d-3e00-7000-9e3c-0000000000d1'
    const f = fixture({ protectedIds: [restoreSource] })
    const ready = async (id: string, kind: 'manual' | 'scheduled', createdAt: number) => {
      const { hostedDatabaseBackups } = tablesOf(harness.db)
      const { contentPublications } = tablesOf(harness.db)
      await insertOne(harness.db, hostedDatabaseBackups, {
        id,
        epoch: 1,
        kind,
        state: 'ready',
        objectId: '01a13e6d-3e00-7000-9e3c-0000000000ff',
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        schemaDigest: `sha256:${'b'.repeat(64)}`,
        sourceGenerationId: 'dbg_hosted_backup_test',
        contentsJson: '{"workflows":0,"skills":0}',
        snapshotAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      })
      await registerContentObjectInTx(
        harness.db,
        {
          version: 1,
          kind: 'object',
          location: { codec: 'hosted-object-id', value: '01a13e6d-3e00-7000-9e3c-0000000000ff' },
          contentId: `backup-content:${id}`,
          contentVersion: 1,
          sha256: 'a'.repeat(64),
          size: 10,
          mediaType: null,
        },
        createdAt,
      )
      await insertOne(harness.db, contentPublications, {
        id: hostedPublicationId(HOSTED_BACKUP_OWNER, id),
        owner: HOSTED_BACKUP_OWNER,
        logicalKey: id,
        attempt: id,
        state: 'ready',
        sha256: 'a'.repeat(64),
        size: 10,
        contentId: `backup-content:${id}`,
        epoch: 1,
        createdAt,
        updatedAt: createdAt,
      })
    }
    await ready(restoreSource, 'scheduled', 1)
    await ready('01a13e6d-3e00-7000-9e3c-0000000000d2', 'scheduled', 2)
    await ready('01a13e6d-3e00-7000-9e3c-0000000000d3', 'scheduled', 3)
    const result = await f.backups.maintenance.prune({ retentionCount: 1, retentionDays: 0 })
    expect(result).toEqual({ deleted: 1, kept: 2 })
    const byId = new Map((await f.rows()).map((row) => [row.id, row.state]))
    expect(byId.get(restoreSource)).toBe('ready')
    expect(byId.get('01a13e6d-3e00-7000-9e3c-0000000000d2')).toBe('released')
    expect(byId.get('01a13e6d-3e00-7000-9e3c-0000000000d3')).toBe('ready')
    expect(await f.publication('01a13e6d-3e00-7000-9e3c-0000000000d2')).toMatchObject({
      state: 'releasing',
    })
    // Pruning never calls the platform; maintenance unpins later.
    expect(f.releases).toEqual([])
    // Settled history is purged after its retention.
    f.advance(HOSTED_BACKUP_HISTORY_MS + 1)
    await f.backups.maintenance.prune({ retentionCount: 1, retentionDays: 0 })
    expect((await f.rows()).map((row) => row.id)).not.toContain(
      '01a13e6d-3e00-7000-9e3c-0000000000d2',
    )
  })

  test('the catalog verifies a ready backup by reading its archive back and reports missing archives', async () => {
    const f = fixture({ protectedIds: [] })
    const receipt = await f.backups.backup.request({ includeWorktrees: false })
    const [row] = await f.rows()
    const listed = await f.catalog.list()
    expect(listed).toMatchObject({
      hasMore: false,
      backups: [{ id: row!.id, state: 'ready', protected: false }],
    })
    const verified = await f.catalog.verify(row!.id)
    expect(verified).toMatchObject({
      backupId: row!.id,
      reference: receipt.path,
      sizeBytes: row!.sizeBytes,
      workflows: 3,
      skills: 2,
    })
    // RFC-718: a download whose bytes are not the recorded archive is damaged, not verified.
    f.tamper('body')
    await expect(f.catalog.verify(row!.id)).rejects.toMatchObject({
      code: 'backup-archive-damaged',
    })
    f.tamper(undefined)
    await expect(f.catalog.verify('01a13e6d-3e00-7000-9e3c-0000000000e9')).rejects.toMatchObject({
      code: 'backup-not-found',
    })
    f.remove(row!.objectId!)
    await expect(f.catalog.verify(row!.id)).rejects.toMatchObject({
      code: 'backup-archive-unavailable',
    })
    const { hostedDatabaseBackups } = tablesOf(harness.db)
    await harness.db
      .update(hostedDatabaseBackups)
      .set({ state: 'released' })
      .where(eq(hostedDatabaseBackups.id, row!.id))
    await expect(f.catalog.verify(row!.id)).rejects.toMatchObject({ code: 'backup-not-ready' })
  })
})
