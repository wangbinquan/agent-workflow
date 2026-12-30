// RFC-718 (RFC-294 W9-E fourth batch) — hosted backups aligned with RFC-716's standalone ones. Locks, on both engines
// (the PostgreSQL half runs in `ci-work.yml:test-backend-postgresql`):
//   (a) a hosted backup is `ready` only after its object was downloaded once, to its end (the object client checks its
//       size and SHA-256 against the upload receipt): a read-back failure ends it `failed` without the ready transaction
//       ever running, and releases the uploaded object (G1);
//   (b) the catalog verify downloads and reads the whole archive back: a missing object is `backup-archive-unavailable`;
//       bytes that are not the recorded archive, a broken gzip or tar and an archive that disagrees with its row are
//       `backup-archive-damaged`; an intact archive verifies with the result shape it always had (G4);
//   (c) a building row's heartbeat: a failed build whose cleanup write keeps failing blocks backups only until its heartbeat
//       expires — then the catalog lists it as failed and the next request fails it and is accepted; a live builder renews
//       its row so another instance (the maintenance Worker) never fails it; a renewal that finds the row gone stops the
//       build before the upload; the cleanup is retried in process (G2);
//   (e) the hosted delete (`retire`): a completed backup is released with its object reference, the restore source is
//       protected, an unfinished backup is not ready, an unknown id is not found (G3).
// The restore receipt facts (d) need a real PostgreSQL restore: `rfc370-m3-hosted-database-restore.integration.test.ts`
// (migration tier, and the push PostgreSQL lane since RFC-718); their pure parts are at the end of this file.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { eq } from 'drizzle-orm'
import { createHostedBackupReleaseHorizon } from '@/modules/system-operations/infrastructure/crewstation/backupReleaseHorizon'
import { createHostedBackupCatalog } from '@/modules/system-operations/infrastructure/crewstation/databaseBackupCatalog'
import {
  HOSTED_BACKUP_HEARTBEAT_MS,
  HOSTED_BACKUP_OWNER,
  HOSTED_BACKUP_STALE_MS,
  hostedBackupHeartbeatExpired,
  parseHostedBackupReference,
  type HostedBackupSidecar,
} from '@/modules/system-operations/infrastructure/crewstation/databaseBackupFormat'
import { createHostedDatabaseBackups } from '@/modules/system-operations/infrastructure/crewstation/databaseBackups'
import { describeHostedRestoreResult } from '@/modules/system-operations/infrastructure/crewstation/crewstationDatabaseRestore'
import { missingRestoreNormalization } from '@/modules/system-operations/infrastructure/crewstation/databaseRestoreVerification'
import {
  createHostedObjectPublications,
  hostedPublicationId,
  HOSTED_PUBLICATION_ABANDON_MS,
} from '@/platform/content/infrastructure/hostedObjectPublications'
import type { HostedObjectPublications } from '@/platform/content/hostedObjectPublications'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { describeEachProvider } from './helpers/eachProvider'
import { objectFixture, putObject } from './helpers/rfc370Objects'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import { hostedArchiveManifest, writeHostedBackupArchive } from './helpers/hostedBackupArchive'
import { composeCrewStationDatabaseBackups } from '@/modules/system-operations/composition/crewstationDatabaseBackups'

const SPACE = '01a13e6d-3e00-7000-9e3c-00000000aaaa'
const START = 50_000_000

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (await check()) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

describeEachProvider('RFC-718 hosted backup alignment', (harness) => {
  function fixture(options: { protectedIds?: string[]; heartbeatMs?: number } = {}) {
    const objects = objectFixture()
    let opens = 0
    const counted = {
      ...objects.objects,
      open: (...args: Parameters<typeof objects.objects.open>) => {
        opens++
        return objects.objects.open(...args)
      },
    }
    const epoch = 1
    let timestamp = START
    let failingWrites = 0
    const fence = {
      current: () => ({ epoch, leaseId: `lease-${epoch}`, instanceId: `slot-${epoch}` }),
      async assertHeld(_tx: unknown, expected: { epoch: number }) {
        if (failingWrites > 0) {
          failingWrites--
          throw new Error('database unavailable')
        }
        if (expected.epoch !== epoch) throw new Error('fence-lost')
      },
    }
    const journal = createHostedObjectPublications({
      db: harness.db,
      fence,
      objects: objects.objects,
      now: () => timestamp,
    })
    // Records the publication protocol's two owner hooks: the read-back and the ready transaction.
    const events: string[] = []
    const publications: HostedObjectPublications = {
      ...journal.publications,
      publish: (requests, publishOptions = {}) =>
        journal.publications.publish(requests, {
          ...publishOptions,
          ...(publishOptions.readBack === undefined
            ? {}
            : {
                readBack: async (receipts) => {
                  events.push('read-back')
                  await publishOptions.readBack!(receipts)
                },
              }),
          ...(publishOptions.commit === undefined
            ? {}
            : {
                commit: async (tx, receipts) => {
                  events.push('ready')
                  await publishOptions.commit!(tx, receipts)
                },
              }),
        }),
    }
    let during: () => Promise<void> = async () => undefined
    const sleeps: number[] = []
    // Each heartbeat renewal's outcome (true: the row was still building): the tests wait on it, never on a clock.
    const renewals: boolean[] = []
    const contract = getLogicalSchemaContract()
    const instance = () =>
      createHostedDatabaseBackups({
        schemaHistory: persistenceSchemaBinding.history,
        db: harness.db,
        fence,
        publications,
        objects: counted,
        installation: 'project/service',
        objectSpaceId: SPACE,
        keyFingerprint: 'f'.repeat(64),
        contract,
        // The builder seam below never opens the logical source.
        openSource: async () => ({}) as never,
        workflows: { exportWorkflows: async () => 0 },
        assertBornHosted: async () => undefined,
        protectedBackupIds: async () => options.protectedIds ?? [],
        now: () => timestamp,
        heartbeatMs: options.heartbeatMs ?? HOSTED_BACKUP_HEARTBEAT_MS,
        onHeartbeat: ({ renewed }) => {
          renewals.push(renewed)
        },
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        async buildArchive(request) {
          await during()
          const directory = mkdtempSync(join(tmpdir(), 'rfc718-backup-'))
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
          const path = await writeHostedBackupArchive(directory, sidecar)
          return {
            path,
            sidecar,
            dispose: () => rmSync(directory, { recursive: true, force: true }),
          }
        },
      })
    const backups = instance()
    // The maintenance Worker composes its own instance over the same database and execution epoch.
    const worker = instance()
    const catalog = createHostedBackupCatalog({
      db: harness.db,
      objects: counted,
      protectedBackupIds: async () => options.protectedIds ?? [],
      now: () => timestamp,
    })
    const { hostedDatabaseBackups, contentPublications } = tablesOf(harness.db)
    return {
      ...objects,
      journal,
      backups,
      worker,
      catalog,
      events,
      sleeps,
      contract,
      opens: () => opens,
      now: () => timestamp,
      advance: (ms: number) => {
        timestamp += ms
      },
      failWrites: (count: number) => {
        failingWrites = count
      },
      during: (run: () => Promise<void>) => {
        during = run
      },
      rows: () => harness.db.select().from(hostedDatabaseBackups),
      row: async (id: string) =>
        (
          await harness.db
            .select()
            .from(hostedDatabaseBackups)
            .where(eq(hostedDatabaseBackups.id, id))
        )[0],
      renewals: () => renewals,
      setState: (id: string, state: 'failed' | 'building') =>
        harness.db
          .update(hostedDatabaseBackups)
          .set({ state, activeSlot: state === 'building' ? 'global' : null })
          .where(eq(hostedDatabaseBackups.id, id)),
      publication: async (id: string) =>
        (
          await harness.db
            .select()
            .from(contentPublications)
            .where(eq(contentPublications.id, hostedPublicationId(HOSTED_BACKUP_OWNER, id)))
        )[0],
      /** A ready catalog row for an object uploaded straight to the platform (an archive built elsewhere). */
      async readyRow(
        bytes: Uint8Array,
        row: { id?: string; sourceGenerationId?: string; sha256?: string } = {},
      ) {
        const object = await putObject(objects.objects, 'external-owner', bytes)
        const id = row.id ?? crypto.randomUUID()
        await insertOne(harness.db, hostedDatabaseBackups, {
          id,
          epoch: 1,
          kind: 'manual',
          state: 'ready',
          objectId: object.id,
          sha256: row.sha256 ?? object.sha256,
          sizeBytes: object.size,
          schemaDigest: contract.digest,
          sourceGenerationId: row.sourceGenerationId ?? 'dbg_hosted_backup_test',
          contentsJson: '{"workflows":3,"skills":2}',
          snapshotAt: START,
          createdAt: START,
          updatedAt: START,
        })
        return id
      },
    }
  }

  const archiveOf = async (
    sidecar: Partial<HostedBackupSidecar> & { backupId: string },
    options: Parameters<typeof writeHostedBackupArchive>[2] = {},
  ) => {
    const directory = mkdtempSync(join(tmpdir(), 'rfc718-archive-'))
    try {
      const full: HostedBackupSidecar = {
        format: 'aw-hosted-database-backup-v2',
        kind: 'manual',
        installation: 'project/service',
        objectSpaceId: SPACE,
        keyFingerprint: 'f'.repeat(64),
        createdAt: START,
        snapshotAt: START + 5,
        schemaDigest: getLogicalSchemaContract().digest,
        sourceGenerationId: 'dbg_hosted_backup_test',
        contents: { workflows: 3, skills: 2 },
        ...sidecar,
      }
      return new Uint8Array(
        await Bun.file(await writeHostedBackupArchive(directory, full, options)).bytes(),
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  describe('(a) read-back before ready', () => {
    test('the object is downloaded and read back once, then the row becomes ready', async () => {
      const f = fixture()
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      expect(f.opens()).toBe(1)
      expect(f.events).toEqual(['read-back', 'ready'])
      expect(await f.row(receipt.backupId)).toMatchObject({
        state: 'ready',
        objectId: parseHostedBackupReference(receipt.path).id,
      })
    })

    test('a download that does not match fails the backup: never ready, object released, slot free', async () => {
      const f = fixture()
      f.tamper('body')
      const error = await f.backups.backup.request({ includeWorktrees: false }).then(
        () => null,
        (value: unknown) => value as { code?: string; message?: string },
      )
      expect(error).toMatchObject({ code: 'backup-read-back-failed' })
      expect(error!.message).toContain('hosted-object-download-content-mismatch')
      // The ready transaction never ran: no ready row and no ready publication was ever visible.
      expect(f.events).toEqual(['read-back'])
      const [row] = await f.rows()
      expect(row).toMatchObject({ state: 'failed', objectId: null, activeSlot: null })
      const publication = await f.publication(row!.id)
      expect(publication).toMatchObject({ state: 'releasing', contentId: null })
      expect(f.pins).toHaveLength(1)
      // The failure path releases the uploaded object: maintenance resolves it and unpins it.
      f.advance(HOSTED_PUBLICATION_ABANDON_MS + 1)
      const horizon = createHostedBackupReleaseHorizon({ db: harness.db })
      expect(await f.journal.maintenance({ horizon }).run()).toMatchObject({ released: 1 })
      expect(f.releases).toHaveLength(1)
      f.tamper(undefined)
      await expect(f.backups.backup.request({ includeWorktrees: false })).resolves.toMatchObject({
        sizeBytes: expect.any(Number),
      })
    })

    test('an object that vanished before its read-back fails the backup', async () => {
      const f = fixture()
      const open = f.objects.open
      f.objects.open = async (object, range) => {
        f.remove(object.id)
        return await open(object, range)
      }
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toMatchObject({
        code: 'backup-read-back-failed',
      })
      expect((await f.rows()).map((row) => row.state)).toEqual(['failed'])
    })
  })

  describe('(b) verify downloads and reads the whole archive back', () => {
    test('an intact archive verifies with the unchanged result shape', async () => {
      const f = fixture()
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      const before = f.opens()
      const verified = await f.catalog.verify(receipt.backupId)
      expect(f.opens()).toBe(before + 1)
      expect(Object.keys(verified).sort()).toEqual([
        'backupId',
        'reference',
        'schemaDigest',
        'sizeBytes',
        'skills',
        'sourceGenerationId',
        'verifiedAt',
        'workflows',
      ])
      expect(verified).toEqual({
        backupId: receipt.backupId,
        verifiedAt: f.now(),
        reference: receipt.path,
        schemaDigest: f.contract.digest,
        sourceGenerationId: 'dbg_hosted_backup_test',
        sizeBytes: receipt.sizeBytes,
        workflows: 3,
        skills: 2,
      })
    })

    test('a missing object is unavailable; a mismatching download is damaged', async () => {
      const f = fixture()
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      f.tamper('body')
      await expect(f.catalog.verify(receipt.backupId)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        category: 'conflict',
      })
      f.tamper(undefined)
      f.remove(parseHostedBackupReference(receipt.path).id)
      await expect(f.catalog.verify(receipt.backupId)).rejects.toMatchObject({
        code: 'backup-archive-unavailable',
        category: 'conflict',
      })
    })

    test('an object the platform reports with other facts than the row is damaged', async () => {
      const f = fixture()
      const id = await f.readyRow(await archiveOf({ backupId: crypto.randomUUID() }), {
        sha256: 'c'.repeat(64),
      })
      await expect(f.catalog.verify(id)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        message: expect.stringContaining('hosted-object-download-receipt-mismatch'),
      })
    })

    test('a broken gzip or a broken tar is damaged', async () => {
      const f = fixture()
      const notGzip = await f.readyRow(new TextEncoder().encode('not a gzip stream at all'))
      await expect(f.catalog.verify(notGzip)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        message: expect.stringContaining('not intact'),
      })
      const archive = await archiveOf({ backupId: crypto.randomUUID() })
      const flipped = archive.slice()
      flipped[Math.floor(flipped.length / 2)]! ^= 0xff
      const corrupt = await f.readyRow(flipped)
      await expect(f.catalog.verify(corrupt)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
      })
      const notTar = await f.readyRow(new Uint8Array(gzipSync('x'.repeat(2048))))
      await expect(f.catalog.verify(notTar)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
      })
    })

    test('an archive whose manifest or sidecar disagrees with its row is damaged', async () => {
      const f = fixture()
      const other = await f.readyRow(await archiveOf({ backupId: crypto.randomUUID() }))
      await expect(f.catalog.verify(other)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        message: expect.stringContaining('backup id'),
      })
      const generationId = crypto.randomUUID()
      const generation = await f.readyRow(await archiveOf({ backupId: generationId }), {
        sourceGenerationId: 'dbg_some_other_generation',
      })
      // The row id is fresh, so the sidecar's backup id differs too: assert the generation is named.
      await expect(f.catalog.verify(generation)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        message: expect.stringContaining('source generation'),
      })
      // Same backup id, other contents than the row records.
      const counted = crypto.randomUUID()
      await f.readyRow(
        await archiveOf({ backupId: counted, contents: { workflows: 9, skills: 2 } }),
        { id: counted },
      )
      await expect(f.catalog.verify(counted)).rejects.toMatchObject({
        code: 'backup-archive-damaged',
        message: 'The backup archive in object storage disagrees with the catalog: contents.',
      })
    })

    test('an archive a hosted restore would refuse is damaged', async () => {
      const f = fixture()
      const sidecarOf = (backupId: string): HostedBackupSidecar => ({
        format: 'aw-hosted-database-backup-v2',
        backupId,
        kind: 'manual',
        installation: 'project/service',
        objectSpaceId: SPACE,
        keyFingerprint: 'f'.repeat(64),
        createdAt: START,
        snapshotAt: START + 5,
        schemaDigest: f.contract.digest,
        sourceGenerationId: 'dbg_hosted_backup_test',
        contents: { workflows: 3, skills: 2 },
      })
      // What `databaseRestoreArtifact.ts` refuses: a non-canonical sidecar, a SQLite manifest, no sidecar.
      const cases: [
        (sidecar: HostedBackupSidecar) => Parameters<typeof writeHostedBackupArchive>[2],
        string,
      ][] = [
        [(sidecar) => ({ sidecarText: JSON.stringify(sidecar, null, 2) }), 'not canonical'],
        [
          (sidecar) => ({
            manifest: {
              ...hostedArchiveManifest(sidecar),
              database: {
                ...hostedArchiveManifest(sidecar).database,
                provider: 'sqlite',
                rawSqlitePath: 'db.sqlite',
              },
            },
          }),
          'not a hosted backup',
        ],
        [() => ({ omitSidecar: true }), 'has no hosted-backup.json'],
        [
          (sidecar) => ({
            manifest: {
              ...hostedArchiveManifest(sidecar),
              database: {
                ...hostedArchiveManifest(sidecar).database,
                sourceGenerationId: 'dbg_another_source_generation',
              },
            },
          }),
          'manifest and the hosted sidecar disagree',
        ],
      ]
      for (const [options, reason] of cases) {
        const id = crypto.randomUUID()
        const sidecar = sidecarOf(id)
        await f.readyRow(await archiveOf(sidecar, options(sidecar)), { id })
        await expect(f.catalog.verify(id)).rejects.toMatchObject({
          code: 'backup-archive-damaged',
          message: expect.stringContaining(reason),
        })
      }
    })

    // Implementation gate S1: every check on its own (the SQLite manifest above breaks the provider and the raw path
    // together, and no case above changes the worktrees flag, the kind or the schema digest alone).
    test('each archive-shape check and each compared row field fails the verify on its own', async () => {
      const f = fixture()
      const sidecarOf = (
        backupId: string,
        change: Partial<HostedBackupSidecar> = {},
      ): HostedBackupSidecar => ({
        format: 'aw-hosted-database-backup-v2',
        backupId,
        kind: 'manual',
        installation: 'project/service',
        objectSpaceId: SPACE,
        keyFingerprint: 'f'.repeat(64),
        createdAt: START,
        snapshotAt: START + 5,
        schemaDigest: f.contract.digest,
        sourceGenerationId: 'dbg_hosted_backup_test',
        contents: { workflows: 3, skills: 2 },
        ...change,
      })
      type Manifest = ReturnType<typeof hostedArchiveManifest>
      const shapes: [string, (manifest: Manifest) => unknown][] = [
        ['provider', (m) => ({ ...m, database: { ...m.database, provider: 'sqlite' } })],
        [
          'raw SQLite path',
          (m) => ({ ...m, database: { ...m.database, rawSqlitePath: 'db.sqlite' } }),
        ],
        ['worktrees', (m) => ({ ...m, includesWorktrees: true })],
      ]
      for (const [what, change] of shapes) {
        const id = crypto.randomUUID()
        const sidecar = sidecarOf(id)
        await f.readyRow(
          await archiveOf(sidecar, { manifest: change(hostedArchiveManifest(sidecar)) }),
          { id },
        )
        await expect(f.catalog.verify(id), what).rejects.toMatchObject({
          code: 'backup-archive-damaged',
          message: expect.stringContaining('not a hosted backup'),
        })
      }
      const fields: [string, Partial<HostedBackupSidecar>][] = [
        ['kind', { kind: 'scheduled' }],
        ['schema digest', { schemaDigest: `sha256:${'a'.repeat(64)}` }],
      ]
      for (const [field, change] of fields) {
        const id = crypto.randomUUID()
        await f.readyRow(await archiveOf(sidecarOf(id, change)), { id })
        await expect(f.catalog.verify(id), field).rejects.toMatchObject({
          code: 'backup-archive-damaged',
          message: `The backup archive in object storage disagrees with the catalog: ${field}.`,
        })
      }
    })

    // Implementation gate S1: an outage is not a verdict on the archive — the error reaches the caller unchanged.
    test('a platform outage or a network failure while verifying is neither unavailable nor damaged', async () => {
      const f = fixture()
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      for (const failure of [
        new CrewStationApiError(503, 'unavailable', 'object storage is unavailable', {}),
        new TypeError('fetch failed'),
      ]) {
        f.objects.open = async () => {
          throw failure
        }
        const error = await f.catalog.verify(receipt.backupId).then(
          () => null,
          (value: unknown) => value,
        )
        expect(error).toBe(failure)
      }
    })
  })

  describe('(c) heartbeat and expiry of building rows', () => {
    test('an expired row that already published its archive releases the object when it is failed', async () => {
      const f = fixture()
      const id = '01a13e6d-3e00-7000-9e3c-0000000000b1'
      const { hostedDatabaseBackups, contentPublications } = tablesOf(harness.db)
      await insertOne(harness.db, hostedDatabaseBackups, {
        id,
        epoch: 1,
        kind: 'manual',
        state: 'building',
        activeSlot: 'global',
        createdAt: START - HOSTED_BACKUP_STALE_MS - 10,
        updatedAt: START - HOSTED_BACKUP_STALE_MS - 1,
      })
      // Its builder died after the upload, before the ready transaction: the publication is pending.
      await insertOne(harness.db, contentPublications, {
        id: hostedPublicationId(HOSTED_BACKUP_OWNER, id),
        owner: HOSTED_BACKUP_OWNER,
        logicalKey: id,
        attempt: id,
        state: 'pending',
        sha256: 'a'.repeat(64),
        size: 10,
        contentId: null,
        epoch: 1,
        createdAt: START - HOSTED_BACKUP_STALE_MS - 10,
        updatedAt: START - HOSTED_BACKUP_STALE_MS - 10,
      })
      await f.backups.backup.request({ includeWorktrees: false })
      expect((await f.row(id))!.state).toBe('failed')
      expect(await f.publication(id)).toMatchObject({ state: 'releasing' })
    })

    test('a failed build whose cleanup keeps failing blocks only until its heartbeat expires', async () => {
      const f = fixture()
      f.during(async () => {
        f.failWrites(3)
        throw new Error('archive-export-failed')
      })
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toThrow(
        'archive-export-failed',
      )
      // The cleanup was retried in process, with a bounded backoff, and every attempt failed.
      expect(f.sleeps).toEqual([1_000, 2_000])
      f.during(async () => undefined)
      const [stuck] = await f.rows()
      expect(stuck).toMatchObject({ state: 'building', epoch: 1 })
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toMatchObject({
        code: 'backup-in-progress',
      })
      expect((await f.catalog.list()).backups.map((row) => row.state)).toEqual(['building'])
      expect(await f.worker.maintenance.prune({ retentionCount: 10, retentionDays: 0 })).toEqual({
        deleted: 0,
        kept: 0,
      })
      expect((await f.row(stuck!.id))!.state).toBe('building')
      // Exactly at the limit the builder may still be alive.
      f.advance(HOSTED_BACKUP_STALE_MS)
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toMatchObject({
        code: 'backup-in-progress',
      })
      f.advance(1)
      // The catalog presents the expired row as failed (Settings stops polling, Create is enabled) before any write.
      expect((await f.catalog.list()).backups.map((row) => row.state)).toEqual(['failed'])
      expect((await f.row(stuck!.id))!.state).toBe('building')
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      expect((await f.row(stuck!.id))!.state).toBe('failed')
      expect((await f.row(receipt.backupId))!.state).toBe('ready')
    })

    test('the maintenance Worker fails an expired row of the current epoch when it prunes', async () => {
      const f = fixture()
      f.during(async () => {
        f.failWrites(3)
        throw new Error('archive-export-failed')
      })
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toThrow(
        'archive-export-failed',
      )
      const [stuck] = await f.rows()
      f.advance(HOSTED_BACKUP_STALE_MS + 1)
      await f.worker.maintenance.prune({ retentionCount: 10, retentionDays: 0 })
      expect((await f.row(stuck!.id))!.state).toBe('failed')
    })

    test('one failed cleanup write is retried in process and the slot is free at once', async () => {
      const f = fixture()
      f.during(async () => {
        f.failWrites(1)
        throw new Error('archive-export-failed')
      })
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toThrow(
        'archive-export-failed',
      )
      expect(f.sleeps).toEqual([1_000])
      expect((await f.rows()).map((row) => row.state)).toEqual(['failed'])
      f.during(async () => undefined)
      await expect(f.backups.backup.request({ includeWorktrees: false })).resolves.toMatchObject({
        backupId: expect.any(String),
      })
    })

    test('a live builder renews its row, so another instance never fails it', async () => {
      const f = fixture({ heartbeatMs: 10 })
      f.during(async () => {
        const [building] = await f.rows()
        // Far past the limit since the row was inserted; the heartbeat renews it with the current time.
        f.advance(HOSTED_BACKUP_STALE_MS + 60_000)
        await eventually(
          async () => (await f.row(building!.id))!.updatedAt === f.now(),
          'a heartbeat renewal',
        )
        expect(await f.worker.maintenance.prune({ retentionCount: 10, retentionDays: 0 })).toEqual({
          deleted: 0,
          kept: 0,
        })
        await expect(f.worker.backup.request({ includeWorktrees: false })).rejects.toMatchObject({
          code: 'backup-in-progress',
        })
        expect((await f.catalog.list()).backups.map((row) => row.state)).toEqual(['building'])
      })
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      expect((await f.row(receipt.backupId))!.state).toBe('ready')
    })

    // Implementation gate N1: the timer is stopped with the build (a timer left armed would renew once more and find the
    // row ready; it would stay armed after that).
    test('the heartbeat stops with the build: no renewal after the backup is ready', async () => {
      const f = fixture({ heartbeatMs: 10 })
      f.during(async () => {
        await eventually(async () => f.renewals().length > 0, 'a renewal while building')
      })
      await f.backups.backup.request({ includeWorktrees: false })
      const renewals = f.renewals().length
      // Ten heartbeat periods: an armed timer would have fired.
      await Bun.sleep(100)
      expect(f.renewals()).toHaveLength(renewals)
    })

    test('a renewal that finds the row no longer building stops the build before the upload', async () => {
      const f = fixture({ heartbeatMs: 10 })
      f.during(async () => {
        const [building] = await f.rows()
        // Another process failed the row (for example its own recover()).
        await f.setState(building!.id, 'failed')
        // Wait for the heartbeat to see it (each renewal reports whether it still found the row building).
        await eventually(
          async () => f.renewals().includes(false),
          'a renewal that finds the row failed',
        )
      })
      await expect(f.backups.backup.request({ includeWorktrees: false })).rejects.toThrow(
        'hosted-backup-no-longer-building',
      )
      expect(f.pins).toEqual([])
      expect(f.opens()).toBe(0)
      expect((await f.rows()).map((row) => row.state)).toEqual(['failed'])
    })

    test('the expiry predicate is strictly older than the limit and only for building rows', () => {
      expect(HOSTED_BACKUP_STALE_MS).toBe(10 * 60_000)
      expect(HOSTED_BACKUP_HEARTBEAT_MS).toBe(30_000)
      expect(HOSTED_BACKUP_STALE_MS / HOSTED_BACKUP_HEARTBEAT_MS).toBe(20)
      const now = START + HOSTED_BACKUP_STALE_MS
      expect(hostedBackupHeartbeatExpired({ state: 'building', updatedAt: START }, now)).toBe(false)
      expect(hostedBackupHeartbeatExpired({ state: 'building', updatedAt: START - 1 }, now)).toBe(
        true,
      )
      expect(hostedBackupHeartbeatExpired({ state: 'ready', updatedAt: 0 }, now)).toBe(false)
      expect(hostedBackupHeartbeatExpired({ state: 'failed', updatedAt: 0 }, now)).toBe(false)
    })
  })

  describe('(e) the hosted delete', () => {
    test('the composition hands out the delete beside the catalog', () => {
      const objects = objectFixture()
      const fence = {
        current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'slot' }),
        assertHeld: async () => undefined,
      }
      const composed = composeCrewStationDatabaseBackups({
        contract: getLogicalSchemaContract(),
        schemaHistory: persistenceSchemaBinding.history,
        db: harness.db,
        // Read only when a backup is built or the provenance is asked for.
        runtime: {} as Parameters<typeof composeCrewStationDatabaseBackups>[0]['runtime'],
        fence,
        objects: objects.objects,
        publications: createHostedObjectPublications({
          db: harness.db,
          fence,
          objects: objects.objects,
        }).publications,
        installation: 'project/service',
        objectSpaceId: SPACE,
        secretKey: Buffer.alloc(32, 1),
        workflows: { exportWorkflows: async () => 0 },
      })
      expect(Object.keys(composed).sort()).toEqual(['backup', 'maintenance'])
      expect(Object.keys(composed.backup).sort()).toEqual([
        'catalog',
        'request',
        'retire',
        'scheduledFailures',
      ])
      expect(typeof composed.backup.retire).toBe('function')
    })

    test('a completed backup is released with its object reference; a second delete is not ready', async () => {
      const f = fixture()
      const receipt = await f.backups.backup.request({ includeWorktrees: false })
      await f.backups.retire(receipt.backupId)
      expect(await f.row(receipt.backupId)).toMatchObject({ state: 'released', activeSlot: null })
      expect(await f.publication(receipt.backupId)).toMatchObject({ state: 'releasing' })
      // Like a prune: no platform call now, maintenance unpins behind the release horizon.
      expect(f.releases).toEqual([])
      expect((await f.catalog.list()).backups.map((row) => row.state)).toEqual(['released'])
      await expect(f.backups.retire(receipt.backupId)).rejects.toMatchObject({
        code: 'backup-not-ready',
        category: 'conflict',
      })
    })

    test('the restore source is protected, an unfinished backup is not ready, an unknown id is not found', async () => {
      const f = fixture()
      const source = await f.backups.backup.request({ includeWorktrees: false })
      const protectedFixture = fixture({ protectedIds: [source.backupId] })
      await expect(protectedFixture.backups.retire(source.backupId)).rejects.toMatchObject({
        code: 'backup-restore-source-protected',
        category: 'conflict',
      })
      expect((await f.row(source.backupId))!.state).toBe('ready')
      await f.setState(source.backupId, 'building')
      await expect(f.backups.retire(source.backupId)).rejects.toMatchObject({
        code: 'backup-not-ready',
      })
      await f.setState(source.backupId, 'failed')
      await expect(f.backups.retire(source.backupId)).rejects.toMatchObject({
        code: 'backup-not-ready',
      })
      await expect(f.backups.retire('01a13e6d-3e00-7000-9e3c-0000000000e9')).rejects.toMatchObject({
        code: 'backup-not-found',
        category: 'not-found',
      })
    })
  })
})

describe('RFC-718 (d) restore facts: pure parts', () => {
  test('the verify Job requires every bound owner by name; zero counters still ran; old receipts record none', () => {
    const receipt = {
      normalization: {
        participants: ['system-operations', 'task-execution'],
        counters: { 'task-execution.suspendedTasks': 0 },
      },
    }
    expect(missingRestoreNormalization(receipt, ['task-execution'])).toEqual([])
    expect(missingRestoreNormalization(receipt, ['task-execution', 'other-owner'])).toEqual([
      'other-owner',
    ])
    expect(
      missingRestoreNormalization(
        { normalization: { participants: ['system-operations'], counters: {} } },
        ['task-execution'],
      ),
    ).toEqual(['task-execution'])
    expect(missingRestoreNormalization({}, ['task-execution'])).toEqual(['task-execution'])
    expect(missingRestoreNormalization({}, [])).toEqual([])
  })

  test('the restore Job prints one line that tells a restore, a resumed restore and a repeated attempt apart', () => {
    const base = {
      operationId: '01a13e6d-3e00-7000-9e3c-000000000012',
      generationId: 'dbg_restored',
      backupId: '3d7f538b-61d9-476c-a6c5-fafe7a9e2574',
    }
    expect(
      describeHostedRestoreResult({
        ...base,
        restored: true,
        resumedFrom: null,
        normalized: { 'system-operations.adoptedBackups': 1, 'task-execution.interruptedTasks': 2 },
      }),
    ).toBe(
      'hosted restore: restored operation=01a13e6d-3e00-7000-9e3c-000000000012 generation=dbg_restored backup=3d7f538b-61d9-476c-a6c5-fafe7a9e2574 restored=true normalized=system-operations.adoptedBackups:1,task-execution.interruptedTasks:2\n',
    )
    expect(
      describeHostedRestoreResult({
        ...base,
        restored: true,
        resumedFrom: 'activated',
        normalized: {},
      }),
    ).toContain(' restored=true resumedFrom=activated normalized=none\n')
    const repeated = describeHostedRestoreResult({
      ...base,
      restored: false,
      resumedFrom: null,
      normalized: {},
    })
    expect(repeated).toStartWith('hosted restore: already finalized ')
    expect(repeated).toContain(' restored=false ')
    expect(repeated.split('\n')).toEqual([expect.any(String), ''])
    expect(repeated).not.toContain('CS_DATABASE_RESTORE_RECEIPT=')
  })
})
