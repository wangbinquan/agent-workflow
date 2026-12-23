// RFC-462 — 运行时观测词汇归 runtime-management（RFC-294 W9-D 第九步）。
//
// 锁三件事：
// ① 七个观测词汇（规范化事件一族、系统事件观测、驱动能力声明）在后端源码里只在 runtime-management 的两个端口文件各定义一次，
//    `services/runtime/types.ts` 不再声明、只经 runtime-management `public/participants` 再导出（RFC-492：一族迁入
//    runtime-management 的 `infrastructure/drivers/`，`types.ts` 改从两个声明文件再导出，不经本模块的 public）。
// ② task-execution 与 runtime-management 的端口取这些词汇的方向由跨上下文规则盖住（RFC-735 起本文件不再逐个文件查）。
// ③ `DeclarationFace` 仍是声明清单的面集合：驱动的 `declarationFaces` 记录与 shared `DeclaredInjectionManifest` 的键一一对应。
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { DeclaredInjectionManifest } from '@agent-workflow/shared'
// RFC-492: no longer offered by runtime-management's public (only the driver family read it); read the declaration.
import type { DeclarationFace } from '@/modules/runtime-management/application/ports/agentProtocol'
import { repoTsFiles } from './architecture/census'
const SRC = resolve(import.meta.dir, '..', 'src')
const RM_PORTS = 'modules/runtime-management/application/ports/'
const slash = (path: string) => path.split('\\').join('/')
const OBSERVATIONS = [
  'NormalizedTokenDelta',
  'PersistedEventKind',
  'NormalizedEvent',
  'NormalizedEventData',
  'SystemEventObservation',
] as const
const CAPABILITIES = ['DeclarationFace', 'RuntimeDriverCapabilities'] as const

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return repoTsFiles(dir)
}

describe('RFC-462 —— 观测词汇只在 runtime-management 定义一次', () => {
  const corpus = walk(SRC).map((path) => ({
    path: slash(relative(SRC, path)),
    text: readFileSync(path, 'utf8'),
  }))
  const definers = (name: string) =>
    corpus
      .filter((file) => new RegExp(`export\\s+(interface|type)\\s+${name}\\b`).test(file.text))
      .map((file) => file.path)

  test('事件一族与系统事件观测在 agentObservations，驱动能力声明在 agentProtocol', () => {
    for (const name of OBSERVATIONS)
      expect([name, definers(name)]).toEqual([name, [RM_PORTS + 'agentObservations.ts']])
    for (const name of CAPABILITIES)
      expect([name, definers(name)]).toEqual([name, [RM_PORTS + 'agentProtocol.ts']])
  }, 30_000)

  test('驱动的 types 只从两个声明文件再导出驱动取用的几个', () => {
    const types = readFileSync(
      join(SRC, 'modules/runtime-management/infrastructure/drivers/types.ts'),
      'utf8',
    )
    const reexported = (port: string) => {
      const match = new RegExp(
        `export type \\{([^}]*)\\} from '\\.\\./\\.\\./application/ports/${port}'`,
      ).exec(types)
      expect([port, match === null]).toEqual([port, false])
      return match![1]!
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '')
    }
    // RFC-735: exactly the names the drivers take from here; the rest is imported from the declaring file.
    expect(reexported('agentObservations')).toEqual([
      'NormalizedEventKind',
      'NormalizedTokenDelta',
      'NormalizedEvent',
      'SystemEventObservation',
    ])
    expect(reexported('agentProtocol')).toEqual(['DeclarationFace'])
  })
})

describe('RFC-462 —— DeclarationFace 仍是声明清单的面集合', () => {
  test('与 shared DeclaredInjectionManifest 的键一一对应（编译期双向断言）', () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    const same: Same<DeclarationFace, keyof DeclaredInjectionManifest> = true
    expect(same).toBe(true)
  })
})
