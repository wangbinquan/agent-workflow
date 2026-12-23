// RFC-254 T4 (design gate P0-D) — process-tree ownership.
//
// WHAT THIS FILE CAN AND CANNOT PROVE
// -----------------------------------
// The Job Object itself needs a Windows kernel. Windows containers require a
// Windows host, so Docker on a POSIX dev box is not a substitute, and Wine
// emulates Job Object semantics too incompletely to count as evidence for a
// process-LIFETIME boundary. The real proof therefore runs on a Windows runner
// (`.github/workflows/windows-platform.yml`) and on a Windows VM.
//
// What IS provable here, and matters just as much:
//   * ordinary POSIX process-group cleanup does not drift;
//   * the win32 branch reports `null` ("cannot tell") rather than `false`
//     when no Job Object was adopted;
//   * the two structures exchanged with kernel32 are read and written where
//     Win32 documents their fields (kernel32 replaced by a stand-in).

import { describe, expect, spyOn, test } from 'bun:test'
import * as ffi from 'bun:ffi'
import {
  adoptProcessTree,
  processTreeOwnershipDiagnosis,
  resetKernel32CacheForTests,
} from '@/platform/execution/local/windowsJobObject'
import {
  adoptSpawnedProcessTree,
  isProcessTreeAlive,
  killProcessTree,
} from '@/platform/execution/local/process'

/**
 * Ask the OS whether a pid still exists, independently of anything under test.
 * `process.kill(pid, 0)` throws ESRCH when it does not.
 */
function isProcessAliveOnHost(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Runs `act` as a Windows host whose kernel32 is `symbols`. The host's own platform and library are back afterwards.
 */
function onKernel32(symbols: Record<string, (...args: number[]) => number>, act: () => void): void {
  const host = Object.getOwnPropertyDescriptor(process, 'platform')!
  const dlopen = spyOn(ffi, 'dlopen').mockReturnValue({ symbols, close: () => {} } as never)
  Object.defineProperty(process, 'platform', { ...host, value: 'win32' })
  resetKernel32CacheForTests()
  try {
    act()
  } finally {
    Object.defineProperty(process, 'platform', host)
    dlopen.mockRestore()
    resetKernel32CacheForTests()
  }
}

/** The memory a caller hands to kernel32 as (pointer, byte length). */
function memoryAt(pointer: number, bytes: number): DataView {
  return new DataView(ffi.toArrayBuffer(pointer as ffi.Pointer, 0, bytes))
}

describe('RFC-254 T4 — process tree ownership', () => {
  test('adoption is inert on POSIX and real on Windows', async () => {
    // NEVER adopt `process.pid`: a KILL_ON_JOB_CLOSE job terminates every
    // member when its last handle closes, so adopting the TEST RUNNER kills the
    // test run. The first Windows CI run did exactly that and took the rest of
    // this file down with it — a mistake worth leaving a scar for.
    const child = Bun.spawn({
      cmd: [process.execPath, '-e', 'setTimeout(() => {}, 30_000)'],
      stdout: 'ignore',
      stderr: 'ignore',
      stdin: 'ignore',
    })
    try {
      const owned = adoptProcessTree(child.pid)
      if (process.platform === 'win32') {
        // Availability is a property of the BUN BUILD, not of Windows: the
        // ARM64 build ships with TinyCC disabled, so `bun:ffi dlopen()` throws
        // and job objects are simply absent (measured on Windows 11 ARM64 +
        // Bun 1.3.14 — the first draft of this test asserted they must exist
        // and failed on a machine where the production code was behaving
        // exactly as designed).
        const diagnosis = processTreeOwnershipDiagnosis()
        if (!diagnosis.available) {
          expect(diagnosis.reason).toBe('ffi-unavailable')
          // The degradation must stay honest: no job means no authoritative
          // liveness answer, which is `null` and never `false`.
          expect(owned).toBeNull()
          expect(isProcessTreeAlive(child.pid)).toBeNull()
        } else {
          // Proves the FFI contract end to end: CreateJobObjectW +
          // SetInformationJobObject(KILL_ON_JOB_CLOSE) + OpenProcess +
          // AssignProcessToJobObject all succeeded against a real kernel.
          expect(owned).not.toBeNull()
          expect(owned?.kind).toBe('windows-job-object')
          expect(owned?.liveCount()).toBeGreaterThan(0)
          // The syscall's own verdict, not a discarded boolean: a caller that
          // treats a failed TerminateJobObject as "definitely dead" is making
          // the one claim this module exists to make trustworthy.
          expect(owned?.terminate()).toBe(true)
          // Deliberately NOT `liveCount()` here — it short-circuits on the
          // `closed` flag, so asserting it after terminate() reads a boolean
          // this test just set rather than the kernel. Ask the OS instead.
          await Bun.sleep(200)
          expect(isProcessAliveOnHost(child.pid)).toBe(false)
        }
      } else {
        expect(owned).toBeNull()
        expect(adoptSpawnedProcessTree(child.pid)).toBe(false)
      }
    } finally {
      try {
        child.kill(9)
      } catch {
        // Already terminated by the job.
      }
      await child.exited
    }
  }, 30_000)

  test('the win32 struct offsets match the documented Win32 layout', () => {
    // A wrong FFI offset does not throw. It reads a DIFFERENT field and returns
    // a plausible number — which is exactly how `ActiveProcesses` shipped at
    // offset 20 (inside `ThisPeriodTotalUserTime`, therefore 0 for a
    // just-started process) and made `liveCount()` report a running tree as
    // dead. That answer decides whether a runtime store may be reclaimed, so it
    // was a release-while-in-use, not a cosmetic bug. It survived macOS (no
    // FFI) and the ARM64 real machine (no dlopen in that Bun build); only the
    // x64 Windows CI leg executed it.
    //
    // These offsets are therefore derived here from FORWARD field sizes — the
    // same way one reads the struct definition — rather than restated.
    const LARGE_INTEGER = 8
    const DWORD = 4
    const SIZE_T = 8

    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    const totalUserTime = 0
    const totalKernelTime = totalUserTime + LARGE_INTEGER
    const thisPeriodUser = totalKernelTime + LARGE_INTEGER
    const thisPeriodKernel = thisPeriodUser + LARGE_INTEGER
    const totalPageFaultCount = thisPeriodKernel + LARGE_INTEGER
    const totalProcesses = totalPageFaultCount + DWORD
    const activeProcesses = totalProcesses + DWORD
    const totalTerminated = activeProcesses + DWORD
    const accountingBytes = totalTerminated + DWORD

    // JOBOBJECT_BASIC_LIMIT_INFORMATION, then _EXTENDED_ around it.
    const limitFlags = LARGE_INTEGER * 2
    const basicLimitBytes =
      LARGE_INTEGER * 2 + // PerProcess/PerJob user time limits
      DWORD + // LimitFlags
      DWORD + // (padding to the SIZE_T that follows)
      SIZE_T * 2 + // Minimum/MaximumWorkingSetSize
      DWORD + // ActiveProcessLimit
      DWORD + // (padding)
      SIZE_T + // Affinity
      DWORD * 2 // PriorityClass, SchedulingClass
    const ioCounters = 8 * 6 // six ULONGLONGs
    const extendedLimitBytes = basicLimitBytes + ioCounters + SIZE_T * 4

    // The stand-in does what the kernel does with these two calls: it refuses a
    // buffer of another size, reads LimitFlags at its place, and fills every
    // DWORD of the accounting structure, each with a number of its own.
    const KILL_ON_JOB_CLOSE = 0x2000
    const flagsReceived: number[] = []
    onKernel32(
      {
        CreateJobObjectW: () => 11,
        OpenProcess: () => 12,
        AssignProcessToJobObject: () => 1,
        TerminateJobObject: () => 1,
        CloseHandle: () => 1,
        SetInformationJobObject: (_job, _class, info, bytes) => {
          if (bytes !== extendedLimitBytes) return 0
          flagsReceived.push(memoryAt(info!, bytes).getUint32(limitFlags, true))
          return 1
        },
        QueryInformationJobObject: (_job, _class, info, bytes) => {
          if (bytes !== accountingBytes) return 0
          const accounting = memoryAt(info!, bytes)
          for (let at = 0; at < bytes; at += DWORD) accounting.setUint32(at, 1_000 + at, true)
          accounting.setUint32(activeProcesses, 3, true)
          return 1
        },
      },
      () => {
        const owned = adoptProcessTree(4242)
        expect(flagsReceived).toEqual([KILL_ON_JOB_CLOSE])
        expect(owned?.liveCount()).toBe(3)
        owned?.dispose()
      },
    )
  })

  test('invalid pids are rejected before any syscall', () => {
    expect(adoptProcessTree(0)).toBeNull()
    expect(adoptProcessTree(-1)).toBeNull()
    expect(adoptProcessTree(1.5)).toBeNull()
    expect(killProcessTree(0, 'SIGKILL')).toBe(false)
    expect(isProcessTreeAlive(0)).toBe(false)
  })

  test.skipIf(process.platform === 'win32')(
    'POSIX liveness reports the real process group',
    async () => {
      const child = Bun.spawn({
        cmd: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'],
        detached: true,
        stdout: 'ignore',
        stderr: 'ignore',
        stdin: 'ignore',
      })
      const pid = child.pid
      try {
        expect(typeof pid).toBe('number')
        // The child is its own group leader (`detached`), so the group is alive.
        expect(isProcessTreeAlive(pid)).toBe(true)
        expect(killProcessTree(pid, 'SIGKILL')).toBe(true)
        const deadline = Date.now() + 5_000
        while (isProcessTreeAlive(pid) === true && Date.now() < deadline) {
          await Bun.sleep(10)
        }
        expect(isProcessTreeAlive(pid)).not.toBe(true)
      } finally {
        try {
          child.kill(9)
        } catch {
          // Already gone.
        }
        await child.exited
      }
    },
    30_000,
  )

  test.skipIf(process.platform === 'win32')(
    'the question is about a GROUP LEADER, not any live pid',
    async () => {
      const child = Bun.spawn({
        cmd: [process.execPath, '-e', 'setTimeout(() => {}, 30_000)'],
        stdout: 'ignore',
        stderr: 'ignore',
        stdin: 'ignore',
      })
      // Worth pinning because it is easy to misread the name: a pid that leads
      // no process group has no tree, so POSIX answers `false` even though the
      // process itself is very much alive. Use an explicitly non-detached child
      // rather than the test runner: the sharded local gate intentionally makes
      // each test runner a detached process-group leader.
      try {
        expect(isProcessAliveOnHost(child.pid)).toBe(true)
        expect(isProcessTreeAlive(child.pid)).toBe(false)
      } finally {
        try {
          child.kill(9)
        } catch {
          // Already gone.
        }
        await child.exited
      }
    },
  )

  test('the win32 "cannot tell" outcome is a distinct third value', () => {
    // The contract that keeps P0-D closed: `null` means "no authoritative
    // answer", and a caller must treat it as NOT safe to reclaim a store.
    // `false` (safe) and `null` (unknown) must never collapse into each other.
    // Exercising the win32 branch needs a Windows kernel — proven by
    // .github/workflows/windows-platform.yml — so what is asserted here is that
    // the type genuinely admits the third value and POSIX never produces it.
    const verdict: boolean | null = isProcessTreeAlive(process.pid)
    expect([true, false, null]).toContain(verdict)
    // On Windows an unadopted pid is exactly the `null` case; on POSIX the
    // group answer is always definite. Both are correct — what must never
    // happen is `null` and `false` being treated as the same thing.
    // On Windows an unadopted pid has no authoritative answer at all; on POSIX
    // the group answer is always definite.
    expect(verdict === null).toBe(process.platform === 'win32')
  })
})
