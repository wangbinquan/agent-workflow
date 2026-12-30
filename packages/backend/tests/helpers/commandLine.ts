// RFC-749: `db …` and `restore …` in the process of the test, handed on as `main.ts` hands them on. They work in the home that
// `AGENT_WORKFLOW_HOME` names when they are called.
import {
  composeLocalDatabaseMigrationCommandOperations,
  composeRestoreCommandOperations,
  createRestoreArtifactVerifier,
} from '@/bootstrap/commandBootstraps'
import * as switchProgram from '@/bootstrap/epochSwitchProgram'
import { databaseCommand } from '@/cli/database'
import { dispatchDatabaseMigration } from '@/cli/databaseMigrationDispatch'
import {
  isRestoreOperationVerb,
  parseRestoreArguments,
  restoreCommand,
  restoreOperationCommand,
} from '@/cli/restore'
import { restoreLegacyBackup } from '@/cli/restoreLegacy'
import { Paths } from '@/platform/configuration/installationPaths'

/** What a command says instead of doing its work. */
export async function refusalOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return 'it did its work'
}

/** What `db …` prints, without the words it puts before every failure, and its exit code. */
export async function db(
  ...argv: string[]
): Promise<{ readonly said: string; readonly exitCode: number }> {
  if (argv[0] === 'migration') {
    const answer = await dispatchDatabaseMigration(argv.slice(1), {
      appHome: Paths.root,
      load: async () => switchProgram,
    })
    if (answer !== null) return { said: answer.output.trimEnd(), exitCode: answer.exitCode }
  }
  const { status, output } = await databaseCommand(
    argv,
    composeLocalDatabaseMigrationCommandOperations(),
  )
  return {
    said: output.trimEnd().replace(/^database command failed: /, ''),
    exitCode: status === 'ok' ? 0 : 1,
  }
}

/** What `db …` says when it ends with exit code 1. */
export async function refusedDb(...argv: string[]): Promise<string> {
  const { said, exitCode } = await db(...argv)
  return exitCode === 1 ? said : `it ended with ${exitCode} and said ${said}`
}

/** What `restore …` prints; when it ends with exit code 1, that is thrown, without the words it puts before every failure. */
export async function restore(...argv: string[]): Promise<string> {
  const artifactVerifier = createRestoreArtifactVerifier()
  const withOperations = async (
    run: (
      operations: ReturnType<typeof composeRestoreCommandOperations>,
    ) => ReturnType<typeof restoreCommand>,
  ) => {
    const operations = composeRestoreCommandOperations(artifactVerifier)
    try {
      const { status, output } = await run(operations)
      if (status !== 'ok')
        throw new Error(output.trimEnd().replace(/^restore (?:status |cancel )?failed: /, ''))
      return output
    } finally {
      await operations.shutdown()
    }
  }
  const verb = argv[0]
  if (isRestoreOperationVerb(verb))
    return await withOperations(({ restoreOperations }) =>
      restoreOperationCommand(verb, argv.slice(1), restoreOperations, {
        dataDirectory: Paths.root,
      }),
    )
  const { artifact, contentRoot, flags } = parseRestoreArguments(argv)
  const conversion = await restoreLegacyBackup(
    { artifact: artifact!, contentRoot, flags },
    {
      classify: (request) =>
        switchProgram.classifyRestoreArtifact({ ...request, artifactVerifier }),
      composeSwitchCommand: switchProgram.composeSwitchCommand,
    },
  )
  return conversion ?? (await withOperations((operations) => restoreCommand(argv, operations)))
}
