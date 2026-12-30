// RFC-739 §12.1, the line "命令": which command answers `db migration …`, and what `restore` offers for a backup from before
// the epoch switch. Both were branches of `main.ts`. They are functions of `cli/` now and get what they need, so what a line
// asks for, what is loaded and made for it, what is printed and the exit code can be watched without a process.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { formatDatabaseMigrationStatus } from '@/cli/database'
import {
  dispatchDatabaseMigration,
  type DatabaseMigrationProgram,
} from '@/cli/databaseMigrationDispatch'
import { olderProviderMove } from '@/cli/epochMigrationLegacy'
import { parseRestoreArguments } from '@/cli/restore'
import { restoreLegacyBackup } from '@/cli/restoreLegacy'
import type {
  EpochSwitchApplication,
  LegacyMigrationFinalizePort,
} from '@/modules/system-operations/public/commands'
import type {
  AutoUpgradeConclusion,
  EpochSwitchPlanView,
} from '@/modules/system-operations/public/types'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { removeTempDirSync } from './fixtures/tempDir'
import { INSTALLED_POINTER } from './helpers/installedPointer'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) removeTempDirSync(home)
})
function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'rfc739-dispatch-'))
  homes.push(home)
  return home
}
/** An installation the epoch switch has reached: an older release's operation is no longer the older release's to end. */
function homeOfThisEpoch(): string {
  const home = newHome()
  writeGenerationPointerV2({
    pointerPath: join(home, 'database-generation.json'),
    payload: INSTALLED_POINTER,
  })
  return home
}

const MOVE: Awaited<ReturnType<LegacyMigrationFinalizePort['status']>> = {
  operationId: 'dbm_older',
  revision: 12,
  phase: 'accepting-writes',
  sourceGenerationId: 'dbg_before_the_move',
  targetProvider: 'postgresql',
  targetUrlEnv: 'MOVED_URL',
  target: PostgresqlDatabaseConfigSchema.parse({ provider: 'postgresql', urlEnv: 'MOVED_URL' }),
  targetDatabaseFingerprint: 'postgresql:moved',
  tableCounts: { source: 222, active: 216, archiveOnly: 6 },
  progress: {
    table: null,
    chunk: 0,
    tablesCompleted: 222,
    tablesTotal: 222,
    rowsCopied: 10,
    bytesCopied: 2048,
    lastMigrationKey: [],
  },
  failure: null,
  cancelEligible: false,
  resumeEligible: false,
  rollback: { eligible: false, reason: 'operation-finalized' },
  firstLiveWriteAt: null,
  rolledBackAt: null,
  rollbackReceiptDigest: null,
  createdAt: 1,
  updatedAt: 2,
}
const CONCLUSION: AutoUpgradeConclusion = {
  mode: 'auto',
  outcome: 'done',
  exitCode: 0,
  operationId: 'dbm_e2_automatic',
  guidance: [],
}

/** The program behind the commands; every part only writes down that it was asked. */
function program(replaced: Partial<DatabaseMigrationProgram> = {}) {
  const asked: string[] = []
  const switchApplication = new Proxy({} as EpochSwitchApplication, {
    get: (_none, method) => async () => {
      asked.push(`switch ${String(method)}`)
      return { answered: String(method) }
    },
  })
  const parts: DatabaseMigrationProgram = {
    composeLegacyFinalize() {
      asked.push('older move made')
      const answer = (verb: string) => async (operationId: string) => {
        asked.push(`older move ${verb} ${operationId}`)
        return MOVE
      }
      return { status: answer('status'), finalize: answer('finalize') }
    },
    composeSwitchCommand() {
      asked.push('switch made')
      return switchApplication
    },
    async runAutomaticUpgrade(request) {
      asked.push(`automatic upgrade ${JSON.stringify(request)}`)
      return CONCLUSION
    },
    ...replaced,
  }
  const load = async () => {
    asked.push('program loaded')
    return parts
  }
  return {
    asked,
    line: (argv: string, appHome = newHome()) =>
      dispatchDatabaseMigration(argv.split(' ').filter(Boolean), { appHome, load }),
  }
}

describe('db migration: a provider move that an older release began', () => {
  test('is a status or a finalize of an operation without the prefix of the epoch switch', () => {
    const read = (argv: string) => olderProviderMove(argv.split(' ').filter(Boolean))
    expect(read('status dbm_older')).toEqual({
      verb: 'status',
      operationId: 'dbm_older',
      flags: [],
    })
    expect(read('finalize dbm_older --json')).toEqual({
      verb: 'finalize',
      operationId: 'dbm_older',
      flags: ['--json'],
    })
    for (const other of [
      '',
      'status',
      'finalize',
      'status --json',
      'status dbm_e2_switch',
      'finalize dbm_e2_switch',
      'status something',
      'rollback dbm_older',
      'resume dbm_older',
    ])
      expect(read(other), other).toBeNull()
  })

  test('is answered by the part that can still end it, and the switch is not made for it', async () => {
    const status = program()
    expect(await status.line('status dbm_older')).toEqual({
      output: `${formatDatabaseMigrationStatus(MOVE)}\n`,
      exitCode: 0,
    })
    expect(status.asked).toEqual([
      'program loaded',
      'older move made',
      'older move status dbm_older',
    ])
    const finalize = program()
    expect(await finalize.line('finalize dbm_older --json')).toEqual({
      output: `${JSON.stringify(MOVE)}\n`,
      exitCode: 0,
    })
    expect(finalize.asked).toEqual([
      'program loaded',
      'older move made',
      'older move finalize dbm_older',
    ])
  })

  test('ends with 2 for a wrong option and with 1 for a failure', async () => {
    const wrong = program()
    expect(await wrong.line('status dbm_older --wrong')).toEqual({
      output: 'usage: db migration status|finalize <dbm_…> [--json]\n',
      exitCode: 2,
    })
    expect(wrong.asked).toEqual(['program loaded'])
    const failing = program({
      composeLegacyFinalize: () => ({
        status: async () => MOVE,
        finalize: async () => {
          throw new Error('the target is gone')
        },
      }),
    })
    expect(await failing.line('finalize dbm_older')).toEqual({
      output: 'the target is gone\n',
      exitCode: 1,
    })
  })

  test("is not that part's any more in an installation of this epoch: the line goes on", async () => {
    for (const argv of ['status dbm_older', 'finalize dbm_older --json']) {
      const parts = program()
      const home = homeOfThisEpoch()
      expect(await parts.line(argv, home), argv).toBeNull()
      // Loaded to ask it, but nothing was made and the installation's lock was not taken.
      expect(parts.asked, argv).toEqual(['program loaded'])
      expect(existsSync(join(home, '.daemon.lock')), argv).toBe(false)
    }
  })
})

test('db migration: a line for a provider move of this release is left to its command, and nothing is loaded', async () => {
  for (const argv of [
    'resume',
    'resume dbm_older',
    'resume dbm_e2_switch',
    'cancel dbm_older',
    'artifact dbm_older receipt',
    'finalize',
    'finalize --json',
    'finalize something',
    'finalize dbm_e2_switch',
    'status something',
    'status something --json',
    'rollback something',
    'rollback dbm_older',
  ]) {
    const parts = program()
    expect(await parts.line(argv), argv).toBeNull()
    expect(parts.asked, argv).toEqual([])
  }
})

describe('db migration: the epoch switch', () => {
  test('answers every other line; it is made when the command comes to use it', async () => {
    for (const [argv, method] of [
      ['status', 'status'],
      ['status --json', 'status'],
      ['status dbm_e2_switch', 'status'],
      ['rollback dbm_e2_switch --json', 'rollback'],
      ['plan', 'plan'],
      ['acknowledge dbm_e2_switch --item one --reason because', 'acknowledge'],
      ['withdraw-acknowledgement dbm_e2_switch --all', 'withdrawAcknowledgements'],
      ['run dbm_e2_switch --approve digest', 'run'],
      ['trace dbm_e2_switch --task one', 'trace'],
      ['verify dbm_e2_switch', 'verify'],
      ['complete dbm_e2_switch', 'complete'],
      ['discard dbm_e2_switch --confirm', 'discard'],
      ['receipt dbm_e2_switch run', 'receipt'],
      ['restore-backup old.tar.gz', 'restoreBackup'],
      // The prefix decides only for the verbs both have.
      ['verify dbm_older', 'verify'],
    ] as const) {
      const parts = program()
      const answer = await parts.line(argv)
      expect(answer?.exitCode, argv).toBe(0)
      expect(JSON.parse(answer!.output), argv).toEqual({ answered: method })
      expect(parts.asked, argv).toEqual(['program loaded', 'switch made', `switch ${method}`])
    }
  })

  test('ends with 2 for a line it cannot read, before the switch is made', async () => {
    for (const [argv, text] of [
      ['plan --wrong', 'unknown option: --wrong'],
      ['run dbm_e2_switch --approve', '--approve requires a value'],
      // RFC-749: the verbs that convert are not taught; on a release with a floor they only say what to do instead.
      ['', 'db migration status|trace|verify|rollback|complete|discard|receipt '],
      ['nonsense', 'db migration status|trace|verify|rollback|complete|discard|receipt '],
    ] as const) {
      const parts = program()
      const answer = await parts.line(argv)
      expect(answer?.exitCode, argv).toBe(2)
      expect(answer?.output, argv).toStartWith(text)
      expect(parts.asked, argv).toEqual(['program loaded'])
    }
    // Without an operation `rollback` asks the switch as well, which wants one.
    const parts = program()
    expect((await parts.line('rollback'))?.exitCode).toBe(2)
    expect(parts.asked).toEqual(['program loaded', 'switch made'])
  })

  test('ends with 1 when it fails, also when it cannot be made', async () => {
    const failing = program({
      composeSwitchCommand: () =>
        new Proxy({} as EpochSwitchApplication, {
          get: () => async () => {
            throw new Error('v3-operation-locked')
          },
        }),
    })
    expect(await failing.line('verify dbm_e2_switch')).toEqual({
      output: 'v3-operation-locked',
      exitCode: 1,
    })
    const unmade = program({
      composeSwitchCommand: () => {
        throw new Error('the configuration cannot be read')
      },
    })
    expect(await unmade.line('status')).toEqual({
      output: 'the configuration cannot be read',
      exitCode: 1,
    })
  })

  test('auto passes the code of its conclusion on and needs no switch of its own', async () => {
    const done = program()
    expect(await done.line('auto')).toEqual({
      output: `${JSON.stringify(CONCLUSION)}\n`,
      exitCode: 0,
    })
    expect(done.asked).toEqual(['program loaded', 'automatic upgrade {"retry":false}'])
    const refused: AutoUpgradeConclusion = {
      ...CONCLUSION,
      outcome: 'refused',
      exitCode: 3,
      code: 'manual-mode',
    }
    const requests: unknown[] = []
    const refusing = program({
      runAutomaticUpgrade: async (request) => {
        requests.push(request)
        return refused
      },
    })
    expect(await refusing.line('auto --retry --json')).toEqual({
      output: `${JSON.stringify(refused)}\n`,
      exitCode: 3,
    })
    expect(requests).toEqual([{ retry: true }])
  })
})

describe('restore of a backup from before the epoch switch', () => {
  /** The command prints the plan as it is and takes two members of it; the rest of the document does not matter here. */
  const PLAN = {
    operationId: 'dbm_e2_of_the_backup',
    plan: { approvalDigest: 'sha256:approve' },
  } as unknown as EpochSwitchPlanView

  function restoreLine(line: string, epoch: 'epoch1' | 'epoch2') {
    const asked: unknown[] = []
    const { artifact, contentRoot, flags } = parseRestoreArguments(line.split(' '))
    const answer = restoreLegacyBackup(
      { artifact: artifact!, contentRoot, flags },
      {
        classify: async (request) => {
          asked.push(['classify', request])
          return epoch
        },
        composeSwitchCommand: () => {
          asked.push('switch made')
          return {
            restoreBackup: async (request) => {
              asked.push(['restoreBackup', request])
              return PLAN
            },
          }
        },
      },
    )
    return { asked, answer }
  }

  test('plans the conversion and prints the plan with the command that runs it', async () => {
    const { asked, answer } = restoreLine('old.tar.gz', 'epoch1')
    expect(await answer).toBe(
      `${JSON.stringify(PLAN, null, 2)}\n` +
        'Run db migration run dbm_e2_of_the_backup --approve sha256:approve after reviewing this conversion plan.\n',
    )
    expect(asked).toEqual([
      ['classify', { artifact: 'old.tar.gz', operation: 'restore', skipIntegrityCheck: false }],
      'switch made',
      ['restoreBackup', { artifact: 'old.tar.gz', restoreConfig: false, contentRoot: undefined }],
    ])
  })

  test('passes the options of the line on', async () => {
    const { asked, answer } = restoreLine(
      'old.tar.gz --restore-config --content-root /content --skip-integrity-check --yes',
      'epoch1',
    )
    await answer
    expect(asked).toEqual([
      ['classify', { artifact: 'old.tar.gz', operation: 'restore', skipIntegrityCheck: true }],
      'switch made',
      ['restoreBackup', { artifact: 'old.tar.gz', restoreConfig: true, contentRoot: '/content' }],
    ])
  })

  test('refuses --stage: a daemon start does not convert', async () => {
    const { asked, answer } = restoreLine('old.tar.gz --stage', 'epoch1')
    await expect(answer).rejects.toThrow(
      'epoch-1 backup requires offline db migration restore-backup; --stage is unavailable',
    )
    expect(asked).toEqual([
      ['classify', { artifact: 'old.tar.gz', operation: 'stage', skipIntegrityCheck: false }],
    ])
  })

  test('leaves a backup of this epoch to restore, after one look at the archive', async () => {
    for (const [line, operation] of [
      ['new.tar.gz --yes', 'restore'],
      ['new.tar.gz --stage', 'stage'],
    ] as const) {
      const { asked, answer } = restoreLine(line, 'epoch2')
      expect(await answer, line).toBeNull()
      expect(asked, line).toEqual([
        ['classify', { artifact: 'new.tar.gz', operation, skipIntegrityCheck: false }],
      ])
    }
  })
})
