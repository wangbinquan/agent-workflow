// RFC-459 — owner 作用域名与代理启动保留归 resource-catalog（RFC-294 W9-D 第六步）。
//
// 锁四件事：
// ① 三个 `services/` 文件与 identity-access 的两份 owner 名实现都不在了，新位置都在；`src/`、用例、仓库根 `tests/` 与脚本零 import
//    旧路径（census AST，带负对照）。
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
const TESTS = resolve(import.meta.dir)
const RC = 'modules/resource-catalog/'
const IA = 'modules/identity-access/'
const DELETED = [
  'services/ownerScopedName',
  'services/agentLaunchReservation',
  'services/userIdentities',
  IA + 'infrastructure/ownerScopedName',
  IA + 'application/ownerScopedName',
]
const PRESENT = [
  `src/${RC}infrastructure/ownerScopedName.ts`,
  `src/${RC}application/ownerScopedName.ts`,
  `src/${RC}application/agents/agentLaunchReservation.ts`,
  'tests/helpers/userIdentities.ts',
]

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

const isDeleted = (target: string) => DELETED.includes(target)

describe('RFC-459 —— 旧位置清空、新位置就位', () => {
  test('旧文件都不在了，新位置都在', () => {
    for (const from of DELETED)
      expect([from, existsSync(join(SRC, `${from}.ts`))]).toEqual([from, false])
    for (const to of PRESENT)
      expect([to, existsSync(resolve(import.meta.dir, '..', to))]).toEqual([to, true])
  })

  test('src/、用例、仓库根 tests/ 与脚本里零 import 旧路径', () => {
    expect(importsMatching(walk(SRC), isDeleted, DELETED)).toEqual([])
    expect(importsMatching(walk(TESTS), isDeleted, DELETED)).toEqual([])
    expect(importsMatching(walk(join(REPO_ROOT, 'tests')), isDeleted, DELETED)).toEqual([])
    expect(importsMatching(walk(join(REPO_ROOT, 'scripts')), isDeleted, DELETED)).toEqual([])
  }, 60_000)

  test('负对照：判据认得出别名与相对路径', () => {
    const probe = join(SRC, 'services', 'probe.ts')
    expect(isDeleted(targetOf(probe, '@/services/ownerScopedName') ?? '')).toBe(true)
    expect(
      isDeleted(targetOf(probe, '../modules/identity-access/application/ownerScopedName') ?? ''),
    ).toBe(true)
    expect(isDeleted(targetOf(probe, './agentLaunchReservationExtra') ?? '')).toBe(false)
  })
})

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
