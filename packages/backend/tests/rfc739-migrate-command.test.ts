// RFC-739 §12.1, the line "命令": `agent-workflow migrate` and the check of a restored database. The order was written into
// `bootstrap/{migrate,deployment}.ts`; it is System Operations' now, and what it asks of an installation or of the platform is
// handed in. `rfc370-manual-migration-bindings.test.ts` has the lifetime of the database that was opened, `cli.test.ts` the
// command over a real file, the hosted integration tests the jobs over a real server. RFC-749: with a floor nothing is converted,
// and the refusal has judged the installation before; only without one does the command look whether it was converted.
import { describe, expect, test } from 'bun:test'
import { DatabaseConfigSchema } from '@agent-workflow/shared'
import {
  migrateLocalInstallation,
  type LocalMigrateEffects,
  type MigratedDatabase,
} from '@/modules/system-operations/application/databaseMigrateCommand'
import {
  migrateHostedDatabase,
  verifyRestoredHostedDatabase,
} from '@/modules/system-operations/application/hostedDatabaseCommands'
import type { InstallationFacts } from '@/modules/system-operations/domain/epochSwitch/classification'
import {
  installationBelowFloor,
  UPGRADE_FLOOR,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { createCrewStationDatabaseConfiguration } from '@/modules/system-operations/infrastructure/crewstation/deploymentDatabase'
import {
  DeploymentModeError,
  DeploymentOperationUnavailableError,
  offersAutomaticUpgrade,
  readDeploymentMode,
  unavailableOperation,
} from '@/modules/system-operations/infrastructure/deploymentMode'
import type { AutoUpgradeConclusion } from '@/modules/system-operations/public/types'
import { INSTALLED_POINTER } from './helpers/installedPointer'

const FRESH: InstallationFacts = {
  pointer: null,
  provider: 'sqlite',
  sourceExists: false,
  operation: null,
  rfc349Operation: null,
  activationReceiptDigest: null,
  targetState: null,
  rollbackIncomplete: false,
}
const OLD_EPOCH: InstallationFacts = { ...FRESH, sourceExists: true }
const THIS_EPOCH: InstallationFacts = {
  ...FRESH,
  sourceExists: true,
  pointer: { payload: INSTALLED_POINTER, digest: `sha256:${'c'.repeat(64)}` },
}
const UNFINISHED = {
  operationId: 'dbm_e2_automatic',
  sessionSequence: 1,
  records: [],
  unfinished: true,
  verificationFailed: false,
  outcome: null,
} as const
const NOTHING_TO_DO: AutoUpgradeConclusion = {
  mode: 'auto',
  outcome: 'noop',
  exitCode: 0,
  operationId: null,
  guidance: [],
}
const UPGRADED: AutoUpgradeConclusion = {
  ...NOTHING_TO_DO,
  outcome: 'done',
  operationId: 'dbm_e2_automatic',
}
const SQLITE = DatabaseConfigSchema.parse({ provider: 'sqlite' })
const POSTGRESQL = DatabaseConfigSchema.parse({ provider: 'postgresql', urlEnv: 'UPGRADED_URL' })

/** A database that was brought up to date; it writes down when it is described and when it is closed. */
function migrated(steps: string[], describe = () => 'migrations applied\n'): MigratedDatabase {
  return {
    runtime: { close: async () => void steps.push('closed') },
    describeSchemaOutcome() {
      steps.push('described')
      return describe()
    },
  }
}

describe('migrate on an installation of its own', () => {
  /** Of a release that converts the previous format, unless a test puts the floor in. */
  function command(replaced: Partial<LocalMigrateEffects> = {}) {
    const steps: string[] = []
    const effects: LocalMigrateEffects = {
      upgradeFloor: null,
      async runAutomaticUpgrade() {
        steps.push('automatic upgrade')
        return NOTHING_TO_DO
      },
      readConfiguration() {
        steps.push('configuration')
        return { database: SQLITE }
      },
      async readFacts(database) {
        steps.push(`facts of ${database.provider}`)
        return THIS_EPOCH
      },
      async prepare() {
        steps.push('prepared')
        return migrated(steps)
      },
      driftGuidance: () => null,
      ...replaced,
    }
    return { steps, run: () => migrateLocalInstallation(effects) }
  }

  test('upgrades first, then looks at the installation, then applies what is pending and closes', async () => {
    const { steps, run } = command()
    expect(await run()).toEqual({ output: 'migrations applied\n' })
    expect(steps).toEqual([
      'automatic upgrade',
      'configuration',
      'facts of sqlite',
      'prepared',
      'described',
      'closed',
    ])
  })

  test('reads the configuration the upgrade left behind, not the one it began with', async () => {
    let database = SQLITE
    const asked: string[] = []
    const { run } = command({
      async runAutomaticUpgrade() {
        database = POSTGRESQL
        return UPGRADED
      },
      readConfiguration: () => ({ database }),
      async readFacts(given) {
        asked.push(given.provider)
        return THIS_EPOCH
      },
    })
    await run()
    expect(asked).toEqual(['postgresql'])
  })

  test('says what the upgrade said when it did not end well, and does nothing after it', async () => {
    const refused: AutoUpgradeConclusion = {
      ...NOTHING_TO_DO,
      outcome: 'refused',
      exitCode: 3,
      code: 'insufficient-space',
      guidance: ['free some space'],
    }
    const { steps, run } = command({ runAutomaticUpgrade: async () => refused })
    await expect(run()).rejects.toThrow(JSON.stringify(refused))
    expect(steps).toEqual([])
  })

  // RFC-749: the conclusion of a refusal is for a program; what the operator can do about it stands in its guidance.
  test('an installation this release does not take: says what to do instead and nothing else, and does nothing after it', async () => {
    const { steps, run } = command({
      runAutomaticUpgrade: async () => ({
        ...NOTHING_TO_DO,
        outcome: 'refused',
        exitCode: 3,
        code: 'source-version-unsupported',
        guidance: [installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })],
      }),
    })
    const refused = await run().catch((error: unknown) => error as Error)
    expect((refused as Error).message).toBe(
      'This installation has the database format of a version before v0.20.0, and this version upgrades installations from v0.20.0 on. The database and its content were not changed. Install v0.20.1 and run `agent-workflow start` once until it serves requests (if it does not, do what it says), stop it, then start this version again. See docs/release-upgrade-rollback.md.',
    )
    expect(steps).toEqual([])
  })

  // What another release left open in its records made this one ask for a retry that has nothing to do.
  test('with a floor an installation that is taken gets what is pending, whatever its records say', async () => {
    for (const facts of [THIS_EPOCH, { ...THIS_EPOCH, autoUpgradeSessions: [UNFINISHED] }, FRESH]) {
      const { steps, run } = command({
        upgradeFloor: UPGRADE_FLOOR,
        readFacts: async () => facts,
      })
      expect(await run()).toEqual({ output: 'migrations applied\n' })
      expect(steps).toEqual(['automatic upgrade', 'prepared', 'described', 'closed'])
    }
  })

  test('does not take a done upgrade at its word: the installation must have the epoch and no open session', async () => {
    for (const facts of [OLD_EPOCH, FRESH, { ...THIS_EPOCH, autoUpgradeSessions: [UNFINISHED] }]) {
      const { steps, run } = command({
        runAutomaticUpgrade: async () => UPGRADED,
        readFacts: async () => facts,
      })
      await expect(run()).rejects.toThrow('automatic upgrade did not complete')
      expect(steps).toEqual(['configuration'])
    }
    const settled = command({
      runAutomaticUpgrade: async () => UPGRADED,
      readFacts: async () => ({
        ...THIS_EPOCH,
        autoUpgradeSessions: [{ ...UNFINISHED, unfinished: false, outcome: 'completed' }],
      }),
    })
    expect(await settled.run()).toEqual({ output: 'migrations applied\n' })
  })

  test('without an upgrade a new installation is made, and one of the old epoch gets its instructions', async () => {
    const made = command({ readFacts: async () => FRESH })
    expect(await made.run()).toEqual({ output: 'migrations applied\n' })
    const old = command({ readFacts: async () => OLD_EPOCH })
    await expect(old.run()).rejects.toThrow('Run agent-workflow migrate for automatic upgrade')
    // An operator who switched the automatic upgrade off is not told to use it.
    const manual = command({
      readConfiguration: () => ({ database: SQLITE, autoEpochMigration: false }),
      readFacts: async () => OLD_EPOCH,
    })
    await expect(manual.run()).rejects.toThrow('autoEpochMigration is false')
    for (const { steps } of [old, manual]) expect(steps).not.toContain('prepared')
  })

  test('a schema that drifted is reported with what to do about it, any other failure as it is', async () => {
    const failure = new Error('physical drift')
    const seen: unknown[] = []
    const failing = (guidance: string | null) =>
      command({
        prepare: () => Promise.reject(failure),
        driftGuidance(error) {
          seen.push(error)
          return guidance
        },
      })
    const reported = await failing('restore a verified backup')
      .run()
      .then(
        () => null,
        (error: unknown) => error as Error,
      )
    expect(reported?.message).toBe('restore a verified backup')
    expect(reported?.cause).toBe(failure)
    await expect(failing(null).run()).rejects.toBe(failure)
    expect(seen).toEqual([failure, failure])
  })

  test('closes the database also when it cannot say what was done', async () => {
    const steps: string[] = []
    const failure = new Error('nothing to describe')
    const { run } = command({
      prepare: async () =>
        migrated(steps, () => {
          throw failure
        }),
    })
    await expect(run()).rejects.toBe(failure)
    expect(steps).toEqual(['described', 'closed'])
  })
})

describe('migrate on CrewStation', () => {
  function job(env: Readonly<Record<string, string | undefined>>) {
    const steps: string[] = []
    const run = () =>
      migrateHostedDatabase(env, {
        async loadSwitchJob() {
          steps.push('switch job loaded')
          return {
            run: async () => 'hosted switch: run\n',
            restore: async () => 'hosted switch: restore\n',
          }
        },
        async prepare() {
          steps.push('prepared')
          return migrated(steps)
        },
      })
    return { steps, run }
  }

  test('is an ordinary migration without an operation of the platform, and the converter stays unloaded', async () => {
    // A restore reference alone is a restore of this epoch: the migration's own preparation does it.
    for (const env of [{}, { CS_DATABASE_RESTORE_REFERENCE: 'backup:one' }]) {
      const { steps, run } = job(env)
      expect(await run()).toEqual({ output: 'migrations applied\n' })
      expect(steps).toEqual(['prepared', 'described', 'closed'])
    }
  })

  test('is the switch job for an operation, and its restore when a backup is named', async () => {
    const operation = { CS_DATABASE_MIGRATION_OPERATION_ID: 'operation' }
    const switching = job(operation)
    expect(await switching.run()).toEqual({ output: 'hosted switch: run\n' })
    const restoring = job({ ...operation, CS_DATABASE_RESTORE_REFERENCE: 'backup:one' })
    expect(await restoring.run()).toEqual({ output: 'hosted switch: restore\n' })
    for (const { steps } of [switching, restoring]) expect(steps).toEqual(['switch job loaded'])
  })

  test('has a connection the platform gives: it is read from the environment and never written', async () => {
    const configuration = createCrewStationDatabaseConfiguration({ AW_DATABASE_POOL_MAX: '24' })
    expect(await configuration.read()).toMatchObject({
      provider: 'postgresql',
      urlEnv: 'CS_DATABASE_URL',
      poolMax: 24,
    })
    expect(() => configuration.write(SQLITE)).toThrow(
      'the CrewStation database connection is provided by the platform',
    )
  })
})

describe('verify-database-restore', () => {
  function check(verifyRestore: () => Promise<unknown>) {
    const steps: string[] = []
    const run = () =>
      verifyRestoredHostedDatabase({
        async openDatabase() {
          steps.push('opened')
          return { runtime: { close: async () => void steps.push('closed') } }
        },
        verifyRestore() {
          steps.push('restore checked')
          return verifyRestore()
        },
      })
    return { steps, run }
  }

  test('opens the database like a serving instance, closes it, then checks the restore and prints the receipt', async () => {
    const { steps, run } = check(async () => ({ backupId: 'one', normalized: ['tasks'] }))
    expect(await run()).toBe(
      'CS_DATABASE_RESTORE_RECEIPT={"backupId":"one","normalized":["tasks"]}\n',
    )
    expect(steps).toEqual(['opened', 'closed', 'restore checked'])
  })

  test('a restore that does not hold is the failure of the command', async () => {
    const failure = new Error('hosted-restore-reference-missing')
    const { run } = check(() => Promise.reject(failure))
    await expect(run()).rejects.toBe(failure)
  })
})

describe('the deployment mode', () => {
  test('is one of two names, standalone when it is not given', () => {
    for (const [value, mode] of [
      [undefined, 'standalone'],
      ['', 'standalone'],
      [' standalone ', 'standalone'],
      ['crewstation', 'crewstation'],
      [' crewstation\n', 'crewstation'],
    ] as const)
      expect(readDeploymentMode({ AW_DEPLOYMENT_MODE: value }), String(value)).toBe(mode)
    for (const wrong of ['cloud', 'Standalone'])
      expect(() => readDeploymentMode({ AW_DEPLOYMENT_MODE: wrong })).toThrow(
        new DeploymentModeError(wrong),
      )
    // What the operator reads of a failure nobody handles: its name and its message.
    expect(String(new DeploymentModeError('cloud'))).toBe(
      'DeploymentModeError: AW_DEPLOYMENT_MODE must be "standalone" or "crewstation", got "cloud"',
    )
  })

  test('an automatic upgrade is offered for the standalone name alone; a wrong one leaves it to the operator', () => {
    for (const [value, offered] of [
      [undefined, true],
      ['', true],
      ['standalone', true],
      ['crewstation', false],
      ['cloud', false],
      // Not the reading above: this question takes the value as it is written.
      [' standalone ', false],
    ] as const)
      expect(offersAutomaticUpgrade({ AW_DEPLOYMENT_MODE: value }), String(value)).toBe(offered)
  })

  test('an operation a deployment does not have is refused when it is asked for, not when it is assembled', async () => {
    const operation = unavailableOperation('database restore verification', 'CrewStation')
    const refused = await operation().catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(DeploymentOperationUnavailableError)
    expect(String(refused)).toBe(
      'DeploymentOperationUnavailableError: database restore verification requires CrewStation deployment',
    )
  })
})
