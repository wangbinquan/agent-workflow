// RFC-333 — executable inventory of the completed human-gate cutover. No
// skipped/todo witness is checked in: route-owned resume and compatibility
// failure branches must remain absent from production source.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as ts from 'typescript'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'

const ROOT = resolve(import.meta.dir, '..', '..', '..')

function read(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8')
}

function parse(relativePath: string, source = read(relativePath)): ts.SourceFile {
  return ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function callName(expression: ts.LeftHandSideExpression): string | null {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  return null
}

function calls(
  relativePath: string,
  source = read(relativePath),
): Array<{
  name: string
  position: number
}> {
  const file = parse(relativePath, source)
  const found: Array<{ name: string; position: number }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression)
      if (name !== null) found.push({ name, position: node.getStart(file) })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function declaredFunction(relativePath: string, name: string): string {
  const source = read(relativePath)
  const file = parse(relativePath, source)
  let match: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) match = node
    if (match === undefined) ts.forEachChild(node, visit)
  }
  visit(file)
  if (match === undefined) throw new Error(`${relativePath}: function ${name} not found`)
  return match.getText(file)
}

function countNamedCalls(relativePath: string, name: string, source?: string): number {
  return calls(relativePath, source).filter((call) => call.name === name).length
}

function toolBlock(name: string): string {
  // RFC-672: the three human-gate tools are Collaboration's (they moved out of platform/mcp/tools.ts).
  const source = read('packages/backend/src/modules/collaboration/inbound/mcp/gateTools.ts')
  const marker = `name: '${name}'`
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`MCP tool ${name} not found`)
  const next = source.indexOf("\n  defineMcpTool({\n    name: '", start + marker.length)
  return source.slice(start, next < 0 ? source.length : next)
}

describe('RFC-333 T2 current human-gate inventory', () => {
  const routes = [
    {
      file: 'packages/backend/src/modules/collaboration/inbound/http/reviewRoutes.ts',
      command: 'submitDecision',
      path: "path: '/api/reviews/:nodeRunId/decision'",
      tool: 'submit_review',
      toolPath: 'ctx.operations.reviewSubmit({',
    },
    {
      file: 'packages/backend/src/modules/collaboration/inbound/http/clarifyRoutes.ts',
      command: 'submitDecision',
      path: "path: '/api/clarify/:nodeRunId/answers'",
      tool: 'answer_clarify',
      toolPath: 'ctx.operations.clarifyAnswer({',
    },
    {
      file: 'packages/backend/src/modules/collaboration/inbound/http/taskQuestionRoutes.ts',
      command: 'dispatch',
      path: "path: '/api/tasks/:id/questions/dispatch'",
      tool: 'dispatch_task_questions',
      toolPath: 'ctx.operations.taskQuestionsDispatch({',
    },
  ] as const

  test('each route calls one public domain command and owns zero resumeTask calls', () => {
    const inventory = routes.map(({ file, command }) => ({
      file,
      commandCalls: countNamedCalls(file, command),
      directResumeCalls: countNamedCalls(file, 'resumeTask'),
    }))

    expect(inventory).toEqual(
      routes.map(({ file }) => ({
        file,
        commandCalls: 1,
        directResumeCalls: 0,
      })),
    )
    expect(inventory.every((row) => row.directResumeCalls === 0)).toBe(true)
  })

  test('the AST inventory ignores prose/type references and turns red if direct resume is restored', () => {
    const file = 'packages/backend/src/modules/collaboration/inbound/http/reviewRoutes.ts'
    const source = read(file)
    const mutated = `${source}\nresumeTask()`
    expect(countNamedCalls(file, 'resumeTask', source)).toBe(0)
    expect(countNamedCalls(file, 'resumeTask', mutated)).toBe(1)
  })

  test('REST and named MCP tools still map one-to-one onto the three current commands', () => {
    for (const route of routes) {
      const routeSource = read(route.file)
      expect(routeSource).toContain(route.path)
      expect(toolBlock(route.tool)).toContain(route.toolPath)
    }
  })

  test('all three paths expose durable receipts and no optional resume failure branch', () => {
    for (const route of routes) {
      const source = read(route.file)
      expect(source).toContain('receipt:')
      expect(source).not.toContain('resumeFailure')
    }

    for (const file of [
      'packages/frontend/src/routes/reviews.detail.tsx',
      'packages/frontend/src/routes/clarify.detail.tsx',
      'packages/frontend/src/components/tasks/TaskQuestionList.tsx',
    ]) {
      expect(read(file)).not.toContain('resumeFailedAfterSubmit')
    }
  })
})

describe('RFC-333 human-gate open/park cutover inventory', () => {
  test('T6 review target: complete preparation precedes one TaskParkTx and post-commit finalization', () => {
    // RFC-687: the dispatch is application's use case; it parks through the human-gate park port (RFC-684), whose one
    // implementation is the clarify round store's `parkPreparedHumanGate` call.
    const dispatch = declaredFunction(
      'packages/backend/src/modules/collaboration/application/review/reviewDispatch.ts',
      'dispatchReviewNodeUnlocked',
    )
    const callInventory = calls('review-dispatch-snippet.ts', dispatch)
    const count = (name: string): number =>
      callInventory.filter((candidate) => candidate.name === name).length

    expect(count('prepareReviewGateOpen')).toBe(1)
    expect(count('park')).toBe(1)
    expect(count('parkPreparedHumanGate')).toBe(0)
    expect(count('finalizeCommittedHumanGate')).toBe(1)
    expect(count('setTaskStatus')).toBe(0)
    expect(count('submitTaskContinuationInTransaction')).toBe(0)
    expect(dispatch).toContain('await dependencies.park.park({')
    expect(
      countNamedCalls(
        'packages/backend/src/modules/collaboration/infrastructure/clarify/roundStore.ts',
        'parkPreparedHumanGate',
      ),
    ).toBe(1)

    const position = (name: string): number =>
      callInventory.find((candidate) => candidate.name === name)!.position
    const prepare = position('prepareReviewGateOpen')
    const park = position('park')
    const finalize = position('finalizeCommittedHumanGate')
    expect(prepare).toBeLessThan(park)
    expect(park).toBeLessThan(finalize)

    const participant = declaredFunction(
      'packages/backend/src/modules/collaboration/infrastructure/humanGateOpenParticipant.ts',
      'projectReviewGateOpen',
    )
    expect(participant).toContain('nodeRunMint.mint({')
    expect(participant).toMatch(
      /(?:\.insert\(\s*docVersions\s*\)|\binsertOne\([^,]+,\s*docVersions\s*,)/,
    )
    // RFC-654: the gate-opened text event goes through task-execution's in-transaction participant.
    expect(participant).toContain('textEvents.appendTextEvent({')

    const parkCommand = read(
      'packages/backend/src/modules/task-execution/application/parkTaskAtHumanGate.ts',
    )
    expect(parkCommand).toContain('return await persistence.parkPrepared({')
    // RFC-359 W4-D25：停靠原子只剩一份，两个引擎共用；顺序判据照旧——先消费门、再跃迁任务、
    // 最后在提交后发事件。
    const lifecycle = read(
      'packages/backend/src/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence.ts',
    )
    expect(lifecycle.indexOf('consumePreparedGateTx({')).toBeLessThan(
      lifecycle.indexOf('transitionHumanGateTask(tx, {'),
    )
    expect(lifecycle.indexOf('transitionHumanGateTask(tx, {')).toBeLessThan(
      lifecycle.indexOf('publishCommittedEventsAfterCommit(this.db, result.eventRefs)'),
    )
    for (const retired of [
      'packages/backend/src/modules/task-execution/infrastructure/sqliteHumanGateTaskLifecyclePersistence.ts',
      'packages/backend/src/modules/task-execution/infrastructure/postgresqlHumanGateTaskLifecyclePersistence.ts',
      'packages/backend/src/modules/collaboration/infrastructure/sqliteHumanGateOpenParticipant.ts',
      'packages/backend/src/modules/collaboration/infrastructure/postgresqlHumanGateOpenParticipant.ts',
    ]) {
      expect(() => read(retired)).toThrow()
    }
  })

  test('T7 clarify target: complete preparation precedes one TaskParkTx and committed projection', () => {
    // RFC-684: the round open is collaboration's application use case; it parks through the human-gate park port, whose
    // implementation (the round store) calls task-execution's `parkPreparedHumanGate` exactly once.
    const create = declaredFunction(
      'packages/backend/src/modules/collaboration/application/clarify/openRound.ts',
      'createClarifyRound',
    )
    const callInventory = calls('clarify-create-snippet.ts', create)
    const count = (name: string): number =>
      callInventory.filter((candidate) => candidate.name === name).length

    expect(count('prepareClarifyGateOpen')).toBe(1)
    expect(count('park')).toBe(1)
    expect(count('parkPreparedHumanGate')).toBe(0)
    expect(
      countNamedCalls(
        'packages/backend/src/modules/collaboration/infrastructure/clarify/roundStore.ts',
        'parkPreparedHumanGate',
      ),
    ).toBe(1)
    expect(count('mintNodeRun')).toBe(0)
    expect(count('transitionNodeRunStatus')).toBe(0)
    expect(count('dbTxSync')).toBe(0)
    expect(count('withTaskExecutionWrite')).toBe(0)
    expect(count('setTaskStatus')).toBe(0)

    const position = (name: string): number =>
      callInventory.find((candidate) => candidate.name === name)!.position
    const prepare = position('prepareClarifyGateOpen')
    const park = position('park')
    expect(prepare).toBeGreaterThanOrEqual(0)
    expect(park).toBeGreaterThan(prepare)
    expect(position('roundById')).toBeGreaterThan(park)
    expect(create).not.toContain('broadcastSelfCreated(')
    expect(create).not.toContain('broadcastCrossCreated(')

    const participant = declaredFunction(
      'packages/backend/src/modules/collaboration/infrastructure/humanGateOpenParticipant.ts',
      'projectClarifyGateOpen',
    )
    expect(participant).toContain('nodeRunMint.mint({')
    expect(participant).toMatch(
      /(?:\.insert\(\s*clarifyRounds\s*\)|\binsertOne\([^,]+,\s*clarifyRounds\s*,)/,
    )
    expect(participant).toMatch(
      /(?:\.insert\(\s*taskQuestions\s*\)|\binsertOne\([^,]+,\s*taskQuestions\s*,)/,
    )
    // RFC-654: the gate-opened text event goes through task-execution's in-transaction participant.
    expect(participant).toContain('textEvents.appendTextEvent({')
    expect(
      countNamedCalls(
        'packages/backend/src/modules/collaboration/infrastructure/humanGateOpenParticipant.ts',
        'appendHumanGateOpenedCommittedEvent',
      ),
    ).toBe(2)
    expect(
      read(
        'packages/backend/src/modules/task-execution/infrastructure/humanGateTaskLifecyclePersistence.ts',
      ),
    ).toContain('publishCommittedEventsAfterCommit(this.db, result.eventRefs)')
  })

  test('T7 new rounds project eager questions while historical lazy reconciliation remains', () => {
    // RFC-683: the seal's transaction body is application's; its session reconciles through the shared helper.
    const seal = read('packages/backend/src/modules/collaboration/application/clarify/sealRound.ts')
    const sealStore = read(
      'packages/backend/src/modules/collaboration/infrastructure/clarify/sealStore.ts',
    )
    // RFC-688: the entries' write protocol left the board for its own infrastructure file.
    const questions = read(
      'packages/backend/src/modules/collaboration/infrastructure/questions/taskQuestionEntries.ts',
    )
    const participant = read(
      'packages/backend/src/modules/collaboration/infrastructure/humanGateOpenParticipant.ts',
    )
    expect(participant).toMatch(
      /(?:\.insert\(\s*taskQuestions\s*\)|\binsertOne\([^,]+,\s*taskQuestions\s*,)/,
    )
    expect(seal).toContain('await session.reconcileRoundEntries({')
    expect(sealStore).toContain('return reconcileRoundEntriesTx(tx, round)')
    expect(questions).toContain('export async function reconcileRoundEntriesTx(')
  })

  test('T7 manual questions persist one operation and defer active-owner park to settle', () => {
    // RFC-688: the board's manual question creation is collaboration's application use case.
    const create = declaredFunction(
      'packages/backend/src/modules/collaboration/application/questions/taskQuestionBoard.ts',
      'createManualTaskQuestion',
    )
    const createCalls = calls('manual-question-create-snippet.ts', create)
    expect(
      createCalls.filter((candidate) => candidate.name === 'createManualQuestionOpen'),
    ).toHaveLength(1)
    expect(createCalls.filter((candidate) => candidate.name === 'dbTxSync')).toHaveLength(0)
    expect(create).not.toContain('insert(taskQuestions)')

    // RFC-359 W4-D26：写面只剩一份中立实现，记账走中立 journal（不再各写一套）。RFC-688：打开的判定与拼装是
    // application 的用例，写面只剩存储——会话成员各为一次 journal / 插入调用。
    const creation = read(
      'packages/backend/src/modules/collaboration/infrastructure/manualQuestionOpenWriter.ts',
    )
    expect(creation).toContain('journal.beginTx({ tx, ...begin })')
    expect(creation).toContain('insertOne(tx, taskQuestions, question)')
    expect(creation).toContain('journal.markPreparedTx({ tx, ...prepared })')
    const open = read(
      'packages/backend/src/modules/collaboration/application/createManualQuestionOpen.ts',
    )
    expect(open).toContain('await session.beginOperation({')
    expect(open).toContain('await session.insertQuestion(question)')
    expect(open).toContain('await session.markOperationPrepared({')

    // RFC-408: the task control plane moved to engine/task/ — the claim-time settle is in runTask.ts,
    // the post-drive settlement in taskSettlement.ts.
    const engine = [
      read('packages/backend/src/modules/task-execution/engine/task/runTask.ts'),
      read('packages/backend/src/modules/task-execution/engine/task/taskSettlement.ts'),
    ].join('\n')
    // Whitespace-tolerant: prettier wraps the longer `ports.persistence.…` receivers differently.
    expect(engine.match(/humanGateLifecycle\.settleManualQuestionParks\(\s*\{/g)).toHaveLength(4)
    expect(
      engine.match(/humanGateLifecycle\.trySetWhenNoManualQuestionParks\(\s*\{/g),
    ).toHaveLength(4)
    expect(engine).toContain("if (statusBeforeReviewPark === 'awaiting_human')")
    expect(engine).toContain("reason: 'active-clarify-released-before-review'")
    expect(engine).toContain('task review outcome yielded to a durable manual question')

    // 「有意等待任务 owner 的 manual-question 操作不被恢复认领」这条判据现在只在中立 journal 里。
    const journal = read(
      'packages/backend/src/modules/collaboration/infrastructure/humanGateOperationJournal.ts',
    )
    expect(journal).toContain(
      "ne(collaborationGateOperations.operationKind, 'manual-question-open')",
    )
  })
})

describe('RFC-333 T2 canonical continuation authority lock', () => {
  test('the canonical continuation authority stays the one RFC-328 admission', () => {
    // RFC-478: services/task.ts is gone; the files that inherited its content stand in for it.
    const task = readTaskServiceSuccessors()
    const participants = read('packages/backend/src/modules/task-execution/public/participants.ts')
    const admission = read(
      'packages/backend/src/modules/task-execution/infrastructure/taskContinuationAdmission.ts',
    )
    // RFC-359 moved the legacy resume helper's admission onto the neutral twin
    // (`submitTaskContinuationInTransaction`); RFC-387 left dynamic resume as its sole test-only caller.
    // RFC-424 deleted that test-only resume admission: services/task.ts submits no continuation at all.
    // RFC-480: no other module named the public alias, so it left public/participants; the module's own
    // participants take the one admission from its definition.
    expect(task).not.toContain('submitTaskContinuationInTransaction')
    expect(task).not.toContain("intentKind: 'gate-continuation'")
    expect(participants).not.toMatch(/\bsubmitTaskContinuation(?:InTransaction)?\b/)
    expect(admission).toContain('export async function submitTaskContinuation(')
    // RFC-733: the application-level pass-through (`submitTaskContinuation.ts`, two test callers) is gone; every production
    // continuation — resume, repository preparation retry, gate decision, task room — reaches this one admission.
    const callers = [
      'packages/backend/src/modules/task-execution/infrastructure/taskContinuationStore.ts',
      'packages/backend/src/modules/task-execution/infrastructure/taskDecisionParticipant.ts',
      'packages/backend/src/modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts',
    ]
    for (const caller of callers)
      expect([caller, /\bsubmitTaskContinuation\(tx, /.test(read(caller))]).toEqual([caller, true])
  })
})
