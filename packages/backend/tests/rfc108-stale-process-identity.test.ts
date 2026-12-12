import { readTaskAgentSources } from './helpers/taskAgentSource'
// RFC-108 T9 (AR-14) — fail-safe stale-process reaping via persisted spawn identity.
//
// 为什么这条测试存在：killStaleRunProcessTree 旧版用 `/opencode|bun/` 模糊正则 +
// 48h 窗口判一个活 pid 是否「我们的子进程」。误判（被 shim 包裹 / >48h 的活 agent /
// pid 被回收到另一个 bun 进程）会让 reaper 不杀它却照样翻行 → resume 在活进程下
// git-reset（双写损坏）。T9 持久化 spawn 的二进制绝对路径（node_runs.spawn_binary_path），
// reaper 改按该路径精确匹配：
//   - 活 + 路径匹配 → 确是我们的子进程 → 杀（不再受 48h 窗口保护）；杀不掉 → 'kill-failed'
//     即高置信「活且杀不死」危险信号 → resume/retry 拒绝（escalateLiveChildSurvived 409）。
//   - 活 + 路径不匹配 → 确信 pid 被回收 → 'command-mismatch'（安全，不杀、照常翻行）。
//
// 确定性：spawn 真实可杀进程（process.execPath，同 rfc098-process-governance 范式），
// 'kill-failed'（杀不死）路径无法确定性构造，由源码层断言锁 refuse 接线。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

import {
  isProcessAlive,
  killStaleRunProcessTree,
  pidCommandContainsBinary,
  STALE_RUN_PID_MAX_AGE_MS,
} from '../src/platform/execution/local/process'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'

const spawned: Bun.Subprocess[] = []

async function spawnLongLived(): Promise<Bun.Subprocess> {
  // CI 37843148641: all five real-child cases exhausted their original 5s
  // budget. A fixed 120ms delay is not a child-start receipt; wait for the
  // actual child's IPC acknowledgement and reap it before the next case.
  let acceptReady!: () => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    acceptReady = resolve
    rejectReady = reject
  })
  // Absolute, known binary path (the test runtime) so `ps command=` contains it.
  const child = Bun.spawn({
    cmd: [process.execPath, '-e', "setTimeout(() => {}, 60000); process.send('rfc108-ready')"],
    stdout: 'ignore',
    stderr: 'ignore',
    stdin: 'ignore',
    detached: true,
    ipc(message) {
      if (message === 'rfc108-ready') acceptReady()
    },
    onExit(_process, exitCode, signalCode, error) {
      rejectReady(error ?? new Error(`rfc108 child exited before ready: ${exitCode}/${signalCode}`))
    },
  })
  spawned.push(child)
  await ready
  return child
}

afterEach(async () => {
  const children = spawned.splice(0)
  for (const c of children) {
    try {
      c.kill(9)
    } catch {
      /* already dead */
    }
  }
  await Promise.all(children.map((child) => child.exited))
})

describe('RFC-108 T9 (AR-14) — spawn-binary identity gate', () => {
  // RFC-317 T36（B5，`6a16bcaa7`）给 `isProcessAlive` 加了僵尸判定：`process.kill(pid, 0)`
  // 对一个**已退出但尚未被 reap** 的子进程仍然成功，于是「这个 pid 还活着」会把一个
  // 早就死掉的 writer 判成活的——resume 会因此拒绝拉起，任务卡死。判据改为再读一次
  // `/proc/<pid>/stat` 的 state 字段，`Z` 开头即视为已死。
  //
  // 这条用例本身是 RFC-317 收口时发现的**覆盖缺口**：生产改动进了 `6a16bcaa7`，
  // 覆盖它的用例却一直躺在工作树里没提交（本仓 test-with-every-change 的反例）。
  // `readProcessStat` 注入点存在的唯一理由就是让这两个分支可断言——没有它，
  // 「僵尸」这个状态在单测里造不出来。
  test('a reaped child waiting as a POSIX zombie is not a live worktree writer', () => {
    expect(
      isProcessAlive(process.pid, {
        readProcessStat: () => 'Z+',
      }),
    ).toBe(false)
    expect(
      isProcessAlive(process.pid, {
        readProcessStat: () => 'S+',
      }),
    ).toBe(true)
  })

  test('pidCommandContainsBinary matches the spawned binary path, not a foreign one', async () => {
    const child = await spawnLongLived()
    const pid = child.pid as number
    expect(pidCommandContainsBinary(pid, process.execPath)).toBe(true)
    expect(pidCommandContainsBinary(pid, '/no/such/opencode-binary')).toBe(false)
  })

  test('alive + within window + matching binary → killed', async () => {
    const child = await spawnLongLived()
    const pid = child.pid as number
    const outcome = await killStaleRunProcessTree({
      pid,
      startedAt: Date.now(),
      spawnBinaryPath: process.execPath,
    })
    expect(outcome).toBe('killed')
    expect(isProcessAlive(pid)).toBe(false)
  })

  test('alive + matching binary but OUTSIDE the 48h window → window-expired (Codex T9 P1: identity is NOT unique, the time guard always applies)', async () => {
    const child = await spawnLongLived()
    const pid = child.pid as number
    const outcome = await killStaleRunProcessTree({
      pid,
      startedAt: Date.now() - STALE_RUN_PID_MAX_AGE_MS - 60_000, // "old" → recycled-pid risk
      spawnBinaryPath: process.execPath, // even a matching binary does NOT override the window
    })
    expect(outcome).toBe('window-expired')
    expect(isProcessAlive(pid)).toBe(true) // never signalled
  })

  test('alive but binary MISMATCH → command-mismatch (recycled pid, left alone)', async () => {
    const child = await spawnLongLived()
    const pid = child.pid as number
    const outcome = await killStaleRunProcessTree({
      pid,
      startedAt: Date.now(),
      spawnBinaryPath: '/usr/local/bin/some-other-opencode',
    })
    expect(outcome).toBe('command-mismatch')
    expect(isProcessAlive(pid)).toBe(true) // NOT killed — we don't touch a foreign pid
  })

  test('legacy (no spawnBinaryPath): the old 48h window gate still applies', async () => {
    const child = await spawnLongLived()
    const pid = child.pid as number
    const outcome = await killStaleRunProcessTree({
      pid,
      startedAt: Date.now() - STALE_RUN_PID_MAX_AGE_MS - 60_000,
      spawnBinaryPath: null,
    })
    expect(outcome).toBe('window-expired')
    expect(isProcessAlive(pid)).toBe(true)
  })
})

describe('RFC-108 T9 — refuse-on-survivor wiring (source-text)', () => {
  // RFC-478: services/task.ts is gone; the files that inherited its content stand in for it.
  const taskSrc = readTaskServiceSuccessors()
  // RFC-694: the resume (with `markUnsafeResume`) moved to task-execution's application.
  const resumeSrc = readFileSync(
    join(import.meta.dir, '../src/modules/task-execution/application/taskResume.ts'),
    'utf8',
  )
  // RFC-681: retry / sync's continuation safety moved to task-execution's application.
  const routeOperationsSrc = readFileSync(
    join(import.meta.dir, '../src/modules/task-execution/application/taskRoutes/retryNode.ts'),
    'utf8',
  )
  const runnerSrc = readTaskAgentSources()

  test('resume and retry escalate (409 refuse) on kill-failed', () => {
    // RFC-424: services/task.ts's `escalateLiveChildSurvived` went with the test-only resume entry.
    // Production resume refuses through `markUnsafeResume` (the resume participant), retry / sync
    // through `escalateUnsafeContinuation` (RFC-681: application/taskRoutes/retryNode); both record the code as errorSummary.
    expect((resumeSrc.match(/code: 'live-child-survived'/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(resumeSrc).toContain('errorSummary: input.code')
    expect(routeOperationsSrc).toContain("code: 'live-child-survived'")
    expect(routeOperationsSrc).toContain('errorSummary: input.code')
    expect(taskSrc).not.toContain('escalateLiveChildSurvived')
  })

  test('runner persists the spawn binary path at spawn (via the executor onSpawned receipt)', () => {
    // RFC-370: Task consumes the opaque started receipt; its selected native
    // projection persists the original PID/binary before output activation.
    const nativeExecutionSrc = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/infrastructure/local/agentExecutionEffect.ts',
      ),
      'utf8',
    )
    const projectionSrc = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/infrastructure/local/processEffectProjection.ts',
      ),
      'utf8',
    )
    // RFC-370 M1: the selected agent invocation records the started receipt for
    // the Task (durable process effect, or the original native task receipt).
    const invocationSrc = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/infrastructure/local/agentInvocation.ts',
      ),
      'utf8',
    )
    expect(runnerSrc).toContain('await invocation.execute(')
    expect(invocationSrc).toContain('await processEffect.recordSpawnReceipt(receipt)')
    expect(invocationSrc).toContain(
      'await native.recordLegacyTaskReceipt(receipt, taskReceipt.nodeRunId)',
    )
    expect(nativeExecutionSrc).toContain('receipt: nativeReceipt(identity.receipt)')
    expect(nativeExecutionSrc).toContain('spawnBinaryPath: native.spawnBinaryPath')
    expect(nativeExecutionSrc).toContain('pid: native.pid')
    expect(projectionSrc).toContain('spawnBinaryPath: receipt.spawnBinaryPath')
    expect(projectionSrc).toContain('pid: receipt.pid')
  })
})
