import { startMaintenanceTicker } from '@/platform/background/maintenanceTicker'
// RFC-398 §7.3: the same automatic application as the CLI, and the real daemon preparation entry.
import { readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { composeEpochSwitchMaterial } from '@/bootstrap/conversionRules'
import { createSourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { createEpochSwitchApplication } from '@/modules/system-operations/application/epochSwitch/application'
import { autoUpgrade } from '@/modules/system-operations/application/epochSwitch/autoUpgrade'
import { prepareDaemonDatabaseProviderForBoot } from '@/modules/system-operations/composition/daemonDatabase'
import { composeLocalEpochSwitchDependencies } from '@/modules/system-operations/composition/localEpochSwitch'
import { parseEpochSwitchJournal } from '@/modules/system-operations/domain/epochSwitch/model'
import {
  createAutoUpgradeRecords,
  recordProvisionedOnce,
} from '@/modules/system-operations/infrastructure/epochSwitch/autoUpgradeRecords'
import { createLegacyMigrationFinalize } from '@/modules/system-operations/infrastructure/epochSwitch/legacyMigrationFinalize'
import { createAutoUpgradeSessionLock } from '@/modules/system-operations/infrastructure/local/autoUpgradeSessionLock'
import { autoUpgradeTestCheckpoint } from '@/modules/system-operations/infrastructure/local/autoUpgradeTestHooks'
import { createUpgradeProvisioning } from '@/modules/system-operations/infrastructure/local/epochSwitchInstallation'
import { equal, invariant } from './data'
import type { BuiltRelease } from './build'
import type { SourceCensus } from './source'
import { supplyMatrixInputs } from './fixtureInputs'
import { prepareRfc395SourceManifest } from '../rfc395SourceManifestFixture'
import type { Snapshot } from './data'

export async function automaticUpgrade(built: BuiltRelease, expected: { rows: Snapshot }) {
  const appHome = built.home,
    env = built.env,
    config = loadConfig(join(appHome, 'config.json'))
  const lock = createAutoUpgradeSessionLock({
    appHome,
    startMonitor: (onTick) =>
      startMaintenanceTicker({
        job: 'auto-upgrade-lock',
        intervalMs: 1000,
        phaseOffsetMs: 1000,
        keepAlive: true,
        onTick,
      }),
  })
  const records = createAutoUpgradeRecords(appHome)
  const provisioning = createUpgradeProvisioning({
    appHome,
    env,
    database: config.database,
    recordProvisioned: recordProvisionedOnce(records),
  })
  const sourceWatch = createSourceWatch()
  try {
    const epoch = composeLocalEpochSwitchDependencies(composeEpochSwitchMaterial(), {
      appHome,
      env,
      config,
      ...(config.database.provider === 'sqlite'
        ? {
            testSeams: {
              sourceManifest: () => prepareRfc395SourceManifest({ provider: 'sqlite' }),
            },
          }
        : {}),
      autoUpgradeRecords: records,
      retainedDatabases: provisioning?.retained,
      progress: undefined,
      automatic: {
        sourceWatch,
        sessionLock: lock,
        checkpoint: autoUpgradeTestCheckpoint,
        nextTargetLocation: provisioning?.nextTargetLocation,
      },
    })
    let census: SourceCensus | undefined
    supplyMatrixInputs(epoch, built, expected, (value) => {
      census = value
    })
    const result = await autoUpgrade({
      epoch,
      application: createEpochSwitchApplication(epoch),
      records,
      lock,
      legacy: createLegacyMigrationFinalize({ appHome, env }),
      provisioning,
      // The converter is what is tested here; the program refuses this home (RFC-749).
      installationRefusal: async () => null,
      converts: true,
      enabled: config.autoEpochMigration !== false,
      standalone: true,
    })
    equal(result.outcome, 'done', `auto-upgrade ${JSON.stringify(result)}`)
    invariant(result.operationId, 'automatic operation ID missing')
    const journal = parseEpochSwitchJournal(
      readFileSync(
        join(appHome, 'database-migrations', result.operationId, 'epoch-switch.json'),
        'utf8',
      ),
    )
    equal(journal.payload.phase, 'verified', 'strict checks must precede daemon writes')
    invariant(census, 'conversion input was not observed')
    return { journal, census }
  } finally {
    sourceWatch.close()
  }
}

export function epochOperations(home: string): string[] {
  const root = join(home, 'database-migrations')
  return existsSync(root)
    ? readdirSync(root)
        .filter((name) => /^dbm_e2_/.test(name))
        .sort()
    : []
}
export async function prepareNativeHistory(built: BuiltRelease): Promise<void> {
  const configPath = join(built.home, 'config.json')
  const config = loadConfig(configPath)
  const initial = epochOperations(built.home)
  const prepared = await prepareDaemonDatabaseProviderForBoot({
    kind: 'file',
    configuration: {
      read: () => loadConfig(configPath).database,
      write(database) {
        writeFileSync(configPath, JSON.stringify({ ...loadConfig(configPath), database }))
      },
    },
    file: {
      config: config.database,
      sqlitePath: built.sourcePath,
      generationPointerPath: join(built.home, 'database-generation.json'),
      operationsRoot: join(built.home, 'database-migrations'),
      contract: getLogicalSchemaContract(),
      liveSchema: persistenceSchemaBinding,
      env: built.env,
      lockPath: join(built.home, '.daemon.lock'),
      backupOnMigration: false,
      sqliteOptions: {},
    },
  })
  await prepared.runtime.close()
  equal(
    epochOperations(built.home),
    initial,
    'native preparation must not create epoch conversions',
  )
}
