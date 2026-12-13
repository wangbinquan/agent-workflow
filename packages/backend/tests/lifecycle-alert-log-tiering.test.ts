import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// Locks the boot/periodic lifecycle-scan log tiering introduced when a real
// daemon boot logged `ERROR [lifecycle.invariants] lifecycle invariants
// violated open=59 errorCount=59` — 50 of those 59 were permanent, benign
// findings on long-finished (terminal) tasks, so a red ERROR every restart was
// pure noise. The fix: classify open alerts by the owning task's terminality
// and only ERROR when an error-severity finding sits on a still-live/parked
// task (actionable); error findings that are all on terminal tasks drop to WARN.
//
// If a refactor turns any of these red, it means the terminal-vs-live tiering
// (or the reused canonical `TERMINAL_TASK_STATUSES` predicate) regressed.
//
// **Suppression lock**: a scan that produces no new/promoted/resolved alerts
// must NOT re-emit the aggregate ERROR/WARN line — the INFO 'scan complete'
// line already carries the finding count. This prevents 21k+ identical ERROR
// lines from accumulating over months for a steady-state backlog (observed on
// a real daemon: `lifecycle.stuck` scanned every 5 min, same 7 alerts, zero
// state changes, ERROR every tick since May).

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import {
  logAlertSummary,
  runLifecycleInvariants,
  summarizeOpenAlerts,
  type LifecycleAlertRow,
  type OpenAlertSummary,
} from '../src/modules/task-execution/application/lifecycleAlerts/lifecycleInvariants'
import { createLogger } from '../src/platform/logging/logger'
import { useScopedLogger } from './helpers/scopedLogger'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const GRACE_MS = 24 * 3_600_000

// ---------------------------------------------------------------------------
// Part A — pure summary oracle
// ---------------------------------------------------------------------------

function row(partial: Partial<LifecycleAlertRow> & { taskId: string }): LifecycleAlertRow {
  return {
    id: ulid(),
    rule: 'R2',
    severity: 'error',
    detail: {},
    detectedAt: 0,
    resolvedAt: null,
    ...partial,
  }
}

describe('summarizeOpenAlerts — terminal-vs-live classification', () => {
  test('all error findings on terminal tasks → liveErrorCount 0', () => {
    const status = new Map<string, string>([
      ['done1', 'done'],
      ['fail1', 'failed'],
      ['canc1', 'canceled'],
      ['intr1', 'interrupted'],
    ])
    const s = summarizeOpenAlerts(
      [
        row({ taskId: 'done1', rule: 'T3' }),
        row({ taskId: 'done1', rule: 'R2' }),
        row({ taskId: 'fail1', rule: 'U1' }),
        row({ taskId: 'canc1', rule: 'R2' }),
        row({ taskId: 'intr1', rule: 'S4' }),
      ],
      status,
    )
    expect(s.open).toBe(5)
    expect(s.errorCount).toBe(5)
    expect(s.liveErrorCount).toBe(0)
    expect(s.byRule).toEqual({ T3: 1, R2: 2, U1: 1, S4: 1 })
  })

  test('error findings on live/parked tasks are counted as liveErrorCount', () => {
    const status = new Map<string, string>([
      ['done1', 'done'],
      ['park1', 'awaiting_human'],
      ['park2', 'awaiting_review'],
      ['run1', 'running'],
      ['pend1', 'pending'],
    ])
    const s = summarizeOpenAlerts(
      [
        row({ taskId: 'done1', rule: 'T3' }), // terminal → excluded
        row({ taskId: 'park1', rule: 'T2' }), // live
        row({ taskId: 'park2', rule: 'S1' }), // live
        row({ taskId: 'run1', rule: 'R2' }), // live
        row({ taskId: 'pend1', rule: 'C1' }), // live
      ],
      status,
    )
    expect(s.errorCount).toBe(5)
    expect(s.liveErrorCount).toBe(4)
  })

  test('warning-severity alerts count toward byRule but never toward errorCount', () => {
    const status = new Map<string, string>([['park1', 'awaiting_human']])
    const s = summarizeOpenAlerts(
      [
        row({ taskId: 'park1', rule: 'T2', severity: 'warning' }),
        row({ taskId: 'park1', rule: 'R2', severity: 'warning' }),
      ],
      status,
    )
    expect(s.open).toBe(2)
    expect(s.errorCount).toBe(0)
    expect(s.liveErrorCount).toBe(0)
    expect(s.byRule).toEqual({ T2: 1, R2: 1 })
  })

  test('unknown task status is treated as live (never silently downgraded)', () => {
    const s = summarizeOpenAlerts([row({ taskId: 'ghost', rule: 'R2' })], new Map())
    expect(s.errorCount).toBe(1)
    expect(s.liveErrorCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Part A2 — logAlertSummary stateChanged suppression (pure function)
// ---------------------------------------------------------------------------

function makeSummary(overrides: Partial<OpenAlertSummary> = {}): OpenAlertSummary {
  return {
    open: 1,
    errorCount: 1,
    liveErrorCount: 1,
    byRule: { R2: 1 },
    ...overrides,
  }
}

describe('logAlertSummary — stateChanged suppression', () => {
  const scopedLogger = useScopedLogger()
  let captured: string

  beforeEach(() => {
    scopedLogger.reset()
    captured = ''
    scopedLogger.configure({ level: 'debug', jsonMode: true })
    scopedLogger.setStdoutWriter((line) => {
      captured += line
    })
  })
  afterEach(() => scopedLogger.restore())

  function parseLines(): Array<{ level: string; message: string }> {
    return captured
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .map((o) => ({ level: o.level as string, message: o.message as string }))
  }

  test('stateChanged=true with live errors → ERROR', () => {
    const logger = createLogger('test')
    logAlertSummary(
      logger,
      { actionable: 'stuck tasks detected', benign: 'benign backlog' },
      makeSummary({ liveErrorCount: 1 }),
      0,
      true,
    )
    const lines = parseLines()
    expect(lines.some((l) => l.level === 'error' && l.message === 'stuck tasks detected')).toBe(
      true,
    )
  })

  test('stateChanged=false with live errors → no aggregate log (suppressed)', () => {
    const logger = createLogger('test')
    logAlertSummary(
      logger,
      { actionable: 'stuck tasks detected', benign: 'benign backlog' },
      makeSummary({ liveErrorCount: 1 }),
      0,
      false,
    )
    const lines = parseLines()
    expect(lines.some((l) => l.level === 'error')).toBe(false)
    expect(lines.some((l) => l.level === 'warn')).toBe(false)
  })

  test('stateChanged=false with benign terminal backlog → no aggregate log (suppressed)', () => {
    const logger = createLogger('test')
    logAlertSummary(
      logger,
      { actionable: 'stuck tasks detected', benign: 'benign backlog' },
      makeSummary({ liveErrorCount: 0, errorCount: 5 }),
      0,
      false,
    )
    const lines = parseLines()
    expect(lines.some((l) => l.level === 'warn')).toBe(false)
  })

  test('stateChanged defaults to true (backward compat for direct callers)', () => {
    const logger = createLogger('test')
    logAlertSummary(
      logger,
      { actionable: 'stuck tasks detected', benign: 'benign backlog' },
      makeSummary({ liveErrorCount: 1 }),
      0,
    )
    const lines = parseLines()
    expect(lines.some((l) => l.level === 'error')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Part B — end-to-end log tiering through a real promote scan
// ---------------------------------------------------------------------------

interface Captured {
  level: string
  service: string
  message: string
  fields: Record<string, unknown>
}

function parse(captured: string): Captured[] {
  return captured
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .map((o) => {
      const { ts: _ts, level, service, message, ...fields } = o
      return {
        level: level as string,
        service: service as string,
        message: message as string,
        fields,
      }
    })
}

async function seedOffendingTask(
  db: PersistenceDb,
  status: 'done' | 'awaiting_human',
): Promise<string> {
  // done + an output node with no done run → T3 (terminal).
  // awaiting_human + a run that is NOT awaiting_human → T2 (live/parked).
  const node: WorkflowNode =
    status === 'done'
      ? ({ id: 'out', kind: 'output' } as WorkflowNode)
      : ({ id: 'clr', kind: 'clarify' } as WorkflowNode)
  const def: WorkflowDefinition = { $schema_version: 2, inputs: [], nodes: [node], edges: [] }
  const workflowId = ulid()
  await workflowFixture(db, { id: workflowId, name: 'w', definition: JSON.stringify(def) })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/x',
    worktreePath: '/tmp/x',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status,
    inputs: '{}',
    startedAt: 0,
  })
  await nodeRunFixture(db, {
    id: ulid(),
    taskId,
    nodeId: node.id,
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    shardKey: null,
    status: status === 'done' ? 'pending' : 'running',
    startedAt: 0,
    finishedAt: null,
  })
  return taskId
}

describeEachProvider('lifecycle invariants boot log — tiering by task terminality', (harness) => {
  const scopedLogger = useScopedLogger()
  let captured: string

  beforeEach(() => {
    scopedLogger.reset()
    captured = ''
    scopedLogger.configure({ level: 'debug', jsonMode: true })
    scopedLogger.setStdoutWriter((line) => {
      captured += line
    })
  })
  afterEach(() => scopedLogger.restore())

  // Detect at t0 (severity=warning), rescan past the 24h grace so the finding
  // promotes to error — the state that made the real daemon log ERROR.
  async function detectThenPromote(db: PersistenceDb, taskId: string): Promise<void> {
    await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId },
      now: () => 0,
    })
    captured = '' // ignore the first (warning) scan; assert on the promoting scan only
    await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId },
      now: () => GRACE_MS + 1,
    })
  }

  test('error finding on a terminal (done) task → WARN, not ERROR', async () => {
    const db = harness.db
    const taskId = await seedOffendingTask(db, 'done')
    await detectThenPromote(db, taskId)

    const lines = parse(captured).filter((l) => l.service === 'lifecycle.invariants')
    expect(lines.some((l) => l.level === 'error')).toBe(false)
    const warn = lines.find((l) => l.level === 'warn')
    expect(warn).toBeDefined()
    expect(warn!.message).toContain('historic findings on terminal tasks')
    expect(warn!.fields.errorCount).toBe(1)
  })

  test('error finding on a live (awaiting_human) task → ERROR with liveErrorCount', async () => {
    const db = harness.db
    const taskId = await seedOffendingTask(db, 'awaiting_human')
    await detectThenPromote(db, taskId)

    const lines = parse(captured).filter((l) => l.service === 'lifecycle.invariants')
    const err = lines.find((l) => l.level === 'error')
    expect(err).toBeDefined()
    expect(err!.message).toBe('lifecycle invariants violated')
    expect(err!.fields.liveErrorCount).toBe(1)
    expect(err!.fields.errorCount).toBe(1)
  })

  test('third scan with no state change → no aggregate ERROR/WARN (suppressed)', async () => {
    const db = harness.db
    const taskId = await seedOffendingTask(db, 'awaiting_human')
    // Scan 1: detect (newAlerts=1 → stateChanged=true → logs)
    await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId },
      now: () => 0,
    })
    // Scan 2: promote (promotedAlerts=1 → stateChanged=true → logs ERROR)
    await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId },
      now: () => GRACE_MS + 1,
    })
    captured = ''
    // Scan 3: nothing changed (newAlerts=0, promotedAlerts=0, resolvedAlerts=0)
    await runLifecycleInvariants({
      operations: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      scope: { taskId },
      now: () => GRACE_MS + 2,
    })

    const lines = parse(captured).filter((l) => l.service === 'lifecycle.invariants')
    // INFO 'scan complete' must still be present
    expect(lines.some((l) => l.level === 'info' && l.message === 'scan complete')).toBe(true)
    // No ERROR or WARN aggregate should be emitted for an unchanged scan
    expect(lines.some((l) => l.level === 'error')).toBe(false)
    expect(lines.some((l) => l.level === 'warn')).toBe(false)
  })
})
