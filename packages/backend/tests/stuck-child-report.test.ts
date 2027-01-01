// Why this file exists: `rfc210-alternates` stopped in its first `git init` (2026-09-12, 2026-12-15), and the log said nothing
// but "timed out". The report it now prints is locked here on real children that do not end.
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  describeDirectory,
  processTreeRows,
  reportWhileStillRunning,
} from './helpers/stuckChildReport'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function scene(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aw-stuck-child-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Starts a child and answers when it has written `until`. */
async function started(command: string, args: readonly string[], cwd: string, until: RegExp) {
  const child: ChildProcess = spawn(command, [...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cleanups.push(() => void child.kill('SIGKILL'))
  let output = ''
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.stdout!.on('data', (data: Buffer) => {
      output += data.toString()
      if (until.test(output)) resolve()
    })
  })
  return { child, output: () => output }
}

// A report runs `ps` and, on macOS, `sample` for a second; each has five seconds.
const REPORT_CASE_LIMIT_MS = 60_000

describe('a child that does not end is reported', () => {
  test(
    'still running: command, output so far, process and directory',
    async () => {
      const cwd = scene()
      mkdirSync(join(cwd, '.git'))
      writeFileSync(join(cwd, '.git', 'config.lock'), 'half')
      const script = "process.stdout.write('half a line'); setInterval(() => {}, 1000)"
      const { child, output } = await started(process.execPath, ['-e', script], cwd, /half a line/)
      const report = await new Promise<string>((resolve) => {
        reportWhileStillRunning({
          command: ['the', 'command'],
          cwd,
          child,
          output,
          afterMs: 20,
          write: resolve,
        })
      })
      expect(report).toContain('[stuck child] the command')
      expect(report).toContain('output so far: half a line')
      expect(report).toContain(`process ${child.pid} is still running`)
      expect(report).toContain('.git/config.lock 4 bytes')
      if (process.platform !== 'win32') expect(report).toContain('setInterval(() => {}, 1000)')
      if (process.platform === 'linux') expect(report).toContain('waits in')
    },
    REPORT_CASE_LIMIT_MS,
  )

  test(
    'ended, but its output is held open: the report tells the two apart',
    async () => {
      const cwd = scene()
      const script = `const holder = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
          stdio: ['ignore', 'inherit', 'inherit'],
        })
        holder.unref()
        console.log('holder ' + holder.pid)`
      const { child, output } = await started(process.execPath, ['-e', script], cwd, /holder \d+\n/)
      cleanups.push(() => void process.kill(Number(/\d+/.exec(output())?.[0]), 'SIGKILL'))
      if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve))
      const report = await new Promise<string>((resolve) => {
        reportWhileStillRunning({
          command: ['the', 'command'],
          cwd,
          child,
          output,
          afterMs: 1,
          write: resolve,
        })
      })
      expect(report).toContain(`process ${child.pid} has ended (exit code 0, signal null)`)
      expect(report).not.toContain('is still running')
    },
    REPORT_CASE_LIMIT_MS,
  )

  test('a child that ended in time is not reported', async () => {
    const reports: string[] = []
    const stop = reportWhileStillRunning({
      command: ['quick'],
      cwd: scene(),
      child: { pid: process.pid, exitCode: null, signalCode: null },
      output: () => '',
      afterMs: 30,
      write: (report) => reports.push(report),
    })
    stop()
    await Bun.sleep(80)
    expect(reports).toEqual([])
  })
})

test('without other wishes a child is reported after ten seconds, on the console', () => {
  // `rfc210-alternates` relies on both defaults: the cases above pass their own.
  const printed = spyOn(console, 'error').mockImplementation(() => {})
  jest.useFakeTimers()
  cleanups.push(() => {
    jest.useRealTimers()
    printed.mockRestore()
  })
  reportWhileStillRunning({
    command: ['the', 'command'],
    cwd: scene(),
    child: { exitCode: null, signalCode: null },
    output: () => '',
  })
  jest.advanceTimersByTime(9_999)
  expect(printed).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1)
  expect(printed).toHaveBeenCalledTimes(1)
  expect(printed.mock.calls[0]?.[0]).toContain('[stuck child] the command\nno end after 10000 ms')
})

test('a process tree is the process and what it started, nothing else', () => {
  const listing = [
    '  PID  PPID STAT ELAPSED TIME COMMAND',
    '   10     1 S    00:01   0:00 bun test',
    '   11    10 S    00:01   0:00 git init',
    '   12     1 S    00:01   0:00 another',
    '   13    11 S    00:01   0:00 git-remote',
  ].join('\n')
  expect(processTreeRows(listing, 10).map((entry) => entry.pid)).toEqual([10, 11, 13])
  expect(processTreeRows(listing, 99)).toEqual([])
})

test('a missing or empty directory is said as such', () => {
  const directory = scene()
  expect(describeDirectory(directory)).toContain('(empty)')
  expect(describeDirectory(join(directory, 'absent'))).toContain('ENOENT')
})
