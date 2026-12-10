import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const sourceRoot = resolve(import.meta.dir, '../src')
const read = (path: string): string =>
  /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(sourceRoot, path), 'utf8')

// RFC-678 (RFC-294 S17 batch 12, entry G): the room — its persistence, commands, queries, contracts, route binding and MCP
// tools — moved from resource-catalog into task-execution with its four tables; these locks follow it there.
describe('RFC-345 task-scoped Workgroup room provider boundary', () => {
  test('the route consumes one required closed module binding', () => {
    const route = read('modules/task-execution/inbound/http/workgroupTaskRoutes.ts')
    expect(route).toContain('readonly module: WorkgroupTaskRoomModule')
    expect(route).toContain('readonly authorityFor: (actor: Actor) => WorkgroupOperationContext')
    expect(route).not.toContain('AppDeps')
    expect(route).not.toContain('DbClient')
    expect(route).not.toContain('@/services/workgroup/')
    expect(route).not.toContain('buildWorkgroupTaskActions')
  })

  test('the public contract is closed and provider clients remain private', () => {
    const types = read('modules/resource-catalog/public/types.ts')
    const operations = read('modules/resource-catalog/public/operations.ts')
    // RFC-580: the room's closed envelopes and its route module moved into the task-room contracts with the binding.
    const room = read('modules/task-execution/application/workgroup/taskRoomContracts.ts')
    expect(types).toContain("readonly kind: 'json-body'")
    expect(room).toContain("readonly kind: 'json-body'")
    expect(room).toContain("readonly kind: 'json-document'")
    expect(room).toContain('export interface WorkgroupTaskRoomModule')
    expect(types).not.toContain("readonly kind: 'json-document'")
    expect(operations).not.toContain('export interface WorkgroupTaskRoomModule')
    for (const source of [types, operations, room]) {
      expect(source).not.toContain('PostgresqlDatabaseClient')
      expect(source).not.toContain('DbClient')
    }
  })

  test('两个 provider 各自的任务房实现已退役，只剩一份中立实现', () => {
    // RFC-359 W4-D19b —— 合一前 SQLite 走 legacy 引擎上的薄驱动、PostgreSQL 走原生实现；
    // 现在两个 bootstrap 装的是同一份 `composeWorkgroupTaskRoom`。
    for (const retired of [
      'sqliteWorkgroupTaskRoom',
      'postgresqlWorkgroupTaskRoom',
      'postgresqlWorkgroupTaskRoomCommands',
      'postgresqlWorkgroupTaskRoomQueries',
    ]) {
      expect(() => read(`modules/resource-catalog/infrastructure/${retired}.ts`)).toThrow()
    }
    for (const moved of [
      'composition/workgroupTaskRoom',
      'infrastructure/workgroupTaskRoom',
      'infrastructure/workgroupTaskRoomCommands',
      'infrastructure/workgroupTaskRoomQueries',
    ]) {
      expect(() => read(`modules/resource-catalog/${moved}.ts`)).toThrow()
    }
    // RFC-679: the use cases left task-execution's infrastructure for its application (no forwarder left behind).
    for (const moved of [
      'workgroupTaskRoomCommands',
      'workgroupTaskRoomQueries',
      'workgroupTaskSubmission',
    ]) {
      expect(() => read(`modules/task-execution/infrastructure/${moved}.ts`)).toThrow()
    }
    const composition = read('modules/task-execution/composition/workgroupTaskRoom.ts')
    expect(composition).toContain('export function composeWorkgroupTaskRoom(')
    expect(composition).not.toContain('composeSqliteWorkgroupTaskRoom')
    expect(composition).not.toContain('composePostgresqlWorkgroupTaskRoom')
    expect(
      read('bootstrap/daemonHttpComposition.ts').match(/composeWorkgroupTaskRoom\(\{/g),
    ).toHaveLength(1)
    for (const bootstrap of ['bootstrap/daemonApplication.ts', 'bootstrap/daemonApplication.ts']) {
      expect(read(bootstrap)).toContain('composeProviderAppComposition({')
      expect(read(bootstrap)).not.toContain('composeWorkgroupTaskRoom({')
    }
  })

  test('房间拥有自己的行，并在同一笔事务里接上 TaskExecution 参与者', () => {
    // RFC-679: the adapter is the transaction runner and the room session; the use cases (and the visible-task load) are
    // the room's application.
    const adapter = read('modules/task-execution/infrastructure/workgroupTaskRoom.ts')
    const load = read('modules/task-execution/application/workgroup/taskRoomLoad.ts')
    const commands = read('modules/task-execution/application/workgroup/taskRoomCommands.ts')
    const queries = read('modules/task-execution/application/workgroup/taskRoomQueries.ts')
    const composition = read('modules/task-execution/composition/workgroupTaskRoom.ts')

    expect(adapter).toContain('withTaskExecutionSerializable')
    expect(adapter).toContain('taskParticipantFactory.inTransaction(transaction)')
    expect(adapter).toContain('createWorkgroupTaskRoomSession(transaction')
    expect(load).toContain('participant.loadVisible')
    expect(commands).toContain('loadVisibleTask(room, participant')
    expect(commands).toContain('participant.replaceConfig')
    expect(commands).toContain('participant.dismissOpenClarifyParksForAutonomous')
    expect(commands).toContain('participant.continueTask')
    expect(commands).toContain('participant.failTask')
    expect(queries).toContain('participant.listVisibleActive')
    expect(queries).toContain('participant.loadClarifyProjection')
    expect(queries).toContain('participant.listHostRuns')
    expect(composition).toContain('createWorkgroupTaskRoomTransactionRunner')

    // The room's four tables are named by the session alone.
    const provider = adapter
    for (const source of [load, commands, queries])
      expect(source).not.toMatch(/workgroup(?:Assignments|Messages|TaskState|MemberCursors)\b/)
    for (const ownedTable of [
      'workgroupAssignments',
      'workgroupMessages',
      'workgroupTaskState',
      'workgroupMemberCursors',
    ]) {
      expect(provider).toContain(ownedTable)
    }
    // 逐文件取自己的 schema 导入块：在三份源码**拼接**后再匹配，`import {` 到
    // `} from '@/db/schema'` 之间会跨文件贪婪吞进整段正文，正文里出现「tasks」这个词
    // （哪怕只是注释）就会被误判成导入了 tasks 表（2026-09-06 实撞）。
    const schemaImportsOf = (source: string): string =>
      source.match(/import \{[^}]*\} from '@\/db\/schema'/gu)?.join('\n') ?? ''
    const schemaImports = [adapter, load, commands, queries].map(schemaImportsOf).join('\n')
    for (const foreignTable of [
      'clarifyRounds',
      'nodeRuns',
      'taskCollaborators',
      'taskNodeClarifyDirectives',
      'tasks',
      'users',
    ]) {
      expect(schemaImports).not.toMatch(new RegExp(`\\b${foreignTable}\\b`))
    }
    expect(provider).not.toContain('/legacy/')
    expect(provider).not.toContain('createSqliteWorkgroupTaskRoomDriver')
    // 房间不认识数据库品牌：客户端类型只有中立那一个。
    for (const source of [adapter, load, commands, queries]) {
      expect(source).not.toContain('PostgresqlDatabaseClient')
      expect(source).not.toContain('DbClient')
    }
  })

  test('路由行为全部走注入的封闭接缝', () => {
    const adapter = read('modules/task-execution/infrastructure/workgroupTaskRoom.ts')
    expect(adapter).toContain('WorkgroupTaskRoomAgentVisibilityInTx')
    // RFC-504: the collaborator port interfaces live in application; RFC-678: task-execution's room ports. RFC-679: the
    // commands' dependencies (broadcast, continuation driver) are declared with the ports; the adapter's composition
    // input extends them.
    const ports = read('modules/task-execution/application/ports/workgroupTaskRoom.ts')
    expect(ports).toContain('findActiveUserIds')
    expect(ports).toContain('validateGenerated')
    expect(ports).toContain('resolveAddedAgents')
    expect(ports).toContain('readonly broadcast:')
    expect(ports).toContain('readonly activeUsers: WorkgroupTaskRoomActiveUserDirectory')
    expect(ports).toContain('readonly dynamicWorkflow: WorkgroupTaskRoomDynamicWorkflowOperations')
    expect(adapter).toContain('extends WorkgroupTaskRoomCommandDependencies')
    // RFC-359 W4-D19b —— 「恢复执行」按部署形态注入：单进程做预检 + 内联驱动，多进程两件皆空操作。
    expect(ports).toContain('WorkgroupTaskRoomContinuationDriver')
    expect(ports).toContain('assertResumable')
    expect(ports).toContain('driveAfterCommit')
    expect(adapter).not.toContain('ResourceCatalogTransaction')
    expect(adapter).not.toContain('PostgresqlCollaborationTransaction')
  })

  test('consumer-zero compatibility facades stay retired', () => {
    for (const facade of ['configActions', 'dwActions', 'room', 'taskActions']) {
      expect(() => read(`services/workgroup/${facade}.ts`)).toThrow()
    }
  })
})
