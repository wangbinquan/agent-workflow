// RFC-716 (RFC-294 W9-E, second batch) — the backup publication protocol and the sweep
// (`infrastructure/local/backupPublication.ts`, platform's `readBackTarGz` / `publishNoClobber`):
//   - the read-back walks the headers every platform's tar writes (ustar prefix, pax, GNU long names, base-256 sizes,
//     macOS AppleDouble members) and catches a flipped byte and a truncation (research P13 / P14: `tar -t` does not);
//   - a staged archive that fails its read-back (injected) is not published and leaves a `failed` attempt record (AC-2);
//   - publication never overwrites: a taken name gets `-<n>`; without hard links it checks, then renames;
//   - the receipt's digest is the file's sha-256 (a restore operation's `artifactDigest` for the same file);
//   - the sweep: a gone writer's staging is discarded and recorded `interrupted`, or rolled forward when its archive
//     already reached the final name; pid, host and 24 h rules; RFC-715's restore temporaries; the upload area only
//     under the daemon lock; orphan receipts. Locks research P1 / P3b (nothing cleaned, nothing recorded). One leftover
//     that cannot be dealt with does not keep the ones after it, and the result names it (RFC-747).
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { tarGz } from '@/platform/persistence/archive'
import {
  archiveInventoryOf,
  compareArchiveInventory,
  readBackTarGz,
} from '@/platform/persistence/archiveReadBack'
import { publishNoClobber } from '@/platform/persistence/archivePublication'
import {
  BackupAttemptSchema,
  BackupReceiptSchema,
} from '@/modules/system-operations/domain/backupOperation'
import type { BackupPublicationRequest } from '@/modules/system-operations/application/ports/backupOperations'
import {
  currentBackupWriter,
  publishBackup,
  readAttemptRecords,
  sweepBackupTemporaries,
} from '@/modules/system-operations/infrastructure/local/backupPublication'
import { restoreArtifactFacts } from '@/modules/system-operations/infrastructure/local/fileRestoreOperationJournal'
import { failedPostgresqlQuery } from './helpers/failedQuery'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function tmp(prefix = 'rfc716-pub-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** A pid that existed and has exited (a writer that died). */
async function deadPid(): Promise<number> {
  const child = Bun.spawn(['true'])
  await child.exited
  return child.pid
}

let sequence = 0
function backupId(): string {
  sequence += 1
  return `bkp_01KD${String(Date.now()).padStart(14, '0')}${String(sequence).padStart(8, '0')}`
}

function request(
  overrides: Partial<BackupPublicationRequest> & Pick<BackupPublicationRequest, 'assemble'>,
): BackupPublicationRequest {
  return {
    backupId: backupId(),
    kind: 'manual',
    fileStem: 'agent-workflow',
    stamp: 'iso',
    createdAt: 1_800_000_000_000,
    provider: 'sqlite',
    request: { origin: 'cli', requestId: null },
    source: { generationId: null, pointerDigest: null },
    restoreOperationId: null,
    ...overrides,
  }
}

const summary = {
  manifest: null,
  members: { db: true, config: false, skillsFiles: 1, workflows: 0, worktrees: null },
  snapshotAt: null,
  sourceIntegrity: null,
  source: null,
  migration: null,
  pairedWith: null,
} as const

async function assembleFixture(root: string): Promise<typeof summary> {
  writeFileSync(join(root, 'db.sqlite'), 'database-bytes')
  writeFileSync(join(root, 'manifest.json'), '{"manifestVersion":1}')
  mkdirSync(join(root, 'skills', 'demo'), { recursive: true })
  writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), 'skill body '.repeat(2000))
  return summary
}

const noCheckpoint = async () => undefined

function stagingOf(appHome: string): string {
  const staging = readdirSync(join(appHome, 'backups')).find((name) => name.startsWith('.staging-'))
  if (staging === undefined) throw new Error('no staging directory')
  return join(appHome, 'backups', staging)
}

describe('platform read-back (one pass: gunzip, sha-256, tar headers)', () => {
  test('long names (pax / ustar prefix), nested directories and the manifest bytes are read back', async () => {
    const root = tmp()
    const source = join(root, 'source')
    const deep = join(source, 'd'.repeat(120), 'e'.repeat(90))
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(deep, `${'f'.repeat(110)}.txt`), 'long')
    writeFileSync(join(source, 'manifest.json'), '{"ok":true}')
    writeFileSync(join(source, 'empty'), '')
    const archive = join(root, 'a.tar.gz')
    await tarGz(source, archive)
    const readBack = await readBackTarGz(archive, { capture: (path) => path === 'manifest.json' })
    expect(compareArchiveInventory(archiveInventoryOf(source), readBack.entries)).toEqual([])
    expect(readBack.captured.get('manifest.json')?.toString()).toBe('{"ok":true}')
    expect(readBack.digest).toBe((await restoreArtifactFacts(archive)).digest)
    expect(readBack.sizeBytes).toBe(statSync(archive).size)
  })

  test('GNU long-name records and base-256 sizes are walked (synthetic GNU tar stream)', async () => {
    const block = (fields: { name: string; size: number; type: string; base256?: boolean }) => {
      const header = Buffer.alloc(512, 0)
      header.write(fields.name.slice(0, 99), 0, 'utf8')
      header.write('0000644\0', 100)
      header.write('0000000\0', 108)
      header.write('0000000\0', 116)
      if (fields.base256) {
        header[124] = 0x80
        header.writeUIntBE(fields.size, 136 - 6, 6)
      } else header.write(`${fields.size.toString(8).padStart(11, '0')}\0`, 124)
      header.write('00000000000\0', 136)
      header.write(fields.type, 156)
      header.write('ustar  \0', 257)
      header.fill(32, 148, 156)
      let sum = 0
      for (const byte of header) sum += byte
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
      return header
    }
    const pad = (data: Buffer) =>
      Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
    const longName = `./${'g'.repeat(150)}/file.txt`
    const body = Buffer.from('gnu tar payload')
    const tar = Buffer.concat([
      block({ name: '././@LongLink', size: longName.length + 1, type: 'L' }),
      pad(Buffer.from(`${longName}\0`)),
      block({ name: 'ignored', size: body.length, type: '0', base256: true }),
      pad(body),
      Buffer.alloc(1024),
    ])
    const root = tmp()
    const archive = join(root, 'gnu.tar.gz')
    writeFileSync(archive, gzipSync(tar))
    const readBack = await readBackTarGz(archive)
    expect([...readBack.entries]).toEqual([
      [`${'g'.repeat(150)}/file.txt`, { type: 'file', size: body.length }],
    ])
  })

  test('a flipped byte and a truncation fail the read-back (tar -t misses the flip)', async () => {
    const root = tmp()
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(
      join(source, 'blob'),
      Buffer.from(crypto.getRandomValues(new Uint8Array(200_000))),
    )
    const archive = join(root, 'a.tar.gz')
    await tarGz(source, archive)
    const bytes = readFileSync(archive)
    const flipped = Buffer.from(bytes)
    flipped[Math.floor(bytes.length / 2)] = flipped[Math.floor(bytes.length / 2)]! ^ 0x01
    writeFileSync(join(root, 'flipped.tar.gz'), flipped)
    writeFileSync(join(root, 'truncated.tar.gz'), bytes.subarray(0, Math.floor(bytes.length / 3)))
    await expect(readBackTarGz(join(root, 'flipped.tar.gz'))).rejects.toThrow('not intact')
    await expect(readBackTarGz(join(root, 'truncated.tar.gz'))).rejects.toThrow('not intact')
  })

  test('the inventory comparison reports a missing, a resized and an unexpected entry; AppleDouble is tolerated', () => {
    const staged = new Map([
      ['a', { type: 'file' as const, size: 3 }],
      ['b', { type: 'file' as const, size: 4 }],
      ['d', { type: 'directory' as const, size: 0 }],
    ])
    const archived = new Map([
      ['a', { type: 'file' as const, size: 9 }],
      ['._a', { type: 'file' as const, size: 151 }],
      ['x', { type: 'file' as const, size: 1 }],
      ['d', { type: 'directory' as const, size: 0 }],
    ])
    expect(compareArchiveInventory(staged, archived)).toEqual([
      'a: 9 bytes in the archive, 3 staged',
      'missing from the archive: b',
      'not staged but in the archive: x',
    ])
  })
})

describe('no-clobber publication', () => {
  test('a taken name is reported, never replaced; without hard links it checks, then renames', () => {
    const root = tmp()
    writeFileSync(join(root, 'staged'), 'new')
    writeFileSync(join(root, 'taken'), 'old')
    expect(publishNoClobber(join(root, 'staged'), join(root, 'taken'))).toBe('exists')
    expect(readFileSync(join(root, 'taken'), 'utf8')).toBe('old')
    expect(publishNoClobber(join(root, 'staged'), join(root, 'free'))).toBe('linked')
    expect(statSync(join(root, 'free')).ino).toBe(statSync(join(root, 'staged')).ino)
    const noLinks = () => {
      throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
    }
    expect(publishNoClobber(join(root, 'staged'), join(root, 'taken'), noLinks)).toBe('exists')
    expect(publishNoClobber(join(root, 'staged'), join(root, 'moved'), noLinks)).toBe('renamed')
    expect(existsSync(join(root, 'staged'))).toBe(false)
    expect(readFileSync(join(root, 'moved'), 'utf8')).toBe('new')
    expect(() =>
      publishNoClobber(join(root, 'moved'), join(root, 'other'), () => {
        throw Object.assign(new Error('io'), { code: 'EIO' })
      }),
    ).toThrow('io')
  })
})

describe('publishBackup', () => {
  test('publishes under the final name with a receipt whose digest is the restore artifactDigest', async () => {
    const appHome = tmp()
    const published = await publishBackup(
      appHome,
      request({ assemble: assembleFixture, request: { origin: 'http', requestId: 'req-1' } }),
      noCheckpoint,
    )
    expect(published.path).toBe(
      join(appHome, 'backups', 'agent-workflow-2027-01-15T08-00-00-000.tar.gz'),
    )
    const receipt = BackupReceiptSchema.parse(
      JSON.parse(readFileSync(`${published.path}.receipt.json`, 'utf8')),
    )
    expect(receipt).toEqual(published.receipt)
    expect(receipt.archiveDigest).toBe((await restoreArtifactFacts(published.path)).digest)
    expect(receipt.sizeBytes).toBe(statSync(published.path).size)
    expect(receipt.request).toEqual({ origin: 'http', requestId: 'req-1' })
    expect(receipt.members.entries).toBeGreaterThanOrEqual(5)
    expect(receipt.verification.result).toBe('ok')
    expect(readdirSync(join(appHome, 'backups')).filter((name) => name.startsWith('.'))).toEqual([])
  })

  test('a name taken in the same millisecond gets a -<n> suffix; both archives survive', async () => {
    const appHome = tmp()
    const first = await publishBackup(appHome, request({ assemble: assembleFixture }), noCheckpoint)
    const second = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      noCheckpoint,
    )
    expect(second.path).toBe(first.path.replace(/\.tar\.gz$/, '-1.tar.gz'))
    expect(second.receipt.fileName).toBe('agent-workflow-2027-01-15T08-00-00-000-1.tar.gz')
    expect(existsSync(first.path) && existsSync(second.path)).toBe(true)
    expect(first.receipt.archiveDigest).not.toBe('')
  })

  test('a name taken between the choice and the link (a concurrent writer) is never overwritten; -<n> is used', async () => {
    const appHome = tmp()
    const planted = join(appHome, 'backups', 'agent-workflow-2027-01-15T08-00-00-000.tar.gz')
    const result = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        // The name was free when it was chosen; another writer takes it before the link.
        if (point === 'backup-receipt-staged' && !existsSync(planted))
          writeFileSync(planted, 'another writer')
      },
    )
    expect(readFileSync(planted, 'utf8')).toBe('another writer')
    expect(result.path).toBe(planted.replace(/\.tar\.gz$/, '-1.tar.gz'))
    expect(result.receipt.fileName).toBe('agent-workflow-2027-01-15T08-00-00-000-1.tar.gz')
    expect(
      BackupReceiptSchema.parse(JSON.parse(readFileSync(`${result.path}.receipt.json`, 'utf8')))
        .archiveDigest,
    ).toBe(result.receipt.archiveDigest)
    expect(existsSync(`${planted}.receipt.json`)).toBe(false)
  })

  test('a flipped byte between tar and read-back: not published, a failed attempt is recorded (AC-2)', async () => {
    const appHome = tmp()
    const failure = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        if (point !== 'backup-archived') return
        const archive = join(stagingOf(appHome), 'archive.tar.gz')
        const bytes = readFileSync(archive)
        bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0x01
        writeFileSync(archive, bytes)
      },
    ).then(
      () => null,
      (error: Error) => error,
    )
    expect(failure?.message).toContain('archive is not intact')
    const names = readdirSync(join(appHome, 'backups'))
    expect(names.filter((name) => name.endsWith('.tar.gz'))).toEqual([])
    expect(names.filter((name) => name.startsWith('.staging-'))).toEqual([])
    const [record] = readAttemptRecords(appHome)
    expect(record).toMatchObject({ outcome: 'failed', phase: 'archived', kind: 'manual' })
  })

  // RFC-294 AC-17 (2026-12-22): the record kept the statement as the reason, under the code `backup-failed`.
  test("a query that fails while the members are gathered is recorded with the database's own code and reason", async () => {
    const appHome = tmp()
    const reason = 'permission denied for table tasks'
    const assemble = async () => {
      throw failedPostgresqlQuery('42501', reason)
    }
    await expect(publishBackup(appHome, request({ assemble }), noCheckpoint)).rejects.toThrow(
      'Failed query',
    )
    expect(readAttemptRecords(appHome)[0]).toMatchObject({
      outcome: 'failed',
      error: { code: '42501', message: reason },
    })
  })

  test('an archive missing a staged entry fails the inventory comparison', async () => {
    const appHome = tmp()
    const failure = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        if (point !== 'backup-archived') return
        const staging = stagingOf(appHome)
        const other = join(staging, 'other')
        mkdirSync(other)
        writeFileSync(join(other, 'db.sqlite'), 'database-bytes')
        await tarGz(other, join(staging, 'archive.tar.gz'))
      },
    ).then(
      () => null,
      (error: Error) => error,
    )
    expect(failure).toMatchObject({ code: 'backup-read-back-failed' })
    expect(failure?.message).toContain('missing from the archive: manifest.json')
    expect(readAttemptRecords(appHome)[0]).toMatchObject({
      outcome: 'failed',
      error: { code: 'backup-read-back-failed' },
    })
  })

  test('an archive whose manifest bytes differ (same names and sizes) fails the manifest comparison', async () => {
    const appHome = tmp()
    const failure = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        if (point !== 'backup-archived') return
        const staging = stagingOf(appHome)
        // Same entries and sizes as the staged root; only the manifest's bytes differ.
        const other = join(staging, 'other')
        mkdirSync(join(other, 'skills', 'demo'), { recursive: true })
        writeFileSync(join(other, 'db.sqlite'), 'database-bytes')
        writeFileSync(join(other, 'manifest.json'), '{"manifestVersion":2}')
        writeFileSync(join(other, 'skills', 'demo', 'SKILL.md'), 'skill body '.repeat(2000))
        await tarGz(other, join(staging, 'archive.tar.gz'))
      },
    ).then(
      () => null,
      (error: Error) => error,
    )
    expect(failure).toMatchObject({ code: 'backup-read-back-failed' })
    expect(failure?.message).toBe(
      'backup read-back failed: manifest.json differs from the staged manifest',
    )
  })

  test('the attempt records stay bounded to the newest 50', async () => {
    const appHome = tmp()
    for (let index = 0; index < 52; index++)
      await publishBackup(
        appHome,
        request({
          assemble: async () => {
            throw new Error(`fail ${index}`)
          },
        }),
        noCheckpoint,
      ).catch(() => undefined)
    expect(readdirSync(join(appHome, 'backups', '.attempts'))).toHaveLength(50)
  })
})

/** A staging directory as a killed writer leaves it (attempt.json naming `pid` on `host`). */
function stagedAttempt(
  appHome: string,
  input: { readonly pid: number; readonly host?: string; readonly id?: string },
): string {
  const id = input.id ?? backupId()
  const staging = join(appHome, 'backups', `.staging-${id}-${input.pid}`)
  mkdirSync(join(staging, 'root'), { recursive: true })
  writeFileSync(join(staging, 'root', 'db.sqlite'), 'x')
  writeFileSync(
    join(staging, 'attempt.json'),
    JSON.stringify(
      BackupAttemptSchema.parse({
        attemptVersion: 1,
        backupId: id,
        kind: 'scheduled',
        provider: 'sqlite',
        fileName: 'scheduled-2027-01-15T08-00-00-000.tar.gz',
        startedAt: 1_800_000_000_000,
        writer: {
          ...currentBackupWriter(),
          pid: input.pid,
          host: input.host ?? currentBackupWriter().host,
        },
        request: { origin: 'scheduled', requestId: null },
        source: { generationId: null, pointerDigest: null },
        restoreOperationId: null,
      }),
    ),
  )
  return staging
}

/** A valid staged receipt for the archive in `staging` (what the publication writes before its link). */
async function writeStagedReceipt(staging: string, fileName: string): Promise<void> {
  const attempt = BackupAttemptSchema.parse(
    JSON.parse(readFileSync(join(staging, 'attempt.json'), 'utf8')),
  )
  const readBack = await readBackTarGz(join(staging, 'archive.tar.gz'))
  writeFileSync(
    join(staging, 'receipt.json'),
    JSON.stringify(
      BackupReceiptSchema.parse({
        receiptVersion: 1,
        backupId: attempt.backupId,
        kind: 'scheduled',
        provider: 'sqlite',
        fileName,
        createdAt: 1,
        sizeBytes: readBack.sizeBytes,
        archiveDigest: readBack.digest,
        manifestDigest: null,
        manifest: null,
        members: {
          entries: 1,
          db: false,
          config: false,
          skillsFiles: 0,
          workflows: null,
          worktrees: null,
        },
        times: { startedAt: 1, snapshotAt: null, archivedAt: 1, verifiedAt: 1, publishedAt: 1 },
        writer: attempt.writer,
        request: attempt.request,
        verification: { method: 'gunzip-sha256-tar-inventory', result: 'ok', entries: 1 },
        sourceIntegrity: null,
        source: null,
        migration: null,
        restoreOperationId: null,
        pairedWith: null,
      }),
    ),
  )
}

async function stagedArchive(staging: string, root: string): Promise<void> {
  const source = join(root, `src-${crypto.randomUUID()}`)
  mkdirSync(source)
  writeFileSync(join(source, 'f'), 'f')
  await tarGz(source, join(staging, 'archive.tar.gz'))
}

describe('sweepBackupTemporaries', () => {
  test("a dead writer's staging is removed and recorded interrupted (research P1 / P3b)", async () => {
    const appHome = tmp()
    const dead = await deadPid()
    const staging = stagedAttempt(appHome, { pid: dead })
    writeFileSync(join(staging, 'archive.tar.gz'), 'partial')
    const result = sweepBackupTemporaries(appHome, { underDaemonLock: false })
    expect(result).toMatchObject({ interrupted: 1, rolledForward: 0 })
    expect(existsSync(staging)).toBe(false)
    expect(readAttemptRecords(appHome)[0]).toMatchObject({
      outcome: 'interrupted',
      phase: 'archived',
      kind: 'scheduled',
      error: { code: 'backup-interrupted' },
    })
  })

  test('a live writer, this process, another host and a fresh pid-less staging are left alone', async () => {
    const appHome = tmp()
    const live = stagedAttempt(appHome, { pid: process.ppid })
    const self = stagedAttempt(appHome, { pid: process.pid })
    const remote = stagedAttempt(appHome, { pid: await deadPid(), host: 'another-host' })
    const unknown = join(appHome, 'backups', `.staging-${backupId()}-${await deadPid()}`)
    mkdirSync(unknown) // killed between mkdir and attempt.json: no host recorded → only the age rule
    const result = sweepBackupTemporaries(appHome, { underDaemonLock: true })
    expect(result.live).toBe(4)
    for (const path of [live, self, remote, unknown]) expect(existsSync(path)).toBe(true)
    // …until 24 h without a change (the sweep's clock moves; a status change cannot be set back, so the files cannot
    // be made old).
    const later = Date.now() + 25 * 60 * 60 * 1000
    expect(
      sweepBackupTemporaries(appHome, { underDaemonLock: false, now: later }).interrupted,
    ).toBe(4)
    for (const path of [live, self, remote, unknown]) expect(existsSync(path)).toBe(false)
  })

  test('RFC-747: a leftover that cannot be removed is named, and the ones after it are removed', async () => {
    const appHome = tmp()
    const attempts = join(appHome, 'backups', '.attempts')
    mkdirSync(attempts, { recursive: true })
    // 50 records are kept, so the two oldest of these go, the older one last. A folder in the place of a record cannot be
    // removed as one.
    const ids = Array.from({ length: 52 }, backupId)
    const stuck = `${ids[1]}.json`
    mkdirSync(join(attempts, stuck))
    for (const id of ids)
      if (`${id}.json` !== stuck) writeFileSync(join(attempts, `${id}.json`), '{}')
    const restore = join(appHome, `.skills.restore-${await deadPid()}.tmp`)
    mkdirSync(restore)

    const result = sweepBackupTemporaries(appHome, { underDaemonLock: false })
    expect(result.failure?.piece).toBe(join('backups', '.attempts', stuck))
    expect(readdirSync(attempts).sort()).toEqual(ids.slice(1).map((id) => `${id}.json`))
    expect(existsSync(restore)).toBe(false)
    expect(result.removed).toBe(1)
  })

  // Implementation gate SF1: `tar -x` puts the archive's times on what it extracts (GNU tar on the extraction root too),
  // so a fresh extract of a two-day-old backup used to look 24 h idle — the sweep removed the plan / validate / classify /
  // inspect / verify directory of a live command (the sweeper's own included). Its status-change times are fresh.
  test("an extract carrying an old archive's times is not stale while its writer lives", async () => {
    const appHome = tmp()
    const backups = join(appHome, 'backups')
    const old = (Date.now() - 48 * 60 * 60 * 1000) / 1000
    const extract = (name: string) => {
      const path = join(backups, name)
      mkdirSync(join(path, 'skills', 'a'), { recursive: true })
      writeFileSync(join(path, 'skills', 'a', 'SKILL.md'), 'a')
      writeFileSync(join(path, 'db.sqlite'), 'db')
      // What GNU tar leaves behind: every entry and the root carry the archive's (old) times.
      for (const entry of ['skills/a/SKILL.md', 'skills/a', 'skills', 'db.sqlite'])
        utimesSync(join(path, entry), old, old)
      utimesSync(path, old, old)
      return path
    }
    const live = [
      extract(`.classify-${process.pid}-0123456789abcdef`),
      extract(`.plan-1700000000000-${process.ppid}`),
      extract(`.stage-validate-1700000000000-${process.pid}`),
      extract(`.logical-inspect-${process.ppid}-0123456789abcdef`),
      extract(`.verify-${process.pid}-0123456789abcdef`),
    ]
    const result = sweepBackupTemporaries(appHome, { underDaemonLock: true })
    expect(result.removed).toBe(0)
    expect(result.live).toBe(live.length)
    for (const path of live) expect(existsSync(path)).toBe(true)
  })

  test('an archive that reached its final name before the receipt moved is rolled forward', async () => {
    const appHome = tmp()
    const published = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        if (point === 'backup-published') throw new Error('killed after the commit point')
      },
    ).then(
      () => null,
      (error: Error) => error,
    )
    expect(published?.message).toContain('killed after the commit point')
    const staging = stagingOf(appHome)
    const attempt = JSON.parse(readFileSync(join(staging, 'attempt.json'), 'utf8'))
    // The writer died: rewrite its pid to one that exited (the staging name keeps its own pid; attempt.json decides).
    attempt.writer.pid = await deadPid()
    writeFileSync(join(staging, 'attempt.json'), JSON.stringify(attempt))
    const archive = join(appHome, 'backups', 'agent-workflow-2027-01-15T08-00-00-000.tar.gz')
    expect(existsSync(archive)).toBe(true)
    expect(existsSync(`${archive}.receipt.json`)).toBe(false)
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false })).toMatchObject({
      rolledForward: 1,
      interrupted: 0,
    })
    const receipt = BackupReceiptSchema.parse(
      JSON.parse(readFileSync(`${archive}.receipt.json`, 'utf8')),
    )
    expect(receipt.archiveDigest).toBe((await restoreArtifactFacts(archive)).digest)
    expect(existsSync(staging)).toBe(false)
  })

  // Implementation gate nit: once the receipt is beside the archive the backup is published and described — a failure
  // (or a kill) while cleaning up its staging no longer fails the backup, and the sweep removes the leftover staging
  // without recording an `interrupted` attempt for a backup that exists.
  test('a cleanup failure after the receipt is in place keeps the backup; the leftover staging is not an interrupted attempt', async () => {
    const appHome = tmp()
    const published = await publishBackup(
      appHome,
      request({ assemble: assembleFixture }),
      async (point) => {
        if (point === 'backup-receipt-published') throw new Error('killed while cleaning up')
      },
    )
    expect(existsSync(published.path)).toBe(true)
    expect(existsSync(`${published.path}.receipt.json`)).toBe(true)
    const staging = stagingOf(appHome)
    expect(existsSync(staging)).toBe(true)
    const attempt = JSON.parse(readFileSync(join(staging, 'attempt.json'), 'utf8'))
    attempt.writer.pid = await deadPid()
    writeFileSync(join(staging, 'attempt.json'), JSON.stringify(attempt))
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false })).toMatchObject({
      removed: 1,
      interrupted: 0,
      rolledForward: 0,
    })
    expect(existsSync(staging)).toBe(false)
    expect(readAttemptRecords(appHome)).toEqual([])
    expect(existsSync(published.path)).toBe(true)
  })

  test('a staged receipt whose archive never reached its name (killed before the link) is discarded', async () => {
    const appHome = tmp()
    const staging = stagedAttempt(appHome, { pid: await deadPid() })
    await stagedArchive(staging, appHome)
    await writeStagedReceipt(staging, 'scheduled-2027-01-15T08-00-00-000.tar.gz')
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false })).toMatchObject({
      rolledForward: 0,
      interrupted: 1,
    })
    expect(
      readdirSync(join(appHome, 'backups')).filter((name) => name.endsWith('.tar.gz')),
    ).toEqual([])
    expect(readAttemptRecords(appHome)[0]).toMatchObject({
      outcome: 'interrupted',
      phase: 'verified',
    })
  })

  test('a final name held by ANOTHER archive is not claimed by a staged receipt', async () => {
    const appHome = tmp()
    const staging = stagedAttempt(appHome, { pid: await deadPid() })
    await stagedArchive(staging, appHome)
    await writeStagedReceipt(staging, 'scheduled-2027-01-15T08-00-00-000.tar.gz')
    const other = join(appHome, 'backups', 'scheduled-2027-01-15T08-00-00-000.tar.gz')
    writeFileSync(other, readFileSync(join(staging, 'archive.tar.gz'))) // same size, different inode
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false })).toMatchObject({
      rolledForward: 0,
      interrupted: 1,
    })
    expect(existsSync(`${other}.receipt.json`)).toBe(false)
  })

  test('pid-named temporaries, legacy names by age, RFC-715 restore temporaries, orphan receipts, uploads', async () => {
    const appHome = tmp()
    const backups = join(appHome, 'backups')
    mkdirSync(backups, { recursive: true })
    const dead = await deadPid()
    const make = (path: string) => {
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'x'), 'x')
      return path
    }
    const gone = [
      make(join(backups, `.plan-1700000000000-${dead}`)),
      make(join(backups, `.stage-validate-1700000000000-${dead}`)),
      make(join(backups, `.classify-${dead}-0123456789abcdef`)),
      make(join(backups, `.logical-inspect-${dead}-0123456789abcdef`)),
      make(join(appHome, `.skills.restore-${dead}.tmp`)),
    ]
    // Legacy pid-less names (older binaries): only 24 h without a change makes them stale.
    const legacy = [
      make(join(backups, '.staging-2026-01-01T00-00-00-000')),
      make(join(backups, '.raw-staging-pre-migration-28-29-2026-01-01T00-00-00-000')),
      make(join(backups, `.logical-inspect-dbm_restore_inspect_${'a'.repeat(32)}-uuid`)),
    ]
    const kept = [make(join(backups, `.plan-1700000000000-${process.pid}`)), ...legacy]
    writeFileSync(join(appHome, `config.json.${crypto.randomUUID()}.restore-tmp`), '{}')
    writeFileSync(join(appHome, `config.json.restore-${dead}-${crypto.randomUUID()}.tmp`), '{}')
    writeFileSync(join(backups, 'gone.tar.gz.receipt.json'), '{}')
    writeFileSync(join(backups, 'gone.tar.gz.check.json'), '{}')
    writeFileSync(join(backups, 'kept.tar.gz'), 'x')
    writeFileSync(join(backups, 'kept.tar.gz.receipt.json'), '{}')
    mkdirSync(join(appHome, '.restore-upload'))
    writeFileSync(join(appHome, '.restore-upload', 'upload-01KD.tar.gz'), 'u')

    const withoutLock = sweepBackupTemporaries(appHome, { underDaemonLock: false })
    expect(withoutLock.uploads).toBe(0)
    expect(existsSync(join(appHome, '.restore-upload', 'upload-01KD.tar.gz'))).toBe(true)
    // RFC-715's pid-less config temporary is only swept under the daemon lock (or by age).
    expect(readdirSync(appHome).filter((name) => name.endsWith('.restore-tmp'))).toHaveLength(1)
    for (const path of gone) expect(existsSync(path)).toBe(false)
    for (const path of kept) expect(existsSync(path)).toBe(true)
    expect(readdirSync(appHome).filter((name) => name.startsWith('config.json.restore-'))).toEqual(
      [],
    )
    expect(existsSync(join(backups, 'gone.tar.gz.receipt.json'))).toBe(false)
    expect(existsSync(join(backups, 'gone.tar.gz.check.json'))).toBe(false)
    expect(existsSync(join(backups, 'kept.tar.gz.receipt.json'))).toBe(true)

    const withLock = sweepBackupTemporaries(appHome, { underDaemonLock: true })
    expect(withLock.uploads).toBe(1)
    expect(readdirSync(join(appHome, '.restore-upload'))).toEqual([])
    expect(readdirSync(appHome).filter((name) => name.endsWith('.restore-tmp'))).toEqual([])
    for (const path of legacy) expect(existsSync(path)).toBe(true)

    // A day later the legacy names are stale; this process's own fresh temporary would be too.
    sweepBackupTemporaries(appHome, {
      underDaemonLock: false,
      now: Date.now() + 25 * 60 * 60 * 1000,
    })
    for (const path of legacy) expect(existsSync(path)).toBe(false)
  })

  test('the dry run (doctor) changes nothing', async () => {
    const appHome = tmp()
    const staging = stagedAttempt(appHome, { pid: await deadPid() })
    const result = sweepBackupTemporaries(appHome, { underDaemonLock: true, dryRun: true })
    expect(result.interrupted).toBe(1)
    expect(result.bytes).toBeGreaterThan(0)
    expect(existsSync(staging)).toBe(true)
    expect(readAttemptRecords(appHome)).toEqual([])
  })

  test('a roll-forward happens once; a second sweep finds nothing', async () => {
    const appHome = tmp()
    const staging = stagedAttempt(appHome, { pid: await deadPid() })
    await stagedArchive(staging, appHome)
    const final = join(appHome, 'backups', 'scheduled-2027-01-15T08-00-00-000.tar.gz')
    linkSync(join(staging, 'archive.tar.gz'), final)
    await writeStagedReceipt(staging, 'scheduled-2027-01-15T08-00-00-000.tar.gz')
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false }).rolledForward).toBe(1)
    expect(sweepBackupTemporaries(appHome, { underDaemonLock: false })).toMatchObject({
      rolledForward: 0,
      interrupted: 0,
      removed: 0,
    })
    expect(existsSync(`${final}.receipt.json`)).toBe(true)
    expect(existsSync(staging)).toBe(false)
  })
})
