// RFC-739: which epoch a backup is from. An epoch-1 backup is converted (`db migration`), an epoch-2 one is restored as it
// is; the operator only names a file. RFC-749: with a floor in force nothing is converted, and an older backup is refused here.
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { extractTarGz } from '@/platform/persistence/archive'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { recordedLiveLogicalContract } from '@/platform/persistence/schema/history/logicalHistory'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { readManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
import { RestoreDowngradeError } from '@/platform/persistence/sqlite/systemProviderRestore'
import type { EpochSwitchMaterial } from '../epochSwitch/switchMaterial'
import { admitUnpackedBackup, readLogicalEnvelope } from './olderBackup'
import type { RestoreArtifactVerifier } from './restoreArtifactVerification'

type RestoreEpoch = 'epoch1' | 'epoch2'

export interface RestoreClassificationRequest {
  readonly artifact: string
  /** The verb of the operator; a refusal repeats it. */
  readonly operation: 'restore' | 'stage'
  readonly skipIntegrityCheck: boolean
  /** The verifier the restore operations will use too (the archive is read once). */
  readonly artifactVerifier: RestoreArtifactVerifier
}

/** The contract the backup's own manifest records; the newer of the two forms first. */
function recordedContractDigest(root: string): string | undefined {
  const manifest = readManifest(root)
  const digest = manifest?.manifestVersion === 2 ? manifest.database.schemaDigest : undefined
  if (digest) return digest
  const envelope = readLogicalEnvelope(root) as { payload: { schemaDigest: string } } | undefined
  return envelope?.payload.schemaDigest
}

/** What the database file says about itself, for a backup whose manifest names no contract this release knows. */
function databaseFileEpoch(
  path: string,
  schemaHistory: SchemaHistoryRuntime,
  contractRecorded: boolean,
): RestoreEpoch {
  const database = openSqliteForRead(path)
  try {
    if (!database.query("SELECT 1 FROM sqlite_schema WHERE name='aw_meta_schema_history'").get())
      // Released pre-contract SQLite backups carried obsolete logical digests.
      // Their frozen raw journal, including aliases, remains V1's authority.
      return 'epoch1'
    const receipt = database
      .query(
        'SELECT version, artifact_json FROM aw_meta_schema_history ORDER BY version DESC LIMIT 1',
      )
      .get() as { version: number; artifact_json: string } | null
    if (!receipt) throw new Error('restore-artifact-recorded-contract-missing')
    const headVersion = schemaHistory.head().contract.version
    if (receipt.version > headVersion) throw new RestoreDowngradeError(receipt.version, headVersion)
    const recorded = JSON.parse(receipt.artifact_json) as {
      contract: { contract: { schemaEpoch?: number } }
    }
    if (recorded.contract.contract.schemaEpoch !== 2)
      throw new Error('restore-artifact-contract-unsupported')
    if (contractRecorded)
      throw new Error(
        'restore refused: backup is NEWER than this binary or has an unsupported recorded epoch-2 contract; you cannot downgrade — upgrade the binary or pick an older backup',
      )
    return 'epoch2'
  } finally {
    database.close()
  }
}

/**
 * Selection is made by the recorded logical contract, before any target is opened. RFC-716: the archive is checked
 * first (gunzip, digest against its receipt) — every CLI restore verb (plan, `--dry-run`, `--yes`, `--stage`) passes
 * here; `--skip-integrity-check` skips the check — and the classification extract lives under the home's `backups/`
 * with its writer's pid (the backup sweep removes one a killed command left; `$TMPDIR` was out of its reach).
 */
export function createRestoreArtifactClassification(input: {
  readonly material: Pick<EpochSwitchMaterial, 'logicalContract' | 'schemaHistory'>
  readonly backupsDir: string
}): (request: RestoreClassificationRequest) => Promise<RestoreEpoch> {
  const { logicalContract, schemaHistory } = input.material
  const classify = async (root: string, operation: string): Promise<RestoreEpoch> => {
    await admitUnpackedBackup(root, { contract: logicalContract(), schemaHistory })
    const digest = recordedContractDigest(root)
    if (digest) {
      if (await recordedLiveLogicalContract(digest, logicalContract(), schemaHistory))
        return 'epoch2'
      const legacy = await loadFrozenEpoch1History()
      if (legacy.postgresql.versions.some((version) => version.contract.digest === digest))
        return 'epoch1'
    }
    const file = join(root, 'db.sqlite')
    if (existsSync(file)) return databaseFileEpoch(file, schemaHistory, Boolean(digest))
    if (digest)
      throw new Error(
        `restore refused: backup is NEWER than this binary or has an unsupported recorded contract (${digest}); ` +
          'you cannot downgrade — upgrade the binary or pick an older backup',
      )
    // An archive with neither a recorded logical contract nor a SQLite file is
    // not an old-epoch backup. Preserve the operator's original refusal before
    // any conversion plan or pending restore can be created.
    throw new Error(`${operation} refused: backup contains no db.sqlite (not a backup tarball?)`)
  }
  return async ({ artifact, operation, skipIntegrityCheck, artifactVerifier }) => {
    if (!existsSync(artifact)) throw new Error(`restore failed: no such file: ${artifact}`)
    if (statSync(artifact).isDirectory()) return await classify(artifact, operation)
    if (!skipIntegrityCheck) await artifactVerifier.verify(artifact)
    const root = join(
      input.backupsDir,
      `.classify-${process.pid}-${crypto.randomUUID().replaceAll('-', '')}`,
    )
    mkdirSync(root, { recursive: true })
    try {
      await extractTarGz(artifact, root)
      return await classify(root, operation)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}
