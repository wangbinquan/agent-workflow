// RFC-573 — `status` 命令的运行信息（RFC-294 W9-D）。
//
// `util/daemonInfo` 与同批三个文件归位后，命令经 system-operations 的查询端口拿运行信息。这里锁它的行为：没有锁文件不读；锁里的进程活着时
// 端口给什么就报什么；bootstrap 交入的实现读安装目录里的那个文件，缺失与损坏都有交代。
// 搬迁本身（旧路径、依赖清单、导出名、Windows 清单）由一般规则管：顶层名单、platform 不取模块、编译、ci-workflow-path-filters。
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { useScopedEnv } from './helpers/scopedEnv'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composeStatusCommandDaemonRuntime } from '../src/bootstrap/commandBootstraps'
import { statusCommand } from '../src/cli/status'
import {
  createFileDaemonRuntimeQueries,
  readDaemonInfoFile,
} from '../src/modules/system-operations/infrastructure/local/fileDaemonRuntimeQueries'
import type { DaemonRuntimeInfo } from '../src/modules/system-operations/public/types'
import { writePidFileForTest } from '../src/platform/execution/local/daemonLock'
import { Paths } from '../src/platform/configuration/installationPaths'

describe('RFC-573 —— status 命令经端口读运行信息', () => {
  const HEALTH = { ok: true, opencodeVersion: null, dbVersion: 7, uptime: 3, runningTasks: 0 }
  let home: string
  const scopedEnv = useScopedEnv()
  // The command probes `/health` at the address the run-info names. A loopback listener answers at once on every
  // platform; a closed port would cost Windows about two seconds per refused connection.
  let listener: ReturnType<typeof Bun.serve>
  let sample: DaemonRuntimeInfo

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aw-rfc573-'))
    scopedEnv.set('AGENT_WORKFLOW_HOME', home)
    listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(HEALTH) })
    sample = {
      pid: 4321,
      host: '127.0.0.1',
      port: listener.port!,
      url: `http://127.0.0.1:${listener.port}/`,
      startedAt: '2026-11-24T00:00:00.000Z',
    }
  })

  afterEach(async () => {
    await listener.stop(true)
    scopedEnv.restore()
    rmSync(home, { recursive: true, force: true })
  })

  test('行为：没有锁文件时不读运行信息', async () => {
    let reads = 0
    const result = await statusCommand({
      readCurrent: () => {
        reads += 1
        return sample
      },
    })
    expect(result).toEqual({ state: 'not-running' })
    expect(reads).toBe(0)
  })

  test('行为：锁里是活着的进程时，端口给什么、命令就报什么（同步与异步的端口都行）', async () => {
    writePidFileForTest(Paths.lock, process.pid)
    const fromSync = await statusCommand({ readCurrent: () => sample })
    // The health probe goes to the address the port's answer names.
    expect(fromSync).toEqual({ state: 'running', pid: process.pid, info: sample, health: HEALTH })

    const fromAsync = await statusCommand({ readCurrent: async () => sample })
    expect(fromAsync).toEqual({ state: 'running', pid: process.pid, info: sample, health: HEALTH })

    const withoutInfo = await statusCommand({ readCurrent: () => null })
    expect(withoutInfo).toEqual({ state: 'running', pid: process.pid })
  })

  test('行为：bootstrap 交入的实现读的是安装目录里的运行信息文件', async () => {
    writePidFileForTest(Paths.lock, process.pid)
    expect((await statusCommand(composeStatusCommandDaemonRuntime())).info).toBeUndefined()
    writeFileSync(Paths.daemonInfo, JSON.stringify(sample))
    expect((await statusCommand(composeStatusCommandDaemonRuntime())).info).toEqual(sample)
  })

  test('行为：文件实现对存在、缺失与损坏的文件', async () => {
    const present = join(home, 'present.info')
    const garbled = join(home, 'garbled.info')
    writeFileSync(present, JSON.stringify(sample))
    writeFileSync(garbled, '{ not json')
    expect(readDaemonInfoFile(present)).toEqual(sample)
    expect(readDaemonInfoFile(join(home, 'absent.info'))).toBeNull()
    expect(readDaemonInfoFile(garbled)).toBeNull()
    expect(await createFileDaemonRuntimeQueries({ infoPath: present }).readCurrent()).toEqual(
      sample,
    )
    expect(await createFileDaemonRuntimeQueries({ infoPath: garbled }).readCurrent()).toBeNull()
    // No path given: the installation's own run-info file.
    expect(await createFileDaemonRuntimeQueries().readCurrent()).toBeNull()
    writeFileSync(Paths.daemonInfo, JSON.stringify(sample))
    expect(await createFileDaemonRuntimeQueries().readCurrent()).toEqual(sample)
  })
})
