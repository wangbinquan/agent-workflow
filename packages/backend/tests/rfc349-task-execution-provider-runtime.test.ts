import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { REPAIR_OPTION_IDS } from '@agent-workflow/shared'

const backend = resolve(import.meta.dir, '..', 'src')
const read = (path: string): string => readFileSync(resolve(backend, path), 'utf8')

describe('RFC-349 TaskExecution selected-provider runtime', () => {
  test('PostgreSQL repair owns the complete option matrix without SQLite or Collaboration rows', () => {
    // RFC-675: the use case (application), its rules (domain) and its statements (the store), read together.
    const source = [
      'modules/task-execution/application/taskRepair.ts',
      'modules/task-execution/domain/repairOptions.ts',
      'modules/task-execution/infrastructure/taskRepairStore.ts',
    ]
      .map(read)
      .join('\n')

    for (const ids of Object.values(REPAIR_OPTION_IDS)) {
      for (const id of ids) expect(source).toContain(`'${id}'`)
    }
    expect(source).toContain('createTaskRepairOperations')
    expect(source).toContain('TaskClarifyRepairPort')
    expect(source).toContain('TaskReviewRepairPort')
    expect(source).toContain('CollaborationRuntimeMechanics')
    expect(source).not.toContain("from '@/platform/persistence/sqlite/databaseClient'")
    expect(source).not.toContain('clarifyRounds')
    expect(source).not.toContain('docVersions')
    expect(source).not.toContain('sqlite')
  })

  test('route composition constructs the owner-native repair face instead of accepting one', () => {
    // RFC-359 AC-1（第 13 刀）改锚：本条钉的是**装配**（工厂自己造修复面，而不是收一个进来）。
    // 两个 provider 绑定合成一个中立工厂之后，装配就住在共用实现里——两个引擎共用这一条。
    // RFC-682: the factory is task-execution's application and takes the repair store as a port; the composition
    // builds the store on the route's handle.
    const source = read('modules/task-execution/application/taskRoutes/taskRouteOperations.ts')
    const composition = read('modules/task-execution/composition/taskRouteOperations.ts')
    expect(source).toContain('createTaskRepairOperations({')
    expect(source).toContain('store: dependencies.repairStore,')
    expect(composition).toContain('repairStore: createTaskRepairStore(dependencies.db),')
    expect(source).toContain('repairOptions: (input) => repairs.repairOptions(input)')
    // RFC-722: the route operation logs the repair (`task.repair`) around the factory's repair.
    expect(source).toContain(
      "applyRepair: (input) =>\n      logged('task.repair', input.context, input.taskId, () => repairs.applyRepair(input)),",
    )
    for (const text of [source, composition]) {
      expect(text).not.toContain('dependencies.repairs')
      expect(text).not.toContain('@/platform/persistence/sqlite')
    }
  })

  test('provider session owns restartable task writers and late route composition', () => {
    const provider = read('modules/task-execution/composition/providerRuntime.ts')
    // RFC-418: the loops and the session control moved to application.
    const background = read('modules/task-execution/application/providerBackground.ts')

    expect(provider).toContain('routes: (')
    expect(provider).toContain('TaskExecutionProviderRouteContext')
    const collaboration = read('modules/collaboration/composition.ts')
    const bootstrap = read('bootstrap/daemonModules/taskExecution.ts')
    expect(collaboration).toContain('createClarifyRepairParticipant(db)')
    // RFC-482: the review repair participant reaches task-execution's factories through the bindings.
    expect(collaboration).toContain('createReviewRepairParticipant(db, taskExecutionParticipants)')
    expect(bootstrap).toContain(
      'collaborationRepair: composeCollaborationRepairPorts(db, closure.taskExecutionParticipants)',
    )
    expect(provider).toContain('...dependencies.collaborationRepair')
    expect(provider).toContain('composeTaskExecutionProviderBackground({')

    for (const loop of ['auto-repair', 'heartbeat-kill', 'orphan-reconcile', 'scheduled-task']) {
      expect(background).toContain(`name: '${loop}'`)
    }
    // RFC-371 v2: usage is written by the call itself; no background usage loop remains.
    expect(background).not.toContain(`name: 'observation-usage'`)
    expect(background).toContain('await Promise.all(loops.map((loop) => loop.pause()))')
    expect(background).toContain('runtime.module.pause(')
    expect(background).toContain('await Promise.all(loops.map((loop) => loop.stop()))')
    expect(background).toContain('runtime.module.dispose(')
    expect(background).not.toContain('void runDueSchedulesOnce')
  })

  test('task transport fails closed when any selected-provider dependency is absent', () => {
    const route = read('modules/task-execution/inbound/http/taskRoutes.ts')
    // RFC-588: the workspace-insight endpoints and their two checks moved to that module's task binding.
    const insight = read('modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes.ts')
    for (const [source, code] of [
      [route, 'task-route-operations-not-composed'],
      [route, 'task-workspace-queries-not-composed'],
      // RFC-453: the code workspace, repository workspace and code-review selections are required parameters of
      // `composeTaskWorkspaceInsight`; the route fails closed on the composed surface and on the narrative gate.
      [insight, 'task-workspace-insight-not-composed'],
      [insight, 'task-change-narrative-not-composed'],
      // RFC-452: the recovery operations and the startup-inventory content (RFC-370 M2: read through the selected
      // owner) are required parameters of `composeTaskDiagnostics` now — RFC-359 W1-T1: "not composed" is not
      // representable there — so the route fails closed on the composed surface instead.
      [route, 'task-diagnostics-not-composed'],
    ] as const) {
      expect(source).toContain(`throw new Error('${code}')`)
    }
  })

  test('workgroup host ledger delegates Collaboration projection on the reserved transaction', () => {
    const adapter = read('modules/task-execution/infrastructure/workgroupHostLedgerParticipant.ts')
    const composition = read('modules/task-execution/composition/workgroupHostLedger.ts')

    expect(adapter).toContain('WorkgroupTaskRoomClarifyParticipantInTx')
    expect(adapter).toContain('clarify.loadProjection(taskId)')
    expect(adapter).not.toContain('clarifyRounds')
    expect(composition).toContain('input.collaboration.inTransaction(transaction)')
  })

  // RFC-359 AC-1（第 12 刀）：参与者已合一成一份中立实现，两个组合根绑各自的端口。
  // 这条判据原本读 PG 那份适配器，现在读合一后的那一份——铸造机由谁选、工作组资源面从哪来，
  // 两个引擎问的是同一份源码。
  test('child launch is owner-native and selected inside the shared participant factory', () => {
    // RFC-695: the child launch is an application use case over the launch store; the assertions read both.
    const adapter =
      read('modules/task-execution/application/launch/childTaskLaunch.ts') +
      read('modules/task-execution/infrastructure/taskLaunchStore.ts')
    const participants = read(
      'modules/task-execution/infrastructure/taskExecutionRuntimeParticipants.ts',
    )
    const provider = read('modules/task-execution/composition/providerRuntime.ts')
    const port = read('modules/task-execution/application/ports/childExecutionLaunchOperations.ts')

    expect(adapter).toContain('createChildExecutionLaunchOperations')
    expect(adapter).toContain('withSerializableTaskExecution')
    const creation = read('modules/task-execution/infrastructure/taskCreationParticipant.ts')
    expect(adapter).toContain('createTaskCreationParticipantInTx(')
    expect(creation).toContain('insertOne(tx, tables.tasks,')
    expect(creation).toContain('tx.insert(tables.taskRepositoryMounts)')
    for (const write of [
      'insertOne(tx, taskExecutionIntents,',
      'appendTaskCreatedCommittedEvent',
    ]) {
      expect(adapter).toContain(write)
    }
    expect(creation).toContain('insertOne(tx, tables.workgroupTaskState,')
    expect(adapter).toContain('.update(workgroupTaskState)')
    expect(adapter).toContain('await dependencies.publishAfterCommit(')
    expect(adapter).toContain('publishCommittedEventsAfterCommit(input.db, eventRefs)')
    expect(adapter).toContain("completionMode: 'background'")
    expect(adapter).toContain('dependencies.workgroup.loadExistingAgentIds')
    expect(adapter).toContain('dependencies.workgroup.integrity.assertUsable')
    expect(adapter).not.toContain('ensureHostWorkflow')
    expect(adapter).toContain("prepared.subject.subject.kind === 'workflow'")
    expect(adapter).not.toContain('StartTaskSchema.parse')
    expect(adapter).not.toContain("from '@/platform/persistence/sqlite/databaseClient'")
    expect(adapter).not.toContain('createSqliteChildExecutionLaunchOperations')
    expect(port).toContain('readonly frozenWorkflowVersion: number')
    expect(participants).toMatch(
      /createChildExecutionLaunchOperations\(\n\s*createChildExecutionLaunchDependencies\(\{/,
    )
    expect(participants).toContain('childLaunchWorkgroup: ChildWorkgroupLaunchResources')
    expect(participants).not.toContain('readonly childLaunch: ChildExecutionLaunchOperations')
    expect(provider).toContain('childLaunchWorkgroup: dependencies.routeLaunch.workgroup')
  })
})
