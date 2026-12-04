import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import type { SchemaRegistry } from '@/platform/persistence/schema/registry'
import {
  canonicalValue,
  encodeMigrationKey,
} from '@/platform/persistence/migration/conversion/migrationKey'
import type {
  ConversionBlock,
  JsonValue,
  RowDisposition,
} from '@/platform/persistence/migration/conversion/types'
import type { SourcePreflight } from '@/platform/persistence/migration/sourceTypes'
import type {
  ConversionTargetConnection,
  ProbeResult,
  ReadOnlyProbe,
  TargetFinalizeReport,
  ValidationReport,
  VerifiableContentInventory,
} from '@/platform/persistence/migration/run/types'
import { targetTableName } from '@/platform/persistence/migration/target/loader'
import { collectMigrationRows, type MigrationMetaStore } from './metaStore'
import { historyRestrictionsDigest } from './historyRestrictions'

export async function runReadOnlyProbes(
  target: ConversionTargetConnection,
  probes: readonly ReadOnlyProbe[],
): Promise<readonly ProbeResult[]> {
  return target.transaction(async (tx) => {
    await tx.execute(persistenceDialect(tx.provider).readOnly)
    const results: ProbeResult[] = []
    try {
      for (const probe of probes) {
        await tx.execute('SAVEPOINT v3_readonly_probe')
        try {
          const result = await probe.run({
            provider: tx.provider,
            query: (sql, values) => tx.execute(sql, values),
          })
          results.push({ ...result, id: probe.id })
        } catch (error) {
          await tx.execute('ROLLBACK TO SAVEPOINT v3_readonly_probe')
          results.push({
            id: probe.id,
            passed: false,
            detail: { message: error instanceof Error ? error.message : String(error) },
          })
        } finally {
          await tx.execute('RELEASE SAVEPOINT v3_readonly_probe')
        }
      }
    } finally {
      for (const sql of persistenceDialect(tx.provider).endReadOnly) await tx.execute(sql)
    }
    return results
  })
}
export async function validateConversionRun(input: {
  target: ConversionTargetConnection
  meta: MigrationMetaStore
  registry: SchemaRegistry
  runId: string
  preflight: SourcePreflight
  preUpgrade: SourcePreflight | null
  inventory: VerifiableContentInventory
  probes: readonly ReadOnlyProbe[]
  finalized: TargetFinalizeReport
  now: () => number
}): Promise<ValidationReport> {
  const { meta, runId, finalized } = input
  const run = await meta.migrationRun(runId)
  if (!run?.summaryDigest) throw new Error('v3-validation-before-finish')
  if (run.receiptExportDigest && run.validation) return run.validation
  const checks: ValidationReport['checks'][number][] = []
  const add = (
    check: ValidationReport['checks'][number]['check'],
    passed: boolean,
    detail: JsonValue,
  ) => checks.push({ check, passed, detail })
  add(
    'coverage',
    run.conversionPlan.coverage === 'complete' && run.conversionPlan.blocks.length === 0,
    { coverage: run.conversionPlan.coverage },
  )
  const blocks = await meta.blocks({ runId })
  const engineBlocks = blocks.filter((row) => row.origin === 'unit' || row.origin === 'plan')
  const loadBlocks = blocks.filter((row) => row.origin === 'load')
  add('engine-blocks', engineBlocks.length === 0, { count: engineBlocks.length })
  add('load-blocks', loadBlocks.length === 0, { count: loadBlocks.length })
  const receipts = await meta.tableReceipts(runId)
  const units = await collectMigrationRows(meta.units(runId))
  const expected = [
    ...input.preflight.tables.map((table) => ({ ...table, phase: 'current' as const })),
    ...(input.preUpgrade?.tables ?? [])
      .filter((table) =>
        run.conversionPlan.tables.some(
          (entry) => entry.phase === 'pre-upgrade' && entry.table === table.table,
        ),
      )
      .map((table) => ({ ...table, phase: 'pre-upgrade' as const })),
  ]
  const mismatches: string[] = []
  if (
    run.binding.sourceWatermark !== input.preflight.watermark ||
    run.binding.preUpgradeWatermark !== (input.preUpgrade?.watermark ?? null)
  )
    mismatches.push('source-watermark')
  for (const table of expected) {
    const receipt = receipts.find(
      (row) => row.sourceTable === table.table && row.sourcePhase === table.phase,
    )
    const sources = units.flatMap((unit) =>
      unit.receipt.sources.filter(
        (source) => source.table === table.table && source.phase === table.phase,
      ),
    )
    if (
      !receipt ||
      receipt.rowsRead !== table.rows ||
      Object.values(receipt.counts).reduce((sum, n) => sum + n, 0) !== receipt.rowsRead ||
      receipt.units !== sources.length ||
      sources.reduce((sum, source) => sum + source.rows, 0) !== receipt.rowsRead ||
      sources.some(
        (source) => Object.values(source.counts).reduce((sum, n) => sum + n, 0) !== source.rows,
      )
    )
      mismatches.push(`${table.phase}:${table.table}`)
  }
  if (receipts.length !== expected.length) mismatches.push('table-receipt-roster')
  // RFC-626: finalize may have moved rows out of the target after their units committed, and
  // the source-side counts above cannot see that. What a business table holds must equal what
  // the committed units wrote to it minus what finalize moved to the archive. Only units write
  // business rows; the migration metadata tables are not part of this.
  if (finalized.dispositions) {
    const written = new Map<string, number>()
    for (const unit of units)
      if (unit.outcome === 'committed')
        for (const target of unit.receipt.targets)
          written.set(target.table, (written.get(target.table) ?? 0) + target.rows)
    const removed = new Map<string, Set<string>>()
    for (const disposition of finalized.dispositions)
      if (disposition.action === 'set-aside') {
        const keys = removed.get(disposition.targetTable) ?? new Set<string>()
        keys.add(disposition.targetKey)
        removed.set(disposition.targetTable, keys)
      }
    for (const table of input.registry.tables) {
      const counted = await input.target.execute(
        `SELECT COUNT(*) AS count FROM ${targetTableName(input.target.provider, table.id)}`,
      )
      const actual = Number(counted[0]?.count)
      const wanted = (written.get(table.id) ?? 0) - (removed.get(table.id)?.size ?? 0)
      if (actual !== wanted) mismatches.push(`target:${table.id}:${actual}!=${wanted}`)
    }
  }
  add('receipt-conservation', mismatches.length === 0, { mismatches })
  add(
    'constraints',
    finalized.runId === runId &&
      finalized.deferredConstraintsApplied &&
      finalized.violations.length === 0,
    { violations: finalized.violations.map((row) => ({ ...row })) },
  )
  add('integrity', finalized.integrity.length === 0, { messages: finalized.integrity })
  add('catalog', finalized.catalogAdmitted, { admitted: finalized.catalogAdmitted })
  add('identity', finalized.identityVerified, { verified: finalized.identityVerified })
  const missingSeeds: string[] = []
  for (const contribution of input.registry.contributions)
    for (const seed of contribution.seeds ?? []) {
      const table = input.registry.tables.find((table) => table.id === seed.table)
      if (!table) throw new Error(`v3-seed-table-missing: ${seed.table}`)
      for (const row of seed.rows) {
        const key = encodeMigrationKey(
          seed.table,
          table.primaryKey.map((name) => {
            const column = Object.values(table.columns).find((column) => column.name === name)!
            const value = Object.hasOwn(row, name)
              ? row[name]
              : column.default.kind === 'literal'
                ? column.default.value
                : undefined
            if (value === undefined || (typeof value === 'object' && value !== null))
              throw new Error(`v3-seed-key-not-literal: ${seed.table}.${name}`)
            return canonicalValue(value)
          }),
        )
        if (!(await meta.probeTarget({ table: seed.table, key }))) missingSeeds.push(key)
      }
    }
  add('required-seeds', missingSeeds.length === 0, { missing: missingSeeds })
  let contentDrift: ValidationReport['contentDrift'] = []
  let contentError: string | null = null
  try {
    contentDrift = await input.inventory.verifyUnchanged(meta.artifacts({ runId }))
  } catch (error) {
    contentError = error instanceof Error ? error.message : String(error)
  }
  add('content', contentError === null && contentDrift.length === 0, {
    drift: contentDrift.map((row) => ({ ...row })),
    error: contentError,
  })
  const restrictions = await meta.restrictions({ runId })
  // RFC-637: the dispositions are read page by page; only those with a history restriction stay.
  const historyDispositions: RowDisposition[] = []
  for await (const row of meta.dispositions({ runId }))
    if (row.history) historyDispositions.push(row)
  const restrictionDigest = historyRestrictionsDigest(restrictions)
  const restrictionsMatch =
    restrictions.length === historyDispositions.length &&
    historyDispositions.every((row) =>
      restrictions.some(
        (entry) =>
          entry.sourceTable === row.sourceTable &&
          entry.sourceKey === row.sourceKey &&
          entry.sourcePhase === (row.sourcePhase ?? 'current') &&
          valueDigest(entry.history) === valueDigest(row.history),
      ),
    )
  add('history-restrictions', restrictionsMatch, {
    digest: restrictionDigest,
    count: restrictions.length,
  })
  const probes = await runReadOnlyProbes(input.target, input.probes)
  add(
    'probes',
    probes.every((probe) => probe.passed),
    { results: probes.map((probe) => ({ ...probe })) },
  )
  const validationBlocks: ConversionBlock[] = checks
    .filter((check) => !check.passed)
    .map((check) => ({
      code: `v3-validation-${check.check}`,
      scope: 'global',
      sourceTable: null,
      sourceKey: null,
      taskId: null,
      runId: null,
      missingFields: [],
      detail: check.detail,
    }))
  const payload = {
    version: 1 as const,
    runId,
    validatedAt: input.now(),
    passed: checks.every((check) => check.passed),
    checks,
    blocks: validationBlocks,
    contentDrift,
    historyRestrictionsDigest: restrictionDigest,
    probes,
  }
  const report = { ...payload, digest: valueDigest(payload) }
  await input.target.transaction((tx) => meta.withConnection(tx).saveValidation(report))
  return report
}
