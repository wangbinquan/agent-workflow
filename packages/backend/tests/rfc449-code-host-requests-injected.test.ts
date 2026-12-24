// RFC-449 — 代码平台调用对 task-execution 与 development-automation 改为注入（RFC-294 W4 B / D 准备）。
//
// 锁三件事：
// ① 代码平台家族在 integration（RFC-450）；这两个模块取它的内部由 `R1` 盖住（DAG 只给 integration → task-execution / development-automation）。
// ② 代码平台节点的请求端口原样取运行时选项注入的实现（RFC-737 起必填，没有“未注入”的替身；某个平台没配置由连接查询答）。
// ③ 装配根注入的就是代码平台请求的生产实现（RFC-450 起取自 integration composition 的 `codeHostNodeRequests`）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createCodeHostNodeExecutionPorts } from '@/modules/task-execution/composition/codeHostNodeExecution'
import type { CodeHostRequestPort } from '@/modules/task-execution/application/ports/codeHostNodeExecution'
const SRC = resolve(import.meta.dir, '..', 'src')

function bindingWith(codeHostRequests: CodeHostRequestPort) {
  return createCodeHostNodeExecutionPorts({ opts: { codeHostRequests } } as never)
}

describe('RFC-449 —— 引用', () => {
  test('装配根注入的是 integration 的代码平台请求实现', () => {
    const bootstrap = readFileSync(join(SRC, 'bootstrap/daemonModules/taskExecution.ts'), 'utf8')
    expect(bootstrap).toContain('codeHostRequests: codeHostNodeRequests,')
    expect(bootstrap).toContain(
      "import { codeHostNodeRequests } from '@/modules/integration/composition'",
    )
  })
})

describe('RFC-449 —— 请求端口', () => {
  test('注入时原样取用注入的实现', () => {
    const injected: CodeHostRequestPort = {
      executeCodeHostCall: async () => ({
        ok: true,
        status: 200,
        body: '{}',
        truncated: false,
        method: 'GET',
        pathname: '/',
      }),
      resolveProjectFallback: () => ({ ok: true, value: 'acme/app' }),
      probeCodeHostMutation: async () => ({
        kind: 'applied',
        proofCode: 'x',
        responseStatus: 200,
        responseBody: '',
      }),
    }
    expect(bindingWith(injected).requests).toBe(injected)
  })
})
