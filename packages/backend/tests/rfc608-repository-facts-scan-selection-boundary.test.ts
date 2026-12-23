// RFC-608 — 仓库事实扫描的选择归 infrastructure（RFC-294 S10 余项：development-automation 的 composition 只装配）。
//
// 为什么存在：development-automation 的 composition/ 只剩一处控制流——`repositoryFactsScanner.ts` 按所选工作区效果有没有树操作，决定在卷内扫描
// 还是返回 undefined 让采集器回落到进程内扫描。扫描方式取决于效果实现的能力，属于 infrastructure 的实现选择。现在选择函数
// `repositoryFactsScanFor` 在采集器所在的 infrastructure，直接给出两种扫描之一，composition 只把效果交给它（composition 里没有控制流由 RFC-376
// 的结构门管）。这里跑选择函数：没有树操作得到进程内扫描本身；有树操作时经它运行 `repository-facts-scan`，根是给定路径。
import { describe, expect, test } from 'bun:test'
import type { AutomationWorkspaceEffectsFactory } from '@/modules/development-automation/application/ports/automationWorkspaceEffects'
import { repositoryFactsScanFor } from '@/modules/development-automation/infrastructure/repositoryFactsCollector'
import { scanRepositoryFacts } from '@/modules/development-automation/infrastructure/repositoryFactsScan'

describe('RFC-608 —— 仓库事实扫描的选择归 infrastructure', () => {
  test('没有树操作得到进程内扫描，有树操作时在卷内扫描', async () => {
    const native = {} as AutomationWorkspaceEffectsFactory
    expect(repositoryFactsScanFor(native)).toBe(scanRepositoryFacts)
    const calls: unknown[] = []
    const scanned = { languages: ['java'] }
    const volume = {
      treeOperations: {
        async run(operation: string, input: unknown) {
          calls.push([operation, input])
          return scanned
        },
      },
    } as unknown as AutomationWorkspaceEffectsFactory
    expect(await repositoryFactsScanFor(volume)('/volume/repo')).toBe(scanned as never)
    expect(calls).toEqual([['repository-facts-scan', { root: '/volume/repo' }]])
  })
})
