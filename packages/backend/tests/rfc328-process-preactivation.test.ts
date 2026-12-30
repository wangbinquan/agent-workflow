// RFC-328 T19 regression: a task-owned runtime must not execute before its
// durable PID/nonce receipt commits. The hidden launcher is the load-bearing
// barrier; delaying stdin alone would still let script nodes mutate early.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runManagedProcess } from '../src/platform/execution/local/managedProcess'
import {
  MANAGED_PROCESS_LAUNCHER_SUBCOMMAND,
  MANAGED_PROCESS_LAUNCH_NONCE_ENV,
  MANAGED_PROCESS_LAUNCH_NONCE_FLAG,
  MANAGED_PROCESS_LAUNCH_OUTPUT_PREFIX,
  MANAGED_PROCESS_LAUNCH_READY_PREFIX,
  MANAGED_PROCESS_TARGET_SEPARATOR,
} from '../src/platform/execution/local/managedProcessLauncher'
import {
  isProcessAlive,
  killProcessTree,
  killStaleRunProcessTree,
} from '../src/platform/execution/local/process'

const roots: string[] = []
const compiledTarget = process.env.AW_RFC328_COMPILED_TARGET ?? ''

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc328-process-gate-'))
  roots.push(root)
  return root
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('RFC-328 managed-process pre-activation launcher', () => {
  test('real command cannot run until the durable receipt callback returns', async () => {
    const root = fixtureRoot()
    const marker = join(root, 'activated')
    const receiptEntered = deferred()
    const allowReceiptCommit = deferred()

    const resultPromise = runManagedProcess({
      argv: [
        process.execPath,
        '-e',
        `await Bun.write(${JSON.stringify(marker)}, 'activated'); process.stdout.write('ready')`,
      ],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      requireSpawnReceipt: true,
      captureRawStdout: true,
      onSpawned: async ({ launchNonce }) => {
        expect(launchNonce).toBeString()
        expect(existsSync(marker)).toBe(false)
        receiptEntered.resolve()
        await allowReceiptCommit.promise
      },
    })

    await receiptEntered.promise
    expect(existsSync(marker)).toBe(false)
    allowReceiptCommit.resolve()
    const result = await resultPromise

    expect(result.outcome).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(result.rawStdout).toBe('ready')
    expect(readFileSync(marker, 'utf8')).toBe('activated')
  })

  test('receipt failure closes the gate and reaps without executing target', async () => {
    const root = fixtureRoot()
    const marker = join(root, 'must-not-exist')
    const result = await runManagedProcess({
      argv: [process.execPath, '-e', `await Bun.write(${JSON.stringify(marker)}, 'bad')`],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      killEscalationGraceMs: 20,
      requireSpawnReceipt: true,
      onSpawned: () => {
        throw new Error('receipt-db-failed')
      },
    })

    expect(result.outcome).toBe('spawn-failed')
    expect(result.spawnError).toContain('receipt-db-failed')
    expect(existsSync(marker)).toBe(false)
  })

  // The daemon can be killed after it gave the go-ahead and before the launcher is up. The launcher then wrote its
  // readiness into a pipe nobody reads, ended on the error and left the target alone: the next daemon found the recorded
  // process gone, called the run interrupted and let a resume work beside the live one. Started as the binary starts it
  // (`main.ts`): the small entry of a source run outlives such an error by its pending top-level await.
  test.skipIf(process.platform === 'win32')(
    'the daemon is killed right after the go-ahead: the launcher stays, and its group can be ended through it',
    async () => {
      const root = fixtureRoot()
      const started = join(root, 'target-pid')
      const nonce = crypto.randomUUID()
      const launcherArgv = [
        process.execPath,
        join(import.meta.dir, '../src/main.ts'),
        MANAGED_PROCESS_LAUNCHER_SUBCOMMAND,
        MANAGED_PROCESS_LAUNCH_NONCE_FLAG,
        nonce,
        MANAGED_PROCESS_TARGET_SEPARATOR,
        process.execPath,
        '-e',
        `await Bun.write(${JSON.stringify(started)}, String(process.pid)); await Bun.sleep(60_000)`,
      ]
      const goAhead = JSON.stringify({ v: 1, launchNonce: nonce, stdin: { mode: 'ignore' } })
      const daemon = Bun.spawn({
        cmd: [
          process.execPath,
          '-e',
          `const launcher = Bun.spawn({ cmd: ${JSON.stringify(launcherArgv)},
             stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: true })
           launcher.stdin.write(${JSON.stringify(goAhead)})
           await launcher.stdin.end()
           require('node:fs').writeSync(1, String(launcher.pid))
           process.kill(process.pid, 'SIGKILL')`,
        ],
        stdout: 'pipe',
        stderr: 'inherit',
      })
      const launcherPid = Number(await new Response(daemon.stdout).text())
      await daemon.exited
      expect(launcherPid).toBeGreaterThan(0)
      try {
        const deadline = Date.now() + 60_000
        while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20)
        const targetPid = Number(readFileSync(started, 'utf8'))
        // Time for the launcher to have reported the start; it must still be there afterwards.
        await Bun.sleep(300)
        expect(isProcessAlive(targetPid)).toBe(true)
        expect(
          await killStaleRunProcessTree({
            pid: launcherPid,
            startedAt: Date.now(),
            spawnBinaryPath: process.execPath,
            spawnLaunchNonce: nonce,
          }),
        ).toBe('killed')
        expect(isProcessAlive(targetPid)).toBe(false)
      } finally {
        killProcessTree(launcherPid, 'SIGKILL')
      }
    },
  )

  test('activation forwards task stdin byte-for-byte after receipt', async () => {
    const root = fixtureRoot()
    const payload = 'line one\nline two\n'
    const result = await runManagedProcess({
      argv: [process.execPath, '-e', 'process.stdout.write(await Bun.stdin.text())'],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      stdin: { mode: 'pipe', data: payload },
      requireSpawnReceipt: true,
      captureRawStdout: true,
      onSpawned: () => {},
    })

    expect(result.outcome).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(result.rawStdout).toBe(payload)
  })

  test('launcher drains large target stdout and stderr before reporting exit', async () => {
    const root = fixtureRoot()
    const stdoutBytes = 256 * 1024
    const stderrLine = 'launcher-stderr-before-exit'
    const result = await runManagedProcess({
      argv: [
        process.execPath,
        '-e',
        `const { writeSync } = require('node:fs'); writeSync(1, 'x'.repeat(${stdoutBytes})); writeSync(2, '${stderrLine}\\n')`,
      ],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      requireSpawnReceipt: true,
      captureRawStdout: true,
      onSpawned: () => {},
    })

    expect(result.outcome).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(result.rawStdout).toHaveLength(stdoutBytes)
    expect(result.rawStdout.startsWith('x'.repeat(64))).toBe(true)
    expect(result.stderrTail).toContain(stderrLine)
    expect(result.stderrTail).not.toContain('AW_MANAGED_PROCESS_LAUNCH_')
  })

  test('launcher observes output written after an initial empty spool read', async () => {
    const root = fixtureRoot()
    const delayed = 'launcher-delayed-after-empty-read'
    const result = await runManagedProcess({
      argv: [
        process.execPath,
        '-e',
        `const { writeSync } = require('node:fs'); await Bun.sleep(75); writeSync(1, '${delayed}\\n')`,
      ],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      requireSpawnReceipt: true,
      captureRawStdout: true,
      onSpawned: () => {},
    })

    expect(result.outcome).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(result.rawStdout).toBe(`${delayed}\n`)
  })

  test.skipIf(process.platform !== 'win32')(
    'activation frame retains the complete Windows launch request when argv omits it',
    async () => {
      const root = fixtureRoot()
      const stdoutPath = join(root, 'stdout')
      const stderrPath = join(root, 'stderr')
      const controlPath = join(root, 'control')
      for (const path of [stdoutPath, stderrPath, controlPath]) writeFileSync(path, '')
      const launchNonce = 'activation-frame-output-paths'
      const launcher = Bun.spawn({
        cmd: [
          process.execPath,
          'run',
          join(
            import.meta.dir,
            '..',
            'src',
            'platform',
            'execution',
            'local',
            // RFC-457: the platform launcher's source-run entry (the services/ CLI facade is deleted).
            'managedProcessLauncherEntry.ts',
          ),
        ],
        cwd: root,
        env: { ...process.env, [MANAGED_PROCESS_LAUNCH_NONCE_ENV]: launchNonce },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      })
      const sink = launcher.stdin as { write(data: string): void; end(): void }
      sink.write(
        JSON.stringify({
          v: 1,
          launchNonce,
          targetArgv: [
            process.execPath,
            '-e',
            "process.stdout.write('frame-stdout'); process.stderr.write('frame-stderr')",
          ],
          stdin: { mode: 'ignore' },
          windowsOutputPaths: { stdoutPath, stderrPath, controlPath },
        }),
      )
      sink.end()

      expect(await launcher.exited).toBe(0)
      expect(readFileSync(stdoutPath, 'utf8')).toBe('frame-stdout')
      expect(readFileSync(stderrPath, 'utf8')).toBe('frame-stderr')
      const control = readFileSync(controlPath, 'utf8')
      expect(control).toContain(`${MANAGED_PROCESS_LAUNCH_READY_PREFIX}${launchNonce}`)
      expect(control).toContain(`${MANAGED_PROCESS_LAUNCH_OUTPUT_PREFIX}${launchNonce}:`)
    },
    10_000,
  )

  test.skipIf(process.platform !== 'win32' || compiledTarget.length === 0)(
    'compiled Bun target stdout and stderr survive the Windows launcher',
    async () => {
      const root = fixtureRoot()
      const baseEnv = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      )
      const stdoutResult = await runManagedProcess({
        argv: [compiledTarget, '--version'],
        cwd: root,
        env: { ...baseEnv, AW_STUB_MODE: 'basic' },
        requireSpawnReceipt: true,
        captureRawStdout: true,
        onSpawned: () => {},
      })

      expect(stdoutResult.outcome).toBe('exited')
      expect(stdoutResult.exitCode).toBe(0)
      expect(stdoutResult.rawStdout).toContain('stub-opencode custom-build')
      expect(stdoutResult.stderrTail).not.toContain('AW_MANAGED_PROCESS_LAUNCH_')

      const stderrResult = await runManagedProcess({
        argv: [compiledTarget, '--version'],
        cwd: root,
        env: { ...baseEnv, AW_STUB_MODE: '__rfc328_missing__' },
        requireSpawnReceipt: true,
        onSpawned: () => {},
      })

      expect(stderrResult.outcome).toBe('exited')
      expect(stderrResult.exitCode).toBe(2)
      expect(stderrResult.stderrTail).toContain('unknown AW_STUB_MODE')
      expect(stderrResult.stderrTail).not.toContain('AW_MANAGED_PROCESS_LAUNCH_')

      const concurrentResults = await Promise.all(
        Array.from({ length: 8 }, () =>
          runManagedProcess({
            argv: [compiledTarget, '--version'],
            cwd: fixtureRoot(),
            env: { ...baseEnv, AW_STUB_MODE: 'basic' },
            requireSpawnReceipt: true,
            captureRawStdout: true,
            onSpawned: () => {},
          }),
        ),
      )
      expect(concurrentResults).toHaveLength(8)
      for (const result of concurrentResults) {
        expect(result.outcome).toBe('exited')
        expect(result.exitCode).toBe(0)
        expect(result.rawStdout).toContain('stub-opencode custom-build')
        expect(result.stderrTail).not.toContain('AW_MANAGED_PROCESS_LAUNCH_')
      }
    },
    30_000,
  )

  test('missing target is surfaced as spawn-failed, not a business nonzero exit', async () => {
    const root = fixtureRoot()
    const result = await runManagedProcess({
      argv: [join(root, 'missing-runtime')],
      cwd: root,
      env: {},
      requireSpawnReceipt: true,
      onSpawned: () => {},
    })

    expect(result.outcome).toBe('spawn-failed')
    expect(result.exitCode).toBeNull()
    expect(result.spawnError).toContain('missing-runtime')
  })

  test('business timeout starts after target readiness and launcher records stay private', async () => {
    const root = fixtureRoot()
    const stderrLines: string[] = []
    // Hosted Windows can spend the short business budget starting a Bun timer fixture.
    // Hold the real durable receipt beyond that same budget instead: the target must
    // still exit normally, proving that pre-activation work is not business time.
    const receiptDelayMs = 1_000
    let receiptCommitted = false
    const result = await runManagedProcess({
      argv: [process.execPath, '-e', "process.stderr.write('runtime-stderr\\n')"],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      timeoutMs: 750,
      requireSpawnReceipt: true,
      onSpawned: async () => {
        await Bun.sleep(receiptDelayMs)
        receiptCommitted = true
      },
      onStderrLine: (line) => void stderrLines.push(line),
    })

    expect(receiptCommitted).toBe(true)
    expect(result.outcome).toBe('exited')
    expect(result.exitCode).toBe(0)
    expect(stderrLines).toEqual(['runtime-stderr'])
    expect(result.stderrTail).toContain('runtime-stderr')
    expect(result.stderrTail).not.toContain('AW_MANAGED_PROCESS_LAUNCH_')
  })

  // The launcher and its target share one stderr. A target that had half a line out when the launcher wrote its readiness
  // got the record behind that half. It was not recognised there: the time limit never began, and the record went into the
  // log of the node (30 of 100 runs of `printf half >&2; exec sleep 3`, started twenty at a time). The two really race, so
  // a script stands in for the launcher here and writes both in the order that went wrong.
  test.skipIf(process.platform === 'win32')(
    'a launcher record behind half a line of the target is still the launcher’s',
    async () => {
      const root = fixtureRoot()
      const launcher = join(root, 'launcher')
      const record = `${MANAGED_PROCESS_LAUNCH_READY_PREFIX}$${MANAGED_PROCESS_LAUNCH_NONCE_ENV}`
      writeFileSync(
        launcher,
        ['#!/bin/sh', 'read -r frame', `echo "half${record}" >&2`, 'exec sleep 20', ''].join('\n'),
        { mode: 0o755 },
      )
      const stderrLines: string[] = []
      const bun = process.execPath
      process.execPath = launcher
      try {
        const result = await runManagedProcess({
          argv: ['/usr/bin/true'],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
          timeoutMs: 300,
          killEscalationGraceMs: 1_000,
          requireSpawnReceipt: true,
          onSpawned: () => {},
          onStderrLine: (line) => void stderrLines.push(line),
        })
        expect(result.outcome).toBe('timeout')
        expect(stderrLines).toEqual(['half'])
        expect(result.stderrTail).toBe('half\n')
      } finally {
        process.execPath = bun
      }
    },
    30_000,
  )

  test('timeout closes an interrupted launcher output barrier without waiting for drain grace', async () => {
    const root = fixtureRoot()
    const startedAt = Date.now()
    const result = await runManagedProcess({
      argv: [process.execPath, '-e', 'await Bun.sleep(30_000)'],
      cwd: root,
      env: Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string'
        }),
      ),
      timeoutMs: 100,
      killEscalationGraceMs: 5_000,
      requireSpawnReceipt: true,
      captureRawStdout: true,
      onSpawned: () => {},
    })

    expect(result.outcome).toBe('timeout')
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  }, 10_000)
})
