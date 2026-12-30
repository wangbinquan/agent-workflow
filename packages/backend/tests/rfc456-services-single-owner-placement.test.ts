// RFC-456 — `services/` 单一 owner 的零散实现归位（RFC-294 W9-D 第三步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② task-execution 的三个进程级钩子经它的 `composition.ts` 给装配根，且就是 `infrastructure` 那一份；`platform` 的三个新文件不取 `modules/`。
//    装配根直取模块内部由 `R1` 盖住。
// ③ 插件代际 GC 的兼容包装并入 resource-catalog composition 后，包装函数没有第二份定义，`runPluginGenerationGc` 的默认宽限、
//    `now` 转发与回执映射不变。
// ④ 守护进程代际：一个 ULID，进程内稳定。
//
// RFC-747：③ 的回执整份转出来，删不掉的那一代因此能被点名。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import * as teComposition from '@/modules/task-execution/composition'
import * as childBudget from '@/modules/task-execution/infrastructure/childBudget'
import * as executionWatch from '@/modules/task-execution/infrastructure/executionWatch'
import * as rcGcComposition from '@/modules/resource-catalog/composition/pluginGenerationGc'
import * as filePluginGenerationGc from '@/modules/resource-catalog/infrastructure/local/filePluginGenerationGc'
import type {
  PluginGenerationGcCommand,
  PluginGenerationGcInput,
} from '@/modules/resource-catalog/public/commands'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { importEdges, repoTsFiles, sourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const RC = 'modules/resource-catalog/'

function walk(dir: string): string[] {
  return repoTsFiles(dir)
}

/** 说明符解析到 `src/` 下的路径（不带扩展名）；包名等非本地说明符返回 null。 */
function targetOf(from: string, specifier: string): string | null {
  let target: string
  if (specifier.startsWith('@/')) target = specifier.slice(2)
  else if (specifier.startsWith('.')) {
    target = relative(SRC, resolve(from, '..', specifier))
      .split('\\')
      .join('/')
  } else return null
  return target.replace(/\.[cm]?tsx?$/, '')
}

function mightReferenceTarget(filePath: string, text: string, target: string): boolean {
  const parts = target.split('/')
  const base = parts[parts.length - 1]!
  if (!text.includes(base)) return false
  if (parts.length >= 2) {
    const dir = parts.slice(0, -1).join('/')
    const parentDir = parts[parts.length - 2]!
    const relFromSrc = relative(SRC, filePath).split('\\').join('/')
    if (!relFromSrc.startsWith(`${dir}/`) && !text.includes(parentDir)) return false
  }
  return true
}

/** `file -> target` for every import / re-export whose target satisfies `matches`. */
function importsMatching(
  files: readonly string[],
  matches: (target: string) => boolean,
  targetPreFilter?: readonly string[],
): string[] {
  return files.flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    if (
      targetPreFilter !== undefined &&
      !targetPreFilter.some((target) => mightReferenceTarget(path, text, target))
    ) {
      return []
    }
    const rel = relative(REPO_ROOT, path).split('\\').join('/')
    const unit = sourceUnit(rel, text)
    return [...new Set(importEdges(unit).map((edge) => targetOf(path, edge.specifier)))]
      .filter((target): target is string => target !== null && matches(target))
      .map((target) => `${relative(SRC, path).split('\\').join('/')} -> ${target}`)
  })
}
const srcFile = (rel: string) => join(SRC, rel)

describe('RFC-456 —— 装配根与平台的边界', () => {
  // RFC-533: the child-task budget's two process hooks became the session runtime's factory.
  // RFC-535: the terminal watch's process-level notify became the session's watch factory.
  test('task-execution composition 给装配根的钩子与预算工厂就是 infrastructure 那一份', () => {
    expect(teComposition.createChildTaskBudgetRuntime).toBe(
      childBudget.createChildTaskBudgetRuntime,
    )
    expect(teComposition.createTaskTerminalWatch).toBe(executionWatch.createTaskTerminalWatch)
  })

  test('platform 的三个新文件不取 modules/', () => {
    const files = [
      'platform/execution/daemonGeneration.ts',
      'platform/execution/local/controlListener.ts',
      'platform/background/managedPeriodicJob.ts',
    ].map(srcFile)
    expect(importsMatching(files, (t) => t.startsWith('modules/'))).toEqual([])
  })
})

describe('RFC-456 —— 插件代际 GC 包装并入 resource-catalog composition', () => {
  test('包装函数没有第二份定义；composition 导出的就是 infrastructure 那一份', () => {
    const defining = walk(SRC).filter((path) =>
      /export function createPluginGenerationFilesystemGcPort\b/.test(readFileSync(path, 'utf8')),
    )
    expect(defining.map((path) => relative(SRC, path).split('\\').join('/'))).toEqual([
      RC + 'infrastructure/local/filePluginGenerationGc.ts',
    ])
    expect(rcGcComposition.createPluginGenerationFilesystemGcPort).toBe(
      filePluginGenerationGc.createPluginGenerationFilesystemGcPort,
    )
  })

  test('runPluginGenerationGc：默认宽限 24 小时、显式 now 才转发、回执原样返回', async () => {
    const inputs: PluginGenerationGcInput[] = []
    // RFC-747: the whole receipt, so that a directory that could not be removed reaches the job.
    const receipt = {
      removedGenerationPaths: ['/plugins/a/gen-1', '/plugins/b/gen-2'],
      failure: { piece: '/plugins/c/gen-3', code: 'EACCES', message: 'permission denied' },
    }
    const command: PluginGenerationGcCommand = {
      async run(input) {
        inputs.push(input)
        return receipt
      },
    }
    const first = await rcGcComposition.runPluginGenerationGc({ command, executionFence: 'clear' })
    expect(first).toEqual(receipt)
    await rcGcComposition.runPluginGenerationGc({
      command,
      executionFence: 'busy',
      graceMs: 5,
      now: 42,
    })
    expect(inputs).toEqual([
      { executionFence: 'clear', graceMs: 24 * 60 * 60_000 },
      { executionFence: 'busy', graceMs: 5, now: 42 },
    ])
    expect('now' in inputs[0]!).toBe(false)
  })
})

describe('RFC-456 —— 守护进程代际', () => {
  test('是一个 ULID，进程内稳定', async () => {
    expect(DAEMON_GENERATION).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    const again = await import('@/platform/execution/daemonGeneration')
    expect(again.DAEMON_GENERATION).toBe(DAEMON_GENERATION)
  })
})
