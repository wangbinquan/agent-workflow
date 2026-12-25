// RFC-739: `db migration …` serves three protocols: a provider move that a release before the epoch switch began, the epoch
// switch itself, and a provider move of this release (`cli/database.ts`). Which of them a line is for is decided here.
import type {
  EpochSwitchApplication,
  LegacyMigrationFinalizePort,
} from '@/modules/system-operations/public/commands'
import type { AutoUpgradeConclusion } from '@/modules/system-operations/public/types'
import type { DatabaseCliResult } from './database'
import { epochMigrationCommand } from './epochMigration'
import { legacyEpochMigrationCommand, olderProviderMove } from './epochMigrationLegacy'

/** What converts a database. It is loaded for a line that needs it, and each part is made when its command uses it. */
export interface DatabaseMigrationProgram {
  composeLegacyFinalize(): LegacyMigrationFinalizePort
  composeSwitchCommand(): EpochSwitchApplication
  runAutomaticUpgrade(request: { readonly retry: boolean }): Promise<AutoUpgradeConclusion>
}

export interface DatabaseMigrationAnswer {
  readonly output: string
  readonly exitCode: number
}

/** Only a provider move has these. */
const PROVIDER_MOVE_VERBS = ['resume', 'cancel', 'finalize', 'artifact']
/** Both have these. An operation of the epoch switch carries its own prefix; without an operation they ask the switch. */
const SHARED_VERBS = ['status', 'rollback']

function isForProviderMove(argv: readonly string[]): boolean {
  const verb = argv[0] ?? ''
  const operationId = argv[1] ?? ''
  if (PROVIDER_MOVE_VERBS.includes(verb)) return true
  return (
    SHARED_VERBS.includes(verb) &&
    operationId !== '' &&
    !operationId.startsWith('--') &&
    !operationId.startsWith('dbm_e2_')
  )
}

function answered(
  result: DatabaseCliResult & { readonly exitCode?: number },
): DatabaseMigrationAnswer {
  const exitCode =
    result.status === 'ok' ? 0 : (result.exitCode ?? (result.status === 'usage-error' ? 2 : 1))
  return { output: result.output, exitCode }
}

/** Answers `db migration <argv>`, or null when the line is for a provider move of this release. */
export async function dispatchDatabaseMigration(
  argv: readonly string[],
  deps: { readonly appHome: string; readonly load: () => Promise<DatabaseMigrationProgram> },
): Promise<DatabaseMigrationAnswer | null> {
  if (olderProviderMove(argv) !== null) {
    const { composeLegacyFinalize } = await deps.load()
    const legacy = await legacyEpochMigrationCommand({
      appHome: deps.appHome,
      createApplication: composeLegacyFinalize,
      argv,
    })
    // An installation of the current epoch: the older release's operation is not the command's to end.
    if (legacy !== null) return answered(legacy)
  }
  if (isForProviderMove(argv)) return null
  const { composeSwitchCommand, runAutomaticUpgrade } = await deps.load()
  return answered(
    await epochMigrationCommand(argv, {
      get application() {
        return composeSwitchCommand()
      },
      autoUpgrade: runAutomaticUpgrade,
    }),
  )
}
