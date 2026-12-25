// RFC-739: `db migration trace` — why a source row became what it is. The run is replayed on the source as it was frozen, with
// the rules it was converted with; nothing is written but the replay's own files. What the operation recorded is found the
// way its own steps find it (`epochLocalPath`): the folder of the installation may have been moved since.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readSourceTable } from '@/platform/persistence/migration/conversion/readSource'
import { resolveContributions } from '@/platform/persistence/migration/conversion/plan'
import { encodeMigrationKey } from '@/platform/persistence/migration/conversion/migrationKey'
import type { BootUpgradeFacts } from '@/platform/persistence/migration/conversion/bootUpgradeFacts'
import { explainSourceRow } from '@/platform/persistence/migration/conversion/trace'
import type {
  FreezeContentManifest,
  FrozenSourceHandle,
  MigrationRun,
} from '@/platform/persistence/migration/run/types'
import {
  epochContentManifest,
  epochContentRoot,
  epochLocalPath,
  epochRunArtifacts,
  materializeEpochBackup,
  type EpochRecordedFiles,
  type EpochSwitchDependencies,
} from '../../application/epochSwitch/session'
import { createMigrationTraceQuery } from '../../application/epochSwitch/trace'
import type { EpochSwitchMaterial } from './switchMaterial'
import { EpochSwitchError } from '../../domain/epochSwitch/model'
import { epochConversionInput } from './conversionSteps'

export function createEpochTrace(
  material: Pick<EpochSwitchMaterial, 'schema' | 'contributions' | 'conversionInput'>,
  deps: Pick<EpochSwitchDependencies, 'journal' | 'content'> &
    Required<
      Pick<EpochSwitchDependencies, 'sourceFor' | 'postgresqlArchive' | 'materializeBackup'>
    >,
): NonNullable<EpochSwitchDependencies['trace']> {
  return (meta, input) => {
    const withSource = async <T>(
      run: MigrationRun,
      body: (frozen: {
        readonly source: FrozenSourceHandle
        readonly recorded: EpochRecordedFiles
        /** What the old release left to be done at its next start; rules of the run depend on it. */
        readonly bootUpgradeFacts: BootUpgradeFacts | undefined
      }) => Promise<T>,
    ) => {
      const operation = await deps.journal.read(run.operationId)
      if (!operation?.payload.inputs.contentRoot)
        throw new EpochSwitchError('v3-trace-frozen-source-required')
      const root = deps.journal.operationRoot(run.operationId)
      const recorded = {
        deps,
        journal: operation,
        materializedBackupRoot: await materializeEpochBackup(deps, operation),
      }
      let location = operation.payload.source.location
      if (location.kind === 'backup')
        location = { ...location, root: epochLocalPath(recorded, location.root) }
      if (location.kind === 'sqlite-file') {
        const name = `runs/${run.runId}/trace/source-pointer.json`
        if (operation.payload.source.pointer.bytesBase64 !== null)
          await deps.journal.writeOnce(
            run.operationId,
            name,
            Buffer.from(operation.payload.source.pointer.bytesBase64, 'base64'),
          )
        location = {
          ...location,
          path:
            !existsSync(location.path) && existsSync(join(root, 'source/db.sqlite'))
              ? join(root, 'source/db.sqlite')
              : location.path,
          pointerPath: join(root, name),
        }
      }
      // Whoever explains a run reads the source the way that run read it, however they were started themselves.
      const { resolution } = run.conversionPlan
      const source = await deps.sourceFor(operation).freeze({
        location,
        ...(location.kind === 'postgresql-database'
          ? {
              postgresqlArchive: (source: FrozenSourceHandle) =>
                deps.postgresqlArchive(source, operation),
            }
          : {}),
        emptyTables: run.emptyTables,
        operationRoot: join(root, `runs/${run.runId}/source`),
        artifacts: epochRunArtifacts(operation, deps.journal.artifacts?.(run.operationId)),
        ...(resolution ? { resolution } : {}),
        expected: {
          watermark: run.binding.sourceWatermark,
          preUpgradeWatermark: run.binding.preUpgradeWatermark,
          sourceGenerationId: run.binding.sourceGenerationId,
        },
      })
      try {
        const facts = await deps.journal.readArtifact(
          run.operationId,
          `runs/${run.runId}/frozen/boot-upgrade-facts.json`,
        )
        return await body({
          source,
          recorded,
          bootUpgradeFacts: facts
            ? (JSON.parse(Buffer.from(facts).toString('utf8')) as BootUpgradeFacts)
            : undefined,
        })
      } finally {
        await source.close()
      }
    }
    return createMigrationTraceQuery({
      meta,
      sourceProbe: {
        groupKeys(query) {
          return withSource(query.run, async ({ source }) => {
            // By what a rule groups its rows does not depend on the facts of the old release's next start.
            const rule = resolveContributions({
              preflight: source.preflight,
              preUpgradePreflight: source.preUpgrade?.preflight,
              target: material.schema,
              contributions: material.contributions,
            }).rules.find(
              (rule) =>
                rule.ref.id === query.rule && (rule.sourcePhase ?? 'current') === query.sourcePhase,
            )
            if (rule?.unit.kind !== 'group') return []
            const column =
              rule.unit.driver === query.sourceTable
                ? rule.unit.groupColumn
                : rule.unit.members.find((member) => member.table === query.sourceTable)?.column
            if (!column) return []
            const reader =
              query.sourcePhase === 'pre-upgrade' ? source.preUpgrade?.reader : source.reader
            if (!reader) return []
            // RFC-626: an automatic run converts tables that hold rows the frozen codec
            // rejects; the strict chunk reader throws on those. Such a table is read the way
            // the conversion read it. A row that could not be decoded has its own disposition
            // and needs no group.
            if (query.run.conversionPlan.resolution === 'automatic') {
              const preflight =
                query.sourcePhase === 'pre-upgrade'
                  ? source.preUpgrade!.preflight
                  : source.preflight
              const row = (
                await readSourceTable({
                  source: reader,
                  preflight,
                  table: query.sourceTable,
                  phase: query.sourcePhase,
                  limit: query.run.conversionPlan.chunkLimit,
                })
              ).find((entry) => entry.encodedKey === query.sourceKey)
              const group = row && !row.codecFailure ? row.values[column] : undefined
              return typeof group === 'string' ? [group] : []
            }
            let afterKey: Parameters<typeof reader.readChunk>[1] = null
            for (;;) {
              const chunk = await reader.readChunk(
                query.sourceTable,
                afterKey,
                query.run.conversionPlan.chunkLimit,
              )
              const index = chunk.rows.findIndex(
                (row) => encodeMigrationKey(query.sourceTable, row.key) === query.sourceKey,
              )
              if (index >= 0) {
                const group = chunk.decodedRows[index]?.[column]
                return typeof group === 'string' ? [group] : []
              }
              if (!chunk.rows.length || !chunk.lastKey) return []
              afterKey = chunk.lastKey
            }
          })
        },
      },
      replay: {
        replay(query) {
          return withSource(query.run, async (frozen) => {
            const { source, recorded, bootUpgradeFacts } = frozen
            const bytes = await deps.journal.readArtifact(
              query.operationId,
              `runs/${query.run.runId}/frozen/content-manifest.json`,
            )
            if (!bytes) throw new EpochSwitchError('v3-trace-manifest-missing')
            const manifest = JSON.parse(
              Buffer.from(bytes).toString('utf8'),
            ) as FreezeContentManifest
            // RFC-626: a replay converts exactly as the run did — same resolution, the tasks
            // the run ended, and the refusals it recorded.
            const resolution = query.run.conversionPlan.resolution
            const inventory = await deps.content.open({
              source,
              manifest: epochContentManifest(recorded, manifest),
              root: epochContentRoot(recorded),
              ...(resolution ? { resolution } : {}),
            })
            const result = await explainSourceRow(
              epochConversionInput(material, {
                source,
                content: inventory,
                scratchRoot: join(
                  deps.journal.operationRoot(query.operationId),
                  `runs/${query.run.runId}/trace-scratch`,
                ),
                planTime: query.run.conversionPlan.planTime,
                chunkLimit: query.run.conversionPlan.chunkLimit,
                targetGeneration: query.run.conversionPlan.targetGeneration,
                candidateBuild: query.run.conversionPlan.candidateBuild,
                sourceBackupId: query.run.conversionPlan.sourceBackupId,
                contentManifestDigest: query.run.conversionPlan.contentManifestDigest,
                bootUpgradeFacts,
                operatorDecisions: query.run.conversionPlan.operatorDecisions,
                ...(resolution
                  ? { resolution, settlements: query.run.conversionPlan.settlements ?? [] }
                  : {}),
              }),
              query.table,
              query.key,
              query.phase,
              resolution ? await meta.loadRejections?.(query.run.runId) : undefined,
            )
            return {
              runId: query.run.runId,
              sourceTable: result.sourceTable,
              sourceKey: result.sourceKey,
              sourcePhase: result.sourcePhase,
              proof: result.found ? ('replay' as const) : ('not-found' as const),
              class: result.class,
              dispositions: result.dispositions,
              unit: null,
              targets: await Promise.all(
                result.targets.map(async (target) => ({
                  ...target,
                  probed: true,
                  present: await meta.probeTarget(target),
                })),
              ),
              artifacts: [],
              restrictions: result.dispositions.flatMap((row) =>
                row.history ? [row.history] : [],
              ),
              blocks: result.blocks,
              archive: result.dispositions.find((row) => row.archive)?.archive ?? null,
            }
          })
        },
      },
    })(input)
  }
}
