import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

function source(path: string): string {
  return /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(ROOT, path), 'utf8')
}

describe('RFC-349 collaboration route operations', () => {
  test('review, question and clarify routes consume the closed participant, not a database', () => {
    // RFC-579: the three routes moved into collaboration's inbound layer and take the port from the module directly.
    for (const path of [
      'src/modules/collaboration/inbound/http/reviewRoutes.ts',
      'src/modules/collaboration/inbound/http/taskQuestionRoutes.ts',
      'src/modules/collaboration/inbound/http/clarifyRoutes.ts',
    ]) {
      const text = source(path)
      expect(text, path).toContain('CollaborationRouteOperations')
      expect(text, path).toContain('operations: CollaborationRouteOperations')
      expect(text, path).not.toContain('operations?: CollaborationRouteOperations')
      expect(text, path).toContain("from '../../application/ports/collaborationRouteOperations'")
      expect(text, path).not.toContain(
        '@/modules/collaboration/application/ports/collaborationRouteOperations',
      )
      expect(text, path).not.toMatch(
        /@\/platform\/persistence\/sqlite\/|@\/server|drizzle-orm|\b(?:AppDeps|DbClient|PostgresqlDatabaseClient)\b|deps\./,
      )
      expect(text, path).toContain('collaboration-route-operations-not-composed')
    }
  })

  test('the application contract is provider-opaque and Promise-shaped', () => {
    const text = source(
      'src/modules/collaboration/application/ports/collaborationRouteOperations.ts',
    )
    expect(text).toContain('export interface CollaborationRouteOperations')
    expect(text).toContain('setSelection(input:')
    expect(text).toContain('createManual(input:')
    expect(text).toContain('saveDraft(input:')
    expect(text).not.toMatch(
      /@\/platform\/persistence\/sqlite\/|drizzle-orm|\b(?:DbClient|DbTxSync|PostgresqlDatabaseClient)\b|bun:sqlite/,
    )
    expect(text.match(/Promise</g)?.length ?? 0).toBeGreaterThanOrEqual(20)
  })

  // RFC-359 W7：这一对适配器已合一。旧断言（两份工厂各自含 reviews:/questions:/clarify:、
  // PG 那份自带 .transaction()/.select()/.insert()/.update() 的原生重写）随
  // `postgresqlCollaborationRouteOperations.ts` 一并退役——2026-09-07 的双引擎对拍
  // （`rfc359-w7-collaboration-route-conformance.test.ts`）照出那份重写的两处真实分叉：
  // `reviews.setSelection` / `clarify.saveDraft` 跑在裸 `db.transaction` 上、不可重入，
  // 外层事务回滚带不走它们的写。正典是被转发的中立实现。
  test('路由持久化面只有一个工厂，且不含任何 provider 分叉', () => {
    const factory = source(
      'src/modules/collaboration/infrastructure/collaborationRouteOperations.ts',
    )
    for (const group of ['reviews:', 'questions:', 'clarify:']) {
      expect(factory).toContain(group)
    }
    expect(factory).toContain('createCollaborationRouteOperations')
    expect(factory).toContain('PersistenceDb')
    expect(factory).not.toMatch(
      /\bPostgresqlDatabaseClient\b|\bDbClient\b|\$provider|'postgresql'|'sqlite'/,
    )
    // 保留命令调用时才载入业务实现的惰性时机。RFC-686: the reviews load the one entry that binds the use cases.
    expect(factory).toContain("() => import('./review/reviewRouteEntry')")
    expect(() =>
      source('src/modules/collaboration/infrastructure/postgresqlCollaborationRouteOperations.ts'),
    ).toThrow()
    expect(() =>
      source('src/modules/collaboration/infrastructure/sqliteCollaborationRouteOperations.ts'),
    ).toThrow()
  })

  test('封存时的任务生命周期参与者与草稿投影仍由装配点注入', () => {
    const composition = source(
      'src/modules/collaboration/composition/collaborationRouteOperations.ts',
    )
    const publisher = source(
      'src/modules/collaboration/infrastructure/collaborationClarifyDraftEventPublisher.ts',
    )
    expect(composition).toContain('composeCollaborationRouteOperations')
    expect(composition).toContain('composeCollaborationRouteOperations')
    expect(composition).toContain('context: CollaborationRouteContext')
    expect(composition).toContain('bindCollaborationRouteContext')
    // RFC-669: on the application's task topic the composition is handed.
    expect(composition).toContain('createCollaborationClarifyDraftEventPublisher(input.realtime)')
    expect(publisher).toContain('realtime.publish(input.taskId')
    expect(publisher).toContain("type: 'clarify.draft.updated'")
    // 持久化实现不再直接够全局广播器：草稿事件走注入的 publisher。
    const factory = source(
      'src/modules/collaboration/infrastructure/collaborationRouteOperations.ts',
    )
    expect(factory).toContain('draftEvents: input.clarifyDraftEvents')
    expect(factory).not.toContain('taskBroadcaster')
  })

  test('SQLite daemon composition wires every collaboration decision port without a root cycle', () => {
    const daemon = source('src/bootstrap/daemonApplication.ts')
    expect(daemon).toContain('composeDaemonTaskExecutionModules({')
    const start = source('src/bootstrap/daemonModules/taskExecution.ts')
    const root = source('src/modules/collaboration/composition.ts')
    const composition = source('src/modules/collaboration/composition/decisionCommands.ts')

    for (const factory of [
      'createReviewDecisionCommand',
      'createQuestionDispatchCommand',
      'createClarifyDecisionCommand',
    ]) {
      expect(start).toContain(factory)
      expect(composition).toContain(`export { ${factory} }`)
      expect(root).not.toContain(`export { ${factory} }`)
    }
    // RFC-735: the daemon builds one context with all three commands; the per-command builders beside them are gone.
    const context = start.slice(start.indexOf('createCollaborationCommandContext({'))
    expect(context).toContain('reviewDecisions: createReviewDecisionCommand')
    expect(context).toContain('questionDispatches: createQuestionDispatchCommand')
    expect(context).toContain('clarifyDecisions: createClarifyDecisionCommand')

    for (const path of [
      'src/modules/collaboration/infrastructure/reviewDecisionCommand.ts',
      'src/modules/collaboration/infrastructure/questionDispatchCommand.ts',
      'src/modules/collaboration/infrastructure/clarifyDecisionCommand.ts',
    ]) {
      const text = source(path)
      expect(text, path).not.toContain('@/services/humanGateComposition')
      expect(text, path).toContain('await import(')
    }
  })
})
