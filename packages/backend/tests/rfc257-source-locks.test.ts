// RFC-257 — 源码文本锁（design §10）。
// ① `/webhooks` handler 不得用 `c.req.url` 推导/拼接对外 URL：反代/TLS 终止下
//    它是内网 origin（docs/audit-backlog.md:81 已登记的既有缺陷类），给 GitLab
//    的完整 URL 只能由 config.publicBaseUrl 拼装（批次二管理面实现）。
// ② 投递只经注入的 TaskExecution participant 启动任务，数字员工的派工经同一个入参（RFC-349：凭据与发布拓扑归那一侧，
//    integration 不自己拼续跑依赖，也不碰 SecretBox 与数据库句柄——层次由结构门管，这里锁接线）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src/modules/integration', path), 'utf8')

const LOCKS = {
  // RFC-437: the ingress binding is integration/inbound/http.
  ingress: { at: 'inbound/http/webhookIngressRoutes.ts', never: ['c.req.url'] },
  dispatch: {
    at: 'infrastructure/webhookDispatchRuntime.ts',
    says: [
      'createWebhookExecutionRuntime',
      'taskExecutions: input.taskExecutions',
      'digitalEmployeeWorkStart: input.digitalEmployeeWorkStart',
    ],
    never: [
      'buildStartTaskDeps(',
      [/\b(?:DbClient|SecretBox)\b/, 'constructor(private readonly box: SecretBox) {}'],
    ],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-257 · source locks', () => {
  test('the webhook ingress never reads c.req.url, and a dispatch launches through its injected ports', () => {
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
