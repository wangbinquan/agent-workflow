// RFC-451 — 仓库镜像缓存家族归 source-control（RFC-294 W4 B / D 第十六步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 子模块参数解析归平台之后，平台仍不 import 任何模块（平台 → 模块的文件对为 0）。
// ③ 镜像管理合同：托管登记存在时刷新走远端、不读配置；否则读配置后本地刷新。
// ④ 合同的删除与快照沿用镜像缓存 / 批量导入的语义（未知镜像 404、未知批次为 null）。
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import { createRepoImportRealtimeTopic } from '@/modules/source-control/composition'
import { join, relative, resolve } from 'node:path'
import {
  composeCachedRepositoryOperations,
  createRepositoryBatchImports,
} from '@/modules/source-control/composition'
import type { RepositoryMirrors } from '@/modules/source-control/application/ports/repositoryMirrors'
import type { RepositoryWorkspaceStore } from '@/modules/source-control/application/ports/repositoryWorkspaceStore'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { cachedSourceUnit, importEdges, repoTsFiles } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')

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

function importsMatching(files: readonly string[], matches: (target: string) => boolean): string[] {
  return files.flatMap((path) => {
    const unit = cachedSourceUnit(path, REPO_ROOT)
    return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
      .filter((specifier) => matches(targetOf(path, specifier) ?? ''))
      .map((specifier) => `${relative(SRC, path)} -> ${specifier}`)
  })
}

describe('RFC-451 —— 引用', () => {
  test('平台不 import 任何模块（子模块参数解析归平台后仍为 0）', () => {
    expect(
      importsMatching(walk(join(SRC, 'platform')), (target) => target.startsWith('modules/')),
    ).toEqual([])
  }, 60_000)
})

function operations(input: {
  readonly remote?: Omit<Extract<RepositoryMirrors['registration'], { kind: 'remote' }>, 'kind'>
  readonly configReads: { count: number }
}) {
  const store = {
    runtimeIdentity: {},
    invalidateCachedRepoFacets() {},
    findCachedRepoById: async () => null,
  } as unknown as RepositoryWorkspaceStore
  return composeCachedRepositoryOperations({
    work: openApplicationWork(),
    realtime: createRepoImportRealtimeTopic(),
    store,
    batchImports: createRepositoryBatchImports(),
    mirrors: {
      registration:
        input.remote === undefined ? { kind: 'mirror-cache' } : { kind: 'remote', ...input.remote },
    } as unknown as RepositoryMirrors,
    configuration: {
      read() {
        input.configReads.count += 1
        return {}
      },
    },
  })
}

describe('RFC-451 —— 镜像管理合同', () => {
  test('托管登记存在：刷新走远端，不读配置', async () => {
    const configReads = { count: 0 }
    const refreshed: string[] = []
    const result = { cachedRepoId: 'r1' } as never
    const ops = operations({
      configReads,
      remote: {
        register: async () => {
          throw new Error('unused')
        },
        refresh: async (id: string) => {
          refreshed.push(id)
          return result
        },
      },
    })
    expect(await ops.refresh('r1')).toBe(result)
    expect(refreshed).toEqual(['r1'])
    expect(configReads.count).toBe(0)
  })

  test('单机：读配置后本地刷新（未知镜像 cached-repo-not-found）', async () => {
    const configReads = { count: 0 }
    const failure = await operations({ configReads })
      .refresh('missing')
      .catch((error: unknown) => error)
    expect(configReads.count).toBe(1)
    expect(failure).toBeInstanceOf(NotFoundError)
    expect((failure as NotFoundError).code).toBe('cached-repo-not-found')
  })

  test('删除未知镜像为 404；未知批次快照为 null', async () => {
    const ops = operations({ configReads: { count: 0 } })
    const failure = await ops.remove('missing', { force: false }).catch((error: unknown) => error)
    expect((failure as NotFoundError).code).toBe('cached-repo-not-found')
    expect(ops.batchSnapshot('no-such-batch')).toBeNull()
  })
})
