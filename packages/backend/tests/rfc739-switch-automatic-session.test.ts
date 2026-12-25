// RFC-739 §12.1: one round of the automatic upgrade (`db migration auto`), from its lock to its end. What the round is made
// of is handed in, so the order can be watched without a database: the lock comes first, then the watch over the old
// database, then the configuration, then the upgrade. However the round ends, the watch is closed before the lock is given
// back — a start that waits for the lock may open the database the moment it gets it.
import { describe, expect, test } from 'bun:test'
import {
  runAutomaticUpgradeSession,
  type AutomaticUpgradeRound,
  type AutomaticUpgradeSessionDependencies,
} from '@/modules/system-operations/application/epochSwitch/automaticSession'
import type { AutoUpgradeConclusion } from '@/modules/system-operations/public/types'
import type { SourceWatch } from '@/platform/persistence/migration/freeze/sourceWatch'

const HOME = '/home/of/the/round'
const CONFIG = `${HOME}/config.json`
const DONE: AutoUpgradeConclusion = {
  mode: 'auto',
  outcome: 'done',
  exitCode: 0,
  operationId: 'dbm_e2_round',
  guidance: [],
}
interface Configuration {
  readonly from: string
}

/** The order of a round does not depend on the database, so the watch here never answers for one. */
const watchThat = (close: () => void): SourceWatch => ({
  sqliteDataVersion: () => {
    throw new Error('nobody asked for a version')
  },
  baseline: () => undefined,
  remember: () => {},
  forget: () => {},
  close,
})

/** A round whose parts only write down that they were used; each case replaces what it is about. */
function round(replaced: Partial<AutomaticUpgradeSessionDependencies<Configuration>> = {}) {
  const steps: string[] = []
  const rounds: AutomaticUpgradeRound<Configuration>[] = []
  const watch = watchThat(() => void steps.push('watch closed'))
  const deps: AutomaticUpgradeSessionDependencies<Configuration> = {
    appHome: HOME,
    configPath: CONFIG,
    lock: {
      acquire: async () => void steps.push('lock taken'),
      bind: async () => {},
      assertHeld: async () => {},
      release: async () => void steps.push('lock given back'),
    },
    environment: { availableBytes: async () => 4096 },
    openSourceWatch: () => {
      steps.push('watch opened')
      return watch
    },
    readConfigFile: (path) => {
      steps.push(`configuration file read: ${path}`)
      return { bytes: Buffer.from('{}') }
    },
    loadConfiguration: (path) => {
      steps.push(`configuration loaded: ${path}`)
      return { from: path }
    },
    checkpoint: async (name) => void steps.push(`checkpoint ${name}`),
    upgrade: async (given) => {
      steps.push('upgrade')
      rounds.push(given)
      return DONE
    },
    ...replaced,
  }
  return { steps, rounds, watch, run: () => runAutomaticUpgradeSession(deps) }
}

const BEFORE_THE_UPGRADE = [
  'lock taken',
  'watch opened',
  `configuration file read: ${CONFIG}`,
  `configuration loaded: ${CONFIG}`,
]

describe('RFC-739 — one round of the automatic upgrade', () => {
  test('takes the lock before anything else, and closes the watch before it gives the lock back', async () => {
    const f = round()
    expect(await f.run()).toBe(DONE)
    expect(f.steps).toEqual([...BEFORE_THE_UPGRADE, 'upgrade', 'watch closed', 'lock given back'])
    // The upgrade gets what this round read, and the one watch of the round.
    expect(f.rounds).toEqual([
      { configuration: { from: CONFIG }, sourceWatch: f.watch, homeConfigRefusal: null },
    ])
    expect(f.rounds[0]!.sourceWatch).toBe(f.watch)
  })

  test('a disk without space for the lock file is a refusal; nothing was opened, so nothing is given back', async () => {
    const asked: string[] = []
    const full = Object.assign(new Error('ENOSPC: no space left on device, open'), {
      code: 'ENOSPC',
    })
    const f = round({
      lock: {
        acquire: async () => {
          throw full
        },
        bind: async () => {},
        assertHeld: async () => {},
        release: async () => {
          throw new Error('a lock that was not taken is not given back')
        },
      },
      environment: {
        availableBytes: async (path) => {
          asked.push(path)
          return 0
        },
      },
    })
    const conclusion = await f.run()
    expect(conclusion).toMatchObject({
      mode: 'auto',
      outcome: 'refused',
      exitCode: 3,
      operationId: null,
      code: 'capacity',
    })
    // It names the folder, the error in the system's own words, and the space that was measured.
    expect(conclusion.guidance.join(' ')).toContain(`(${full.message})`)
    expect(conclusion.guidance).toContain(`0 bytes are available in ${HOME}.`)
    expect(asked).toEqual([HOME])
    expect(f.steps).toEqual([])
  })

  test('any other failure to take the lock is passed on as it is', async () => {
    const held = Object.assign(new Error('another upgrade is running'), { code: 'EEXIST' })
    const f = round({
      lock: {
        acquire: async () => {
          throw held
        },
        bind: async () => {},
        assertHeld: async () => {},
        release: async () => {},
      },
    })
    await expect(f.run()).rejects.toBe(held)
    expect(f.steps).toEqual([])
  })

  test('a configuration that does not load ends the round as a refusal, after the checkpoint', async () => {
    const f = round({
      loadConfiguration: () => {
        throw new Error('database.provider: invalid')
      },
    })
    expect(await f.run()).toMatchObject({
      outcome: 'refused',
      exitCode: 3,
      code: 'config-not-loadable',
      guidance: [
        `The configuration file ${CONFIG} cannot be loaded: database.provider: invalid`,
        expect.stringContaining(`Correct ${CONFIG}`),
      ],
    })
    expect(f.steps).toEqual([
      'lock taken',
      'watch opened',
      `configuration file read: ${CONFIG}`,
      'checkpoint environment-refused',
      'watch closed',
      'lock given back',
    ])
    expect(f.rounds).toEqual([])
  })

  test('what is wrong with the file itself is the reason when both checks reject it', async () => {
    const f = round({
      readConfigFile: () => ({ bytes: Buffer.from('{"database": ') }),
      loadConfiguration: () => {
        throw new Error('the loader has its own words')
      },
    })
    const refused = await f.run()
    expect(refused).toMatchObject({ outcome: 'refused', code: 'config-not-json' })
    expect(refused.guidance.join('\n')).not.toContain('the loader has its own words')
  })

  test('a file the conversion would reject does not end the round while the configuration loads', async () => {
    // The session decides: an installation that is already upgraded, and one that resumes, go on.
    const f = round({ readConfigFile: () => ({ bytes: Buffer.from([0x22, 0xff, 0x22]) }) })
    expect(await f.run()).toBe(DONE)
    expect(f.rounds[0]!.homeConfigRefusal?.reason).toBe('config-not-utf8')
    expect(f.steps).not.toContain('checkpoint environment-refused')
  })

  test('an upgrade that fails is passed on, with the watch closed and the lock given back', async () => {
    const failed = new Error('conversion failed')
    const f = round({
      upgrade: async () => {
        throw failed
      },
    })
    await expect(f.run()).rejects.toBe(failed)
    expect(f.steps).toEqual([...BEFORE_THE_UPGRADE, 'watch closed', 'lock given back'])
  })

  test('the lock is given back even when the watch cannot be closed', async () => {
    const steps: string[] = []
    const f = round({
      lock: {
        acquire: async () => {},
        bind: async () => {},
        assertHeld: async () => {},
        release: async () => void steps.push('lock given back'),
      },
      openSourceWatch: () =>
        watchThat(() => {
          throw new Error('the watch cannot be closed')
        }),
    })
    await expect(f.run()).rejects.toThrow('the watch cannot be closed')
    expect(steps).toEqual(['lock given back'])
  })
})
