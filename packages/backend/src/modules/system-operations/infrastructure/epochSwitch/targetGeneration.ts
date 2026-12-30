import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { persistenceDialect } from '@/platform/persistence/nativeDialect'
import { existsSync, mkdirSync, renameSync, statfsSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import type { SchemaRegistry } from '@/platform/persistence/schema/registry'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import type { HistoryCatalogCache } from '@/platform/persistence/schema/history/catalog'
import { installConversionTarget } from '@/platform/persistence/migration/target/install'
import { firstLiveWriteAt } from '@/platform/persistence/schema/history/markers'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import { parameters } from '@/platform/persistence/schema/history/connection'
import { valueDigest, bytesDigest } from '@/platform/persistence/migration/conversion/digest'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { requiredSeedKeys } from '@/platform/persistence/migration/conversion/requiredSeeds'
import { errorCode, errorText } from '@/platform/errors/errorText'
import {
  FINALIZE_REFERENCE_CODE,
  FINALIZE_REFERENCE_UNIT,
  resolveDanglingReferences,
} from '@/platform/persistence/migration/target/dangling'
import type {
  ConversionTargetConnection,
  EpochTargetLocation,
  FinalizeDisposition,
  HealthReport,
  TargetFinalizeReport,
} from '@/platform/persistence/migration/run/types'
import {
  openConversionTarget,
  sqliteTargetIsEmpty,
} from '@/platform/persistence/migration/target/connection'
import { createTargetLoader } from '@/platform/persistence/migration/target/loader'
import {
  enforceDeferredConstraints,
  checkTargetIntegrity,
} from '@/platform/persistence/migration/target/finalize'
import {
  targetIdentityHighWater,
  applyIdentityHighWater,
  verifyIdentityHighWater,
} from '@/platform/persistence/migration/target/identity'
import { admitConversionTarget } from '@/platform/persistence/migration/target/admission'
import type {
  TargetGenerationHandle,
  TargetGenerationPort,
} from '../../application/ports/epochSwitch'
import {
  parseActivationReceipt,
  parseRollbackReceipt,
  parseSwitchReceipt,
  assertActivationApproval,
} from '../../domain/epochSwitch/documents'
import { canonicalOperatorDecisions, type EpochSwitchFaults } from '../../domain/epochSwitch/model'
import {
  collectActivationEvidence,
  sameActivationEvidence,
} from '../../domain/epochSwitch/activationEvidence'
import { EPOCH2_META_TABLES } from '../persistence/migrationMetaTables'
import { createMigrationMetaStore } from './metaStore'
import { createTargetConversionSink } from './conversionSink'
import { createMigrationTraceStore } from './traceStore'
import { validateConversionRun, runReadOnlyProbes } from './validation'
import { exportMigrationReceipts } from './receiptExport'

const PROVIDER_AT = {
  'sqlite-file': 'sqlite',
  'postgresql-target': 'postgresql',
} as const satisfies Readonly<Record<EpochTargetLocation['kind'], DatabaseProvider>>

export interface TargetGenerationOptions {
  readonly appHome: string
  readonly registry: SchemaRegistry
  readonly head: HistoryVersion
  readonly catalogCache: HistoryCatalogCache
  readonly now?: () => number
  readonly postgresql: {
    open(
      location: Extract<EpochTargetLocation, { kind: 'postgresql-target' }>,
    ): Promise<ConversionTargetConnection>
    preflight: TargetGenerationPort['preflight']
  }
  /**
   * RFC-637 §3.4: where the receipt export's files go. `operation-root` writes them under the
   * local operation root; `artifact-port` (hosted, whose operation root is only the Job's scratch)
   * streams them into the operation's artifact store.
   */
  readonly receiptStorage: 'operation-root' | 'artifact-port'
}
/** Shared by the opened handle and by the retirement that does not open one (RFC-626). */
async function retireUnwrittenGeneration(
  target: ConversionTargetConnection,
  meta: ReturnType<typeof createMigrationMetaStore>,
  generationId: string,
  now: () => number,
): Promise<'retired' | 'already-retired' | 'written'> {
  return target.transaction(async (tx) => {
    const store = meta.withConnection(tx)
    // A's first-write fence locks this generation row in the business transaction.
    const lock = persistenceDialect(tx.provider).rowLock
    const rows = await tx.execute(
      `SELECT state FROM ${metaTableName(tx.provider, 'generations')} WHERE generation_id = ${parameters(tx, 1)}${lock}`,
      [generationId],
    )
    if (!rows.length) throw new Error('v3-target-generation-missing')
    const markerLock = persistenceDialect(tx.provider).rowLock
    await tx.execute(
      `SELECT first_live_write_at FROM ${metaTableName(tx.provider, 'first_write')} WHERE generation_id = ${parameters(tx, 1)}${markerLock}`,
      [generationId],
    )
    if ((await firstLiveWriteAt(tx, generationId)) !== null) return 'written'
    if (rows[0]!.state === 'retired') return 'already-retired'
    if ((await store.select('switch_receipts', { generationId, kind: 'completed' })).length)
      throw new Error('v3-rollback-completed')
    await store.update('generations', { generationId }, { state: 'retired', retiredAt: now() })
    const gen = (await store.select('generations', { generationId }))[0]!
    if (gen.runId) await store.update('migration_runs', { runId: gen.runId }, { state: 'retired' })
    return 'retired'
  })
}
/** RFC-626: the finalize dispositions of a run, as persisted, in table / key / foreign key order. */
async function finalizeDispositions(
  meta: ReturnType<typeof createMigrationMetaStore>,
  runId: string,
): Promise<readonly FinalizeDisposition[]> {
  const found: FinalizeDisposition[] = []
  // RFC-637: read page by page; only finalize's own decisions are kept.
  for await (const row of meta.scan('migration_records', { runId, kind: 'decision' })) {
    if (!String(row.unitId).startsWith(FINALIZE_REFERENCE_UNIT)) continue
    const payload = (row.recordJson as { payload: FinalizeDisposition }).payload
    found.push({
      targetTable: payload.targetTable,
      targetKey: payload.targetKey,
      foreignKey: payload.foreignKey,
      references: payload.references,
      action: payload.action,
      archive: payload.archive,
    })
  }
  return found.sort((a, b) => {
    const left = canonicalSchemaJson([a.targetTable, a.targetKey, a.foreignKey])
    const right = canonicalSchemaJson([b.targetTable, b.targetKey, b.foreignKey])
    return left < right ? -1 : left > right ? 1 : 0
  })
}
export function createTargetGenerationHandle(input: {
  target: ConversionTargetConnection
  generationId: string
  registry: SchemaRegistry
  head: HistoryVersion
  catalogCache: HistoryCatalogCache
  now?: () => number
  receiptStorage: TargetGenerationOptions['receiptStorage']
  faults?: EpochSwitchFaults
}): TargetGenerationHandle {
  const { target, generationId, registry, head, catalogCache } = input
  const now = input.now ?? Date.now
  const meta = createMigrationMetaStore({ target, registry })
  const admitted = () =>
    admitConversionTarget(target, { head, metaTables: EPOCH2_META_TABLES, catalogCache })
  const handle: TargetGenerationHandle = {
    generationId,
    provider: target.provider,
    openRun(row, options) {
      if (
        row.conversionPlan.targetGeneration !== generationId ||
        row.conversionPlan.targetContractDigest !== head.contract.contract.digest
      )
        throw new Error('v3-run-target-mismatch')
      return createTargetConversionSink({
        target,
        loader: createTargetLoader({ registry, provider: target.provider }),
        meta,
        run: row,
        now,
        fault: input.faults,
        ...(options?.resolution ? { resolution: options.resolution } : {}),
      })
    },
    recordApproval: (approval) =>
      target.transaction((tx) => meta.withConnection(tx).recordApproval(approval)),
    async finalize({ runId, dangling }) {
      const run = await meta.migrationRun(runId)
      if (
        !run?.summaryDigest ||
        !['converted', 'blocked', 'validated'].includes(run.state) ||
        run.binding.targetGeneration !== generationId
      )
        throw new Error('v3-finalize-before-finish')
      const deferred = persistenceDialect(target.provider).deferredForeignKeys
        ? head.postgresql.head.filter(
            (statement) => statement.kind === 'constraint' && statement.logicalId.includes(':fk:'),
          )
        : []
      let violations: TargetFinalizeReport['violations'] = []
      let deferredConstraintsApplied = false
      try {
        // RFC-626: clear or move away references to rows that are not here before the
        // constraints go on; every change is recorded in the transaction that makes it.
        if (dangling)
          await resolveDanglingReferences(target, {
            registry,
            policies: dangling.policies,
            requiredSeedKeys: requiredSeedKeys(registry),
            journal: {
              recorded: async (tx, unitId) =>
                (await meta.withConnection(tx).select('migration_records', { runId, unitId }))
                  .length > 0,
              async record(tx, unitId, disposition, detail, archive) {
                const store = meta.withConnection(tx)
                const record = {
                  kind: 'decision',
                  code: FINALIZE_REFERENCE_CODE,
                  payload: { ...disposition, ...(detail as object) },
                } as const
                if (archive && !(await store.archive({ runId, ref: archive.ref })))
                  await store.insert('migration_archives', {
                    runId,
                    archiveRef: archive.ref,
                    unitId,
                    kind: 'deleted-row',
                    sourceTable: disposition.targetTable,
                    format: 'logical-row@1',
                    rows: 1,
                    byteSize: archive.bytes.byteLength,
                    bytes: archive.bytes,
                  })
                await store.insert('migration_records', {
                  runId,
                  unitId,
                  ordinal: 0,
                  kind: record.kind,
                  tableName: disposition.targetTable,
                  recordJson: record,
                  recordDigest: valueDigest(record),
                })
              },
            },
          })
        violations = await enforceDeferredConstraints(target, { registry, deferred })
        deferredConstraintsApplied = violations.length === 0
        if (deferredConstraintsApplied)
          await target.transaction(async (tx) => {
            const store = meta.withConnection(tx)
            const key = { runId, unitId: 'v3:finalize:constraints', ordinal: 0 }
            const record = {
              kind: 'decision',
              code: 'v3-deferred-constraints-applied',
              payload: {
                generationId,
                provider: target.provider,
                planDigest: head[target.provider].digest,
                deferredDigest: valueDigest(deferred),
              },
            } as const
            const previous = (await store.select('migration_records', key))[0]
            if (previous) {
              if (previous.recordDigest !== valueDigest(record))
                throw new Error('v3-finalize-constraint-conflict')
            } else
              await store.insert('migration_records', {
                ...key,
                kind: record.kind,
                tableName: null,
                recordJson: record,
                recordDigest: valueDigest(record),
              })
          })
      } catch (error) {
        deferredConstraintsApplied = false
        violations = [
          {
            table: null,
            targetKey: null,
            constraint: null,
            message: error instanceof Error ? error.message : String(error),
            kind: 'foreign-key',
            referencedTable: null,
          },
        ]
      }
      if (deferredConstraintsApplied) input.faults?.('after-deferred-constraints')
      const integrity = await checkTargetIntegrity(target)
      input.faults?.('after-integrity-check')
      const identityHighWater = await targetIdentityHighWater(target, {
        registry,
        values: await meta.identityHighWater(runId),
      })
      let identityVerified = false
      try {
        await target.transaction(async (tx) => {
          await applyIdentityHighWater(tx, { registry, values: identityHighWater })
          identityVerified = await verifyIdentityHighWater(tx, identityHighWater)
          if (identityVerified)
            await meta.withConnection(tx).saveIdentity(runId, identityHighWater, now())
        })
      } catch {
        identityVerified = false
      }
      if (identityVerified) input.faults?.('after-identity-high-water')
      let catalogAdmitted = false
      try {
        await admitted()
        catalogAdmitted = true
      } catch {
        catalogAdmitted = false
      }
      if (catalogAdmitted) input.faults?.('after-catalog-admission')
      // Derived from the persisted records, so a finalize that is repeated or resumed half
      // way reports the same list.
      const dispositions = dangling ? await finalizeDispositions(meta, runId) : undefined
      const report = {
        version: 1 as const,
        runId,
        deferredConstraintsApplied,
        violations,
        integrity,
        catalogAdmitted,
        identityHighWater,
        identityVerified,
        ...(dispositions ? { dispositions } : {}),
      }
      return { ...report, digest: valueDigest(report) }
    },
    async validate({ finalized: supplied, ...request }) {
      const existing = await meta.migrationRun(request.runId)
      if (existing?.receiptExportDigest && existing.validation) return existing.validation
      // RFC-626: the caller that has just finalized passes its report; finalizing twice
      // repeated the foreign-key and integrity scans of the whole target.
      const finalized = supplied ?? (await handle.finalize({ runId: request.runId }))
      return validateConversionRun({ ...request, target, meta, registry, finalized, now })
    },
    exportReceipts: ({ runId, operationRoot, artifacts, progress, exportPublished }) =>
      exportMigrationReceipts({
        target,
        meta,
        runId,
        destination: {
          'operation-root': { kind: 'operation-root', operationRoot } as const,
          'artifact-port': { kind: 'artifact-port', artifacts } as const,
        }[input.receiptStorage],
        published: exportPublished,
        progress,
      }),
    async prepareActivation(receipt, previousPointer) {
      const checked = parseActivationReceipt(JSON.stringify(receipt))
      const p = checked.payload
      await admitted()
      const foreignKeys = persistenceDialect(target.provider).enforceForeignKeys
      if (foreignKeys.length) {
        await target.execute(foreignKeys[0]!)
        if (Number((await target.execute(foreignKeys[1]!))[0]?.foreign_keys) !== 1)
          throw new Error('v3-foreign-keys-not-enabled')
      }
      await target.transaction(async (tx) => {
        const store = meta.withConnection(tx)
        const run = await store.migrationRun(p.runId)
        const gen = (await store.select('generations', { generationId }))[0]
        if (
          !gen ||
          gen.state === 'retired' ||
          !run?.validation?.passed ||
          !['validated', 'activated'].includes(run.state) ||
          !run.receiptExportDigest
        )
          throw new Error('v3-activation-before-validation')
        assertActivationApproval(checked, await store.approvals(p.runId))
        const expected = {
          operationId: run.operationId,
          kind: run.kind,
          role: run.role,
          conversionPlanDigest: run.conversionPlan.digest,
          bindingDigest: run.bindingDigest,
          summaryDigest: run.summaryDigest,
          validationDigest: run.validationDigest,
          receiptExportDigest: run.receiptExportDigest,
          contentManifestDigest: run.conversionPlan.contentManifestDigest,
          candidateBuild: run.conversionPlan.candidateBuild,
          historyRestrictionsDigest: run.validation.historyRestrictionsDigest,
        }
        if (
          Object.entries(expected).some(([key, value]) => p[key as keyof typeof p] !== value) ||
          p.target.generationId !== generationId ||
          p.target.provider !== target.provider ||
          p.target.contractDigest !== head.contract.contract.digest ||
          p.target.planDigest !== head[target.provider].digest ||
          p.source.generationId !== run.binding.sourceGenerationId ||
          p.source.watermark !== run.binding.sourceWatermark ||
          valueDigest(canonicalOperatorDecisions(p.operatorDecisions)) !==
            valueDigest(canonicalOperatorDecisions(run.conversionPlan.operatorDecisions)) ||
          p.previousPointer.bytesBase64 !==
            (previousPointer === null ? null : Buffer.from(previousPointer).toString('base64')) ||
          p.previousPointer.digest !==
            (previousPointer === null ? null : bytesDigest(previousPointer))
        )
          throw new Error('v3-activation-binding-mismatch')
        // RFC-637 §2.5: the records are read page by page and compared as multisets — a receipt
        // written by v0.20.0 lists them in another order than this release reads them.
        const evidence = await collectActivationEvidence(store.records(p.runId))
        if (
          !sameActivationEvidence(p.lineage, evidence.lineage) ||
          !sameActivationEvidence(p.writerDrain, evidence.writerDrain) ||
          !sameActivationEvidence(p.familyCutoverSource, evidence.familyCutoverSource) ||
          valueDigest(p.identityHighWater) !== valueDigest(await store.identityHighWater(p.runId))
        )
          throw new Error('v3-activation-evidence-mismatch')
        const existing = (await store.select('activation_receipts', { generationId }))[0]
        if (existing) {
          if (existing.receiptDigest !== checked.digest)
            throw new Error('v3-activation-receipt-conflict')
          return
        }
        if ((await firstLiveWriteAt(tx, generationId)) !== null)
          throw new Error('v3-activation-already-written')
        await store.insert('activation_receipts', {
          generationId,
          operationId: p.operationId,
          runId: p.runId,
          receiptJson: checked,
          receiptDigest: checked.digest,
          previousPointerBytes: previousPointer,
          previousPointerDigest: p.previousPointer.digest,
          preparedAt: p.preparedAt,
        })
        await store.update(
          'generations',
          { generationId },
          { state: 'active', activationReceiptDigest: checked.digest, activatedAt: p.preparedAt },
        )
        await store.update('migration_runs', { runId: p.runId }, { state: 'activated' })
      })
      input.faults?.('after-meta-receipt')
    },
    async healthCheck(probes) {
      let catalogAdmitted = false
      try {
        await admitted()
        catalogAdmitted = true
      } catch {
        catalogAdmitted = false
      }
      const results = await runReadOnlyProbes(target, probes)
      const payload = {
        version: 1 as const,
        checkedAt: now(),
        catalogAdmitted,
        probes: results,
        passed: catalogAdmitted && results.every((probe) => probe.passed),
      }
      return { ...payload, digest: valueDigest(payload) } satisfies HealthReport
    },
    firstLiveWriteAt: () => firstLiveWriteAt(target, generationId),
    retireIfUnwritten: () => retireUnwrittenGeneration(target, meta, generationId, now),
    async writeSwitchReceipt(receipt) {
      const checked =
        receipt.payload.kind === 'rolled-back'
          ? parseRollbackReceipt(JSON.stringify(receipt))
          : parseSwitchReceipt(JSON.stringify(receipt))
      const payload = checked.payload
      await target.transaction(async (tx) => {
        const store = meta.withConnection(tx)
        const gen = (await store.select('generations', { generationId }))[0]
        if (
          !gen ||
          payload.generationId !== generationId ||
          payload.operationId !== gen.operationId ||
          payload.runId !== gen.runId ||
          payload.activationReceiptDigest !== gen.activationReceiptDigest
        )
          throw new Error('v3-switch-receipt-binding-mismatch')
        const key = { generationId, kind: payload.kind }
        const existing = (await store.select('switch_receipts', key))[0]
        if (existing) {
          if (existing.receiptDigest !== checked.digest)
            throw new Error('v3-switch-receipt-conflict')
          return
        }
        if (payload.kind === 'rolled-back') {
          if (gen.state !== 'retired' || (await firstLiveWriteAt(tx, generationId)) !== null)
            throw new Error('v3-rollback-after-write')
        } else {
          if (
            gen.state !== 'active' ||
            !payload.health.passed ||
            payload.firstLiveWriteAt !== (await firstLiveWriteAt(tx, generationId))
          )
            throw new Error('v3-switch-health-required')
          if (
            payload.kind === 'completed' &&
            !(await store.select('switch_receipts', { generationId, kind: 'verified' })).length
          )
            throw new Error('v3-complete-before-verify')
        }
        await store.insert('switch_receipts', {
          ...key,
          receiptJson: checked,
          receiptDigest: checked.digest,
          recordedAt: payload.recordedAt,
        })
        if (payload.kind === 'completed')
          await store.update(
            'migration_runs',
            { runId: payload.runId },
            { completedAt: payload.recordedAt },
          )
      })
    },
    trace: () => createMigrationTraceStore({ target, registry }),
    close: () => target.close(),
  }
  return handle
}
export function createTargetGenerationPort(options: TargetGenerationOptions): TargetGenerationPort {
  const now = options.now ?? Date.now
  const connect = async (location: EpochTargetLocation, create: boolean) => {
    if (location.kind === 'sqlite-file')
      return openConversionTarget({
        databasePath: resolve(options.appHome, location.relativePath),
        create,
      })
    return options.postgresql.open(location)
  }
  const port: TargetGenerationPort = {
    async preflight(input) {
      if (persistenceDialect(input.provider).targetLocationKind !== input.location.kind)
        throw new Error('v3-target-provider-mismatch')
      if (input.location.kind === 'postgresql-target') {
        const result = await options.postgresql.preflight(input)
        await options.catalogCache.expected(
          options.head.postgresql,
          EPOCH2_META_TABLES,
          result.postgresqlMajor ?? undefined,
          options.head.postgresqlCatalog,
        )
        return result
      }
      const path = resolve(options.appHome, input.location.relativePath)
      let parent = dirname(path)
      while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent)
      const disk = statfsSync(parent)
      const empty = !existsSync(path) || sqliteTargetIsEmpty(path)
      return {
        provider: 'sqlite',
        location: input.location,
        fingerprint: valueDigest({ path }),
        empty,
        postgresqlMajor: null,
        encoding: 'UTF-8',
        collation: 'BINARY',
        canCreate: true,
        availableBytes: disk.bavail * disk.bsize,
        blocks: empty
          ? []
          : [
              {
                code: 'v3-target-not-empty',
                scope: 'global',
                sourceTable: null,
                sourceKey: null,
                taskId: null,
                runId: null,
                missingFields: [],
                detail: { path },
              },
            ],
      }
    },
    async create(input) {
      const checked = await port.preflight({
        location: input.location,
        provider: input.provider,
        sourceFingerprint: null,
      })
      if (!checked.empty || checked.blocks.length || !checked.canCreate)
        throw new Error('v3-target-not-empty')
      const target = await connect(input.location, true)
      try {
        const meta = createMigrationMetaStore({ target, registry: options.registry })
        await installConversionTarget(target, {
          head: options.head,
          metaTables: EPOCH2_META_TABLES,
          generationId: input.generationId,
          now: input.now,
          initialize: async (tx) => {
            await meta.withConnection(tx).insert('generations', {
              generationId: input.generationId,
              schemaEpoch: 2,
              role: input.role,
              state: 'prepared',
              provider: input.provider,
              operationId: input.operationId,
              runId: input.runId,
              sourceGenerationId: input.sourceGenerationId,
              contractDigest: options.head.contract.contract.digest,
              planDigest: options.head[input.provider].digest,
              activationReceiptDigest: null,
              createdAt: input.now,
              activatedAt: null,
              retiredAt: null,
            })
          },
        })
        return createTargetGenerationHandle({
          ...options,
          target,
          generationId: input.generationId,
          now,
          faults: input.faults,
        })
      } catch (error) {
        await target.close()
        throw error
      }
    },
    async retire(input) {
      if (persistenceDialect(input.provider).targetLocationKind !== input.location.kind)
        throw new Error('v3-target-provider-mismatch')
      if (
        input.location.kind === 'sqlite-file' &&
        !existsSync(resolve(options.appHome, input.location.relativePath))
      )
        return 'absent'
      const target = await connect(input.location, false)
      try {
        // RFC-626: identity only. The contract and plan digests of this generation belong to
        // the binary that built it and are deliberately not compared with this one's.
        const meta = createMigrationMetaStore({ target, registry: options.registry })
        let rows: Awaited<ReturnType<typeof meta.select>>
        try {
          rows = await meta.select('generations', { generationId: input.generationId })
        } catch (error) {
          // A database that was created and never installed (the process died between the
          // two) has no migration metadata at all: there is nothing to retire in it.
          if (
            errorCode(error) === '42P01' ||
            /no such table|does not exist/i.test(errorText(error))
          )
            return 'absent'
          throw error
        }
        const row = rows[0]
        if (!row) return 'absent'
        if (row.provider !== input.provider) throw new Error('v3-target-generation-mismatch')
        return await retireUnwrittenGeneration(target, meta, input.generationId, now)
      } finally {
        await target.close()
      }
    },
    async open(input) {
      if (persistenceDialect(input.provider).targetLocationKind !== input.location.kind)
        throw new Error('v3-target-provider-mismatch')
      const target = await connect(input.location, false)
      try {
        const meta = createMigrationMetaStore({ target, registry: options.registry })
        const row = (await meta.select('generations', { generationId: input.generationId }))[0]
        if (
          !row ||
          row.provider !== input.provider ||
          row.contractDigest !== options.head.contract.contract.digest ||
          row.planDigest !== options.head[input.provider].digest
        )
          throw new Error('v3-target-generation-mismatch')
        return createTargetGenerationHandle({
          ...options,
          target,
          generationId: input.generationId,
          now,
          faults: input.faults,
        })
      } catch (error) {
        await target.close()
        throw error
      }
    },
    async discard(input) {
      const provider = PROVIDER_AT[input.location.kind]
      const source =
        input.location.kind === 'sqlite-file'
          ? resolve(options.appHome, input.location.relativePath)
          : null
      const moved = join(input.destination, 'db.sqlite')
      const resuming = source && !existsSync(source) && existsSync(moved)
      const moveRemaining = () => {
        if (!source) return
        for (const suffix of ['', '-wal', '-shm'])
          if (existsSync(source + suffix)) {
            const destination = `${moved}${suffix}`
            if (existsSync(destination)) throw new Error('v3-discard-destination-conflict')
            renameSync(source + suffix, destination)
          }
      }
      // Recover the complete moved database before SQLite opens its WAL at the new path.
      if (resuming) moveRemaining()
      const location = resuming
        ? { kind: 'sqlite-file' as const, relativePath: relative(options.appHome, moved) }
        : input.location
      // By its identity: another release may have built it, whose generations this one does not open.
      const retired = await port.retire({ generationId: input.generationId, location, provider })
      if (retired === 'written') throw new Error('v3-discard-after-write')
      if (retired === 'absent') throw new Error('v3-target-generation-mismatch')
      if (source) {
        mkdirSync(input.destination, { recursive: true })
        if (!resuming) {
          const checkpoint = await connect(location, false)
          try {
            const result = await checkpoint.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            if (Number(result[0]?.busy ?? 0) !== 0) throw new Error('v3-discard-checkpoint-busy')
          } finally {
            await checkpoint.close()
          }
          moveRemaining()
        }
      }
    },
  }
  return port
}
