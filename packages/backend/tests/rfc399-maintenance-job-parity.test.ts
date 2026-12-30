// RFC-399 B1: lock pre-move counters, deltas and continuation semantics for the job
// handlers not dispatched by rfc338-maintenance-slices; invoke the real bootstrap handler table.
// RFC-746 gave `worktreeGc` a sixth phase, so the fifth is no longer the last one: it continues now.
// RFC-747: a handler also hands out the first piece its owner could not do; the counters did not change.
import { hostedObjectReceipt } from './helpers/maintenanceRuns'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MaintenanceJobExecutionResult } from '@/platform/contracts/maintenanceJob'
import type { MaintenanceJobKey } from '@agent-workflow/shared'
import {
  composeMaintenanceJobBindings,
  type MaintenanceOwnerCommands,
} from '@/bootstrap/maintenanceJobBindings'
import { composeMaintenanceSystemOperations } from '@/modules/system-operations/infrastructure/maintenanceSystemOperations'
import { runMaintenanceJob } from '@/platform/background/maintenanceJobRunner'
import { syntheticArchive } from './helpers/backups'
import type {
  TaskRecoveryOperations,
  TaskLifecycleAlertReconciliation,
} from '@/modules/task-execution/application/ports/taskRecoveryOperations'

const unexpected = (): never => {
  throw new Error('unexpected maintenance command')
}
const taskRecovery = (selected: Partial<TaskRecoveryOperations>): TaskRecoveryOperations =>
  new Proxy(selected as TaskRecoveryOperations, {
    get: (target, key) => Reflect.get(target, key) ?? unexpected,
  })

function owners(): MaintenanceOwnerCommands {
  return {
    workspace: { runGcPhase: unexpected },
    taskWorkspace: { runGcPhase: unexpected, recover: unexpected },
    scriptEnvironments: { runSlice: unexpected },
    developmentAutomation: { sweepExpiredUploads: unexpected, sweepRetention: unexpected },
    digitalEmployee: { sweepExpiredInputUploads: unexpected },
    atomicApply: { converge: unexpected },
    intent: {
      scratch: { sweep: unexpected },
      recovery: { recover: unexpected },
    },
    pluginGenerationGc: { command: { run: unexpected }, executionFence: unexpected },
    integration: { gcWebhookDeliveries: unexpected },
    taskRecovery: taskRecovery({}),
    taskArchive: {
      runSweep: unexpected,
      preview: unexpected,
      runManual: unexpected,
      recover: unexpected,
    },
    tokenAudit: { pruneSlice: unexpected },
    system: {
      eventsArchive: { runSlice: unexpected },
      retention: { runSlice: unexpected },
      storage: { run: unexpected },
    },
  }
}
function run(
  commands: MaintenanceOwnerCommands,
  job: MaintenanceJobKey,
  payload: unknown,
  cursor?: unknown,
) {
  return runMaintenanceJob({
    handlers: composeMaintenanceJobBindings(commands),
    appHome: '/rfc399/home',
    job,
    payload,
    ...(cursor === undefined ? {} : { cursor }),
  })
}
const none = { kind: 'none' } as const

test('worktreeGc preserves the order of its five workspace phases, counters, cursor version and 25 ms continuation', async () => {
  const commands = owners()
  const calls: unknown[] = []
  const phases = ['worktree', 'iso', 'scratch', 'orphan', 'partial'] as const
  const next = [...phases.slice(1), 'script-environments'] as const
  // RFC-724: the worktree / iso phases run Task Execution's reclamation, the other three Source Control's phases.
  const owner: unknown[] = []
  commands.taskWorkspace.runGcPhase = async (input) => {
    calls.push(input)
    owner.push('task-execution')
    return { scanned: 7, removed: 2, skipped: 5 }
  }
  commands.workspace.runGcPhase = async (input) => {
    calls.push(input)
    owner.push('source-control')
    return { scanned: 7, removed: 2, skipped: 5 }
  }
  let cursor: unknown
  for (const [i, phase] of phases.entries()) {
    const result = await run(
      commands,
      'worktreeGc',
      { worktreeAutoGc: { enabled: true }, activeTaskIds: ['active'] },
      cursor,
    )
    expect(calls[i]).toEqual({
      phase,
      activeTaskIds: ['active'],
      worktreeAutoGc: { enabled: true },
      gitCloneTimeoutMs: 0,
      now: expect.any(Number),
    })
    expect(result).toEqual({
      counters: { scanned: 7, removed: 2, skipped: 5 },
      delta: none,
      continuation: { cursor: { version: 1, phase: next[i] }, resumeAfterMs: 25 },
    })
    cursor = result.continuation?.cursor
  }
  await expect(
    run(
      commands,
      'worktreeGc',
      { worktreeAutoGc: { enabled: true } },
      { version: 2, phase: 'iso' },
    ),
  ).rejects.toThrow('maintenance-worktree-gc-cursor-invalid')
  expect(calls).toHaveLength(5)
  expect(owner).toEqual([
    'task-execution',
    'task-execution',
    'source-control',
    'source-control',
    'source-control',
  ])
})

const SCRIPT_ENVIRONMENTS = { version: 1, phase: 'script-environments' } as const

test('worktreeGc deletes no script environments when the job does not say how long they are kept', async () => {
  // Such a job was queued before this phase existed. Taking the default of 30 days for it would delete the environments of
  // an operator who had set more before the upgrade. The command of `owners()` throws when it is called.
  expect(
    await run(owners(), 'worktreeGc', { worktreeAutoGc: { enabled: true } }, SCRIPT_ENVIRONMENTS),
  ).toEqual({ counters: { scriptEnvironmentsRemoved: 0 }, delta: none })
})

test('worktreeGc goes on deleting script environments in slices until one finds nothing', async () => {
  const commands = owners()
  const failure = { piece: '/home/script-envs/python/abc', code: 'job-failed', message: 'EBUSY' }
  const found = [{ removed: 10 }, { removed: 3, failure }, { removed: 0, failure }]
  const limits: unknown[] = []
  commands.scriptEnvironments.runSlice = async (input) => {
    limits.push(input)
    return found.shift()!
  }
  const before = Date.now()
  const results: MaintenanceJobExecutionResult[] = []
  let cursor: unknown = SCRIPT_ENVIRONMENTS
  while (cursor !== undefined) {
    const result = await run(
      commands,
      'worktreeGc',
      {
        worktreeAutoGc: { enabled: true },
        scriptEnvironments: { ttlDays: 30, installTimeoutMs: 600_000 },
      },
      cursor,
    )
    results.push(result)
    cursor = result.continuation?.cursor
  }
  const continuation = { cursor: SCRIPT_ENVIRONMENTS, resumeAfterMs: 25 }
  expect(results).toEqual([
    { counters: { scriptEnvironmentsRemoved: 10 }, delta: none, continuation },
    { counters: { scriptEnvironmentsRemoved: 3 }, delta: none, failure, continuation },
    { counters: { scriptEnvironmentsRemoved: 0 }, delta: none, failure },
  ])
  expect(limits).toEqual(
    results.map(() => ({ ttlDays: 30, installTimeoutMs: 600_000, now: expect.any(Number) })),
  )
  for (const { now } of limits as { now: number }[]) expect(now).toBeGreaterThanOrEqual(before)
})

test('worktreeGc cleans script environments with the automatic worktree cleanup off, and takes more days than the page allows', async () => {
  const commands = owners()
  const days: number[] = []
  commands.scriptEnvironments.runSlice = async ({ ttlDays }) => {
    days.push(ttlDays)
    return { removed: 0 }
  }
  for (const ttlDays of [0, 10_000]) {
    const payload = {
      worktreeAutoGc: { enabled: false },
      scriptEnvironments: { ttlDays, installTimeoutMs: 600_000 },
    }
    expect(await run(commands, 'worktreeGc', payload, SCRIPT_ENVIRONMENTS)).toEqual({
      counters: { scriptEnvironmentsRemoved: 0 },
      delta: none,
    })
  }
  expect(days).toEqual([0, 10_000])
})

test('workspaceRecovery keeps active IDs, time and every recovery counter', async () => {
  const commands = owners()
  commands.taskWorkspace.recover = async (input) => {
    expect(input).toEqual({ activeTaskIds: ['task'], now: expect.any(Number) })
    return { completed: 2, failed: 3, skipped: 4, healed: 5 }
  }
  expect(await run(commands, 'workspaceRecovery', { activeTaskIds: ['task'] })).toEqual({
    counters: { completed: 2, failed: 3, skipped: 4, healed: 5 },
    delta: none,
  })
})

test('developmentRetentionSweep projects all owner counters without continuation', async () => {
  const commands = owners()
  commands.developmentAutomation.sweepRetention = async (now) => {
    expect(now).toEqual(expect.any(Number))
    return {
      missionsScanned: 7,
      prunedAttempts: 2,
      markedBundleRefs: 3,
      expiredBundleRefsPending: 4,
    }
  }
  expect(await run(commands, 'developmentRetentionSweep', {})).toEqual({
    counters: {
      missionsScanned: 7,
      prunedAttempts: 2,
      markedBundleRefs: 3,
      expiredBundleRefsPending: 4,
    },
    delta: none,
  })
})

test('taskArchive preserves path construction, tree/task counts and skipped count', async () => {
  const commands = owners()
  const payload = { enabled: true, retentionDays: 14, maxTreesPerSweep: 3 }
  commands.taskArchive.runSweep = async (config, options) => {
    expect(config).toEqual(payload)
    expect(options).toEqual({
      archiveDir: '/rfc399/home/archive/tasks',
      runsDir: '/rfc399/home/runs',
      logsDir: '/rfc399/home/logs',
    })
    return {
      archived: [
        { rootTaskId: 'root', taskIds: ['root', 'child'], rows: {}, dir: 'tree1' },
        { rootTaskId: 'other', taskIds: ['other'], rows: {}, dir: 'tree2' },
      ],
      skipped: 4,
    }
  }
  expect(await run(commands, 'taskArchive', payload)).toEqual({
    counters: { trees: 2, tasks: 3, skipped: 4 },
    delta: none,
  })
})

test('backupPrune passes provider retention settings and preserves its counters', async () => {
  const commands = owners()
  const payload = { retentionCount: 3, retentionDays: 7, maxTotalBytes: 100, protectedKeepCount: 1 }
  const selected = {
    ...commands,
    system: {
      ...commands.system,
      databaseBackups: {
        async prune(input: unknown) {
          expect(input).toEqual(payload)
          return { deleted: 2, kept: 3 }
        },
      },
    },
  }
  expect(await run(selected, 'backupPrune', payload)).toEqual({
    counters: { deleted: 2, kept: 3 },
    delta: none,
  })
})

// RFC-399 B1: the standalone fallback (no database backup maintenance) now lives in SO local
// infrastructure and is injected by SO composition; it must still prune `<appHome>/backups`.
// RFC-716: the fixtures are intact archives (a receipt-less archive is checked once before retention counts it — junk
// bytes would be classified damaged and kept), and the run also reports the checked / excluded / swept counts.
test('backupPrune without database backups prunes the local backups directory', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc399-backup-prune-'))
  try {
    const backups = join(appHome, 'backups')
    mkdirSync(backups)
    const old = Date.now() / 1000 - 30 * 86_400
    for (const [index, name] of [
      'scheduled-1.tar.gz',
      'scheduled-2.tar.gz',
      'scheduled-3.tar.gz',
    ].entries()) {
      writeFileSync(join(backups, name), syntheticArchive(name))
      utimesSync(join(backups, name), old + index, old + index)
    }
    const result = await runMaintenanceJob({
      handlers: composeMaintenanceJobBindings(owners()),
      appHome,
      job: 'backupPrune',
      payload: { retentionCount: 1, retentionDays: 7, maxTotalBytes: 0, protectedKeepCount: 0 },
    })
    expect(result).toEqual({
      counters: { deleted: 2, kept: 1, excluded: 0, checked: 3, swept: 0 },
      delta: none,
    })
    expect(existsSync(join(backups, 'scheduled-3.tar.gz'))).toBe(true)
    expect(existsSync(join(backups, 'scheduled-1.tar.gz'))).toBe(false)
    expect(existsSync(join(backups, 'scheduled-2.tar.gz'))).toBe(false)
  } finally {
    rmSync(appHome, { recursive: true, force: true })
  }
})

test('walCheckpoint preserves storage counters', async () => {
  const commands = owners()
  commands.system.storage.run = async () => ({ busy: 0, log: 9, checkpointed: 9 })
  expect(await run(commands, 'walCheckpoint', {})).toEqual({
    counters: { busy: 0, log: 9, checkpointed: 9 },
    delta: none,
  })
})

test('hostedObjectRecovery preserves selected owner counters and absent-owner skip', async () => {
  const commands = owners()
  expect(await run(commands, 'hostedObjectRecovery', {})).toEqual({
    counters: { skipped: 1 },
    delta: none,
  })
  const { failure, ...counters } = hostedObjectReceipt({ released: 4 })
  expect(failure).toBeUndefined()
  expect(
    await run(
      {
        ...commands,
        system: {
          ...commands.system,
          objectPublications: { run: async () => hostedObjectReceipt({ released: 4 }) },
        },
      },
      'hostedObjectRecovery',
      {},
    ),
  ).toEqual({ counters, delta: none })
})

// RFC-747: until then a job whose work was only partly done looked like one that had done everything. What the owner could
// not do has to come through the handler, beside the counters and not among them (a counter is a number).
test('the piece an owner could not do reaches the result, and the counters stay as they were', async () => {
  const failure = { piece: 'what stayed', code: 'EACCES', message: 'permission denied' }
  const commands = owners()
  const phase = { scanned: 3, removed: 1, skipped: 2 }
  commands.taskWorkspace.runGcPhase = async () => ({ ...phase, failure })
  commands.workspace.runGcPhase = async () => ({ ...phase, failure })
  commands.taskWorkspace.recover = async () => ({
    completed: 1,
    failed: 1,
    skipped: 0,
    healed: 0,
    failure,
  })
  commands.taskArchive.runSweep = async () => ({ archived: [], skipped: 0, failure })
  commands.intent.scratch.sweep = async () => ({ removed: 1, failure })
  commands.intent.recovery.recover = async () => ({
    queuedWorkingSets: 0,
    orphanedTurns: 0,
    queuedSessionIds: [],
  })
  commands.atomicApply.converge = async () => ({ failed: 1, rolledForward: 0, failure })
  const swept = {
    missionsScanned: 2,
    prunedAttempts: 1,
    markedBundleRefs: 1,
    expiredBundleRefsPending: 0,
  }
  commands.developmentAutomation.sweepRetention = async () => ({ ...swept, failure })
  const hosted: MaintenanceOwnerCommands = {
    ...commands,
    pluginGenerationGc: {
      command: { run: async () => ({ removedGenerationPaths: ['removed'], failure }) },
      executionFence: async () => 'clear',
    },
    system: {
      ...commands.system,
      objectPublications: { run: async () => hostedObjectReceipt({ failures: 1, failure }) },
    },
  }
  const archive = { enabled: true, retentionDays: 14, maxTreesPerSweep: 3 }
  const gc = { worktreeAutoGc: { enabled: true }, activeTaskIds: [] }
  for (const [job, payload, counters, cursor] of [
    ['worktreeGc', gc, phase],
    ['worktreeGc', gc, phase, { version: 1, phase: 'scratch' }],
    [
      'workspaceRecovery',
      { activeTaskIds: [] },
      { completed: 1, failed: 1, skipped: 0, healed: 0 },
    ],
    ['taskArchive', archive, { trees: 0, tasks: 0, skipped: 0 }],
    ['intentScratchGc', { retentionHours: 48 }, { removed: 1 }],
    [
      'intentRecovery',
      {},
      // `failed` counts the records that were undone and settled, not the one that is left.
      { failed: 1, rolledForward: 0, queuedWorkingSets: 0, orphanedTurns: 0 },
    ],
    ['pluginGenerationGc', {}, { removed: 1 }],
    ['developmentRetentionSweep', {}, swept],
    ['hostedObjectRecovery', {}, hostedObjectReceipt({ failures: 1 })],
  ] as const)
    expect(await run(hosted, job, payload, cursor)).toMatchObject({ counters, failure })
})

test('intentScratchGc keeps retention hours and removed count', async () => {
  const commands = owners()
  commands.intent.scratch.sweep = async (input) => {
    expect(input).toEqual({ retentionHours: 48 })
    return { removed: 5 }
  }
  expect(await run(commands, 'intentScratchGc', { retentionHours: 48 })).toEqual({
    counters: { removed: 5 },
    delta: none,
  })
})

test('intentRecovery awaits owner recovery before AtomicApply and retains queued delta order', async () => {
  const commands = owners()
  const calls: string[] = []
  commands.intent.recovery.recover = async (input) => {
    expect(input).toEqual({ recoverTurnIds: ['turn'] })
    calls.push('recover')
    return {
      failed: 99,
      rolledForward: 98,
      queuedWorkingSets: 3,
      orphanedTurns: 4,
      queuedSessionIds: ['b', 'a'],
    }
  }
  commands.atomicApply.converge = async (active) => {
    expect(calls).toEqual(['recover'])
    calls.push('converge')
    // RFC-401 T5：skill 写入场景的在途写入由持久租约保护，活跃快照传空集。
    expect(active).toEqual({ intent: ['intent'], 'resource-package': ['bundle'], skill: [] })
    return { failed: 1, rolledForward: 2 }
  }
  expect(
    await run(commands, 'intentRecovery', {
      recoverTurnIds: ['turn'],
      activeIntentApplyJournalIds: ['intent'],
      activeBundleApplyIds: ['bundle'],
    }),
  ).toEqual({
    counters: { failed: 1, rolledForward: 2, queuedWorkingSets: 3, orphanedTurns: 4 },
    delta: { kind: 'intent-queued', sessionIds: ['b', 'a'] },
  })
  expect(calls).toEqual(['recover', 'converge'])
})

function reconciliation(): TaskLifecycleAlertReconciliation {
  const row = {
    id: 'alert',
    taskId: 'task',
    rule: 'T1',
    severity: 'warning' as const,
    detail: {},
    detectedAt: 11,
    resolvedAt: null,
  }
  return {
    newAlerts: 1,
    promotedAlerts: 0,
    resolvedAlerts: 1,
    openAlerts: [row],
    transitions: [{ row, kind: 'new' }],
    resolvedTaskIds: ['resolved'],
  }
}
const alertResult: MaintenanceJobExecutionResult = {
  counters: { scanned: 1, newAlerts: 1, promotedAlerts: 0, resolvedAlerts: 1, openAlerts: 1 },
  delta: {
    kind: 'lifecycle-alerts',
    alerts: [{ taskId: 'task', rule: 'T1', severity: 'warning', transition: 'new' }],
    resolvedTaskIds: ['resolved'],
  },
}

test('lifecycleInvariants retains alert projection and resolved task delta', async () => {
  const commands = owners()
  const selected = taskRecovery({
    loadLifecycleInvariantSnapshots: async (scope) => {
      expect(scope).toEqual({ taskId: 'task' })
      return [
        {
          taskId: 'task',
          taskStatus: 'awaiting_review',
          workflowSnapshot: '{"nodes":[]}',
          hasUndispatchedDesignerQuestions: false,
          documentVersions: [],
          clarifyRounds: [],
          nodeRuns: [],
        },
      ]
    },
    reconcileStuckAlerts: async (input) => {
      expect(input.taskIds).toEqual(['task'])
      return reconciliation()
    },
  })
  expect(
    await run({ ...commands, taskRecovery: selected }, 'lifecycleInvariants', {
      scope: { taskId: 'task' },
    }),
  ).toEqual(alertResult)
})

test('stuckTaskDetector retains alert projection and resolved task delta', async () => {
  const commands = owners()
  const selected = taskRecovery({
    loadStuckTaskSnapshots: async () => [
      {
        subject: { kind: 'workflow', sourceId: 'workflow' },
        taskId: 'task',
        parentTaskId: null,
        status: 'awaiting_review',
        startedAt: 1,
        ownerUserId: null,
        workgroupId: null,
        worktreePath: '',
        workspacePruningAt: null,
        workspacePrunedAt: null,
        hasRepoPrepRow: false,
        latestEventTs: null,
        hasPendingDocVersion: false,
        hasOpenClarifySession: false,
        hasUndispatchedDesignerQuestions: false,
        hasNoActiveHumanMember: false,
        workflowSnapshot: '{"nodes":[]}',
        runs: [],
      },
    ],
    reconcileStuckAlerts: async (input) => {
      expect(input.taskIds).toEqual(['task'])
      return reconciliation()
    },
  })
  expect(
    await run({ ...commands, taskRecovery: selected }, 'stuckTaskDetector', {
      stuckThresholdMs: 100,
      pendingThresholdMs: 200,
    }),
  ).toEqual(alertResult)
})

test('humanGateRecovery settles historical rows with the unchanged retired result', async () => {
  expect(await run(owners(), 'humanGateRecovery', {})).toEqual({
    counters: { retired: 1 },
    delta: none,
  })
})

// The existing slice tests exercise these providers directly. These cases lock
// only the moved handler's payload/result projection, not their database algorithms.
test('webhookDeliveryGc preserves cutoffs, phase cursor and counters at the handler boundary', async () => {
  const commands = owners()
  const cursor = { version: 1 as const, phase: 'bodies' as const, bodyCutoff: 11, rowCutoff: 22 }
  const next = { ...cursor, phase: 'rows' as const }
  commands.integration.gcWebhookDeliveries = async (input) => {
    expect(input).toEqual({
      now: expect.any(Number),
      retention: { bodyRetentionMs: 2 * 86_400_000, rowRetentionMs: 7 * 86_400_000 },
      cursor,
      batchSize: 1000,
    })
    return { done: false, cursor: next, counters: { bodiesCleared: 4, rowsDeleted: 0 } }
  }
  expect(
    await run(commands, 'webhookDeliveryGc', { bodyRetentionDays: 2, rowRetentionDays: 7 }, cursor),
  ).toEqual({
    counters: { bodiesCleared: 4, rowsDeleted: 0 },
    delta: none,
    continuation: { cursor: next, resumeAfterMs: 25 },
  })
})

test('retentionSweep forwards the durable cursor and returns the owner slice unchanged', async () => {
  const commands = owners()
  const cursor = { version: 1, phase: 'events', lastId: 'id' }
  const slice = {
    counters: { removed: 7 },
    delta: { kind: 'none' as const },
    continuation: { cursor: { version: 1, phase: 'webhooks' }, resumeAfterMs: 25 },
  }
  commands.system.retention.runSlice = async (input) => {
    expect(input).toEqual({
      eventStreamRetentionDays: 4,
      webhookTriggerFiresRetentionDays: 9,
      cursor,
    })
    return slice
  }
  expect(
    await run(
      commands,
      'retentionSweep',
      { eventStreamRetentionDays: 4, webhookTriggerFiresRetentionDays: 9 },
      cursor,
    ),
  ).toBe(slice)
})

for (const [job, cursorError] of [
  ['developmentUploadGc', 'maintenance-development-upload-cursor-invalid'],
  ['employeeInputGc', 'maintenance-employee-input-cursor-invalid'],
] as const) {
  test(`${job} continues only at the 1000-row boundary with the original cursor error`, async () => {
    const commands = owners()
    let calls = 0
    const sweep = async (now: number, batchSize?: number) => {
      expect(now).toEqual(expect.any(Number))
      expect(batchSize).toBe(1000)
      return calls++ === 0 ? 1000 : 3
    }
    commands.developmentAutomation.sweepExpiredUploads = sweep
    commands.digitalEmployee.sweepExpiredInputUploads = sweep
    expect(await run(commands, job, {})).toEqual({
      counters: { swept: 1000 },
      delta: none,
      continuation: { cursor: { version: 1 }, resumeAfterMs: 25 },
    })
    expect(await run(commands, job, {}, { version: 1 })).toEqual({
      counters: { swept: 3 },
      delta: none,
    })
    await expect(run(commands, job, {}, { version: 2 })).rejects.toThrow(cursorError)
    expect(calls).toBe(2)
  })
}

test('tokenAuditGc retains both counters and schedules only unfinished slices', async () => {
  const commands = owners()
  const cursor = { version: 1 as const, phase: 'audits' as const, cutoff: 17 }
  let done = false
  commands.tokenAudit.pruneSlice = async (days, received) => {
    expect(days).toBe(8)
    expect(received).toEqual(cursor)
    return { done, cursor, counters: { audits: 2, snapshots: 5 } }
  }
  expect(await run(commands, 'tokenAuditGc', { retentionDays: 8 }, cursor)).toEqual({
    counters: { audits: 2, snapshots: 5 },
    delta: none,
    continuation: { cursor, resumeAfterMs: 25 },
  })
  done = true
  expect(await run(commands, 'tokenAuditGc', { retentionDays: 8 }, cursor)).toEqual({
    counters: { audits: 2, snapshots: 5 },
    delta: none,
  })
})

// RFC-739: until then the worker's assembly put the two halves together.
test('storageMaintenance is one receipt: the upkeep of the database, then that of the content store', async () => {
  const ran: string[] = []
  const system = (storage: () => Promise<Record<string, number>>) =>
    composeMaintenanceSystemOperations({
      retentionPhases: [],
      eventsArchiveStore: {} as never,
      logsDir: '/rfc399/home/logs',
      storage: {
        run: () => {
          ran.push('database')
          return storage()
        },
      },
      content: {
        run: async () => {
          ran.push('content')
          return { released: 2, purged: 1, protected: 3 }
        },
      },
    })
  const { storage } = system(async () => ({ checkpointed: 1 }))
  expect(await storage.run()).toEqual({ checkpointed: 1, released: 2, purged: 1, protected: 3 })
  expect(ran).toEqual(['database', 'content'])
  // A database whose own upkeep fails is left alone: the job fails and nothing of the content store is given up.
  ran.length = 0
  const failure = new Error('database is locked')
  await expect(system(() => Promise.reject(failure)).storage.run()).rejects.toBe(failure)
  expect(ran).toEqual(['database'])
})
