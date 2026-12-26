// Why this file exists: shard 1 of backend-macos-nightly 50610284112 (2026-12-20) ran into the job's 40 minutes with no
// output saved, so nobody knows which unit hung. The shard runner printed a unit's output only when the unit ended, named
// no files, and had no limit of its own. Locked here, on real child processes: a unit's files are printed when it starts,
// its output while it runs, and a unit at its time limit is stopped, named with its files, and fails the shard.
import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  runUnitProcess,
  ShardLog,
  UNIT_STOPPED_EXIT_CODE,
  UnitOutput,
  unitTimeLimitMs,
  type ShardUnitRun,
} from '../../../scripts/ci/backend-unit-process'
import { runBackendShard } from '../../../scripts/ci/run-backend-shard'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const FILES = ['packages/backend/tests/a.test.ts', 'packages/backend/tests/b.test.ts']
const NAME = 'Backend shard 1/6 unit 3/12'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function scene(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aw-shard-unit-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function recordedLog() {
  let text = ''
  const waiting: { readonly needle: string; readonly resolve: () => void }[] = []
  return {
    log: new ShardLog((piece) => {
      text += piece
      for (const wait of waiting) if (text.includes(wait.needle)) wait.resolve()
    }),
    text: () => text,
    shows: (needle: string) =>
      new Promise<void>((resolvePromise) => {
        if (text.includes(needle)) resolvePromise()
        else waiting.push({ needle, resolve: resolvePromise })
      }),
  }
}

const unitOf = (limitMs: number): ShardUnitRun => ({
  number: 3,
  total: 12,
  files: FILES,
  estimatedMs: 62_000,
  limitMs,
})

function runScript(script: string, limitMs: number, log: ShardLog, cwd = scene()) {
  return runUnitProcess({
    command: [process.execPath, '-e', script],
    cwd,
    name: NAME,
    about: 'tier=core, mode=shared',
    unit: unitOf(limitMs),
    log,
    tickMs: 20,
  })
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A killed process stays listed until its parent, or init after it, has collected it. */
async function hasGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 200 && isRunning(pid); attempt++) await Bun.sleep(25)
  return !isRunning(pid)
}

const FAR_LIMIT_MS = 60_000

describe('the log of a unit that is still running', () => {
  test('names its files first and shows what it wrote before it ends', async () => {
    const cwd = scene()
    const recorded = recordedLog()
    // The unit ends only once the test has read its first line and written this file.
    const release = join(cwd, 'release')
    const run = runScript(
      `const { existsSync } = require('node:fs')
       console.log('first line')
       console.error('(fail) second line')
       process.stdout.write('half a line')
       const wait = setInterval(() => { if (existsSync(${JSON.stringify(release)})) clearInterval(wait) }, 10)`,
      FAR_LIMIT_MS,
      recorded.log,
      cwd,
    )
    let ended = false
    void run.then(() => {
      ended = true
    })
    await Promise.all(['first line', '(fail) second line', 'half a line'].map(recorded.shows))
    expect(ended).toBe(false)
    const text = recorded.text()
    expect(text).toContain(
      `=== ${NAME} started (tier=core, mode=shared, files=2, estimated 62 s, limit 60 s) ===\n  ${FILES[0]}\n  ${FILES[1]}\n`,
    )
    expect(text.indexOf(FILES[1]!)).toBeLessThan(text.indexOf('first line'))
    writeFileSync(release, '')
    expect(await run).toMatchObject({ exitCode: 0, stopped: false })
    expect(recorded.text()).not.toContain('STOPPED')
  })

  test('a unit that ends keeps its exit code and every character of its output', async () => {
    const recorded = recordedLog()
    const run = await runScript(
      // The last character arrives in two pieces.
      `const { writeSync } = require('node:fs')
       process.stdout.write('x'.repeat(500000) + '\\n半', () => {
         writeSync(1, Buffer.from('行').subarray(0, 1))
         setTimeout(() => writeSync(1, Buffer.from('行').subarray(1)), 200)
       })
       process.exitCode = 3`,
      FAR_LIMIT_MS,
      recorded.log,
    )
    expect(run).toMatchObject({ exitCode: 3, stopped: false })
    expect(recorded.text()).toContain(`\n${'x'.repeat(500_000)}\n`)
    // A line that stands still for a tick is passed on unfinished, so the two characters may be on two lines.
    expect(recorded.text().replaceAll('\n', '').slice(-2)).toBe('半行')
  })

  test('output of units that run side by side is headed by its unit, whole test files together', () => {
    const recorded = recordedLog()
    const first = new UnitOutput('unit 1', recorded.log)
    const second = new UnitOutput('unit 2', recorded.log)
    first.push('stderr', '::group::a.test.ts\n(pass) one\n')
    second.push('stderr', '::group::b.test.ts\n(pass) two\n::endgroup::\n')
    first.push('stdout', 'printed by a test of a\n')
    first.push('stderr', '(pass) three\n::endgroup::\n::group::c.test.ts\n')
    expect(recorded.text()).toBe(
      '\n--- unit 2, output ---\n::group::b.test.ts\n(pass) two\n::endgroup::\n' +
        '\n--- unit 1, output ---\nprinted by a test of a\n' +
        '::group::a.test.ts\n(pass) one\n(pass) three\n::endgroup::\n',
    )
    // A slow file does not wait for its end, an unfinished line only until it stands still.
    first.push('stderr', '(pass) four\n(pass) fi')
    first.tick()
    expect(recorded.text()).toEndWith('::group::c.test.ts\n(pass) four\n')
    first.push('stderr', 've')
    first.tick()
    expect(recorded.text()).toEndWith('(pass) four\n')
    first.tick()
    expect(recorded.text()).toEndWith('(pass) four\n(pass) five\n')
  })

  test('a file that is not finished does not fold away what others say after it', () => {
    // GitHub hides everything up to the next `::endgroup::`: the message about a stopped unit stood inside the group of the
    // file that hung.
    const recorded = recordedLog()
    const hung = new UnitOutput('unit 1', recorded.log)
    hung.push('stderr', '::group::a.test.ts\nprints ::endgroup:: itself\n')
    hung.tick()
    recorded.log.say('unit 1 STOPPED')
    expect(recorded.text()).toEndWith('itself\n::endgroup::\n\nunit 1 STOPPED\n')
    hung.push('stderr', '::group::b.test.ts\n')
    hung.tick()
    new UnitOutput('unit 2', recorded.log).push('stderr', '::group::c.test.ts\n::endgroup::\n')
    expect(recorded.text()).toEndWith(
      '::group::b.test.ts\n::endgroup::\n\n--- unit 2, output ---\n::group::c.test.ts\n::endgroup::\n',
    )
    // Nothing is open any more, so nothing more is closed.
    recorded.log.say('the end')
    expect(recorded.text()).toEndWith('::endgroup::\n\nthe end\n')
    expect(recorded.text().split('\n::endgroup::').length - 1).toBe(3)
    hung.push('stderr', '::group::d.test.ts\n')
    hung.tick()
    hung.push('stderr', '::endgroup::\n')
    recorded.log.say('the very end')
    expect(recorded.text()).toEndWith('::group::d.test.ts\n::endgroup::\n\nthe very end\n')
  })

  test('a file that prints a lot is searched once, not again with every piece', () => {
    // Searching all that waits for every piece took far longer than this case may, and the limits of all units waited for it.
    let written = 0
    const output = new UnitOutput('unit 1', new ShardLog((text) => void (written += text.length)))
    const piece = `${'x'.repeat(4_095)}\n`
    for (let count = 0; count < 5_000; count++) output.push('stdout', piece)
    output.push('stderr', '::endgr')
    output.push('stderr', 'oup::\n')
    expect(written).toBe('\n--- unit 1, output ---\n'.length + 5_000 * 4_096 + 13)
  })
})

describe('a unit at its time limit', () => {
  test('is stopped with what it started, and the message names the unit, its files and its processes', async () => {
    const recorded = recordedLog()
    const run = await runScript(
      `const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000) /* started by the unit */'])
       console.log('child ' + child.pid)
       setInterval(() => {}, 1000)`,
      5_000,
      recorded.log,
    )
    const child = Number(/child (\d+)/.exec(recorded.text())?.[1])
    cleanups.push(() => {
      if (isRunning(child)) process.kill(child, 'SIGKILL')
    })
    expect(run).toMatchObject({ exitCode: UNIT_STOPPED_EXIT_CODE, stopped: true })
    expect(UNIT_STOPPED_EXIT_CODE).not.toBe(0)
    const message = recorded.text().slice(recorded.text().indexOf('STOPPED'))
    expect(recorded.text()).toContain(`=== ${NAME} STOPPED at its time limit of 5 s`)
    expect(message).toContain('its bun test process was still running')
    for (const file of FILES) expect(message).toContain(`  ${file}\n`)
    expect(message).toContain('started by the unit')
    expect(await hasGone(child)).toBe(true)
  }, 30_000)

  test('is named on the summary page of a run on GitHub', async () => {
    const before = process.env.GITHUB_ACTIONS
    cleanups.push(() => {
      if (before === undefined) delete process.env.GITHUB_ACTIONS
      else process.env.GITHUB_ACTIONS = before
    })
    process.env.GITHUB_ACTIONS = 'true'
    const recorded = recordedLog()
    await runScript('setInterval(() => {}, 1000)', 1_000, recorded.log)
    expect(recorded.text()).toContain(
      `\n::error title=${NAME} stopped at its time limit of 1 s::its bun test process was still running. Its files:%0A${FILES.join('%0A')}\n`,
    )
  }, 30_000)

  test('is also stopped when its process has ended but something it started holds the output open', async () => {
    const recorded = recordedLog()
    const run = await runScript(
      `const holder = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
         stdio: ['ignore', 'inherit', 'inherit'],
       })
       holder.unref()
       console.log('holder ' + holder.pid)`,
      5_000,
      recorded.log,
    )
    // The runner cannot find the holder once its parent is gone: it says so, and the program is still there to be ended here.
    process.kill(Number(/holder (\d+)/.exec(recorded.text())?.[1]), 'SIGKILL')
    expect(run).toMatchObject({ exitCode: UNIT_STOPPED_EXIT_CODE, stopped: true })
    expect(recorded.text()).toContain('had already ended (exit code 0, signal null)')
    expect(recorded.text()).toContain(
      'still holds its output open; that program was not found and was not stopped',
    )
  }, 30_000)

  test('the limit follows the estimate, above the slowest units seen and below the time of the job', () => {
    const minutes = (value: number) => value * 60_000
    for (const platform of ['darwin', 'linux'] as const)
      expect(unitTimeLimitMs(1_000, platform)).toBe(minutes(12))
    expect(unitTimeLimitMs(80_000, 'darwin')).toBe(minutes(20))
    // Estimate and time: two units of the macOS nightly, two of the full nightly and one of the main CI on Linux (the first
    // and the last of these three are one file without a recorded time, planned with the default).
    for (const [platform, estimate, took] of [
      ['darwin', 126_000, 705_000],
      ['darwin', 20_000, 249_000],
      ['linux', 30_000, 440_000],
      ['linux', 242_000, 404_000],
      ['linux', 30_000, 350_000],
    ] as const)
      expect(unitTimeLimitMs(estimate, platform)).toBeGreaterThan(1.6 * took)
    // The jobs have 40 and 15 minutes.
    for (const estimate of [100_000, 300_000, 600_000])
      expect(unitTimeLimitMs(estimate, 'darwin')).toBeLessThanOrEqual(minutes(25))
    for (const estimate of [100_000, 300_000])
      expect(unitTimeLimitMs(estimate, 'linux')).toBeLessThanOrEqual(minutes(12))
    // One process over a whole tier, as a local run may plan it, gets more than its estimate.
    expect(unitTimeLimitMs(minutes(60), 'linux')).toBe(minutes(120))
  })
})

describe('the shard runner', () => {
  test.each([1, 2])(
    'with %i worker(s) hands every unit its number, files and limit, and a stopped unit fails the shard',
    async (workers) => {
      const directory = scene()
      const repo = join(directory, 'repo')
      for (const file of FILES) {
        mkdirSync(dirname(join(repo, file)), { recursive: true })
        writeFileSync(join(repo, file), '')
      }
      const seen: ShardUnitRun[] = []
      const result = await runBackendShard(
        {
          tier: 'core',
          current: 1,
          total: 1,
          seed: '7',
          timingsOut: join(directory, 'timings.json'),
          coverage: false,
          workers,
        },
        repo,
        async (command, _cwd, _env, unit) => {
          seen.push(unit)
          expect(command.slice(-unit.files.length)).toEqual([...unit.files])
          return unit.files.includes(FILES[0]!) ? UNIT_STOPPED_EXIT_CODE : 1
        },
        { baseEnv: { AW_TEST_PROVIDERS: 'sqlite' } },
      )
      expect(result.exitCode).not.toBe(0)
      expect(seen.flatMap((unit) => unit.files).sort()).toEqual(FILES)
      expect(seen.map((unit) => unit.number).sort()).toEqual(seen.map((_, index) => index + 1))
      for (const unit of seen) {
        expect(unit.total).toBe(seen.length)
        expect(unit.limitMs).toBe(unitTimeLimitMs(unit.estimatedMs))
      }
    },
  )

  test.each([1, 3])(
    'as CI starts it, with %i worker(s): a failing file makes it exit red, and every file has run',
    async (workers) => {
      const root = scene()
      const repo = join(root, 'repo')
      const tests = join(repo, 'packages/backend/tests')
      mkdirSync(tests, { recursive: true })
      mkdirSync(join(repo, '.github'))
      cpSync(join(REPO_ROOT, 'scripts/ci'), join(repo, 'scripts/ci'), { recursive: true })
      // The temporary directory this runner is started with. In CI the case itself runs inside a unit of the real
      // runner, whose directory already carries the runner's name: only a comparison with this one tells them apart.
      const handedTmp = join(root, 'tmp')
      mkdirSync(handedTmp)
      for (const [name, check] of [
        ['a', 'expect(1).toBe(1)'],
        ['b', 'expect(2).toBe(1)'],
        // Units side by side each get a directory of their own from the runner; a single unit keeps the runner's.
        ['c', `expect(process.env.TMPDIR !== ${JSON.stringify(handedTmp)}).toBe(${workers > 1})`],
      ] as const)
        writeFileSync(
          join(tests, `${name}.test.ts`),
          `import { expect, test } from 'bun:test'\ntest('of ${name}', () => ${check})\n`,
        )
      const run = async () => {
        const shard = Bun.spawn(
          [
            process.execPath,
            'scripts/ci/run-backend-shard.ts',
            '--tier=core',
            '--shard=1/1',
          ].concat([`--workers=${workers}`, '--seed=1', `--timings-out=${join(repo, 't.json')}`]),
          {
            cwd: repo,
            env: {
              ...process.env,
              TMPDIR: handedTmp,
              TMP: handedTmp,
              TEMP: handedTmp,
              AW_TEST_PROVIDERS: 'sqlite',
              AW_TEST_POSTGRESQL_URL: undefined,
              RFC357_DATABASE_URL: undefined,
              RFC359_DATABASE_URL: undefined,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        )
        const [exitCode, stdout, stderr] = await Promise.all([
          shard.exited,
          new Response(shard.stdout).text(),
          new Response(shard.stderr).text(),
        ])
        return { exitCode, log: stdout + stderr }
      }
      const red = await run()
      expect(red.exitCode, red.log).toBe(1)
      for (const line of ['(pass) of a', '(fail) of b', '(pass) of c'])
        expect(red.log).toContain(line)
      expect(red.log).not.toContain('Verified backend shard')
      // Units that run side by side are told apart in the one log.
      expect(red.log.includes(' unit 1/3, output ---')).toBe(workers > 1)
      rmSync(join(tests, 'b.test.ts'))
      const green = await run()
      expect(green.exitCode, green.log).toBe(0)
      expect(green.log).toContain(`Verified backend shard 1/1 (workers=${workers}): 2 files`)
    },
    30_000,
  )

  test('starts its units through this path and keeps no output back until they end', () => {
    const source = readFileSync(join(REPO_ROOT, 'scripts/ci/run-backend-shard.ts'), 'utf8')
    const main = source.slice(source.lastIndexOf('if (import.meta.main) {'))
    expect(main).toContain('await runUnitProcess({')
    expect(main).not.toContain('Bun.spawn(')
    expect(main).not.toContain('.text()')
    // A line written past the log cuts into the unit output that is still queued on the pipe.
    expect(main).not.toContain('console.log(')
  })
})
