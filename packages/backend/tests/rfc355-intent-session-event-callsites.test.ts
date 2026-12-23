// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-355 T4b（实现门 r2 findings）—— **确实有人在调 port**。
//
// 为什么这条测试存在：`rfc355-intent-session-events-port.test.ts` 只锁了
// port → broadcaster 那一跳（投影实现把事件原样播出去）。实现门第二路做了变异实验，
// 把 intent 的**六个** `events.publish(...)` 调用点逐个删成 `void`——
// `dispatcher.ts` 四处、`inbound/http/intentSessionRoutes.ts` 两处——**1122 条测试全绿**。
//
// 也就是说「前端从此再也收不到任何会话推送」这个最大号的用户可见回归，当时没有任何
// 东西挡得住；端口化在立项时写的理由（「广播第一次成为可断言的数据」）只兑现了一半。
//
// **覆盖到哪一步（如实记，别让下一个人以为全锁住了）**：本文件的三条驱动的是
// 「创建会话 → 一轮跑完 → archive/reopen」这条主路径，实测把 dispatcher 的
// `turn.started/finished` 或 inbound 的 `emitSessionUpdated` 删空**会红**。
// 仍未覆盖的两处发布点：
//   - `dispatcher.ts` catch 分支里那次 `turn.finished`（一轮 fire 失败时的收尾）；
//   - `dispatcher.ts` 的 `emitSessionUpdated` 在**排队工作集恢复**路径上的调用
//     —— 这一处由 `rfc349-intent-boot-resume-authority.test.ts` 补上了（同批加的）。
// 也就是说四组发布点里三组已有预言力，剩 fire 失败那一组仍是空的。
//
// 这里补上另一半，且**故意走真实生产接线**而不是注入 spy：订阅真实的
// `intentSessionsBroadcaster`、跑真实的 HTTP 路由，于是这条同时证明
// `bootstrap/daemonModules/intent.ts` 里那次 `createIntentSessionWsPublisher()` 装配也是真的接上的
// （注入 spy 的写法证明不了这一点——bootstrap 忘了注入照样绿）。
// RFC-668：订阅改在被测应用自己的 `intentSessions` 主题上（组合根每个应用构造一次、频道表与发布方共用）——仍是生产接线，
// bootstrap 把别的主题交给发布方照样会红。

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { Hono } from 'hono'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { seedBuiltinRuntimes, updateRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type {
  SystemAgentRunOptions,
  SystemAgentRunResult,
} from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'

const DAEMON_TOKEN = 'rfc355-callsites-daemon-token'

// RFC-359 AC-6 —— 原来是**模块级** beforeEach/afterEach + 一个普通 describe。模块级钩子
// 对整文件生效，混两种引擎形态时必错（pre-flight 的 MODULE-LEVEL-HARNESS），所以整段
// 上提进注册面；`intentTestDependencies` 是注册期参数、`stubRun()` 按用例新建，照例走
// 稳定转发闭包。app home 交给作用域（原来自建 `root` 并自己设 `AGENT_WORKFLOW_HOME`）。
let db: PersistenceDb
let app: Hono
let ownerToken: string
let seen: { type: string; sessionId?: string }[]
let unsubscribe: () => void
let currentRunFn: ((opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult>) | undefined

/** 最小可用的 agent 轮次：只回一个 summary 端口，够让一轮跑完。 */
function stubRun(): (opts: SystemAgentRunOptions) => Promise<SystemAgentRunResult> {
  return async (opts) => {
    const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
    return {
      status: 'ok',
      exitCode: 0,
      eventText: `<workflow-output nonce="${nonce}"><port name="summary">ok</port></workflow-output>`,
      stderrTail: '',
      durationMs: 1,
      scratchDir: '/tmp/x',
      scratchRetained: false,
      outputEvidence: emptySystemAgentOutputEvidence(),
    }
  }
}

async function waitFor(until: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (until()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`condition timed out; seen=${JSON.stringify(seen)}`)
}

async function req(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${ownerToken}`)
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  return app.request(path, { ...init, headers })
}

async function createIntentSession(): Promise<string> {
  const response = await req('/api/intent-sessions', {
    method: 'POST',
    body: JSON.stringify({ message: '给我一个会话，用来观测广播' }),
  })
  expect(response.status).toBe(201)
  const body = (await response.json()) as { id: string }
  return body.id
}

describeEachProviderHttpApplication(
  'RFC-355 T4b —— 生产接线确实在播（删掉调用点必须红）',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: null,
    dbVersion: 1,
    tempPrefix: 'rfc355-callsites-',
    intentTestDependencies: {
      runFn: (opts: SystemAgentRunOptions): Promise<SystemAgentRunResult> => {
        if (currentRunFn === undefined) throw new Error('rfc355 runFn not installed')
        return currentRunFn(opts)
      },
    },
  },
  (scope) => {
    beforeEach(async () => {
      db = scope.harness.db
      await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
      await updateRuntime(runtimeRegistryPersistence(db), 'opencode', { model: 'openai/gpt-5' })
      currentRunFn = stubRun()
      const opened = await scope.open()
      app = opened.app
      const owner = await createUser(db, {
        username: 'owner',
        displayName: 'Owner',
        role: 'user',
        password: 'longEnoughPassword',
      })
      ownerToken = (await createSession({ db, userId: owner.id })).token
      seen = []
      const intentSessions = opened.realtimeTopics.intentSessions
      unsubscribe = intentSessions.subscribe(intentSessions.key, (message) => {
        seen.push(message as { type: string; sessionId?: string })
      })
    })

    afterEach(() => {
      unsubscribe()
    })

    test('dispatcher 的轮次事件真的到达广播器（turn.started / turn.finished）', async () => {
      const sessionId = await createIntentSession()
      await waitFor(() => seen.some((event) => event.type === 'intent.turn.finished'))
      const types = seen.filter((event) => event.sessionId === sessionId).map((e) => e.type)
      // 删掉 dispatcher.ts 的 `turn.started` / `turn.finished` 两处 publish ⇒ 这条超时。
      expect(types).toContain('intent.turn.started')
      expect(types).toContain('intent.turn.finished')
    })

    test('路由的 archive / reopen 真的播 intent.session.updated', async () => {
      const sessionId = await createIntentSession()
      await waitFor(() => seen.some((event) => event.type === 'intent.turn.finished'))
      seen.length = 0

      for (const action of ['archive', 'reopen'] as const) {
        const response = await req(`/api/intent-sessions/${sessionId}/${action}`, {
          method: 'POST',
        })
        expect(response.status).toBe(200)
      }
      // 删掉 inbound 的 `emitSessionUpdated` ⇒ 这条红。
      expect(
        seen.filter(
          (event) => event.type === 'intent.session.updated' && event.sessionId === sessionId,
        ).length,
      ).toBeGreaterThanOrEqual(2)
    })

    test('广播的 ownerUserId 是会话归属人——前端按它过滤，错了等于推给别人', async () => {
      const sessionId = await createIntentSession()
      await waitFor(() => seen.some((event) => event.type === 'intent.turn.finished'))
      const owners = new Set(
        seen
          .filter((event) => event.sessionId === sessionId)
          .map((event) => (event as { ownerUserId?: string }).ownerUserId),
      )
      expect(owners.size).toBe(1)
      expect([...owners][0]).toBeTruthy()
    })
  },
)
