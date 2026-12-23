// RFC-459 — owner 作用域名与代理启动保留归 resource-catalog（RFC-294 W9-D 第六步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② owner 名的谓词、冲突判定与两个兼容名只在 resource-catalog 定义一份；identity-access 不再从 composition / public 再导出它们。
// ③ 代理启动保留（RFC-706：归应用实例）：resource-catalog `public/participants` 只给 task-execution 保留表的类型，值不再从模块转出；
//    同一个实例上 acquire 的启动，删除守卫读得到，两个实例互不相干；task-execution 只经 public 取它的合同。
// ④ 只剩用例在用的身份门面住在用例 helper 里，生产代码不再有它。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import * as rcParticipants from '@/modules/resource-catalog/public/participants'
import * as reservation from '@/modules/resource-catalog/application/agents/agentLaunchReservation'
import * as iaOperations from '@/modules/identity-access/public/operations'
import * as iaProviderOperations from '@/modules/identity-access/composition/providerOperations'
import { importEdges, sourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const RC = 'modules/resource-catalog/'

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const slash = (path: string) => path.split('\\').join('/')

/** 说明符解析到 `src/` 下的路径（不带扩展名）；包名等非本地说明符返回 null。 */
function targetOf(from: string, specifier: string): string | null {
  let target: string
  if (specifier.startsWith('@/')) target = specifier.slice(2)
  else if (specifier.startsWith('.')) target = slash(relative(SRC, resolve(from, '..', specifier)))
  else return null
  return target.replace(/\.[cm]?tsx?$/, '')
}

function mightReferenceTarget(filePath: string, text: string, target: string): boolean {
  const parts = target.split('/')
  const base = parts[parts.length - 1]!
  if (!text.includes(base)) return false
  if (parts.length >= 2) {
    const dir = parts.slice(0, -1).join('/')
    const parentDir = parts[parts.length - 2]!
    if (!slash(relative(SRC, filePath)).startsWith(`${dir}/`) && !text.includes(parentDir)) {
      return false
    }
  }
  return true
}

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
    const unit = sourceUnit(slash(relative(REPO_ROOT, path)), text)
    return [...new Set(importEdges(unit).map((edge) => targetOf(path, edge.specifier)))]
      .filter((target): target is string => target !== null && matches(target))
      .map((target) => `${slash(relative(REPO_ROOT, path))} -> ${target}`)
  })
}

describe('RFC-459 —— owner 作用域名只在 resource-catalog', () => {
  test('谓词、冲突判定与两个兼容名在后端源码里只有 resource-catalog 一处定义', () => {
    const corpus = walk(SRC).map((path) => ({
      path: slash(relative(SRC, path)),
      text: readFileSync(path, 'utf8'),
    }))
    const definers = (name: string) =>
      corpus
        .filter((file) => new RegExp(`export\\s+function\\s+${name}\\b`).test(file.text))
        .map((file) => file.path)
    expect(definers('ownerScopedNameCondition')).toEqual([`${RC}infrastructure/ownerScopedName.ts`])
    expect(definers('ownerScopedNameWhere')).toEqual([`${RC}infrastructure/ownerScopedName.ts`])
    expect(definers('isOwnerNameUniqueViolation')).toEqual([
      `${RC}infrastructure/ownerScopedName.ts`,
    ])
    expect(definers('isOwnerScopedNameConflict')).toEqual([`${RC}application/ownerScopedName.ts`])
  }, 30_000)

  test('identity-access 不再再导出它们', () => {
    expect('isOwnerScopedNameConflict' in iaOperations).toBe(false)
    expect('ownerScopedNameCondition' in iaProviderOperations).toBe(false)
  })
})

describe('RFC-459 —— 代理启动保留（RFC-706：每个应用一张表）', () => {
  test('public/participants 不再转出保留表的值；application 只给工厂', () => {
    expect('acquireAgentLaunch' in rcParticipants).toBe(false)
    expect('releaseAgentLaunch' in rcParticipants).toBe(false)
    expect(Object.keys(reservation).sort()).toEqual(['createAgentLaunchReservation'])
  })

  test('同一个实例上持有的启动，删除守卫读得到；引用计数到 0 才放开；另一个实例不受影响', () => {
    const agentId = 'rfc459-reservation-probe'
    const launches = reservation.createAgentLaunchReservation()
    const other = reservation.createAgentLaunchReservation()
    expect(launches.isLaunching(agentId)).toBe(false)
    launches.acquire(agentId)
    launches.acquire(agentId)
    expect(launches.isLaunching(agentId)).toBe(true)
    expect(other.isLaunching(agentId)).toBe(false)
    launches.release(agentId)
    expect(launches.isLaunching(agentId)).toBe(true)
    other.release(agentId)
    expect(launches.isLaunching(agentId)).toBe(true)
    launches.release(agentId)
    expect(launches.isLaunching(agentId)).toBe(false)
    launches.release(agentId)
    expect(launches.isLaunching(agentId)).toBe(false)
  })

  test('task-execution 只经 resource-catalog public 取保留表', () => {
    const te = walk(join(SRC, 'modules', 'task-execution'))
    expect(
      importsMatching(te, (t) => t === `${RC}application/agents/agentLaunchReservation`),
    ).toEqual([])
    expect(
      importsMatching(
        [join(SRC, 'modules/task-execution/application/launch/taskLaunchArms.ts')],
        (t) => t === `${RC}public/participants`,
      ),
    ).toEqual([
      `packages/backend/src/modules/task-execution/application/launch/taskLaunchArms.ts -> ${RC}public/participants`,
    ])
  })
})
