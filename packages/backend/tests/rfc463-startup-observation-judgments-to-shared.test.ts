// RFC-463 — 启动核验与清单观测的判定进 shared、空运行参数归 runtime-management（RFC-294 W9-D 第十步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 迁出的判定在后端与 shared 的源码里只有 shared 一处定义，shared 入口导出的就是它；`EMPTY_RUNTIME_PROFILE` 只在 runtime-management
//    定义一处（RFC-736：声明在 `domain/runtimeProfile.ts`，经 `public/types` 交出），`agentInjection` 不再导出它。
// ③ task-execution 从哪里取这些判定，由跨上下文规则盖住。
// ④ 判定读到的驱动能力就是 runtime-management 能力声明里的那两个字段：编译期双向锁住联合类型，能力声明可赋给 shared 的结构类型。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import * as shared from '@agent-workflow/shared'
import type {
  StartupObservationCapabilities,
  StartupObservationSource,
} from '@agent-workflow/shared'
import * as startupVerification from '../../shared/src/startupVerification'
import * as inventoryObservation from '../../shared/src/inventoryObservation'
import * as agentInjection from '@/modules/runtime-management/infrastructure/drivers/agentInjection'
import { EMPTY_RUNTIME_PROFILE } from '@/modules/runtime-management/public/types'
import type { RuntimeDriverCapabilities } from '@/modules/runtime-management/public/participants'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const SHARED_SRC = resolve(REPO_ROOT, 'packages', 'shared', 'src')
const STARTUP_VERIFICATION_FUNCTIONS = [
  'declaredHasContent',
  'verifyStartup',
  'observationFromInventory',
  'observationForVerification',
  'observationFromClaudeInit',
] as const

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const slash = (path: string) => path.split('\\').join('/')

describe('RFC-463 —— 判定只在 shared、空运行参数只在 runtime-management', () => {
  const corpus = [...walk(SRC), ...walk(SHARED_SRC)].map((path) => ({
    path: slash(relative(REPO_ROOT, path)),
    text: readFileSync(path, 'utf8'),
  }))
  const definers = (pattern: string) =>
    corpus.filter((file) => new RegExp(pattern).test(file.text)).map((file) => file.path)

  test('每个判定在后端与 shared 源码里只有一处定义', () => {
    for (const name of STARTUP_VERIFICATION_FUNCTIONS)
      expect([name, definers(`export\\s+(async\\s+)?function\\s+${name}\\b`)]).toEqual([
        name,
        ['packages/shared/src/startupVerification.ts'],
      ])
    expect(definers('export\\s+function\\s+buildRuntimeInventoryObservation\\b')).toEqual([
      'packages/shared/src/inventoryObservation.ts',
    ])
    expect(definers('export\\s+interface\\s+ClaudeInitObservation\\b')).toEqual([
      'packages/shared/src/startupVerification.ts',
    ])
  })

  test('shared 入口导出的就是 shared 里那一份', () => {
    for (const name of STARTUP_VERIFICATION_FUNCTIONS)
      expect([name, shared[name] === startupVerification[name]]).toEqual([name, true])
    expect(shared.buildRuntimeInventoryObservation).toBe(
      inventoryObservation.buildRuntimeInventoryObservation,
    )
  })

  test('EMPTY_RUNTIME_PROFILE 只在 runtime-management 的领域层定义，agentInjection 不再导出', () => {
    expect(definers('export\\s+const\\s+EMPTY_RUNTIME_PROFILE\\b')).toEqual([
      'packages/backend/src/modules/runtime-management/domain/runtimeProfile.ts',
    ])
    expect('EMPTY_RUNTIME_PROFILE' in agentInjection).toBe(false)
    expect(EMPTY_RUNTIME_PROFILE).toEqual({
      model: null,
      variant: null,
      temperature: null,
      steps: null,
      maxSteps: null,
      isSandbox: false,
    })
  })
})

describe('RFC-463 —— 判定读到的驱动能力就是能力声明里的两个字段', () => {
  test('联合类型双向相等，能力声明可赋给 shared 的结构类型（编译期）', () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    const same: Same<RuntimeDriverCapabilities['startupObservation'], StartupObservationSource> =
      true
    const freshRun: Same<
      RuntimeDriverCapabilities['observationRequiresFreshRun'],
      StartupObservationCapabilities['observationRequiresFreshRun']
    > = true
    expect([same, freshRun]).toEqual([true, true])
  })

  test('两个运行时的能力声明直接喂给 shared 判定', async () => {
    for (const kind of ['opencode', 'claude-code'] as const) {
      const capabilities: StartupObservationCapabilities = getRuntimeDriver(kind).capabilities
      const observation = await shared.observationForVerification(capabilities, {
        claudeInit: null,
        loadSnapshot: () => null,
      })
      expect([kind, observation.state]).toEqual([kind, 'unavailable'])
    }
  })
})
