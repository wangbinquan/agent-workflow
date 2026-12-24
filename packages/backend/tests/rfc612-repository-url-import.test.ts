// RFC-612 — source-control 的 URL 导入按所选镜像的方式执行（RFC-294 S10）。
//
// 行为：远端登记时 URL 导入走 `register`、不读克隆预算；本机镜像缓存时每次写入读一次克隆预算。
// 组合层没有控制流由一般规则管（rfc515-composition-assembly-only）。
import { describe, expect, test } from 'bun:test'
import type { RepositoryMirrors } from '@/modules/source-control/application/ports/repositoryMirrors'
import { repositoryUrlImportFor } from '@/modules/source-control/infrastructure/repositoryUrlImport'
import type { RepositoryWorkspaceStore } from '@/modules/source-control/application/ports/repositoryWorkspaceStore'

const unusedStore = new Proxy({} as RepositoryWorkspaceStore, {
  get(_target, member) {
    throw new Error(`store.${String(member)} is not used by this test`)
  },
})

describe('RFC-612 —— source-control 的 URL 导入', () => {
  test('远端登记时 URL 导入走 register、不读克隆预算', async () => {
    const registered: string[] = []
    let budgetReads = 0
    const mirrors = {
      registration: {
        kind: 'remote',
        async register(url: string) {
          registered.push(url)
          return { cachedRepoId: `repo:${url}` }
        },
      },
    } as unknown as RepositoryMirrors
    const urlImport = repositoryUrlImportFor({
      store: unusedStore,
      mirrors,
      cloneTimeoutMs: async () => {
        budgetReads += 1
        return 5_000
      },
    })
    const importer = await urlImport()
    expect(await importer('https://example.test/a.git')).toBe('repo:https://example.test/a.git')
    expect(registered).toEqual(['https://example.test/a.git'])
    expect(budgetReads).toBe(0)
  })

  test('本机镜像缓存时每次写入读一次克隆预算', async () => {
    let budgetReads = 0
    const mirrors = { registration: { kind: 'mirror-cache' } } as unknown as RepositoryMirrors
    const urlImport = repositoryUrlImportFor({
      store: unusedStore,
      mirrors,
      cloneTimeoutMs: async () => {
        budgetReads += 1
        return undefined
      },
    })
    expect(typeof (await urlImport())).toBe('function')
    expect(typeof (await urlImport())).toBe('function')
    expect(budgetReads).toBe(2)
  })
})
