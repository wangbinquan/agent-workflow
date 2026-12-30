// RFC-746 C2 — script nodes install their packages into `<home>/script-envs/<language>/<hash>/`, and nothing ever deleted
// one: `scriptEnvTtlDays` could be set and had no reader. An environment whose `manifest.json` was gone or damaged was also
// never repaired: every run after that installed the packages and then failed, or installed them again each time.
//
// Scripts start while the cleanup runs, in another thread. The cases below walk the cleanup step by step over real
// directories, and let runs come in between any two steps. Which runs count as unfinished is read from the database; that is
// `rfc746-script-environments-in-use.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  cpSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { composeCrewStationMaintenanceDescriptor } from '@/bootstrap/crewstationMaintenance'
import { openMaintenanceWorkerEffectsScope } from '@/bootstrap/maintenanceWorkerEffects'
import { createScriptEnvironmentGcCommand } from '@/modules/task-execution/application/scriptEnvironmentGc'
import type {
  ScriptEnvironmentDirectory,
  ScriptEnvironmentFiles,
} from '@/modules/task-execution/application/ports/scriptEnvironments'
import { ScriptDepsInstallError } from '@/modules/task-execution/application/ports/taskScriptRunFamily'
import {
  expiredDirectoryName,
  installationDirectoryName,
  type ScriptEnvironmentLimits,
} from '@/modules/task-execution/domain/scriptEnvironments'
import { createFileScriptEnvironments } from '@/modules/task-execution/infrastructure/local/fileScriptEnvironments'
import type { ScriptDepsEnv } from '@/modules/task-execution/infrastructure/local/scriptDepsEnv'
import { effectModuleLoader } from '@/platform/background/maintenanceWorkerEffects'
import { recordedLog } from './helpers/recordedLog'
import { withScopedEnv } from './helpers/scopedEnv'
import {
  DAY_MS,
  DEFAULT_LIMITS,
  HOUR_MS,
  scriptEnvironmentHome,
  type ScriptEnvironmentHome,
} from './helpers/scriptEnvironments'

const PACKAGES = ['pkg==1.0']

const homes: ScriptEnvironmentHome[] = []
function newHome(): ScriptEnvironmentHome {
  const home = scriptEnvironmentHome()
  homes.push(home)
  return home
}
afterEach(() => {
  for (const home of homes.splice(0)) home.dispose()
})

const hashOf = (character: string) => character.repeat(64)

/** One slice of the cleanup over the real directories. */
function cleanup(
  home: ScriptEnvironmentHome,
  options: {
    readonly inUse?: readonly string[]
    readonly files?: (files: ScriptEnvironmentFiles) => ScriptEnvironmentFiles
  } = {},
) {
  const log = recordedLog()
  let asked = 0
  const real = createFileScriptEnvironments(home.appHome)
  const command = createScriptEnvironmentGcCommand({
    files: options.files === undefined ? real : options.files(real),
    use: {
      async hashesInUse() {
        asked += 1
        return new Set(options.inUse ?? [])
      },
    },
    log,
  })
  const slice = (limits: Partial<ScriptEnvironmentLimits> = {}) =>
    command.runSlice({ ...DEFAULT_LIMITS, now: Date.now(), ...limits })
  return {
    log,
    asked: () => asked,
    slice,
    run: async (limits?: Partial<ScriptEnvironmentLimits>) => (await slice(limits)).removed,
  }
}

describe('what is deleted and what stays', () => {
  test('an environment goes when no run has used it for longer than the days set, and stays until then', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const now = Date.now()
    home.copy(hash, hashOf('a'))
    home.copy(hash, hashOf('b'))
    home.setLastUsed(hash, now - 7 * DAY_MS - HOUR_MS)
    home.setLastUsed(hashOf('a'), now - 7 * DAY_MS + HOUR_MS)
    home.setLastUsed(hashOf('b'), now)
    // Those of Node scripts lie beside them, and go the same way.
    const forNode = join(home.appHome, 'script-envs', 'node')
    cpSync(home.path(hash), join(forNode, hash), { recursive: true })
    cpSync(home.path(hashOf('b')), join(forNode, hashOf('b')), { recursive: true })
    expect(await cleanup(home).run({ ttlDays: 7, now })).toBe(2)
    expect(home.entries()).toEqual([hashOf('a'), hashOf('b')].sort())
    expect(readdirSync(forNode)).toEqual([hashOf('b')])
    // The days are the ones of the settings, not a fixed number.
    expect(await cleanup(home).run({ ttlDays: 6, now })).toBe(1)
    expect(home.entries()).toEqual([hashOf('b')])
  })

  test('an environment of an unfinished run stays, whatever its record says', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const now = Date.now()
    home.copy(hash, hashOf('a'))
    for (const name of [hash, hashOf('a')]) home.setLastUsed(name, now - 90 * DAY_MS)
    // One with a damaged record, long unchanged: the run that still works with it needs its packages just the same.
    home.copy(hash, hashOf('b'))
    writeFileSync(join(home.path(hashOf('b')), 'manifest.json'), '{"specs":["pkg==1.0"],"las')
    home.setLastChanged(hashOf('b'), now - 90 * DAY_MS)
    expect(await cleanup(home, { inUse: [hash, hashOf('b')] }).run({ ttlDays: 1, now })).toBe(1)
    expect(home.entries()).toEqual([hash, hashOf('b')].sort())
    expect(await cleanup(home).run({ ttlDays: 1, now })).toBe(2)
    expect(home.entries()).toEqual([])
  })

  test('a directory without a readable record goes after a day without a change', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const now = Date.now()
    const damage: Readonly<Record<string, string | null>> = {
      a: null,
      b: '{"specs":["pkg==1.0"],"las',
      c: '{}',
      d: 'null',
    }
    for (const [name, text] of Object.entries(damage)) {
      home.copy(hash, hashOf(name))
      const record = join(home.path(hashOf(name)), 'manifest.json')
      if (text === null) rmSync(record)
      else writeFileSync(record, text)
      home.setLastChanged(hashOf(name), now - DAY_MS + HOUR_MS)
    }
    expect(await cleanup(home).run({ now })).toBe(0)
    expect(home.entries()).toHaveLength(5)
    for (const name of Object.keys(damage))
      home.setLastChanged(hashOf(name), now - DAY_MS - HOUR_MS)
    // A record that somebody wrote an hour ago is a change too, although the directory itself is older.
    const touched = home.path(hashOf('b'))
    writeFileSync(join(touched, 'manifest.json'), damage['b']!)
    expect(await cleanup(home).run({ now })).toBe(3)
    expect(home.entries()).toEqual([hash, hashOf('b')].sort())
  })

  test('an abandoned installation goes a day after its time limit has run out, by the time in its name', async () => {
    const home = newHome()
    await home.use(PACKAGES)
    const now = Date.now()
    const limits = { installTimeoutMs: 6 * HOUR_MS, now }
    const abandoned = installationDirectoryName(hashOf('a'), 4711, now - 31 * HOUR_MS)
    const underWay = installationDirectoryName(hashOf('b'), 4712, now - 29 * HOUR_MS)
    for (const name of [abandoned, underWay])
      mkdirSync(join(home.path(name), 'lib'), { recursive: true })
    // An installation that runs for hours changes only what lies deeper in its directory.
    home.setLastChanged(underWay, now - 29 * HOUR_MS)
    const [environment] = home.entries().filter((name) => name.length === 64)
    expect(await cleanup(home).run(limits)).toBe(1)
    expect(home.entries()).toEqual([environment!, underWay].sort())
  })

  test('what an earlier cleanup could not delete goes without any condition', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const leftover = expiredDirectoryName(hash, '01JGZZZZZZZZZZZZZZZZZZZZZZ')
    home.copy(hash, leftover)
    expect(await cleanup(home, { inUse: [hash] }).run()).toBe(1)
    expect(home.entries()).toEqual([hash])
  })

  test('what an earlier cleanup could not delete comes last, whatever the order on the disk', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const now = Date.now()
    const first = expiredDirectoryName(hashOf('0'), 'left')
    for (const name of [first, hashOf('1'), hashOf('f')]) home.copy(hash, name)
    for (const name of [hashOf('1'), hashOf('f')]) home.setLastUsed(name, now - 90 * DAY_MS)
    const deleted: string[] = []
    const watched = (real: ScriptEnvironmentDirectory): ScriptEnvironmentDirectory => ({
      ...real,
      async rename(name) {
        const renamed = await real.rename(name)
        return renamed === null ? null : watched(renamed)
      },
      async remove() {
        deleted.push(real.name)
        await real.remove()
      },
    })
    const files = (real: ScriptEnvironmentFiles): ScriptEnvironmentFiles => ({
      list: async () =>
        (await real.list()).map(watched).sort((left, right) => (left.name < right.name ? -1 : 1)),
    })
    expect(await cleanup(home, { files }).run({ now })).toBe(3)
    expect(deleted.at(-1)).toBe(first)
  })

  test('nothing else in there is touched', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const now = Date.now()
    const old = now - 90 * DAY_MS
    const foreign = [
      'my-tools',
      hashOf('a').slice(1),
      hashOf('A'),
      `${hashOf('a')}.bak`,
      `${hashOf('a')}.build-now`,
      `${hashOf('a')}.expired-`,
      `my-tools.build-1-${old}`,
      'my-tools.expired-1',
    ]
    for (const name of foreign) {
      home.copy(hash, name)
      home.setLastUsed(name, old)
      home.setLastChanged(name, old)
    }
    // A file, and a link to a directory somewhere else, under the name of an environment.
    writeFileSync(home.path(hashOf('c')), 'text')
    const elsewhere = join(home.appHome, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, home.path(hashOf('d')))
    const perl = join(home.appHome, 'script-envs', 'perl', hashOf('e'))
    mkdirSync(perl, { recursive: true })
    const before = home.entries()
    expect(await cleanup(home).run({ ttlDays: 1, now: now + 90 * DAY_MS })).toBe(1)
    expect(home.entries()).toEqual(before.filter((name) => name !== hash))
    expect(statSync(perl).isDirectory()).toBe(true)
    expect(statSync(elsewhere).isDirectory()).toBe(true)
  })

  test('0 days deletes nothing at all, and does not even look', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    const old = Date.now() - 900 * DAY_MS
    home.copy(hash, hashOf('a'))
    rmSync(join(home.path(hashOf('a')), 'manifest.json'))
    home.copy(hash, installationDirectoryName(hashOf('b'), 1, old))
    home.copy(hash, expiredDirectoryName(hashOf('c'), 'left'))
    home.setLastUsed(hash, old)
    for (const name of home.entries()) home.setLastChanged(name, old)
    const before = home.entries()
    const { run, asked, log } = cleanup(home)
    expect(await run({ ttlDays: 0 })).toBe(0)
    expect(home.entries()).toEqual(before)
    expect(asked()).toBe(0)
    expect(log.lines).toEqual([])
    // The same directories with any number of days: all four go.
    expect(await run({ ttlDays: 1 })).toBe(4)
  })

  test('a home without script environments costs no question to the database', async () => {
    const home = newHome()
    const { run, asked } = cleanup(home)
    expect(await run()).toBe(0)
    expect(asked()).toBe(0)
  })

  test('at most ten directories go in one slice, and the next slices take the rest', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    for (let index = 0; index < 22; index += 1) {
      const name = index.toString(16).padStart(64, '0')
      home.copy(hash, name)
      home.setLastUsed(name, 0)
    }
    const { run, asked } = cleanup(home)
    const removed: number[] = []
    while (removed.at(-1) !== 0) removed.push(await run())
    expect(removed).toEqual([10, 10, 2, 0])
    expect(home.entries()).toEqual([hash])
    // Whether an environment is in use is asked once a slice: a run may have started since the last one.
    expect(asked()).toBe(removed.length)
  })

  test('each deletion leaves one line that says which packages went and when they were last used', async () => {
    const home = newHome()
    const { hash } = await home.use(['pkg==1.0', 'other==2.0'])
    home.setLastUsed(hash, Date.UTC(2026, 0, 2, 3, 4, 5))
    const build = installationDirectoryName(hashOf('a'), 1, 0)
    mkdirSync(home.path(build))
    const { run, log } = cleanup(home)
    expect(await run()).toBe(2)
    expect(log.lines).toHaveLength(2)
    expect(log.lines).toContainEqual({
      level: 'info',
      message: 'script environment removed',
      fields: {
        language: 'python',
        directory: expect.stringContaining(`${hash}.expired-`),
        packages: 'other==2.0, pkg==1.0',
        lastUsedAt: '2026-01-02T03:04:05.000Z',
      },
    })
    expect(log.lines).toContainEqual({
      level: 'info',
      message: 'script environment removed',
      fields: { language: 'python', directory: build },
    })
  })
})

/** The real directories; `before` is called ahead of every single step the cleanup takes on them. */
function stepByStep(
  files: ScriptEnvironmentFiles,
  before: (step: string) => Promise<void>,
): ScriptEnvironmentFiles {
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    await before(name)
    return await run()
  }
  const directory = (real: ScriptEnvironmentDirectory): ScriptEnvironmentDirectory => ({
    language: real.language,
    name: real.name,
    path: real.path,
    record: () => step('record', () => real.record()),
    lastChangedAt: () => step('lastChangedAt', () => real.lastChangedAt()),
    async rename(name) {
      const kind = name.includes('.expired-') ? 'rename away' : 'rename back'
      const renamed = await step(kind, () => real.rename(name))
      return renamed === null ? null : directory(renamed)
    },
    remove: () => step('remove', () => real.remove()),
  })
  return {
    list: async () => (await step('list', () => files.list())).map(directory),
  }
}

/** What a cleanup did, and what became of the runs that came in between. */
interface Walk {
  readonly steps: readonly string[]
  /** A run that was handed an environment with packages missing, then or by the end of the cleanup. */
  readonly broken: readonly string[]
  readonly left: readonly string[]
}

type Cleanup = (files: ScriptEnvironmentFiles, limits: ScriptEnvironmentLimits) => Promise<void>

const realCleanup: Cleanup = async (files, limits) => {
  await createScriptEnvironmentGcCommand({
    files,
    use: { hashesInUse: async () => new Set() },
    log: recordedLog(),
  }).runSlice(limits)
}

/** One cleanup of an environment that is due, with a run coming in ahead of each step whose number is given. */
async function walk(
  state: 'long unused' | 'without a record',
  runsAhead: readonly number[],
  clean: Cleanup = realCleanup,
): Promise<Walk> {
  const home = newHome()
  const { hash } = await home.use(PACKAGES)
  const old = Date.now() - 90 * DAY_MS
  if (state === 'long unused') home.setLastUsed(hash, old)
  else rmSync(join(home.path(hash), 'manifest.json'))
  home.setLastChanged(hash, old)

  const steps: string[] = []
  const broken: string[] = []
  const given: ScriptDepsEnv[] = []
  const files = stepByStep(createFileScriptEnvironments(home.appHome), async (name) => {
    const position = steps.push(name) - 1
    for (const ahead of runsAhead)
      if (ahead === position) {
        const environment = await home.use(PACKAGES)
        given.push(environment)
        if (!home.isWhole(environment)) broken.push(`ahead of ${position} (${name})`)
      }
  })
  await clean(files, { ...DEFAULT_LIMITS, now: Date.now() })
  // Such a run goes on using what it was given.
  for (const environment of given)
    if (!home.isWhole(environment)) broken.push('at the end of the cleanup')
  return { steps, broken, left: home.entries().map((name) => name.replace(hash, 'environment')) }
}

/** Every walk with one run, and with two, at any place between two steps. */
async function everyWalk(state: Parameters<typeof walk>[0], clean?: Cleanup) {
  const walks: (Walk & { readonly runsAhead: readonly number[] })[] = []
  const add = async (runsAhead: readonly number[]) => {
    const result = { ...(await walk(state, runsAhead, clean)), runsAhead }
    walks.push(result)
    // A place behind the last step was never reached: there are no more.
    return runsAhead.at(-1)! < result.steps.length
  }
  for (let first = 0; await add([first]); first += 1)
    for (let second = first; await add([first, second]); second += 1);
  return walks
}

describe('a run comes while its environment is being cleaned up', () => {
  test('nobody comes: the environment is renamed, read once more and only then deleted', async () => {
    expect(await walk('long unused', [])).toEqual({
      steps: ['list', 'record', 'rename away', 'record', 'record', 'remove'],
      broken: [],
      left: [],
    })
    expect(await walk('without a record', [])).toEqual({
      steps: ['list', 'record', 'lastChangedAt', 'rename away', 'record', 'record', 'remove'],
      broken: [],
      left: [],
    })
  })

  for (const state of ['long unused', 'without a record'] as const)
    test(`${state}: one or two runs between any two steps always get a whole environment, and it is still there afterwards`, async () => {
      const walks = await everyWalk(state)
      expect(walks.filter(({ broken }) => broken.length > 0)).toEqual([])
      const reached = walks.filter(({ runsAhead, steps }) => runsAhead.at(-1)! < steps.length)
      // Enough places were tried, and among them all three ends of a rename: deleted, put back, and the name taken.
      expect(reached.length).toBeGreaterThanOrEqual(15)
      const wentBack = reached.filter(({ steps }) => steps.includes('rename back'))
      expect(wentBack.some(({ steps }) => !steps.includes('remove'))).toBe(true)
      expect(wentBack.some(({ steps }) => steps.includes('remove'))).toBe(true)
      expect(reached.some(({ steps }) => !steps.includes('rename back'))).toBe(true)
      for (const { left } of reached) expect(left).toEqual(['environment'])
    }, 60_000)

  test('the same walks find the fault of a cleanup that reads first and renames afterwards', async () => {
    const readsFirst: Cleanup = async (files, { ttlDays, now }) => {
      for (const directory of await files.list()) {
        const expired = async () =>
          ((await directory.record())?.lastUsedAt ?? now) < now - ttlDays * DAY_MS
        if (!(await expired()) || !(await expired())) continue
        const taken = await directory.rename(`${directory.name}.expired-1`)
        await taken?.remove()
      }
    }
    const walks = await everyWalk('long unused', readsFirst)
    const broken = walks.filter((one) => one.broken.length > 0)
    // A run that comes between the last look and the rename, and only that one.
    expect(new Set(broken.map(({ steps, runsAhead }) => steps[runsAhead[0]!]))).toEqual(
      new Set(['rename away']),
    )
  }, 60_000)

  test('an environment put back while the next run is installing it again: that run ends well and one copy is left', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    home.setLastUsed(hash, Date.now() - 90 * DAY_MS)
    const putBack = Promise.withResolvers<void>()
    let second: Promise<ScriptDepsEnv> | undefined
    const { run } = cleanup(home, {
      files: (files) =>
        stepByStep(files, async (step) => {
          // The first run still finds the environment, so it will be put back.
          if (step === 'rename away') await home.use(PACKAGES)
          // The second one comes a moment later and does not: it installs, and ends only after the directory is back.
          else if (step === 'record' && home.entries().some((name) => name.includes('.expired-'))) {
            const installing = Promise.withResolvers<void>()
            second ??= home.use(PACKAGES, {
              onLine: async () => {
                installing.resolve()
                await putBack.promise
              },
            })
            await installing.promise
          }
        }),
    })
    expect(await run()).toBe(0)
    expect(home.entries()).toContain(hash)
    putBack.resolve()
    const environment = await second!
    expect(home.isWhole(environment)).toBe(true)
    expect(home.installations()).toBe(2)
    expect(home.entries()).toEqual([hash])
  })

  test('the broken directory goes away while a run installs its replacement: the replacement takes the place', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    rmSync(join(home.path(hash), 'manifest.json'))
    home.setLastChanged(hash, Date.now() - 2 * DAY_MS)
    const removed: number[] = []
    const environment = await home.use(PACKAGES, {
      onLine: async () => {
        removed.push(await cleanup(home).run())
      },
    })
    // The broken one, and not the installation that is under way.
    expect(removed).toEqual([1])
    expect(home.isWhole(environment)).toBe(true)
    expect(home.entries()).toEqual([hash])
  })
})

test('an environment taken away between the look at its record and the note that it is used is installed again', async () => {
  const home = newHome()
  const first = await home.use(PACKAGES)
  const record = join(first.rootDir, 'manifest.json')
  const text = readFileSync(record, 'utf8')
  // The record is a pipe: who reads it waits until the cleanup, played by the shell, has given the directory another name.
  rmSync(record)
  expect(Bun.spawnSync(['mkfifo', record]).exitCode).toBe(0)
  const cleanup = Bun.spawn([
    'sh',
    '-c',
    'exec 3>"$1"; printf "%s" "$2" >&3; mv "$3" "$3.expired-1"; exec 3>&-',
    'sh',
    record,
    text,
    first.rootDir,
  ])
  const given = await home.use(PACKAGES)
  expect(await cleanup.exited).toBe(0)
  expect(home.isWhole(given)).toBe(true)
  expect(home.installations()).toBe(2)
})

describe('runs of two tasks that need the same packages at the same time', () => {
  const outcome = (run: Promise<ScriptDepsEnv>) =>
    run.then(
      () => 'installed' as const,
      (error: unknown) => error,
    )
  /** Until the first installation is under way, and every run that came with it waits for it. */
  const underWay = async (home: ScriptEnvironmentHome) => {
    while (home.installations() === 0) await Bun.sleep(5)
  }

  test('the one that installs is stopped: the others install the packages themselves, once for all of them', async () => {
    const home = newHome()
    const { letGo } = home.hold()
    const stop = new AbortController()
    const first = outcome(home.use(PACKAGES, { signal: stop.signal }))
    const others = [home.use(PACKAGES), home.use(PACKAGES)]
    await underWay(home)
    stop.abort()
    expect(await first).toMatchObject({ name: 'ScriptDepsInstallError' })
    letGo()
    for (const given of await Promise.all(others)) expect(home.isWhole(given)).toBe(true)
    expect(home.installations()).toBe(2)
  })

  test('one that was stopped itself does not begin an installation', async () => {
    const home = newHome()
    const { letGo } = home.hold()
    const stop = new AbortController()
    const both = [0, 1].map(() => outcome(home.use(PACKAGES, { signal: stop.signal })))
    await underWay(home)
    stop.abort()
    const [first, second] = await Promise.all(both)
    expect((first as ScriptDepsInstallError).message).toBe(
      'dependency install stopped with its run',
    )
    // The answer of the installation it waited for. One of its own would be started only to be stopped again.
    expect(second).toBe(first)
    letGo()
    expect(home.installations()).toBe(1)
  })

  test('packages that cannot be installed fail every one of them, with the reason and after one attempt', async () => {
    const home = newHome()
    writeFileSync(
      home.interpreter,
      `#!/bin/sh\necho x >> "${join(home.appHome, 'installations.log')}"\necho "ERROR: no such package" >&2\nexit 1\n`,
    )
    const errors = await Promise.all([0, 1].map(() => outcome(home.use(PACKAGES))))
    for (const error of errors as ScriptDepsInstallError[]) {
      expect(error).toBeInstanceOf(ScriptDepsInstallError)
      expect(error.detail).toContain('ERROR: no such package')
    }
    expect(home.installations()).toBe(1)
  })
})

describe('a deletion that fails', () => {
  const stuck = (files: ScriptEnvironmentFiles): ScriptEnvironmentFiles => {
    const directory = (real: ScriptEnvironmentDirectory): ScriptEnvironmentDirectory => ({
      ...real,
      async rename(name) {
        const renamed = await real.rename(name)
        return renamed === null ? null : directory(renamed)
      },
      remove: async () => {
        throw new Error('EBUSY: resource busy or locked')
      },
    })
    return { list: async () => (await files.list()).map(directory) }
  }

  test('is one warning and named to the job; no run finds the directory any more, and the next cleanup takes it', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    home.setLastUsed(hash, 0)
    const failing = cleanup(home, { files: stuck })
    const receipt = await failing.slice()
    const [leftover, ...others] = home.entries()
    expect(others).toEqual([])
    expect(leftover).toStartWith(`${hash}.expired-`)
    // RFC-747: under the name it has now, which is where an administrator finds it.
    expect(receipt).toEqual({
      removed: 0,
      failure: {
        piece: home.path(leftover!),
        code: 'job-failed',
        message: 'EBUSY: resource busy or locked',
      },
    })
    expect(failing.log.lines).toEqual([
      {
        level: 'warn',
        message: 'script environment not removed; the next cleanup tries again',
        fields: {
          language: 'python',
          directory: leftover,
          error: 'EBUSY: resource busy or locked',
        },
      },
    ])
    expect(home.isWhole(await home.use(PACKAGES))).toBe(true)
    expect(home.installations()).toBe(2)
    expect(await cleanup(home).slice()).toEqual({ removed: 1 })
    expect(home.entries()).toEqual([hash])
  })

  test('holds up neither the other directories nor the end of the job', async () => {
    const home = newHome()
    const { hash } = await home.use(PACKAGES)
    // More leftovers than one slice may delete, all of them stuck, and by name ahead of what can be deleted.
    const leftovers = Array.from({ length: 12 }, (_, index) =>
      expiredDirectoryName(index.toString(16).padStart(64, '0'), 'left'),
    )
    for (const name of leftovers) home.copy(hash, name)
    home.setLastUsed(hash, 0)
    const { slice } = cleanup(home, {
      files: (files) => ({
        list: async () => {
          const blocked = await stuck(files).list()
          return (await files.list()).map((one, index) =>
            leftovers.includes(one.name) ? blocked[index]! : one,
          )
        },
      }),
    })
    const { removed, failure } = await slice()
    expect(home.entries()).toEqual(leftovers.sort())
    expect(removed).toBe(1)
    // One of the twelve speaks for all of them; which one depends on the order the system lists them in.
    expect(leftovers.map(home.path)).toContain(failure!.piece)
    // Nothing deleted: the job does not go on for ever.
    expect((await slice()).removed).toBe(0)
  })
})

describe('an environment whose record is gone or damaged', () => {
  test('is installed again by the next run, once, and the run after that uses it', async () => {
    for (const damaged of [null, '{"specs":["pkg==1.0"],"lastUse', '', '{}', 'null']) {
      const home = newHome()
      const first = await home.use(PACKAGES)
      const record = join(first.rootDir, 'manifest.json')
      if (damaged === null) rmSync(record)
      else writeFileSync(record, damaged)
      writeFileSync(join(first.libDir, 'half.py'), 'x = ')

      expect(await home.use(PACKAGES)).toEqual(first)
      expect(home.isWhole(first)).toBe(true)
      expect(home.installations()).toBe(2)
      // The new one is in its place, nothing of the old one is left in it or beside it.
      expect(home.entries()).toEqual([first.hash])
      expect(() => statSync(join(first.libDir, 'half.py'))).toThrow()

      expect(await home.use(PACKAGES)).toEqual(first)
      expect(home.installations()).toBe(2)
    }
  })

  test('an installation that cannot be put in its place is an error of that run and is not handed out', async () => {
    // Root moves directories in and out of a read-only one all the same.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return
    const home = newHome()
    const root = join(home.appHome, 'script-envs', 'python')
    const installing = home.use(PACKAGES, { onLine: async () => chmodSync(root, 0o555) })
    try {
      await expect(installing).rejects.toMatchObject({
        name: 'ScriptDepsInstallError',
        message: 'dependency environment publish failed',
        detail: expect.stringContaining(root),
      })
    } finally {
      chmodSync(root, 0o755)
    }
    // With the disk back in order the next run installs, and gets, the packages.
    expect(home.isWhole(await home.use(PACKAGES))).toBe(true)
  })
})

describe('recording that an environment is used', () => {
  test('changes only the time, and a crash while it is written leaves the record of before', async () => {
    const home = newHome()
    const { hash, rootDir } = await home.use(PACKAGES)
    home.setLastUsed(hash, 1_700_000_000_000)
    const record = home.record(hash)
    // Who still has the old record open reads all of it: it was replaced, not written over.
    const path = join(rootDir, 'manifest.json')
    const old = openSync(path, 'r')
    try {
      const before = Date.now()
      await home.use(PACKAGES)
      expect(JSON.parse(readFileSync(old, 'utf8'))).toEqual(record)
      const renewed = home.record(hash)
      expect(renewed).toEqual({ ...record, lastUsedAt: expect.any(Number) })
      expect(renewed['lastUsedAt'] as number).toBeGreaterThanOrEqual(before)
    } finally {
      closeSync(old)
    }
    expect(home.installations()).toBe(1)
    expect(readdirSync(rootDir).sort()).toEqual(['lib', 'manifest.json'])
  })

  test('is not needed for a run on a disk that takes no more writes', async () => {
    const home = newHome()
    const { rootDir } = await home.use(PACKAGES)
    // For root the directory stays writable, and the run succeeds for that reason.
    chmodSync(rootDir, 0o555)
    try {
      expect(home.isWhole(await home.use(PACKAGES))).toBe(true)
      expect(home.installations()).toBe(1)
    } finally {
      chmodSync(rootDir, 0o755)
    }
  })
})

test('a hosted worker keeps none of them on its own disk, whatever lies there', async () => {
  const home = newHome()
  const { hash } = await home.use(PACKAGES)
  home.setLastUsed(hash, 0)
  // The effects of a hosted daemon's maintenance worker, as its descriptor names them. Building them opens no connection.
  await withScopedEnv(
    {
      CS_PROJECT: 'project',
      CS_SERVICE: 'service',
      CS_DATABASE_URL: 'postgresql://user:password@database.invalid/agent_workflow',
      CS_JWKS_URL: 'https://platform.invalid/jwks',
      CS_PLATFORM_API_URL: 'https://platform.invalid',
      CS_OBJECTS_URL: 'https://platform.invalid/objects',
      CS_OBJECT_SPACE_ID: 'space',
      PORT: '8080',
      AW_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
    },
    async () => {
      const scope = openMaintenanceWorkerEffectsScope({
        descriptor: composeCrewStationMaintenanceDescriptor({
          database: PostgresqlDatabaseConfigSchema.parse({
            provider: 'postgresql',
            urlEnv: 'CS_DATABASE_URL',
          }),
          generationId: 'generation',
          fence: {
            current: () => ({ epoch: 1, leaseId: 'lease', instanceId: 'instance' }),
            assertHeld: async () => undefined,
          },
        }),
        context: { appHome: home.appHome, instanceRef: 'worker' },
        importModule: effectModuleLoader({
          'aw:crewstation-maintenance': () => import('@/bootstrap/crewstationMaintenance'),
        }),
      })
      try {
        const { scriptEnvironments } = await scope.ready
        expect(await scriptEnvironments!.list()).toEqual([])
        expect(await cleanup(home, { files: () => scriptEnvironments! }).run()).toBe(0)
      } finally {
        await scope.dispose()
      }
    },
  )
  expect(home.entries()).toEqual([hash])
})
