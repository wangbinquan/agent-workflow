// `slow` 桩的 hold 文件标记：`<hold>.started` 是谁都会写的，`<hold>.started.<agent>` 只有那个代理会写。
// e2e/rfc319-task-detail-tabs.spec.ts 靠后者分清「我的代理起来了」与「同一个守护进程的蒸馏作业起来了」——
// 分不清时 TASK-30 会在仓库还在准备时就杀掉守护进程，任务停在 interrupted（2026-12-27）。

import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const DISPATCHER = resolve(import.meta.dir, '../src/runtime/dispatch.ts')

async function runSlowStub(holdFile: string, args: readonly string[]): Promise<number> {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      DISPATCHER,
      'run',
      ...args,
      '--',
      '<workflow-output nonce="slow-hold">',
    ],
    env: { ...process.env, AW_STUB_MODE: 'slow', STUB_OPENCODE_HOLD_FILE: holdFile },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const deadline = Date.now() + 10_000
  while (!existsSync(`${holdFile}.started`) && Date.now() < deadline) await Bun.sleep(20)
  rmSync(holdFile, { force: true })
  return child.exited
}

async function withHold(check: (holdFile: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'aw-slow-hold-'))
  try {
    const holdFile = join(dir, 'hold')
    writeFileSync(holdFile, '')
    await check(holdFile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('slow stub: another agent of the same daemon writes the shared marker but not mine', async () => {
  await withHold(async (holdFile) => {
    expect(await runSlowStub(holdFile, ['--agent', 'aw-memory-distiller'])).toBe(0)
    expect(existsSync(`${holdFile}.started`)).toBe(true)
    expect(existsSync(`${holdFile}.started.aw-memory-distiller`)).toBe(true)
    expect(existsSync(`${holdFile}.started.my-writer`)).toBe(false)
  })
})

test('slow stub: without an agent only the shared marker is written', async () => {
  await withHold(async (holdFile) => {
    expect(await runSlowStub(holdFile, [])).toBe(0)
    expect(existsSync(`${holdFile}.started`)).toBe(true)
    expect(existsSync(`${holdFile}.started.undefined`)).toBe(false)
  })
})
