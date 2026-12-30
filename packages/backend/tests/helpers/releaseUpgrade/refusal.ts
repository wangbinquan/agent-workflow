// RFC-749: a home an older release left. Everything a person can type says what to do instead, and neither the files nor the
// database change. The program is the real one. The other states of a home, and what the same commands say in them, are in
// `rfc749-refused-installations.test.ts`.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  backupBelowFloor,
  installationBelowFloor,
  UPGRADE_FLOOR,
} from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { tarGz } from '@/platform/persistence/archive'
import { writePreviousFormatPointer } from '../earlierInstallations'
import { installationChanges, installationState } from '../installationState'
import type { BuiltRelease } from './build'
import { sourceCli } from './daemon'
import { equal, invariant } from './data'

const INSTALLATION = installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })

const PACKAGE = ['--as-user', 'any', '--type', 'agent', '--name', 'any']

/** Every command that uses the installation, with the exit code a supervisor sees. */
const COMMANDS: readonly (readonly [args: string[], exitCode: number])[] = [
  [['start', '--host', '127.0.0.1', '--port', '0'], 1],
  [['migrate'], 1],
  [['doctor'], 1],
  [['user', 'list'], 1],
  [['auth', 'password-login', 'status'], 1],
  [['package', 'export', ...PACKAGE, '--out', join(tmpdir(), 'aw-refused-package.zip')], 1],
  [['backup'], 1],
  [['migration-report'], 1],
  [['db', 'status'], 1],
  [['db', 'compact'], 1],
  [['db', 'rebuild-code-history-index'], 1],
  [['db', 'migration', 'auto'], 3],
  [['db', 'migration', 'plan'], 1],
  [['db', 'migration', 'run', 'dbm_e2_of_another_version'], 1],
  // The two commands an older version offers for a move it did not finish.
  [['db', 'migration', 'status', 'dbm_of_another_version'], 1],
  [['db', 'migration', 'finalize', 'dbm_of_another_version'], 1],
]

async function says(
  built: BuiltRelease,
  args: string[],
  exitCode: number,
  sentence: string,
): Promise<void> {
  const child = sourceCli(built, args)
  const deadline = setTimeout(() => child.process.kill('SIGKILL'), 60_000)
  try {
    const code = await child.exited
    const command = args.join(' ')
    equal(code, exitCode, `exit code of \`${command}\`\n${child.output}`)
    invariant(
      child.output.includes(sentence),
      `\`${command}\` said something else\n${child.output}`,
    )
  } finally {
    clearTimeout(deadline)
  }
}

/** The archive of a SQLite home holds its database file. The other kinds of older backups are in `rfc749-older-backups`. */
async function restoresNoOlderBackup(built: BuiltRelease): Promise<void> {
  const outside = mkdtempSync(join(tmpdir(), 'aw-older-backup-'))
  try {
    const unpacked = join(outside, 'unpacked')
    mkdirSync(unpacked)
    copyFileSync(built.sourcePath, join(unpacked, 'db.sqlite'))
    const archive = join(outside, 'older.tar.gz')
    await tarGz(unpacked, archive)
    const kind = built.release.epoch1 ? 'old-sqlite' : 'numbered'
    const sentence = backupBelowFloor(UPGRADE_FLOOR, kind)
    await says(built, ['restore', archive, '--yes'], 1, sentence)
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
}

export async function checkRefused(built: BuiltRelease): Promise<void> {
  // Of an installation that v0.19.2 moved to PostgreSQL, `buildReleaseHome` makes the settings and the database.
  const moved = built.provider === 'postgresql' && built.release.epoch1
  if (moved) writePreviousFormatPointer(built.home)
  const state = () => installationState(built.home, built.database ?? null)
  const before = await state()
  for (const [args, exitCode] of COMMANDS) await says(built, args, exitCode, INSTALLATION)

  // The previous format names a PostgreSQL database in a pointer no restore of this version could replace.
  if (moved) await says(built, ['restore', 'status'], 1, INSTALLATION)
  if (built.provider === 'sqlite') await restoresNoOlderBackup(built)

  equal(
    installationChanges(before, await state()),
    [],
    'what the refused home and its database lost or got',
  )
}
