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
  test('启动配置：local-sync 每次读调用方的同步读取，selected 交出选定的查询与准备配置', () => {
    let reads = 0
    const local = composeTaskLaunchConfiguration({
      kind: 'local-sync',
      queries: {
        read: () => {
          reads += 1
          return DEFAULT_CONFIG
        },
      },
    })
    expect(reads).toBe(0)
    expect(local.selectedQueries).toBeUndefined()
    expect('preparationConfiguration' in local).toBe(false)
    local.runtime()
    const afterOne = reads
    expect(afterOne).toBeGreaterThan(0)
    local.runtime()
    expect(reads).toBeGreaterThan(afterOne)
    const queries = { read: async () => DEFAULT_CONFIG }
    const selected = composeTaskLaunchConfiguration({ kind: 'selected', queries })
    expect(selected.selectedQueries).toBe(queries)
    expect(selected.continuationQueries).toBe(queries)
    expect(typeof selected.preparationConfiguration?.read).toBe('function')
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
