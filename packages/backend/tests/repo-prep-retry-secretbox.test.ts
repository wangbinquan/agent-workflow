// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// 为什么有这条测试（2026-08-26 起草 RFC-319 B97 时撞到）：
//
// 「重试仓库准备」与 boot 自动恢复两处**手搓** TaskContinuationDependencies，都漏了 `secretBox`，
// 而启动路径老老实实走 `buildStartTaskDeps(db, configPath, userId, secretBox)`。
// 后果：凡是配了 `secret.key` 的部署（仓库 URL 封存在 `cached_repos.url_enc`），
// `unsealRepoUrl(row, undefined, db)` 对「已封存但没有密钥箱」这一档直接返回 null
// （services/repoCredentials.ts），`services/task.ts` 随即抛 409
// `cached-repo-credential-unavailable`——**文案还写着「sealed with a different
// secret.key?」，把原因指向密钥换了，真实原因是压根没接密钥箱**。
//
// 于是 RFC-287 AC-11 承诺的「卡在仓库准备 → 点重试」这条唯一出口，在真实部署里
// 100% 不可用；`autoResumeOnBoot` 下这类任务每次 boot 白撞一次直到被熔断隔离。
// 它能活到今天，是因为既有 e2e 只断言了那颗按钮**可见**、从没点过它。
//
// 这是**同一个 bug 类的第二次复发**：`rfc103-launch-config-passthrough.test.ts` 的
// 文件头记着上一次——「commitPush 只在 JSON start 传，resume/repair/retry/
// multipart-start 均不传」。手搓 deps 就会漏字段，所以这里按同样的方式上锁。
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { unsealRepoUrl } from '../src/modules/source-control/infrastructure/repositoryUrlSealing'

const SRC = join(import.meta.dir, '..', 'src')
const read = (rel: string): string =>
  /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(rel)
    ? readDaemonGraphSource()
    : readFileSync(join(SRC, rel), 'utf8')

describe('仓库准备重试 / boot 恢复必须带上 secretBox', () => {
  test('失败模式本身：封存过的 URL 在没有 secretBox 时读不出来（这就是 409 的来源）', () => {
    const sealed = { id: 'r1', urlEnc: 'v1:deadbeef' }
    expect(unsealRepoUrl(sealed, undefined)).toBeNull()
  })

  test('任务路由（RFC-588 起在 task-execution 的 inbound/http/taskRoutes.ts）只调用 provider-neutral operation，SQLite adapter 复用完整 start deps', () => {
    const route = read('modules/task-execution/inbound/http/taskRoutes.ts')
    // RFC-359 AC-1（第 13 刀）改锚：两个 provider 绑定合成一个中立工厂。
    // RFC-682: the factory is task-execution's application (`application/taskRoutes/taskRouteOperations.ts`).
    const routeOperations = read(
      'modules/task-execution/application/taskRoutes/taskRouteOperations.ts',
    )
    expect(route).toContain("path: '/api/tasks/:id/nodes/:nodeRunId/retry'")
    expect(route).toContain('await operations.retry({')
    expect(route).not.toMatch(/\bsecretBox\b|\bDbClient\b/)
    // RFC-359 AC-1（第 13 刀下）改锚：`syncWorkflow` 合一之后路由层不再持有 `TaskContinuationDependencies`
    //（`startDepsFor` / `recovery` 两格整个消失）。本条要锁的是「重试这条路拿得到完整启动
    // 依赖」——它现在经注入的 `repositoryPreparationRetry` 与 `resumeTaskAs` 进去，两者都由
    // 组合根用同一句 `buildStartTaskDeps`（带 secretBox）绑成，下面那条 bootstrap 用例锁着它。
    expect(routeOperations).toContain(
      'repositoryPreparationRetry: dependencies.repositoryPreparationRetry',
    )
    expect(routeOperations).toContain('await dependencies.children.resume(')
    expect(routeOperations, '路由层不得再长回 legacy 启动依赖').not.toContain(
      'TaskContinuationDependencies',
    )
  })

  test('bootstrap 只构造一次带 secretBox 的 start deps，重试与 boot 恢复复用 closed command', () => {
    const src = read('bootstrap/daemonStart.ts')
    const runtime = read('modules/task-execution/composition/providerRuntime.ts')
    const autoResume = read('modules/task-execution/composition/taskAutoResume.ts')
    const bundle = read('bootstrap/daemonModules/taskExecution.ts')
    expect(src).toContain('composeDaemonTaskExecutionModules({')
    expect(src).toContain('secretBox,')
    expect(bundle).toMatch(/composeRepositoryPreparation\(\{[\s\S]*?secretBox,/)
    expect(bundle).toMatch(/composeDeferredRepositoryPreparation\(\{[\s\S]*?secretBox,/)
    expect(runtime.match(/createRepositoryPreparationRetryCommand\(\{/g)).toHaveLength(1)
    expect(runtime).toContain('coordinator: dependencies.coordinatorFactory.session')
    expect(runtime).toContain('repositoryPreparation: repositoryPreparationRetry')
    expect(autoResume).toContain('input.repositoryPreparation.retry(taskId)')
  })
})
