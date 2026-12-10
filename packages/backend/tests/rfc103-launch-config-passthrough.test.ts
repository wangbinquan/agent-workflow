// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-103 T2 (调研报告 01-LIFE-06 / 02-SCHED) — 启动运行期配置透传回归锁。
//
// 为什么这条测试存在：maxConcurrentNodes 从未从任何 HTTP 入口接线（生产恒走
// scheduler 默认 4，无视 settings）；commitPush 只在 JSON start 传，
// resume/repair/retry/multipart-start 均不传，retryNode 内部 runTask 也丢了
// commitPush。本测试锁定：① runtimeConfigOpts 把 TaskContinuationDependencies 的 commitPush +
// maxConcurrentNodes 正确摊进 RunTaskOptions（单一事实源，三处 kick 共用）；
// ② 5 个 route 入口都经 resolveLaunchRuntimeConfig 解析（源码层文本断言防再漂）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { runtimeConfigOpts } from '@/modules/task-execution/composition/taskDriveRuntimeOptions'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'

describe('RFC-103 T2 runtimeConfigOpts — 单一事实源摊配置', () => {
  test('commitPush 全字段 + maxConcurrentNodes 摊成 flat RunTaskOptions 键', () => {
    expect(
      runtimeConfigOpts({
        // RFC-157: `lang` joins the funnel — this stays a true "all fields" lock.
        commitPush: { model: 'gpt', maxRepairRetries: 2, diffMaxBytes: 9, lang: 'zh-CN' },
        maxConcurrentNodes: 7,
      }),
    ).toEqual({
      commitPushModel: 'gpt',
      commitPushMaxRepairRetries: 2,
      commitPushDiffMaxBytes: 9,
      commitPushLang: 'zh-CN',
      maxConcurrentNodes: 7,
    })
  })

  // RFC-157: commit-message output language threads through the same funnel;
  // absent lang must NOT synthesize a commitPushLang key (undefined ≡ en-US
  // downstream, so the on-the-wire RunTaskOptions stays minimal).
  test('RFC-157: commitPush.lang 摊成 commitPushLang；缺省不合成键', () => {
    expect(runtimeConfigOpts({ commitPush: { lang: 'en-US' } })).toEqual({
      commitPushLang: 'en-US',
    })
    expect(runtimeConfigOpts({ commitPush: { model: 'm' } })).not.toHaveProperty('commitPushLang')
  })

  test('空 deps → 空对象（不污染 RunTaskOptions）', () => {
    expect(runtimeConfigOpts({})).toEqual({})
  })

  test('只有 maxConcurrentNodes', () => {
    expect(runtimeConfigOpts({ maxConcurrentNodes: 3 })).toEqual({ maxConcurrentNodes: 3 })
  })

  test('commitPush 部分字段只摊存在的', () => {
    expect(runtimeConfigOpts({ commitPush: { model: 'm' } })).toEqual({ commitPushModel: 'm' })
  })

  // RFC-117: the commit agent's runtime profile threads through the same funnel.
  test('RFC-117: commitPush.runtime 摊成 commitPushRuntime（model 可共存于过渡期）', () => {
    expect(runtimeConfigOpts({ commitPush: { runtime: 'oc-haiku' } })).toEqual({
      commitPushRuntime: 'oc-haiku',
    })
    expect(runtimeConfigOpts({ commitPush: { model: 'm', runtime: 'oc-haiku' } })).toEqual({
      commitPushModel: 'm',
      commitPushRuntime: 'oc-haiku',
    })
  })

  // RFC-115: timeout (was hand-spread at each runTask site) + the new retry
  // budget + defaultRuntime (Codex F3: never threaded before) all flow through
  // this single funnel now.
  test('RFC-115: defaultPerNodeTimeoutMs / defaultNodeRetries / defaultRuntime 经同一漏斗摊出', () => {
    expect(
      runtimeConfigOpts({
        defaultPerNodeTimeoutMs: 1000,
        defaultNodeRetries: 5,
        defaultRuntime: 'claude-code',
      }),
    ).toEqual({
      defaultPerNodeTimeoutMs: 1000,
      defaultNodeRetries: 5,
      defaultRuntime: 'claude-code',
    })
  })

  test('RFC-115 (Codex F3): defaultRuntime 单独也摊出 — 修复它从未接进 startTask 的 gap', () => {
    expect(runtimeConfigOpts({ defaultRuntime: 'opencode-opus' })).toEqual({
      defaultRuntime: 'opencode-opus',
    })
  })

  test('RFC-115: defaultNodeRetries 0 也摊出（nonnegative，不被当 falsy 跳过）', () => {
    expect(runtimeConfigOpts({ defaultNodeRetries: 0 })).toEqual({ defaultNodeRetries: 0 })
  })

  // RFC-266: 同一个漏斗第三次漏接线。`multiProcessSubprocessConcurrency` 被
  // settings 持久化、被 scheduler 消费，却从来没有人把它从 config 搬进 opts，
  // 于是所有部署上扇出并发恒为硬编码的 4；`maxConcurrentScriptNodes` 是新加的
  // 脚本独立池，必须一开始就走同一条漏斗，不能重蹈覆辙。
  test('RFC-266: 扇出子池 + 脚本池经同一漏斗摊出', () => {
    expect(
      runtimeConfigOpts({
        multiProcessSubprocessConcurrency: 8,
        maxConcurrentScriptNodes: 6,
      }),
    ).toEqual({
      multiProcessSubprocessConcurrency: 8,
      maxConcurrentScriptNodes: 6,
    })
  })

  test('RFC-266: 两个新键单独也摊出；缺省不合成键', () => {
    expect(runtimeConfigOpts({ multiProcessSubprocessConcurrency: 2 })).toEqual({
      multiProcessSubprocessConcurrency: 2,
    })
    expect(runtimeConfigOpts({ maxConcurrentScriptNodes: 2 })).toEqual({
      maxConcurrentScriptNodes: 2,
    })
    expect(runtimeConfigOpts({ maxConcurrentNodes: 1 })).not.toHaveProperty(
      'maxConcurrentScriptNodes',
    )
    expect(runtimeConfigOpts({ maxConcurrentNodes: 1 })).not.toHaveProperty(
      'multiProcessSubprocessConcurrency',
    )
  })

  // RFC-284 T30 修配（RFC-253 覆盖生产死配，漏斗第四次漏接线）：launch 臂一直经
  // `...launchRuntime` 在运行时携带这两键，但 TaskContinuationDependencies 类型缺席 + 本漏斗
  // 未拾取 ⇒ 根任务与子任务双双静默丢弃（spread 绕过 TS 溢出属性检查——与
  // RFC-266 同型事故）。锁死：两键经同一漏斗摊出，缺省不合成键。
  test('RFC-284 T30: scriptInterpreters / scriptDepsInstallTimeoutMs 经同一漏斗摊出；缺省不合成键', () => {
    expect(
      runtimeConfigOpts({
        scriptInterpreters: { python: '/opt/py' },
        scriptDepsInstallTimeoutMs: 120_000,
      }),
    ).toEqual({
      scriptInterpreters: { python: '/opt/py' },
      scriptDepsInstallTimeoutMs: 120_000,
    })
    expect(runtimeConfigOpts({})).not.toHaveProperty('scriptInterpreters')
    expect(runtimeConfigOpts({})).not.toHaveProperty('scriptDepsInstallTimeoutMs')
  })
})

describe('RFC-103 T2 源码层接线断言（防再漂）', () => {
  const routesSrc = readFileSync(
    join(import.meta.dir, '../src/modules/task-execution/inbound/http/taskRoutes.ts'),
    'utf8',
  )
  // RFC-478: services/task.ts is gone; its content (the runtime-options funnel and its field declarations included) is
  // read from the files that inherited it.
  const taskSrc = readTaskServiceSuccessors()

  test('provider-neutral task routes delegate launch config to the SQLite operation adapter', () => {
    expect(routesSrc).not.toContain('resolveLaunchRuntimeConfig(')
    // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）**改锚**：multipart 编排体
    // （`services/multipartTaskStart.ts`）整份删除——那条路由改走与 PostgreSQL 共用的启动
    // 参与者 → 根启动内核。原来那四条断言锁的是「编排体自己解析一次启动配置、并把同一份
    // 依赖交给两条交接」，等价的新形状是：**启动参与者经 `dependencies.fileUploadLimits()` 取上传上限
    // （RFC-486：composition 用 `resolveUploadLimits(input.configPath)` 装配），路由一个字都不自解析**。
    const kernel = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/application/launch/taskExecutionLaunchParticipant.ts',
      ),
      'utf8',
    )
    expect(kernel).toContain('dependencies.fileUploadLimits()')
    expect(
      readFileSync(
        join(import.meta.dir, '../src/modules/task-execution/composition/taskRouteLaunch.ts'),
        'utf8',
      ),
    ).toContain('fileUploadLimits: () => resolveUploadLimits(input.configPath)')
    expect(routesSrc).not.toContain('resolveUploadLimits(')
    // T25 后路由侧不再持有 launchRuntime spread（三处全随编排体走）。
    expect(routesSrc.includes('...launchRuntime')).toBe(false)
    const depsSrc = readFileSync(join(import.meta.dir, 'helpers/startTaskDeps.ts'), 'utf8')
    expect(depsSrc).toContain('resolveLaunchRuntimeConfig(configPath)')
    // RFC-359 AC-1（第 13 刀）改锚：`/api/tasks` 的两个 provider 绑定合成一个中立工厂。
    // RFC-682: the factory is task-execution's application (`application/taskRoutes/taskRouteOperations.ts`).
    const routeOperations = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/application/taskRoutes/taskRouteOperations.ts',
      ),
      'utf8',
    )
    // RFC-359 AC-1（plan §5hn 批次二 ④）：6 → 5。工作流 JSON 启动改走与 PostgreSQL 共用的
    // 启动参与者（终端是根启动内核），那一处 `...dependencies.startDepsFor(actor)` 随之消失。
    // 本条锁的是「剩下的每一条人工续跑入口都还在透传启动配置」，那些一处没动。
    // RFC-359 AC-1（第 8 刀）：5 → 3。少掉的两处是 `repairOptions` / `applyRepair`
    // ——它们不再自己拼 `TaskContinuationDependencies`，改为交给与 PostgreSQL 共用的那份修复实现。
    // RFC-359 AC-1（第 9 刀）：3 → 2。少掉的那一处是 `retry`——`retry` 两份实现合一，
    // 它不再自己拼 `TaskContinuationDependencies`，复活整段交给注入的 `resumeTaskAs`。
    // RFC-359 AC-1（第 10 刀）：2 → 1。少掉的那一处是 `resume` 自己——它也合一了，
    // 同样只剩「交给注入的 `resumeTaskAs`，再把任务重读一遍」。剩下的那一处是 `syncWorkflow`。
    // RFC-359 AC-1（第 13 刀下）：1 → **0**，而且 `startDepsFor` 这一格整个从依赖面消失。
    // `syncWorkflow` 是这条路上最后一个持有 legacy `TaskContinuationDependencies` 的路由动词；它与
    // PostgreSQL 合一之后，启动配置全部经注入的 `resumeTaskAs` 进去（与 `retry` / `resume`
    // 同一条端口），路由层不再认识 `TaskContinuationDependencies`。
    expect((routeOperations.match(/\.\.\.dependencies\.startDepsFor\(actor\)/g) ?? []).length).toBe(
      0,
    )
    expect(routeOperations, '路由层不得再长回 legacy 启动依赖').not.toContain(
      'TaskContinuationDependencies',
    )
    // **但启动配置在重试这条路上一个字都不能丢**——这才是 RFC-103 要锁的东西，数字只是它的
    // 影子。合并之后它的正面锚点是这三句：路由把 `retry` 交给共用投影，复活整段走由组合根
    // 装出来的子任务生命周期参与者（`children.resume`），而那条端口的启动配置由组合根用与
    // `resume` 动词**同一句** `buildStartTaskDeps` 绑成（后者内部
    // `resolveLaunchRuntimeConfig(configPath)`，由上面 `depsSrc` 那条锁着）。
    // RFC-663: the retry verb runs the shared projection inside its command log line (`loggedTaskCommand`).
    expect(routeOperations).toMatch(
      /async retry\(input\) \{\s*return logged\('task\.retry-node', input\.context, input\.taskId, \(\) =>\s*retryNodeProjection\(/,
    )
    expect(routeOperations).toContain('resumeTaskAs,')
    expect(routeOperations).toContain('await dependencies.children.resume(')
    // RFC-370 permits a selected asynchronous reader; the original runtime is
    // awaited before children.resume receives it, including the native value.
    expect(routeOperations).toContain('runtime: await dependencies.resumeRuntimeFor(actor, taskId)')
    // RFC-382 fixes the raw local-sync spread: every resume now goes through the same projection.
    const bundle = readFileSync(
      join(import.meta.dir, '../src/bootstrap/daemonModules/taskExecution.ts'),
      'utf8',
    )
    const provider = readFileSync(
      join(import.meta.dir, '../src/modules/task-execution/composition/providerRuntime.ts'),
      'utf8',
    )
    expect(
      provider.match(/runConfig:|dependencies.rootResumeRuntime\(taskId\)/g)!.length,
    ).toBeGreaterThanOrEqual(2)
    expect(bundle).toContain(
      'rootResumeRuntime: async () => ({ runConfig: await runConfiguration() })',
    )
    expect(bundle).toMatch(/runtimeConfigOpts\(\{\s*\.\.\.fresh,\s*memoryDistillEnqueuer:/)
    expect(bundle).toContain('await taskLaunchConfiguration.start()')
  })

  test('routes 不再保留旧的「只 start 传 commitPush」单点写法', () => {
    expect(routesSrc).not.toContain('...(commitPush !== undefined ? { commitPush } : {})')
  })

  test('RFC-328: Resume / Sync / Retry 三个人工续跑入口都透传认证 actor', () => {
    for (const path of [
      '/api/tasks/:id/resume',
      '/api/tasks/:id/sync-workflow',
      '/api/tasks/:id/nodes/:nodeRunId/retry',
    ]) {
      const start = routesSrc.indexOf(`path: '${path}'`)
      expect(start, `${path} route must exist`).toBeGreaterThan(-1)
      const nextRoute = routesSrc.indexOf('\n  registerRoute(', start)
      const block = routesSrc.slice(start, nextRoute < 0 ? routesSrc.length : nextRoute)
      expect(block, `${path} must retain its authenticated actor`).toContain(
        'const actor = requestPrincipalOf<Actor>(c)',
      )
      expect(block, `${path} must pass the authenticated actor to its closed operation`).toContain(
        'actor,',
      )
    }
  })

  test('配置单源：bootstrap 一处 runtimeConfigOpts → 唯一一处协调器工厂装配', () => {
    // RFC-332 把 start/resume/retry/retry-prep 四份 spread 收进一个 coordinator factory；RFC-359 AC-1
    // （第 9 刀）删 `retryNode` 后剩三台测试专用 continuation 加 RFC-333 的 exact wake，仍共用
    // `services/task.ts` 里那一处 `...runtimeConfigOpts(`。RFC-424 把那组测试专用装配迁出 `services/task.ts`
    // （tests/helpers/legacyTaskDrive.ts），生产只在 bootstrap 装配一次工厂：配置单源改在那里锁。
    const bundle = readFileSync(
      join(import.meta.dir, '../src/bootstrap/daemonModules/taskExecution.ts'),
      'utf8',
    )
    expect(bundle.match(/\.\.\.runtimeConfigOpts\(/g) ?? []).toHaveLength(1)
    expect(bundle.match(/createTaskDriveCoordinatorFactory\(\{/g) ?? []).toHaveLength(1)
    expect(taskSrc).not.toContain('...runtimeConfigOpts(')
    expect(taskSrc).not.toContain('createTaskDriveCoordinatorFactory')
    expect(taskSrc).not.toContain('wakeHumanGateContinuation')
    const factory = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts',
      ),
      'utf8',
    )
    expect(factory.match(/new DefaultTaskDriveCoordinator\(/g)).toHaveLength(1)
    expect(factory).toContain('...context.runtime.runtime,')
  })

  // RFC-266: RFC-243 子任务的 deps 装配（buildChildDeps）必须原样带上三个并发键。
  // 尤其是脚本池 —— 它是 daemon 级单例且 resize-on-read，漏传会让**每一次子任务
  // 启动都把管理员配置的脚本上限静默改回默认 4**（影响整个 daemon，不只是子任务）。
  test('RFC-266: buildChildDeps 透传三个并发键（漏传脚本池 = 全 daemon 被改回默认）', () => {
    // RFC-404: buildChildRuntime moved with the call-node binding; RFC-420: into application/childCallInheritance.ts.
    const childCallBindingSrc = readFileSync(
      join(import.meta.dir, '../src/modules/task-execution/application/childCallInheritance.ts'),
      'utf8',
    )
    const topologySrc = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/application/ports/taskExecutionTopology.ts',
      ),
      'utf8',
    )
    const runtimeStart = childCallBindingSrc.indexOf('function buildChildRuntime(')
    expect(runtimeStart).toBeGreaterThan(-1)
    const runtimeBody = childCallBindingSrc.slice(
      runtimeStart,
      childCallBindingSrc.indexOf('\n}\n', runtimeStart),
    )
    // The closed child runtime is now the handoff itself; there is no second
    // legacy dependency expansion that can silently drop a key.
    expect(runtimeBody).toContain('runConfig: pickInheritableRunConfig(parent.opts)')
    for (const key of [
      'maxConcurrentNodes',
      'maxConcurrentScriptNodes',
      'multiProcessSubprocessConcurrency',
    ]) {
      expect(topologySrc).toContain(`'${key}',`)
    }
  })

  // Codex impl-gate P1-1（RFC-282 收尾门，漏斗第三段第 N 次实锤）：configPath 是
  // C1 之后 config 头进入 mint 冻结的唯一通道。buildChildDeps 漏传它时,
  // call-workflow / call-workgroup 子任务里 binaryPath=NULL 的 runtime 冻不进
  // config.opencodePath / claudeCodePath —— 子调度器 spawn 裸协议命令。
  test('RFC-282: buildChildDeps 透传 configPath（漏传 = 子任务丢 config 二进制头）', () => {
    // RFC-404: buildChildRuntime moved with the call-node binding; RFC-420: into application/childCallInheritance.ts.
    const childCallBindingSrc = readFileSync(
      join(import.meta.dir, '../src/modules/task-execution/application/childCallInheritance.ts'),
      'utf8',
    )
    const topologySrc = readFileSync(
      join(
        import.meta.dir,
        '../src/modules/task-execution/application/ports/taskExecutionTopology.ts',
      ),
      'utf8',
    )
    const runtimeStart = childCallBindingSrc.indexOf('function buildChildRuntime(')
    expect(runtimeStart).toBeGreaterThan(-1)
    const runtimeBody = childCallBindingSrc.slice(
      runtimeStart,
      childCallBindingSrc.indexOf('\n}\n', runtimeStart),
    )
    // The provider-neutral scheduler consumes this exact child runtime port;
    // `configPath` therefore crosses one closed handoff instead of two spreads.
    expect(runtimeBody).toContain('runConfig: pickInheritableRunConfig(parent.opts)')
    expect(topologySrc).toContain("'configPath',")
  })

  // RFC-266: 防第四次漏接线 —— 三个并发键都必须出现在 config→deps 的那一级里。
  test('RFC-266: 三个并发键都被 resolveLaunchRuntimeConfig 从 config 读出', () => {
    const launchSrc = readFileSync(
      join(import.meta.dir, '../src/modules/task-execution/application/launchConfiguration.ts'),
      'utf8',
    )
    for (const key of [
      'maxConcurrentNodes',
      'maxConcurrentScriptNodes',
      'multiProcessSubprocessConcurrency',
    ]) {
      expect(launchSrc).toContain(`cfg.${key} !== undefined`)
      expect(launchSrc).toContain(`out.${key} = cfg.${key}`)
    }
  })

  // RFC-284 T30: RFC-253 两键的全链在场锁 —— config 读出（launchRuntimeConfig）
  // → TaskContinuationDependencies 携带（task.ts）→ 漏斗摊出（上面的纯函数用例）→ 子任务继承
  //（rfc284-t20 登记表）。任何一环回退即红。
  test('RFC-284 T30: scriptInterpreters / scriptDepsInstallTimeoutMs 从 config 读出且 deps 类型在场', () => {
    const launchSrc = readFileSync(
      join(import.meta.dir, '../src/modules/task-execution/application/launchConfiguration.ts'),
      'utf8',
    )
    for (const key of ['scriptInterpreters', 'scriptDepsInstallTimeoutMs']) {
      expect(launchSrc).toContain(`out.${key} = cfg.${key}`)
      expect(taskSrc).toContain(`${key}?:`) // TaskContinuationDependencies 字段声明在场
      expect(taskSrc).toContain(`deps.${key} !== undefined`) // 漏斗拾取在场
    }
  })

  test('RFC-115: 三处 runTask 调用点不再手动 spread per-node timeout（收进漏斗）', () => {
    // Before RFC-115 each runTask({...}) hand-spread defaultPerNodeTimeoutMs;
    // now runtimeConfigOpts injects it, so the only remaining textual occurrence
    // of the deps spread is INSIDE runtimeConfigOpts itself, and the retryNode
    // `opts.deps.*` variant is gone entirely (Codex F3 single funnel).
    expect(taskSrc).not.toContain('defaultPerNodeTimeoutMs: opts.deps.defaultPerNodeTimeoutMs')
    const depSpreads =
      taskSrc.match(/defaultPerNodeTimeoutMs: deps\.defaultPerNodeTimeoutMs/g) ?? []
    expect(depSpreads.length).toBe(1) // only the funnel
  })
})
