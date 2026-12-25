import { persistenceHead } from '@/bootstrap/persistenceHead'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
// P-5-02: backup service + CLI.

import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { Database } from 'bun:sqlite'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { readLogicalDatabaseBackupEnvelope } from '../src/platform/persistence/logicalDatabaseExport'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { createBackup } from './helpers/backups'
import { readManifest } from '../src/platform/persistence/sqlite/systemBackupManifest'
import { tarBin } from '../src/platform/persistence/archive'
import { removeTempDirSync } from './fixtures/tempDir'
import { createWorkflow } from './helpers/model/resourceWrites'

const openTestApplication = registerProviderHttpApplicationLifetime()

interface Harness {
  db: DbClient
  appHome: string
  cleanup: () => void
}

function buildHarness(): Harness {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-backup-'))
  const db = createInMemoryDb()
  const { generation_id: generationId } = db.$client
    .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
    .get() as { generation_id: string }
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
      contractDigest: persistenceHead().contract.contract.digest,
      planDigest: persistenceHead().sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  return {
    db,
    appHome,
    // RFC-254: appHome holds VACUUM-INTO'd + `new Database()` file-backed sqlite
    // whose OS handle Windows frees on GC, not close() — bare rm hits EBUSY.
    cleanup: () => removeTempDirSync(appHome),
  }
}

async function listTarMembers(tarPath: string): Promise<string[]> {
  const proc = Bun.spawn([tarBin(), '-tzf', tarPath], { stdout: 'pipe', stderr: 'pipe' })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

async function extractTar(tarPath: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true })
  const proc = Bun.spawn([tarBin(), '-xzf', tarPath, '-C', dest], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(`tar -xzf failed with ${code}: ${await new Response(proc.stderr).text()}`)
  }
}

describe('createBackup', () => {
  let h: Harness
  beforeEach(() => {
    h = buildHarness()
  })
  afterEach(() => h.cleanup())

  test('produces tarball under backups/ with the expected layout', async () => {
    // Seed: 2 workflows + a config.json + a skill file.
    await createWorkflow(h.db, {
      name: 'wf-a',
      description: '',
      definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
    })
    await createWorkflow(h.db, {
      name: 'wf-b',
      description: '',
      definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
    })
    writeFileSync(join(h.appHome, 'config.json'), '{"opencodePath": "x"}', 'utf-8')
    mkdirSync(join(h.appHome, 'skills', 'demo'), { recursive: true })
    writeFileSync(
      join(h.appHome, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\n---\nbody',
      'utf-8',
    )

    const r = await createBackup({
      contract: getLogicalSchemaContract(),
      db: h.db,
      appHome: h.appHome,
    })
    expect(r.path.startsWith(join(h.appHome, 'backups', 'agent-workflow-'))).toBe(true)
    expect(r.path.endsWith('.tar.gz')).toBe(true)
    expect(existsSync(r.path)).toBe(true)
    expect(r.sizeBytes).toBeGreaterThan(0)
    expect(r.contents.workflows).toBe(2)
    expect(r.contents.skills).toBe(1)
    expect(r.contents.config).toBe(true)
    expect(r.contents.db).toBe(true)

    const members = await listTarMembers(r.path)
    expect(members.some((m) => m === './db.sqlite' || m === 'db.sqlite')).toBe(true)
    expect(members.some((m) => m.endsWith('config.json'))).toBe(true)
    expect(members.some((m) => m.includes('skills/demo/SKILL.md'))).toBe(true)
    expect(members.filter((m) => m.endsWith('.yaml')).length).toBe(2)
    expect(members.some((m) => m.endsWith('database/logical/logical-backup.json'))).toBe(true)
    expect(members.some((m) => m.endsWith('database/logical/epoch2-metadata.json'))).toBe(true)

    const unpacked = join(h.appHome, 'unpacked-layout')
    await extractTar(r.path, unpacked)
    const manifest = readManifest(unpacked)
    expect(manifest).toMatchObject({
      manifestVersion: 2,
      database: {
        format: 'agent-workflow-logical-database-v1',
        provider: 'sqlite',
        sourceGenerationId: (
          h.db.$client
            .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
            .get() as { generation_id: string }
        ).generation_id,
        logicalPath: 'database/logical',
        rawSqlitePath: 'db.sqlite',
      },
    })
    if (manifest?.manifestVersion !== 2) throw new Error('expected backup manifest v2')
    expect(
      readLogicalDatabaseBackupEnvelope({
        artifactRoot: join(unpacked, manifest.database.logicalPath),
        expectedFileDigest: manifest.database.envelopeFileDigest,
      }).payload,
    ).toMatchObject({
      sourceProvider: 'sqlite',
      sourceGenerationId: (
        h.db.$client
          .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
          .get() as { generation_id: string }
      ).generation_id,
      schemaDigest: manifest.database.schemaDigest,
      // The activated registry has 256 tables: RFC-602 adds 10 derived history
      // index tables to the previous 234, RFC-616 adds the two process-metrics
      // tables of run observation, RFC-633 the six tables of its statistics
      // projection, RFC-702/703 add checks, evaluations and capability groups,
      // RFC-731 adds the change narrative record.
      activeTableCount: 256,
      archiveOnlyTableCount: 0,
    })
  })

  test('legacy SQLite backup adapter refuses a live PostgreSQL pointer instead of snapshotting stale db.sqlite', async () => {
    writeGenerationPointerV2({
      pointerPath: join(h.appHome, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId: 'dbg_postgresql_live_01',
        provider: 'postgresql',
        role: 'installed',
        database: { kind: 'postgresql-target', profileRef: 'POSTGRESQL_URL' },
        contractDigest: persistenceHead().contract.contract.digest,
        planDigest: persistenceHead().postgresql.digest,
        operationId: null,
        manifestDigest: null,
        activatedAt: 1,
        previous: null,
      },
    })

    await expect(
      createBackup({ contract: getLogicalSchemaContract(), db: h.db, appHome: h.appHome }),
    ).rejects.toThrow('cannot snapshot a live PostgreSQL generation')
  })

  test('excludes worktrees, runs, logs, token', async () => {
    mkdirSync(join(h.appHome, 'worktrees', 'r1'), { recursive: true })
    writeFileSync(join(h.appHome, 'worktrees', 'r1', 'README'), 'x', 'utf-8')
    mkdirSync(join(h.appHome, 'runs', 't1'), { recursive: true })
    writeFileSync(join(h.appHome, 'runs', 't1', '.opencode-cfg'), 'x', 'utf-8')
    mkdirSync(join(h.appHome, 'logs'), { recursive: true })
    writeFileSync(join(h.appHome, 'logs', 'daemon.log'), 'x', 'utf-8')
    writeFileSync(join(h.appHome, 'token'), 'secret', 'utf-8')

    const r = await createBackup({
      contract: getLogicalSchemaContract(),
      db: h.db,
      appHome: h.appHome,
    })
    const members = await listTarMembers(r.path)
    expect(members.some((m) => m.includes('worktrees'))).toBe(false)
    expect(members.some((m) => m.includes('runs/'))).toBe(false)
    expect(members.some((m) => m.includes('logs/'))).toBe(false)
    expect(members.some((m) => m.endsWith('/token') || m === 'token' || m === './token')).toBe(
      false,
    )
  })

  // RFC-204's whole at-rest encryption argument rests on one sentence in a
  // comment (services/repoCredentials.ts:8): the backup carries the sealed DB
  // but NOT `secret.key`, so a leaked tarball cannot be unsealed. Nothing
  // asserted it. The tarball is safe today only because createBackup happens to
  // be whitelist-shaped — an implementation detail, not a locked contract. One
  // "let's also include the rest of appHome" change would put the key and the
  // ciphertext in the same archive, and every existing test would stay green.
  // See design/test-guard-audit-2026-07-21 gap B6-data-5 / 逃逸机制⑧.
  test('never ships the at-rest encryption key, and carries no plaintext credential', async () => {
    const secret = 'SECRET-KEY-MUST-NOT-BE-BACKED-UP'
    const plaintextToken = 'ghp-PLAINTEXT-CREDENTIAL-MUST-NOT-APPEAR'
    writeFileSync(join(h.appHome, 'secret.key'), secret, 'utf-8')
    // A sibling that a future "back up everything under appHome" change would
    // sweep in alongside the key.
    mkdirSync(join(h.appHome, 'credentials'), { recursive: true })
    writeFileSync(join(h.appHome, 'credentials', 'repo.json'), plaintextToken, 'utf-8')

    const r = await createBackup({
      contract: getLogicalSchemaContract(),
      db: h.db,
      appHome: h.appHome,
    })

    const members = await listTarMembers(r.path)
    expect(members.some((m) => m.endsWith('secret.key'))).toBe(false)
    expect(members.some((m) => m.includes('credentials'))).toBe(false)

    // Content half: prove the member-name assertions above are not vacuous by
    // scanning what the archive actually carries — a key renamed to something
    // innocuous, or inlined into config.json, would still fail here. Scan the
    // DECOMPRESSED bytes: a gzip stream essentially never contains the literal
    // plaintext, so grepping the .tar.gz itself would be a guard with no teeth.
    const unpacked = join(h.appHome, 'unpacked-secret-scan')
    await extractTar(r.path, unpacked)
    const scan = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return scan(path)
        const bytes = readFileSync(path)
        const hits: string[] = []
        if (bytes.includes(Buffer.from(secret, 'utf-8'))) hits.push(`${path}: secret.key material`)
        if (bytes.includes(Buffer.from(plaintextToken, 'utf-8'))) {
          hits.push(`${path}: plaintext credential`)
        }
        return hits
      })
    expect(scan(unpacked)).toEqual([])
  })

  test('db dump is a valid sqlite file with the schema applied', async () => {
    await createWorkflow(h.db, {
      name: 'rt',
      description: '',
      definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
    })
    const r = await createBackup({
      contract: getLogicalSchemaContract(),
      db: h.db,
      appHome: h.appHome,
    })
    const extracted = join(h.appHome, 'extracted')
    await extractTar(r.path, extracted)
    const dbPath = join(extracted, 'db.sqlite')
    expect(existsSync(dbPath)).toBe(true)
    const sqlite = new Database(dbPath)
    const row = sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='workflows'")
      .get()
    expect(row).not.toBeNull()
    const wfRow = sqlite.query('SELECT count(*) AS n FROM workflows').get() as { n: number }
    expect(wfRow.n).toBe(1)
    sqlite.close()
  })

  test('first-run state without config.json or skills still produces a tarball', async () => {
    const r = await createBackup({
      contract: getLogicalSchemaContract(),
      db: h.db,
      appHome: h.appHome,
    })
    expect(r.contents.config).toBe(false)
    expect(r.contents.skills).toBe(0)
    expect(r.contents.workflows).toBe(0)
    expect(r.contents.db).toBe(true)
    const members = await listTarMembers(r.path)
    expect(members.some((m) => m === './db.sqlite' || m === 'db.sqlite')).toBe(true)
  })

  test('staging directory is removed after backup completes', async () => {
    await createBackup({ contract: getLogicalSchemaContract(), db: h.db, appHome: h.appHome })
    const entries = readdirSync(join(h.appHome, 'backups'))
    const stale = entries.filter((e) => e.startsWith('.staging-'))
    expect(stale.length).toBe(0)
    // RFC-716: only the archive and its receipt sit at the top of backups/ (no temporary `*.tar.gz` ever does).
    expect(entries.filter((e) => e.endsWith('.tar.gz'))).toHaveLength(1)
    expect(entries.filter((e) => e.endsWith('.tar.gz.receipt.json'))).toHaveLength(1)
  })

  test('workflow YAML uses each list-captured row without an N+1 by-id reread', () => {
    // RFC-359 W9：不变式没变，实现搬家了。合一前它只长在 SQLite 侧（这里内联的
    // `application`），PostgreSQL 侧是同一批查询的手写 SQL 副本、从来不受这条守卫约束；
    // 现在两个 provider 共用 `portableApplicationAssets.ts`，守卫跟着钉在那一份上。
    // 判据仍是同一条：导出用的是列表那**一次**读回来的行，绝不按 id 回读第二次。
    // RFC-717: the export is Resource Catalog's archive member now; the guard follows it there.
    const source = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'resource-catalog',
        'infrastructure',
        'local',
        'archiveMembers.ts',
      ),
      'utf8',
    )
    expect(source).toContain('.from(workflows)')
    expect(source).not.toMatch(/getWorkflow\(|eq\(workflows\.id/)
  })
})

describe('POST /api/backup', () => {
  let h: Harness
  beforeEach(() => {
    h = buildHarness()
  })
  afterEach(() => h.cleanup())

  test('writes a backup and returns the path / size', async () => {
    // Need appHome wired via env: the route delegates to createBackup which
    // resolves Paths.root from $AGENT_WORKFLOW_HOME.
    const prev = process.env.AGENT_WORKFLOW_HOME
    process.env.AGENT_WORKFLOW_HOME = h.appHome
    try {
      const app = (
        await openTestApplication(
          { provider: 'sqlite', db: h.db },
          {
            secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
            token: 'tok',
            configPath: join(h.appHome, 'config.json'),
            opencodeVersion: '1.14.25',
            dbVersion: 1,
            appHome: h.appHome,
          },
        )
      ).app
      const res = await app.fetch(
        new Request('http://localhost/api/backup', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok' },
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        path: string
        sizeBytes: number
        contents: { db: boolean }
        backupId: string
        archiveDigest: string
      }
      expect(body.path).toContain(h.appHome)
      expect(body.sizeBytes).toBeGreaterThan(0)
      expect(body.contents.db).toBe(true)
      // RFC-716: the additive output fields — the backup id and the archive digest of the verified, published archive.
      expect(body.backupId).toMatch(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/)
      expect(body.archiveDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(existsSync(`${body.path}.receipt.json`)).toBe(true)

      // RFC-716: a standalone daemon lists its local catalog at GET /api/backup/local (its own route and contract; the
      // platform's operation catalog binds one route to one operation, and GET /api/backup is the hosted catalog's).
      const listed = await app.fetch(
        new Request('http://localhost/api/backup/local', {
          headers: { Authorization: 'Bearer tok' },
        }),
      )
      expect(listed.status).toBe(200)
      const catalog = (await listed.json()) as {
        backups: { name: string; state: string; backupId: string | null; restorable: boolean }[]
        attempts: unknown[]
        temporaries: { count: number; bytes: number }
      }
      expect(catalog.backups).toEqual([
        expect.objectContaining({
          name: body.path.slice(body.path.lastIndexOf('/') + 1),
          state: 'verified',
          backupId: body.backupId,
          restorable: true,
        }),
      ])
      expect(catalog.attempts).toEqual([])
      expect(catalog.temporaries).toEqual({ count: 0, bytes: 0 })
    } finally {
      if (prev === undefined) delete process.env.AGENT_WORKFLOW_HOME
      else process.env.AGENT_WORKFLOW_HOME = prev
    }
  })
})
