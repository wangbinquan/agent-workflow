// RFC-395 V3-R: authored for T18; offline target receipts never activate runtime wiring.
// RFC-637: rewritten for `migration-receipt-export@2`. The v1 export read every per-row receipt of
// a run into memory and nested the files in one JSON string, which failed with
// `RangeError: Out of memory` once that string passed 2^31−1 characters (v0.20.0, reported by the
// user). These cases lock the paged export: every file holds exactly the paged reads of its table,
// the database row and the journal hold a small manifest, no page exceeds its size, files are
// written once and repaired only when cut short, an earlier format is kept once the journal holds
// it and replaced before that, and a hosted deployment streams the files into its artifact store.
import { expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { createHash } from 'node:crypto'
import { describeV3Providers, type V3Harness } from './helpers/rfc395V3Harness'
import { seedRequiredRows } from './helpers/rfc395V2/integrationFixtures'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { planConversion } from '@/platform/persistence/migration/conversion/plan'
import { bytesDigest, valueDigest } from '@/platform/persistence/migration/conversion/digest'
import {
  canonicalValue,
  encodeMigrationKey,
} from '@/platform/persistence/migration/conversion/migrationKey'
import { encodeStagedValue } from '@/platform/persistence/migration/conversion/staging'
import type { UnitOutput } from '@/platform/persistence/migration/conversion/types'
import {
  type ConversionTargetConnection,
  type EpochSwitchArtifactPort,
  type MigrationRunInit,
  VALIDATION_CHECKS,
} from '@/platform/persistence/migration/run/types'
import type { MigrationProgress } from '@/platform/persistence/migration/run/progress'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { createTargetLoader } from '@/platform/persistence/migration/target/loader'
import {
  createMigrationMetaStore,
  collectMigrationRows,
  type MetaScanPaging,
  type MigrationMetaStore,
} from '@/modules/system-operations/infrastructure/epochSwitch/metaStore'
import { createTargetConversionSink } from '@/modules/system-operations/infrastructure/epochSwitch/conversionSink'
import { existsSync } from 'node:fs'
import { readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  exportMigrationReceipts,
  parseReceiptExportManifest,
  RECEIPT_EXPORT_DIRECTORY,
  RECEIPT_EXPORT_FORMAT,
  type ReceiptExportDestination,
} from '@/modules/system-operations/infrastructure/epochSwitch/receiptExport'

import { historyRestrictionsDigest } from '@/modules/system-operations/infrastructure/epochSwitch/historyRestrictions'

// The first case in a process installs the source and target fixtures: 28.2 s on Ubuntu CI and 19.1 s on
// the macOS nightly before the shared fixture templates, under 1 s locally after them; allow 30 s.
ensureMinDefaultTimeout(30_000)

/** Pages of two rows growing to four: every table below spans several pages. */
const SMALL_PAGES: Partial<MetaScanPaging> = { firstRows: 2, maxRows: 4 }
const ROW_TABLES = [
  'migration_units',
  'migration_records',
  'migration_row_dispositions',
  'migration_artifact_receipts',
  'migration_history_restrictions',
]

function sealUnit(output: UnitOutput): UnitOutput {
  const { digest: _digest, ...receipt } = output.receipt
  const { receipt: _receipt, ...payload } = output
  return {
    ...payload,
    receipt: { ...receipt, digest: valueDigest({ receipt, output: encodeStagedValue(payload) }) },
  }
}
function unit(id = 'unit-a', key = 'a'): UnitOutput {
  const encoded = encodeMigrationKey('maintenance_state', [canonicalValue(key)])
  const counts = { converted: 1, preserved: 0, archived: 0, blocked: 0 }
  return sealUnit({
    receipt: {
      version: 1,
      unitId: id,
      unit: {
        kind: 'source-chunk',
        table: 'maintenance_state',
        phase: 'current',
        afterKey: null,
        limit: 1,
      },
      sourceVersion: 'fixture',
      rule: { id: 'fixture/copy', version: 1 },
      lookups: [],
      sources: [
        {
          table: 'maintenance_state',
          phase: 'current',
          rows: 1,
          digest: valueDigest(key),
          keyDigest: valueDigest(encoded),
          firstKey: encoded,
          lastKey: encoded,
          counts,
          exceptions: 0,
          historyOnly: 0,
        },
      ],
      targets: [{ table: 'maintenance_state', rows: 1, digest: valueDigest(key) }],
      counts: { ...counts, exceptions: 0, historyOnly: 0 },
      digest: '',
    },
    rows: [{ table: 'maintenance_state', rows: [{ key, value: 'value', updated_at: 123 }] }],
    dispositions: [],
    artifacts: [],
    archives: [],
    records: [],
    blocks: [],
  })
}
/**
 * `target` wraps `h.target` for the cases that watch statements; it must read `h.target` when it
 * runs. Installing the target from the PostgreSQL template can replace `h.target` (the first case of
 * a process clones a fresh database and closes the previous connection; CI 47302160250), so the
 * connection is taken after the install, never before it.
 */
async function fixture(h: V3Harness, target?: ConversionTargetConnection) {
  await h.source.install()
  await seedRequiredRows(h.source)
  const input = await h.input({ contentManifestDigest: valueDigest('content') })
  const plan = planConversion(input)
  await h.installTargetFromTemplate({
    head: h.head,
    metaTables: h.metaTables,
    generationId: h.generationId,
    now: 123,
  })
  const meta = createMigrationMetaStore({
    target: target ?? h.target,
    registry: persistenceSchema,
    paging: SMALL_PAGES,
  })
  const row: MigrationRunInit = {
    version: 1,
    runId: 'run-r',
    operationId: h.operationId,
    ordinal: 1,
    kind: 'epoch-conversion',
    role: 'converted',
    sourceProvider: h.sourceProvider,
    sourceEpoch: 1,
    sourceKind: input.preflight.kind,
    targetProvider: h.targetProvider,
    targetEpoch: 2,
    migrationPlanDigest: valueDigest('plan'),
    approvalDigest: valueDigest('approval'),
    conversionPlan: plan,
    emptyTables: [],
    startedAt: 123,
  }
  const binding = {
    planDigest: plan.digest,
    sourceWatermark: plan.sourceWatermark,
    sourceVersion: plan.sourceVersion,
    sourceGenerationId: plan.sourceGenerationId,
    targetGeneration: plan.targetGeneration,
    converterVersion: plan.converterVersion,
    ruleSetDigest: plan.ruleSetDigest,
    preUpgradeWatermark: plan.preUpgradeWatermark,
    stagingDigest: valueDigest('stage'),
    lookupDigest: valueDigest('lookup'),
  }
  const loader = createTargetLoader({
    registry: persistenceSchema,
    provider: h.targetProvider,
  })
  const sink = createTargetConversionSink({
    target: h.target,
    loader,
    meta,
    run: row,
    now: () => 123,
  })
  const summary = {
    status: 'converted' as const,
    tableReceipts: [],
    blocks: [],
    records: [],
    historyOnly: [],
    stagingDigest: binding.stagingDigest,
    plan,
  }
  return { input, plan, meta, row, binding, loader, sink, summary }
}

/** `count` more rows in each per-row table, so that every file spans several pages. */
async function seedRows(
  h: V3Harness,
  meta: MigrationMetaStore,
  runId: string,
  count: number,
  from = 0,
) {
  await h.target.transaction(async (tx) => {
    const store = meta.withConnection(tx)
    for (let i = from; i < from + count; i++) {
      const table = i % 2 ? 'maintenance_state' : 'users'
      const key = encodeMigrationKey(table, [canonicalValue(`row-${String(i).padStart(4, '0')}`)])
      await store.insert('migration_row_dispositions', {
        runId,
        sourceTable: table,
        sourcePhase: 'current',
        sourceKey: key,
        ordinal: i % 3,
        unitId: `unit-${i % 4}`,
        class: 'converted',
        kind: 'derived-id',
        ruleId: 'fixture/copy',
        ruleVersion: 1,
        targetsJson: [{ table, key }],
        archiveRef: null,
        decisionJson: { code: 'synthetic', detail: { i } },
        historyJson: null,
        codecColumnsJson: null,
        allocationJson: null,
      })
      await store.insert('migration_artifact_receipts', {
        runId,
        sourceTable: table,
        sourceKey: key,
        sourceColumn: 'value',
        ordinal: i % 2,
        unitId: `unit-${i % 4}`,
        originalReference: `file-${i}`,
        targetTable: table,
        targetKey: key,
        contentId: null,
        backend: 'local-file',
        sha256: 'b'.repeat(64),
        size: i,
        publication: 'not-required',
        missingState: null,
        missingEvidence: null,
      })
      const record = { kind: 'decision' as const, code: 'synthetic', payload: { i } }
      await store.insert('migration_records', {
        runId,
        unitId: `unit-${i % 4}`,
        ordinal: 100 + i,
        kind: 'decision',
        tableName: null,
        recordJson: record,
        recordDigest: valueDigest(record),
      })
      // Two runs interleaved by task: only this run's restrictions belong to its export.
      for (const run of [runId, 'run-other'])
        await store.insert('migration_history_restrictions', {
          taskId: `task-${i % 5}`,
          sourceTable: table,
          sourcePhase: 'current',
          sourceKey: key,
          runId: run,
          ordinal: i,
          nodeRunId: null,
          execution: 'terminal-history',
          executionUse: null,
          reason: null,
          missingFieldsJson: ['fixture'],
          decisionCode: 'history-only',
          unitId: `unit-${i % 4}`,
        })
    }
  })
}

const line = (row: unknown) => `${JSON.stringify(JSON.parse(canonicalSchemaJson(row)))}\n`
const sha256 = (text: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`
/** The text each file must hold: the paged reads of its table, one canonical line per row. */
async function expectedFiles(meta: MigrationMetaStore, runId: string) {
  const run = (await meta.migrationRun(runId))!
  const rows = {
    'units.ndjson': await collectMigrationRows(meta.units(runId)),
    'records.ndjson': await collectMigrationRows(meta.records(runId)),
    'restrictions.ndjson': await collectMigrationRows(meta.restrictionRows(runId)),
    'dispositions.ndjson': await collectMigrationRows(meta.dispositions({ runId })),
    'artifacts.ndjson': await collectMigrationRows(meta.artifacts({ runId })),
  }
  return {
    'receipt.json': {
      text: canonicalSchemaJson({
        version: 2,
        run: { ...run, receiptExportDigest: null },
        tableReceipts: await meta.tableReceipts(runId),
        identityHighWater: await meta.identityHighWater(runId),
      }),
      rows: null,
    },
    ...Object.fromEntries(
      Object.entries(rows).map(([name, list]) => [
        name,
        { text: list.map(line).join(''), rows: list.length },
      ]),
    ),
  } as Record<string, { text: string; rows: number | null }>
}

describeV3Providers(
  'RFC-395 / RFC-637 paged write-once receipts',
  (h) => {
    async function validated(target?: ConversionTargetConnection, extra = 13) {
      const f = await fixture(h, target)
      await f.sink.open(f.binding)
      const base = unit()
      const sourceKey = base.receipt.sources[0]!.firstKey!
      await f.sink.commitUnit(
        sealUnit({
          ...base,
          dispositions: [
            {
              sourceTable: 'maintenance_state',
              sourceKey,
              sourcePhase: 'current',
              class: 'converted',
              kind: 'derived-id',
              rule: base.receipt.rule,
              targets: [{ table: 'maintenance_state', key: sourceKey }],
              archive: null,
              decision: null,
            },
          ],
          artifacts: [
            {
              sourceTable: 'maintenance_state',
              sourceKey,
              sourceColumn: 'value',
              originalReference: 'file',
              target: {
                table: 'maintenance_state',
                key: sourceKey,
                contentId: null,
                backend: 'local-file',
              },
              bytes: { sha256: 'a'.repeat(64), size: 1 },
              publication: 'not-required',
              missing: null,
            },
          ],
        }),
      )
      await f.sink.finish(f.summary)
      const payload = {
        version: 1 as const,
        runId: f.row.runId,
        validatedAt: 123,
        passed: true,
        checks: VALIDATION_CHECKS.map((check) => ({ check, passed: true, detail: null })),
        blocks: [],
        contentDrift: [],
        historyRestrictionsDigest: historyRestrictionsDigest([]),
        probes: [],
      }
      await h.target.transaction((tx) =>
        f.meta.withConnection(tx).saveValidation({ ...payload, digest: valueDigest(payload) }),
      )
      await seedRows(h, f.meta, f.row.runId, extra)
      const local: ReceiptExportDestination = {
        kind: 'operation-root',
        operationRoot: h.operationRoot,
      }
      const request = {
        target: target ?? h.target,
        meta: f.meta,
        runId: f.row.runId,
        destination: local,
        published: false,
      }
      const directory = join(h.operationRoot, 'runs', f.row.runId, RECEIPT_EXPORT_DIRECTORY)
      return { ...f, request, directory }
    }
    async function exported() {
      const f = await validated()
      return { ...f, receipt: await exportMigrationReceipts(f.request) }
    }

    test('every file holds the paged reads of its table and the manifest describes them', async () => {
      const f = await validated()
      const progress: MigrationProgress[] = []
      const receipt = await exportMigrationReceipts({
        ...f.request,
        progress: (event) => progress.push(event),
      })
      expect(receipt.path).toBe(f.directory)
      const saved = (await f.meta.receiptExport(f.row.runId))!
      expect(saved.digest).toBe(receipt.digest)
      expect(bytesDigest(saved.bytes!)).toBe(receipt.digest)
      // A manifest of a few hundred bytes, whatever the number of rows.
      expect(saved.bytes!.byteLength).toBeLessThan(4096)
      const manifest = parseReceiptExportManifest(saved.bytes)!
      expect(manifest.format).toBe(RECEIPT_EXPORT_FORMAT)
      expect(manifest.runId).toBe(f.row.runId)
      expect(manifest.order.provider).toBe(h.targetProvider)
      const keyOrder = persistenceDialect(h.targetProvider).keyOrder
      if ('fixed' in keyOrder) expect(manifest.order.collation).toBe(keyOrder.fixed)
      else expect(manifest.order.collation).toMatch(/^(libc|icu|builtin):./)
      expect((await f.meta.migrationRun(f.row.runId))!.receiptExportDigest).toBe(receipt.digest)
      const expected = await expectedFiles(f.meta, f.row.runId)
      expect(Object.keys(manifest.files).sort()).toEqual(Object.keys(expected).sort())
      for (const [name, { text, rows }] of Object.entries(expected)) {
        expect(await readFile(join(f.directory, name), 'utf8')).toBe(text)
        expect(manifest.files[name as keyof typeof manifest.files]).toEqual({
          digest: sha256(text),
          bytes: Buffer.byteLength(text),
          rows,
        })
      }
      // The seeded rows span several pages of every table; the other run's restrictions stay out.
      expect(manifest.files['dispositions.ndjson'].rows).toBe(14)
      expect(manifest.files['restrictions.ndjson'].rows).toBe(13)
      expect(await readFile(join(f.directory, 'receipt.digest'), 'utf8')).toBe(
        `${receipt.digest}\n`,
      )
      // The format before this one wrote `receipts/`; this one never does.
      expect(existsSync(join(h.operationRoot, 'runs', f.row.runId, 'receipts'))).toBe(false)
      // Every file reports when it starts and, with its row count, when it is written.
      for (const [name, entry] of Object.entries(manifest.files)) {
        const events = progress.filter((event) => event.detail === `receipt export ${name}`)
        expect(events[0]).toMatchObject({ phase: 'validation', boundary: true })
        expect(events.at(-1)).toMatchObject({
          phase: 'validation',
          boundary: true,
          completed: entry.rows ?? 1,
        })
      }
    })

    test('an equal export again changes nothing', async () => {
      const f = await exported()
      const bytes = (await f.meta.receiptExport(f.row.runId))!.bytes
      expect(await exportMigrationReceipts(f.request)).toEqual(f.receipt)
      expect((await f.meta.receiptExport(f.row.runId))!.bytes).toEqual(bytes)
    })

    test('a committed file with other content conflicts and is left alone; so do other database bytes', async () => {
      const f = await exported()
      const path = join(f.directory, 'units.ndjson')
      await writeFile(path, 'conflict')
      await expect(exportMigrationReceipts(f.request)).rejects.toThrow('v3-receipt-export-conflict')
      expect(await readFile(path, 'utf8')).toBe('conflict')
      await expect(
        h.target.transaction((tx) =>
          f.meta
            .withConnection(tx)
            .saveExport(f.row.runId, { ...f.receipt, bytes: Buffer.from('different') }),
        ),
      ).rejects.toThrow('v3-receipt-export-conflict')
    })

    test('rows that no longer match the committed manifest conflict before a file is replaced', async () => {
      const f = await exported()
      // records.ndjson is the first file the added rows change.
      const path = join(f.directory, 'records.ndjson')
      await rm(path)
      await seedRows(h, f.meta, f.row.runId, 3, 1000)
      await expect(exportMigrationReceipts(f.request)).rejects.toThrow('v3-receipt-export-conflict')
      // The missing file was not written from the changed rows, and nothing temporary is left.
      expect(existsSync(path)).toBe(false)
      expect((await readdir(f.directory)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    })

    test('empty and truncated files are completed and an interrupted attempt leaves no temporaries', async () => {
      const f = await exported()
      const expected = await expectedFiles(f.meta, f.row.runId)
      await writeFile(join(f.directory, 'receipt.json'), '')
      await writeFile(
        join(f.directory, 'units.ndjson'),
        expected['units.ndjson']!.text.slice(0, 11),
      )
      await writeFile(join(f.directory, 'receipt.digest'), f.receipt.digest.slice(0, 9))
      const orphan = 'dispositions.ndjson.interrupted.tmp'
      await writeFile(join(f.directory, orphan), 'partial temporary bytes')
      const saved = (await f.meta.receiptExport(f.row.runId))!
      expect(await exportMigrationReceipts(f.request)).toEqual(f.receipt)
      for (const [name, { text }] of Object.entries(expected))
        expect(await readFile(join(f.directory, name), 'utf8')).toBe(text)
      expect(await readFile(join(f.directory, 'receipt.digest'), 'utf8')).toBe(
        `${f.receipt.digest}\n`,
      )
      expect((await readdir(f.directory)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      expect((await f.meta.receiptExport(f.row.runId))!.bytes).toEqual(saved.bytes)
    })

    test('an export of the earlier format is kept once the journal holds it and replaced before that', async () => {
      const f = await validated()
      // What v0.20.0 stored: the whole document, files nested as strings.
      const legacy = Buffer.from(
        canonicalSchemaJson({
          files: { 'receipt.json': '{}\n', 'units.ndjson': '' },
          format: 'migration-receipt-export@1',
        }),
      )
      const legacyPath = join(h.operationRoot, 'runs', f.row.runId, 'receipts')
      await h.target.transaction((tx) =>
        f.meta.withConnection(tx).saveExport(f.row.runId, {
          digest: bytesDigest(legacy),
          path: legacyPath,
          bytes: legacy,
        }),
      )
      expect(await exportMigrationReceipts({ ...f.request, published: true })).toEqual({
        digest: bytesDigest(legacy),
        path: legacyPath,
      })
      expect((await f.meta.receiptExport(f.row.runId))!.bytes).toEqual(new Uint8Array(legacy))
      expect(existsSync(f.directory)).toBe(false)
      const replaced = await exportMigrationReceipts(f.request)
      expect(replaced.digest).not.toBe(bytesDigest(legacy))
      expect(replaced.path).toBe(f.directory)
      const saved = (await f.meta.receiptExport(f.row.runId))!
      expect(parseReceiptExportManifest(saved.bytes)?.format).toBe(RECEIPT_EXPORT_FORMAT)
      expect((await f.meta.migrationRun(f.row.runId))!.receiptExportDigest).toBe(replaced.digest)
    })

    test('an activated run returns its stored export and leaves the files alone', async () => {
      const f = await exported()
      await h.target.transaction((tx) =>
        f.meta
          .withConnection(tx)
          .update('migration_runs', { runId: f.row.runId }, { state: 'activated' }),
      )
      await rm(join(f.directory, 'units.ndjson'))
      expect(await exportMigrationReceipts(f.request)).toEqual(f.receipt)
      expect(existsSync(join(f.directory, 'units.ndjson'))).toBe(false)
      // An export of the earlier format cannot be dropped once the run is past validation.
      await expect(
        h.target.transaction((tx) => f.meta.withConnection(tx).discardExport(f.row.runId)),
      ).rejects.toThrow('v3-receipt-export-frozen')
    })

    test('no statement on a per-row table returns more rows than a page holds', async () => {
      const returned: number[] = []
      const watched: ConversionTargetConnection = {
        provider: h.target.provider,
        async execute(sql, values) {
          const rows = await h.target.execute(sql, values)
          if (sql.startsWith('SELECT') && ROW_TABLES.some((table) => sql.includes(table)))
            returned.push(rows.length)
          return rows
        },
        transaction: (body) => h.target.transaction(body),
        close: () => h.target.close(),
      }
      const f = await validated(watched, 40)
      await exportMigrationReceipts(f.request)
      // About ten pages for each of the four seeded tables.
      expect(returned.length).toBeGreaterThan(30)
      expect(Math.max(...returned)).toBe(SMALL_PAGES.maxRows!)
    })

    test('a committed file of the same size or longer with other bytes conflicts and is left alone', async () => {
      const f = await exported()
      const same = join(f.directory, 'records.ndjson')
      const original = await readFile(same, 'utf8')
      const altered = `${original.slice(0, -2)}X\n`
      await writeFile(same, altered)
      await expect(exportMigrationReceipts(f.request)).rejects.toThrow('v3-receipt-export-conflict')
      expect(await readFile(same, 'utf8')).toBe(altered)
      await writeFile(same, original)
      const longer = join(f.directory, 'artifacts.ndjson')
      const grown = `${await readFile(longer, 'utf8')}{}\n`
      await writeFile(longer, grown)
      await expect(exportMigrationReceipts(f.request)).rejects.toThrow('v3-receipt-export-conflict')
      expect(await readFile(longer, 'utf8')).toBe(grown)
    })

    test('a stored manifest that the regenerated files do not reproduce conflicts', async () => {
      const f = await exported()
      const saved = (await f.meta.receiptExport(f.row.runId))!
      const manifest = parseReceiptExportManifest(saved.bytes)!
      // The same files, but a manifest the export would never write for this database.
      const tampered = Buffer.from(
        canonicalSchemaJson({ ...manifest, order: { ...manifest.order, collation: 'other' } }),
      )
      await h.target.transaction((tx) =>
        f.meta
          .withConnection(tx)
          .update('migration_receipt_exports', { runId: f.row.runId }, { bytes: tampered }),
      )
      await rm(join(f.directory, 'receipt.digest'))
      await expect(exportMigrationReceipts(f.request)).rejects.toThrow('v3-receipt-export-conflict')
      // The check comes before the export's own digest file is written again.
      expect(existsSync(join(f.directory, 'receipt.digest'))).toBe(false)
      expect((await f.meta.receiptExport(f.row.runId))!.bytes).toEqual(new Uint8Array(tampered))
    })

    test('files left by an export whose row was never stored are taken as they are', async () => {
      const f = await exported()
      const expected = await expectedFiles(f.meta, f.row.runId)
      // What a process that died between writing the files and storing the row leaves behind.
      await h.target.transaction((tx) => f.meta.withConnection(tx).discardExport(f.row.runId))
      expect(await exportMigrationReceipts(f.request)).toEqual(f.receipt)
      // A file cut short in that window is completed too.
      await h.target.transaction((tx) => f.meta.withConnection(tx).discardExport(f.row.runId))
      await writeFile(
        join(f.directory, 'records.ndjson'),
        expected['records.ndjson']!.text.slice(0, 5),
      )
      expect(await exportMigrationReceipts(f.request)).toEqual(f.receipt)
      expect(await readFile(join(f.directory, 'records.ndjson'), 'utf8')).toBe(
        expected['records.ndjson']!.text,
      )
      expect((await f.meta.migrationRun(f.row.runId))!.receiptExportDigest).toBe(f.receipt.digest)
    })

    test('a large export of the earlier format is replaced without reading its bytes', async () => {
      const statements: string[] = []
      const watched: ConversionTargetConnection = {
        provider: h.target.provider,
        async execute(sql, values) {
          statements.push(sql)
          return h.target.execute(sql, values)
        },
        transaction: (body) => h.target.transaction(body),
        close: () => h.target.close(),
      }
      const f = await validated(watched)
      // Larger than any manifest: v0.20.0 stored whole documents of up to a gigabyte here.
      const legacy = Buffer.from(
        canonicalSchemaJson({
          files: { 'units.ndjson': 'x'.repeat(200 * 1024) },
          format: 'migration-receipt-export@1',
        }),
      )
      await h.target.transaction((tx) =>
        f.meta.withConnection(tx).saveExport(f.row.runId, {
          digest: bytesDigest(legacy),
          path: null,
          bytes: legacy,
        }),
      )
      statements.length = 0
      const replaced = await exportMigrationReceipts(f.request)
      expect(replaced.digest).not.toBe(bytesDigest(legacy))
      expect(
        statements.filter(
          (sql) => sql.includes('migration_receipt_exports') && sql.startsWith('SELECT *'),
        ),
      ).toEqual([])
      expect(
        parseReceiptExportManifest((await f.meta.receiptExport(f.row.runId))!.bytes)?.format,
      ).toBe(RECEIPT_EXPORT_FORMAT)
    })

    test('a hosted export streams every file into the artifact store and records no path', async () => {
      const f = await validated()
      const stored = new Map<string, Buffer>()
      const store = (digestOf: (bytes: Buffer) => string): EpochSwitchArtifactPort => ({
        async put(name, input) {
          const chunks: Uint8Array[] = []
          for await (const chunk of input instanceof Uint8Array ? [input] : input)
            chunks.push(chunk)
          const bytes = Buffer.concat(chunks)
          stored.set(name, bytes)
          return digestOf(bytes)
        },
        async get() {
          throw new Error('unused')
        },
      })
      const hosted = (artifacts: EpochSwitchArtifactPort | undefined) => ({
        ...f.request,
        destination: { kind: 'artifact-port' as const, artifacts },
      })
      const receipt = await exportMigrationReceipts(hosted(store(sha256)))
      expect(receipt.path).toBeNull()
      expect((await f.meta.receiptExport(f.row.runId))!.path).toBeNull()
      expect(existsSync(f.directory)).toBe(false)
      const expected = await expectedFiles(f.meta, f.row.runId)
      expect([...stored.keys()].sort()).toEqual(
        Object.keys(expected)
          .map((name) => `runs/${f.row.runId}/${RECEIPT_EXPORT_DIRECTORY}/${name}`)
          .sort(),
      )
      for (const [name, { text }] of Object.entries(expected))
        expect(
          stored.get(`runs/${f.row.runId}/${RECEIPT_EXPORT_DIRECTORY}/${name}`)!.toString('utf8'),
        ).toBe(text)
      // Again without a store: the same manifest from the digests alone.
      expect(await exportMigrationReceipts(hosted(undefined))).toEqual(receipt)
      // A store that keeps other bytes than it was given.
      await expect(exportMigrationReceipts(hosted(store(() => sha256('other'))))).rejects.toThrow(
        'v3-receipt-export-conflict',
      )
      // Rows that the committed manifest does not describe.
      await seedRows(h, f.meta, f.row.runId, 2, 2000)
      await expect(exportMigrationReceipts(hosted(store(sha256)))).rejects.toThrow(
        'v3-receipt-export-conflict',
      )
    })
  },
  { initialSourceVersion: 'head' },
)
