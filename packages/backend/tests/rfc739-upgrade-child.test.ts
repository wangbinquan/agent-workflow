// RFC-398 §2.2 / RFC-739 (design §4): `start` runs the automatic upgrade as a process of its own and tells the operator what
// that process says. The program it starts used to be written down where it is started, so no test could stand in for it; the
// assembly states it now. Guarded here with a small program of the test's own: its arguments, that every line arrives on the
// operator's stderr and in the log — a warning as a warning, the last line also without its end — and how each end is told.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAutoUpgradeChild } from '@/modules/system-operations/infrastructure/local/autoUpgradeChild'
import { withScopedLogger } from './helpers/scopedLogger'
import { useScopedSpy } from './helpers/scopedSpy'

const ANNOUNCEMENT = '[db migration] automatic database upgrade started: '
let directory: string
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'rfc739-upgrade-child-'))
})
afterAll(() => rmSync(directory, { recursive: true, force: true }))

/**
 * Runs `program` as the upgrade: what the operator read on stderr, the log, and how the upgrade ended for the caller.
 * `heard` is told every text the operator reads, at once.
 */
async function upgrade(program: string, heard: (text: string) => void = () => undefined) {
  const main = join(directory, `${crypto.randomUUID()}.ts`)
  writeFileSync(main, program)
  const said: string[] = []
  const log: { readonly level: unknown; readonly message: unknown }[] = []
  useScopedSpy()
    .spy(process.stderr, 'write')
    .mockImplementation(((text: string) => {
      said.push(text)
      heard(text)
      return true
    }) as typeof process.stderr.write)
  const failure = await withScopedLogger(async (logger) => {
    logger.configure({ jsonMode: true })
    logger.setStdoutWriter((line) => {
      const { level, message } = JSON.parse(line) as Record<string, unknown>
      log.push({ level, message })
    })
    return await runAutoUpgradeChild(main).then(
      () => null,
      (error: unknown) => (error as Error).message,
    )
  })
  return { said: said.join(''), log, failure }
}

describe('the automatic upgrade, started by `start`', () => {
  test('is `db migration auto --json` of the stated program, which knows who holds the lock for it', async () => {
    const seen = join(directory, 'seen.json')
    const { failure } = await upgrade(
      `await Bun.write(${JSON.stringify(seen)}, JSON.stringify([Bun.argv.slice(2), process.env.AGENT_WORKFLOW_EPOCH_LOCK_DELEGATION]))`,
    )
    expect(failure).toBeNull()
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual([
      ['db', 'migration', 'auto', '--json'],
      String(process.pid),
    ])
  }, 30_000)

  test('is announced, and each of its lines reaches the operator and the log, a warning as a warning', async () => {
    const { said, log, failure } = await upgrade(
      "process.stdout.write('{}\\n'); process.stderr.write('[db migration] freeze 1/2\\nWARN a file is missing\\nthe end')",
    )
    expect(failure).toBeNull()
    expect(said).toStartWith(ANNOUNCEMENT)
    expect(said).toEndWith('\n[db migration] freeze 1/2\nWARN a file is missing\nthe end\n')
    expect(log[0]).toEqual({ level: 'info', message: expect.stringContaining(ANNOUNCEMENT) })
    expect(log.slice(1)).toEqual([
      { level: 'info', message: '[db migration] freeze 1/2' },
      { level: 'warn', message: 'a file is missing' },
      { level: 'info', message: 'the end' },
    ])
  }, 30_000)

  test('a refusal shows its conclusion and points to it; any other end is told with what it said', async () => {
    const ending = (code: number) =>
      upgrade(`process.stdout.write('the conclusion'); process.exitCode = ${code}`)
    const refused = await ending(3)
    expect(refused.said).toEndWith('\nthe conclusion\n')
    expect(refused.failure).toBe('Automatic database upgrade refused; follow the conclusion above.')
    expect((await ending(1)).failure).toBe(
      'Automatic database upgrade child exited 1: the conclusion',
    )
  }, 30_000)

  // Ctrl-C and the stop of a service manager reach `start`, not its child.
  test.each(['SIGINT', 'SIGTERM'])(
    '%s is passed on to it, and nobody listens for signals any more when it has ended',
    async (signal) => {
      const listening = (name: string) => process.rawListeners(name)
      const before = [listening('SIGINT'), listening('SIGTERM')]
      const others = new Set(listening(signal))
      const { said, failure } = await upgrade(
        `for (const name of ['SIGINT', 'SIGTERM'])
           process.on(name, () => {
             process.stderr.write('stopped by ' + name + '\\n')
             process.exit(1)
           })
         process.stderr.write('at work\\n')
         setInterval(() => undefined, 1_000)`,
        (text) => {
          if (text !== 'at work\n') return
          // Only the listeners of the upgrade are told: a real signal would end the test run as well.
          for (const listener of listening(signal)) if (!others.has(listener)) listener(signal)
        },
      )
      expect(said).toEndWith(`at work\nstopped by ${signal}\n`)
      expect(failure).toBe(
        `Database upgrade interrupted by ${signal}; the child has exited. Start again to resume.`,
      )
      expect([listening('SIGINT'), listening('SIGTERM')]).toEqual(before)
    },
    30_000,
  )
})
