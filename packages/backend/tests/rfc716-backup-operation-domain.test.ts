// RFC-716 (RFC-294 W9-E, second batch) — the pure decisions of a backup attempt and of the receipt catalog
// (`modules/system-operations/domain/backupOperation.ts`): identity, the receipt / attempt / check schemas, catalog
// classification (verified / receipt-less / damaged; forensic and configuration-only copies never restorable), the
// recovery ranking the guidance prints, retention (a damaged archive is neither counted nor deleted — research P3), the
// forensic dedupe of repeated failed boots (P2b), the bounded attempt records, and the sweep rule (pid, host, 24 h).
import { describe, expect, test } from 'bun:test'
import {
  ATTEMPT_RECORDS_KEPT,
  attemptRecordsToDrop,
  BackupAttemptRecordSchema,
  BackupReceiptSchema,
  backupFileStem,
  backupKindOfName,
  classifyBackupCatalogEntry,
  decideBackupRetention,
  decideGoneStaging,
  forensicCandidates,
  forensicDuplicateOf,
  interruptedPhase,
  LegacyArchiveCheckSchema,
  protectedBackupFamilyOf,
  rankRecoveryCandidates,
  reusableSafetyCopy,
  STALE_TEMPORARY_AGE_MS,
  temporaryWriterGone,
  type BackupCatalogFacts,
  type BackupReceipt,
} from '@/modules/system-operations/domain/backupOperation'

const DIGEST = `sha256:${'a'.repeat(64)}`
const DAY = 86_400_000
const NOW = 1_800_000_000_000

function receipt(overrides: Partial<BackupReceipt> = {}): BackupReceipt {
  return BackupReceiptSchema.parse({
    receiptVersion: 1,
    backupId: 'bkp_01KD00000000000000000000AB',
    kind: 'manual',
    provider: 'sqlite',
    fileName: 'agent-workflow-2026-12-17T00-00-00-000.tar.gz',
    createdAt: NOW - DAY,
    sizeBytes: 100,
    archiveDigest: DIGEST,
    manifestDigest: null,
    manifest: null,
    members: { entries: 3, db: true, config: true, skillsFiles: 1, workflows: 0, worktrees: null },
    times: {
      startedAt: NOW - DAY,
      snapshotAt: NOW - DAY,
      archivedAt: NOW - DAY,
      verifiedAt: NOW - DAY + 1,
      publishedAt: NOW - DAY + 2,
    },
    writer: { pid: 10, host: 'h', appVersion: '0.0.0-dev' },
    request: { origin: 'cli', requestId: null },
    verification: { method: 'gunzip-sha256-tar-inventory', result: 'ok', entries: 3 },
    sourceIntegrity: null,
    source: null,
    migration: null,
    restoreOperationId: null,
    pairedWith: null,
    ...overrides,
  })
}

function facts(name: string, overrides: Partial<BackupCatalogFacts> = {}): BackupCatalogFacts {
  return {
    name,
    sizeBytes: 100,
    mtimeMs: NOW - DAY,
    receipt: null,
    receiptProblem: null,
    check: null,
    ...overrides,
  }
}

describe('identity and shapes', () => {
  test('backup ids are bkp_ + a ULID; file stems are unchanged', () => {
    // The receipt schema applies the rule (the attempt and its record use the same id schema).
    expect(receipt({ backupId: 'bkp_01KD00000000000000000000AB' }).backupId).toBe(
      'bkp_01KD00000000000000000000AB',
    )
    expect(() => receipt({ backupId: 'bkp_01kd00000000000000000000ab' })).toThrow()
    expect(() => receipt({ backupId: 'dbm_backup_x' })).toThrow()
    expect(backupFileStem('manual')).toBe('agent-workflow')
    expect(backupFileStem('scheduled')).toBe('scheduled')
    expect(backupFileStem('pre-restore-fs')).toBe('pre-restore-fs')
  })

  test('the receipt, attempt record and legacy check schemas are strict', () => {
    expect(() => BackupReceiptSchema.parse({ ...receipt(), extra: 1 })).toThrow()
    expect(() => receipt({ fileName: '../escape.tar.gz' })).toThrow()
    expect(() => receipt({ archiveDigest: 'md5:x' })).toThrow()
    expect(
      BackupAttemptRecordSchema.safeParse({
        recordVersion: 1,
        backupId: 'bkp_01KD00000000000000000000AB',
        kind: 'scheduled',
        provider: 'postgresql',
        outcome: 'interrupted',
        phase: 'archived',
        fileName: 'scheduled-x.tar.gz',
        startedAt: 1,
        endedAt: 2,
        writer: null,
        request: null,
        error: { code: 'backup-interrupted', message: 'gone' },
      }).success,
    ).toBe(true)
    expect(
      LegacyArchiveCheckSchema.safeParse({
        checkVersion: 1,
        fileName: 'a.tar.gz',
        sizeBytes: 1,
        mtimeMs: 1,
        result: 'maybe',
        archiveDigest: null,
        error: null,
        checkedAt: 1,
      }).success,
    ).toBe(false)
  })

  test('families and kinds by name are the unchanged prefixes', () => {
    expect(protectedBackupFamilyOf('agent-workflow-x.tar.gz')).toBe('manual')
    expect(protectedBackupFamilyOf('pre-restore-x.tar.gz')).toBe('pre-restore')
    expect(protectedBackupFamilyOf('pre-restore-fs-1.tar.gz')).toBe('pre-restore-fs')
    expect(protectedBackupFamilyOf('pre-migration-28-29-x.tar.gz')).toBe('pre-migration')
    expect(protectedBackupFamilyOf('scheduled-x.tar.gz')).toBeNull()
    expect(protectedBackupFamilyOf('anything.tar.gz')).toBe('other-protected')
    expect(backupKindOfName('pre-restore-fs-1.tar.gz')).toBe('pre-restore-fs')
    expect(backupKindOfName('pre-restore-x.tar.gz')).toBe('pre-restore')
    expect(backupKindOfName('random.tar.gz')).toBeNull()
  })
})

describe('catalog classification', () => {
  test('a receipt whose size matches is verified; a size mismatch is damaged; a receipt naming another file is unusable', () => {
    const name = receipt().fileName
    expect(classifyBackupCatalogEntry(facts(name, { receipt: receipt() }))).toMatchObject({
      state: 'verified',
      restorable: true,
      backupId: 'bkp_01KD00000000000000000000AB',
      createdAt: NOW - DAY,
      verifiedAt: NOW - DAY + 1,
    })
    expect(
      classifyBackupCatalogEntry(facts(name, { sizeBytes: 55, receipt: receipt() })),
    ).toMatchObject({ state: 'damaged', restorable: false })
    // A renamed or copied archive with its receipt: not described by it, so listed (and checked once) like a legacy one.
    expect(
      classifyBackupCatalogEntry(facts('agent-workflow-copy.tar.gz', { receipt: receipt() })),
    ).toMatchObject({
      state: 'unreceipted',
      restorable: true,
      backupId: null,
      kind: 'manual',
      reason: `receipt unusable (its receipt names ${name})`,
    })
  })

  test("receipt-less archives keep today's treatment until their one-time check; a failed check is damaged", () => {
    const name = 'agent-workflow-old.tar.gz'
    expect(classifyBackupCatalogEntry(facts(name))).toMatchObject({
      state: 'unreceipted',
      checked: false,
      restorable: true,
      createdAt: NOW - DAY,
    })
    const check = {
      checkVersion: 1 as const,
      fileName: name,
      sizeBytes: 100,
      mtimeMs: NOW - DAY,
      result: 'damaged' as const,
      archiveDigest: null,
      error: 'unexpected end of file',
      checkedAt: NOW,
    }
    expect(classifyBackupCatalogEntry(facts(name, { check }))).toMatchObject({
      state: 'damaged',
      restorable: false,
    })
    // A stale check (the archive changed since) is ignored.
    expect(classifyBackupCatalogEntry(facts(name, { check, sizeBytes: 101 }))).toMatchObject({
      state: 'unreceipted',
      checked: false,
    })
    expect(
      classifyBackupCatalogEntry(facts(name, { check: { ...check, result: 'ok', error: null } })),
    ).toMatchObject({ state: 'unreceipted', checked: true, restorable: true })
  })

  test('forensic copies and configuration-only copies are never restorable', () => {
    expect(classifyBackupCatalogEntry(facts('pre-migration-unknown-29-x.tar.gz'))).toMatchObject({
      forensic: true,
      restorable: false,
    })
    const forensic = receipt({
      kind: 'pre-migration',
      fileName: 'pre-migration-unknown-29-y.tar.gz',
      sourceIntegrity: 'failed',
    })
    expect(
      classifyBackupCatalogEntry(facts(forensic.fileName, { receipt: forensic })),
    ).toMatchObject({ state: 'verified', forensic: true, restorable: false })
    expect(classifyBackupCatalogEntry(facts('pre-restore-fs-1.tar.gz'))).toMatchObject({
      restorable: false,
      notRestorableReason: 'configuration and skills only (no database)',
    })
  })
})

describe('recovery ranking (the guidance)', () => {
  test('verified restorable first, then receipt-less; forensic, fs-only and damaged never recommended', () => {
    const good = receipt()
    const entries = [
      classifyBackupCatalogEntry(facts('pre-migration-unknown-29-z.tar.gz', { mtimeMs: NOW })),
      classifyBackupCatalogEntry(facts('pre-restore-fs-9.tar.gz', { mtimeMs: NOW - 1 })),
      classifyBackupCatalogEntry(
        facts('agent-workflow-truncated.tar.gz', {
          mtimeMs: NOW - 2,
          check: {
            checkVersion: 1,
            fileName: 'agent-workflow-truncated.tar.gz',
            sizeBytes: 100,
            mtimeMs: NOW - 2,
            result: 'damaged',
            archiveDigest: null,
            error: 'unexpected end of file',
            checkedAt: NOW,
          },
        }),
      ),
      classifyBackupCatalogEntry(facts('agent-workflow-legacy.tar.gz', { mtimeMs: NOW - 3 })),
      classifyBackupCatalogEntry(facts(good.fileName, { receipt: good })),
    ]
    const ranked = rankRecoveryCandidates(entries)
    expect(ranked.recommended?.name).toBe(good.fileName)
    expect(ranked.verified.map((entry) => entry.name)).toEqual([good.fileName])
    expect(ranked.unreceipted.map((entry) => entry.name)).toEqual(['agent-workflow-legacy.tar.gz'])
    expect(ranked.notRestorable.map((entry) => entry.name).sort()).toEqual([
      'agent-workflow-truncated.tar.gz',
      'pre-migration-unknown-29-z.tar.gz',
      'pre-restore-fs-9.tar.gz',
    ])
    // Without a verified one, the newest receipt-less archive is recommended; with neither, nothing.
    expect(rankRecoveryCandidates(entries.slice(0, 4)).recommended?.name).toBe(
      'agent-workflow-legacy.tar.gz',
    )
    expect(rankRecoveryCandidates(entries.slice(0, 3)).recommended).toBeNull()
  })
})

describe('retention on the catalog (research P3)', () => {
  test('a truncated newer manual archive no longer pushes out the good one', () => {
    const truncated = classifyBackupCatalogEntry(
      facts('agent-workflow-newer.tar.gz', {
        mtimeMs: NOW,
        check: {
          checkVersion: 1,
          fileName: 'agent-workflow-newer.tar.gz',
          sizeBytes: 100,
          mtimeMs: NOW,
          result: 'damaged',
          archiveDigest: null,
          error: 'unexpected end of file',
          checkedAt: NOW,
        },
      }),
    )
    const good = classifyBackupCatalogEntry(
      facts('agent-workflow-older.tar.gz', { mtimeMs: NOW - DAY }),
    )
    const decision = decideBackupRetention([truncated, good], {
      count: 7,
      days: 30,
      now: NOW,
      protectedKeepCount: 1,
    })
    expect(decision.delete).toEqual([])
    expect(decision.keep).toEqual(['agent-workflow-older.tar.gz'])
    expect(decision.excluded).toEqual(['agent-workflow-newer.tar.gz'])
  })

  test("receipt time orders the families (a copied archive's new mtime does not make it newest)", () => {
    const older = receipt({ fileName: 'agent-workflow-a.tar.gz', createdAt: NOW - 3 * DAY })
    const newer = receipt({
      fileName: 'agent-workflow-b.tar.gz',
      createdAt: NOW - DAY,
      backupId: 'bkp_01KD00000000000000000000AC',
    })
    const decision = decideBackupRetention(
      [
        classifyBackupCatalogEntry(facts(older.fileName, { receipt: older, mtimeMs: NOW })),
        classifyBackupCatalogEntry(
          facts(newer.fileName, { receipt: newer, mtimeMs: NOW - 5 * DAY }),
        ),
      ],
      { count: 7, days: 30, now: NOW, protectedKeepCount: 1 },
    )
    expect(decision.delete).toEqual(['agent-workflow-a.tar.gz'])
  })

  test('never the last archive that is not damaged', () => {
    const decision = decideBackupRetention(
      [classifyBackupCatalogEntry(facts('scheduled-old.tar.gz', { mtimeMs: NOW - 999 * DAY }))],
      { count: 0, days: 1, now: NOW },
    )
    expect(decision.delete).toEqual([])
  })
})

describe('forensic dedupe (research P2b), attempts, the sweep rule', () => {
  test('a forensic copy of the same database (size, mtime, digest) is found; another digest is not', () => {
    const existing = receipt({
      kind: 'pre-migration',
      fileName: 'pre-migration-unknown-29-x.tar.gz',
      sourceIntegrity: 'failed',
      source: { sizeBytes: 4096, mtimeMs: 7, digest: DIGEST },
    })
    const candidates = forensicCandidates([existing, receipt()], { sizeBytes: 4096, mtimeMs: 7 })
    expect(candidates).toEqual([existing])
    expect(forensicDuplicateOf(candidates, DIGEST)).toBe(existing)
    expect(forensicDuplicateOf(candidates, `sha256:${'b'.repeat(64)}`)).toBeNull()
    expect(forensicCandidates([existing], { sizeBytes: 4096, mtimeMs: 8 })).toEqual([])
  })

  test('a resumed restore reuses only the verified safety copies of its current acceptance (design gate N5)', () => {
    const copy = (overrides: Partial<BackupReceipt>) =>
      receipt({
        kind: 'pre-restore',
        restoreOperationId: 'dbm_restore_aa',
        fileName: 'pre-restore-2026-12-17T00-00-00-000.tar.gz',
        createdAt: NOW - 10,
        ...overrides,
      })
    const ours = copy({})
    const newer = copy({
      fileName: 'pre-restore-2026-12-17T00-00-00-005.tar.gz',
      createdAt: NOW - 5,
    })
    const verified = new Set([ours.fileName, newer.fileName])
    const input = {
      restoreOperationId: 'dbm_restore_aa',
      acceptedAt: NOW - 100,
      kind: 'pre-restore',
    } as const
    expect(reusableSafetyCopy([ours, newer], verified, input)).toEqual(newer)
    // The same identity accepted again after a cancel: copies from before the new acceptance are stale.
    expect(reusableSafetyCopy([ours, newer], verified, { ...input, acceptedAt: NOW })).toBeNull()
    // A copy taken in the same millisecond as the acceptance belongs to it (copies follow their acceptance).
    expect(
      reusableSafetyCopy([newer], verified, { ...input, acceptedAt: newer.createdAt }),
    ).toEqual(newer)
    // Another operation, another kind, or a copy that is not verified in the catalog (damaged) is never reused.
    expect(
      reusableSafetyCopy([ours], verified, { ...input, restoreOperationId: 'dbm_restore_bb' }),
    ).toBeNull()
    expect(reusableSafetyCopy([ours], verified, { ...input, kind: 'pre-restore-fs' })).toBeNull()
    expect(reusableSafetyCopy([ours], new Set<string>(), input)).toBeNull()
  })

  test('attempt records keep the newest 50; the interrupted phase follows the staged files', () => {
    const ids = Array.from(
      { length: ATTEMPT_RECORDS_KEPT + 3 },
      (_, index) => `bkp_01KD${String(index).padStart(22, '0')}`,
    )
    expect(attemptRecordsToDrop(ids)).toEqual(ids.slice(0, 3).reverse())
    expect(interruptedPhase({ archive: false, receipt: false })).toBe('staged')
    expect(interruptedPhase({ archive: true, receipt: false })).toBe('archived')
    expect(interruptedPhase({ archive: true, receipt: true })).toBe('verified')
    expect(decideGoneStaging({ receipt: true, published: true })).toBe('roll-forward')
    expect(decideGoneStaging({ receipt: true, published: false })).toBe('discard')
    expect(decideGoneStaging({ receipt: false, published: false })).toBe('discard')
  })

  test('only a dead writer on this host (never this process) or 24 h of silence makes a temporary stale', () => {
    const alive = new Set([42])
    const self = { pid: 7, host: 'here', now: NOW, isProcessAlive: (pid: number) => alive.has(pid) }
    const fresh = NOW - 1000
    expect(temporaryWriterGone({ pid: 41, host: 'here', lastChangedMs: fresh }, self)).toBe(true)
    expect(temporaryWriterGone({ pid: 42, host: 'here', lastChangedMs: fresh }, self)).toBe(false)
    expect(temporaryWriterGone({ pid: 7, host: 'here', lastChangedMs: fresh }, self)).toBe(false)
    expect(temporaryWriterGone({ pid: 41, host: 'elsewhere', lastChangedMs: fresh }, self)).toBe(
      false,
    )
    expect(temporaryWriterGone({ pid: null, host: null, lastChangedMs: fresh }, self)).toBe(false)
    expect(temporaryWriterGone({ pid: 41, host: null, lastChangedMs: fresh }, self)).toBe(true)
    const stale = NOW - STALE_TEMPORARY_AGE_MS - 1
    expect(temporaryWriterGone({ pid: 42, host: 'elsewhere', lastChangedMs: stale }, self)).toBe(
      true,
    )
    expect(temporaryWriterGone({ pid: 7, host: 'here', lastChangedMs: stale }, self)).toBe(true)
  })
})
