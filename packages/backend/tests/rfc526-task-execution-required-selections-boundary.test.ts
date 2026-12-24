// RFC-526 — 任务执行的启动配置与操作配置（RFC-294 S12 第七步）。
//
// 行为：启动配置两支各自只读调用方给的读取；本机操作配置每次读取时才读配置文件；没给操作配置就是没有配置。
// 选项必填由编译期保证，组合层不造回落由 rfc521-composition-adapter-fallbacks 管，bootstrap 只取模块的 composition 由 RFC-376 的分层门管。
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { createFileTaskOperationConfiguration } from '@/modules/task-execution/composition'
import { readCommitExcludePatterns } from '@/modules/task-execution/composition/commitPushBinding'
import { composeTaskLaunchConfiguration } from '@/modules/task-execution/composition/launchConfiguration'
import { freezeBinaryConfig } from '@/modules/task-execution/composition/runtimeConfigFreeze'

describe('RFC-526 — 行为', () => {
  // RFC-737: a drive always waits for its configuration, so the local file needs no reading of its own: one source, one entry.
  test('启动配置：组装时不读，每次起步各读一遍选定的来源，同步异步都行', async () => {
    let reads = 0
    const count = () => {
      reads += 1
      return DEFAULT_CONFIG
    }
    for (const read of [count, async () => count()]) {
      reads = 0
      const configuration = composeTaskLaunchConfiguration({ read })
      expect(reads).toBe(0)
      const { defaultPerNodeTimeoutMs } = await configuration.start()
      expect(defaultPerNodeTimeoutMs).toBe(DEFAULT_CONFIG.defaultPerNodeTimeoutMs)
      const once = reads
      expect(once).toBeGreaterThan(0)
      await configuration.start()
      expect(reads).toBe(2 * once)
    }
  })

  test('操作配置：本机配置文件的实现每次读取时才读文件；没给就是没有配置', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aw-rfc526-config-'))
    try {
      const configPath = join(root, 'config.json')
      const configuration = createFileTaskOperationConfiguration(configPath)
      expect(existsSync(configPath)).toBe(false)
      writeFileSync(
        configPath,
        JSON.stringify({ ...DEFAULT_CONFIG, taskCommitExcludePatterns: ['first/**'] }),
      )
      expect(
        await readCommitExcludePatterns({
          operationConfiguration: configuration,
          commitPushExcludePatterns: [],
        }),
      ).toEqual(['first/**'])
      writeFileSync(
        configPath,
        JSON.stringify({ ...DEFAULT_CONFIG, taskCommitExcludePatterns: ['second/**'] }),
      )
      expect(
        await readCommitExcludePatterns({
          operationConfiguration: configuration,
          commitPushExcludePatterns: [],
        }),
      ).toEqual(['second/**'])
      expect(await readCommitExcludePatterns({ commitPushExcludePatterns: ['run/**'] })).toEqual([
        'run/**',
      ])
      expect(await freezeBinaryConfig(undefined)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
