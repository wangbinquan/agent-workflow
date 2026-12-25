// RFC-739 (design §2.5): what a start settles of an earlier daemon's work is done, and said, by whoever owns that work: one
// line in the start's log when there was something to settle, none otherwise. The application only names the step.
//
// The other steps of a start have their cases where the work is tested: the runtime registry in
// `rfc349-runtime-registry-boot`, the credential leases in `rfc205-git-credential`, the interrupted deliveries in
// `module-contract-integration`, the deletions in `rfc359-t7c-task-delete-recovery`, the clarify history in
// `rfc395-q1-clarify-history`, the sample content in `rfc739-demo-content`.
import { describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { NotApplicable } from '@/bootstrap/daemonLifecycleProgram'
import { hintFirstAdministratorAtBoot } from '@/modules/identity-access/application/firstAdministratorHint'
import { recoverFusionDecisions } from '@/modules/knowledge-evolution/application/fusionOrchestration'
import type {
  FusionDecisionRecoveryReceipt,
  FusionPersistence,
} from '@/modules/knowledge-evolution/application/ports/fusionPersistence'
import { recoverInterruptedDeliveries } from '@/modules/integration/application/webhookDeliveryStore'
import { reverifySkillSnapshotsAtBoot } from '@/modules/resource-catalog/application/skills/skillCatalogBootParticipant'
import { interruptEarlierCallsAtBoot } from '@/modules/run-observability/application/interruptedCalls'
import type { TaskArchiveRecoveryReceipt } from '@/modules/task-execution/application/ports/taskArchiveMaintenanceCommand'
import type {
  TaskRecoveryAutoResumeCandidate,
  TaskRecoveryOperations,
} from '@/modules/task-execution/application/ports/taskRecoveryOperations'
import type {
  TaskWorkspaceRecoveryInput,
  TaskWorkspaceRecoveryReceipt,
} from '@/modules/task-execution/application/ports/taskWorkspacePrune'
import { createTaskAutoResumeCommand } from '@/modules/task-execution/application/recovery/autoResume'
import {
  recoverTaskArchivesAtBoot,
  recoverTaskWorkspacesAtBoot,
} from '@/modules/task-execution/application/recovery/bootMaintenanceRecovery'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { withLogLines } from './helpers/logLines'
import { seedCalls } from './helpers/observationSeed'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { recordedLog } from './helpers/recordedLog'
import { useScopedSpy } from './helpers/scopedSpy'
import { createManagedSkill } from './helpers/skillUseCases'

describe('archives a daemon left half moved', () => {
  const directories = { archiveDir: '/home/archive', runsDir: '/home/runs', logsDir: '/home/logs' }

  async function recovered(receipt: TaskArchiveRecoveryReceipt) {
    const log = recordedLog()
    const asked: unknown[] = []
    await recoverTaskArchivesAtBoot({
      archive: {
        async recover(folders) {
          asked.push(folders)
          return receipt
        },
      },
      directories,
      log,
    })
    expect(asked).toEqual([directories])
    return log.lines
  }

  test("are settled in the installation's own folders, and the log says which", async () => {
    for (const receipt of [
      { promoted: ['task-1'], discarded: [] },
      { promoted: [], discarded: ['task-2'] },
    ])
      expect(await recovered(receipt)).toEqual([
        { level: 'info', message: 'terminal task archive recovery', fields: receipt },
      ])
  })

  test('none left, nothing said', async () => {
    expect(await recovered({ promoted: [], discarded: [] })).toEqual([])
  })
})

describe('workspaces a daemon was still reclaiming', () => {
  async function recovered(receipt: TaskWorkspaceRecoveryReceipt) {
    const log = recordedLog()
    const asked: TaskWorkspaceRecoveryInput[] = []
    await recoverTaskWorkspacesAtBoot({
      workspaces: {
        async recover(input) {
          asked.push(input)
          return receipt
        },
      },
      log,
    })
    return { asked, lines: log.lines }
  }
  const nothing = { completed: 0, failed: 0, skipped: 0, healed: 0 }

  // A start is alone with its database and drives no task yet. Left to the periodic rule, a claim a webhook made shortly
  // before the restart would count as one somebody is still working on.
  test('are all taken over, not only the claims that have gone stale', async () => {
    expect((await recovered(nothing)).asked).toEqual([{ activeTaskIds: [], webhookClaims: 'all' }])
  })

  test('are named in one line when one was reclaimed, could not be, or was already gone', async () => {
    for (const settled of [{ completed: 1 }, { failed: 1 }, { healed: 1 }]) {
      const receipt = { ...nothing, skipped: 4, ...settled }
      expect((await recovered(receipt)).lines).toEqual([
        { level: 'info', message: 'terminal workspace maintenance recovery', fields: receipt },
      ])
    }
  })

  test('are nothing to speak of when they were only looked at', async () => {
    expect((await recovered({ ...nothing, skipped: 4 })).lines).toEqual([])
  })
})

describe('decisions about a fusion that a daemon left half made', () => {
  async function recovered(receipt: FusionDecisionRecoveryReceipt) {
    const log = recordedLog()
    const persistence = { recoverDecisions: async () => receipt } as unknown as FusionPersistence
    expect(await recoverFusionDecisions(persistence, log)).toEqual(receipt)
    return log.lines
  }
  const nothing = { rolledForward: 0, rolledBack: 0, rejectFailed: 0 }

  test('are named in one line, whichever way they went', async () => {
    for (const settled of [{ rolledForward: 1 }, { rolledBack: 1 }, { rejectFailed: 1 }]) {
      const receipt = { ...nothing, ...settled }
      expect(await recovered(receipt)).toEqual([
        { level: 'info', message: 'fusion decision recovery on boot', fields: receipt },
      ])
    }
  })

  test('none left, nothing said', async () => {
    expect(await recovered(nothing)).toEqual([])
  })
})

describe('webhook deliveries that the last daemon was still working on', () => {
  test('are counted in one line, also when it is a single one; none left, nothing said', async () => {
    for (const count of [0, 1, 2]) {
      const log = recordedLog()
      const settled = await recoverInterruptedDeliveries(
        { recoverInterrupted: async () => count },
        log,
      )
      expect(settled).toBe(count)
      expect(log.lines).toEqual(
        count === 0
          ? []
          : [
              {
                level: 'info',
                message: 'webhook deliveries marked interrupted',
                fields: { count },
              },
            ],
      )
    }
  })
})

describe('calls that were being observed when the last daemon ended', () => {
  async function interrupted(count: number) {
    const log = recordedLog()
    const before = Date.now()
    let startedAt = 0
    await interruptEarlierCallsAtBoot(
      {
        async repairInterrupted(bootAt) {
          startedAt = bootAt
          return count
        },
      },
      log,
    )
    // Everything that began before this start is an earlier daemon's; a call of this one is not.
    expect(startedAt).toBeGreaterThanOrEqual(before)
    expect(startedAt).toBeLessThanOrEqual(Date.now())
    return log.lines
  }

  test('are counted in one line, also when it is a single one', async () => {
    for (const count of [1, 3])
      expect(await interrupted(count)).toEqual([
        { level: 'info', message: 'observation calls interrupted', fields: { count } },
      ])
  })

  test('none left, nothing said', async () => {
    expect(await interrupted(0)).toEqual([])
  })
})

test('an installation without an administrator is told how to make one, any other is not', async () => {
  const log = recordedLog()
  await hintFirstAdministratorAtBoot({ isBootstrapRequired: async () => false }, log)
  expect(log.lines).toEqual([])
  await hintFirstAdministratorAtBoot({ isBootstrapRequired: async () => true }, log)
  expect(log.lines).toEqual([
    {
      level: 'info',
      message:
        'first multi-user run? create your admin via `agent-workflow user create --admin --username <name>`',
    },
  ])
})

describe('the stored skill versions, checked once per start', () => {
  test('the result is said, whatever it is', async () => {
    const log = recordedLog()
    const receipt = { verified: 7, quarantined: 0 }
    await reverifySkillSnapshotsAtBoot({ reverifySnapshots: async () => receipt }, log)
    expect(log.lines).toEqual([
      { level: 'info', message: 'boot snapshot reverify', fields: receipt },
    ])
  })

  test('a check that failed is said, and it is still the start that decides what follows', async () => {
    const log = recordedLog()
    const failure = new Error('the version folder cannot be read')
    await expect(
      reverifySkillSnapshotsAtBoot({ reverifySnapshots: () => Promise.reject(failure) }, log),
    ).rejects.toBe(failure)
    expect(log.lines).toEqual([
      {
        level: 'warn',
        message: 'boot snapshot reverify failed',
        fields: { error: 'the version folder cannot be read' },
      },
    ])
  })
})

describe('tasks whose runs a start took back from another executor', () => {
  const breaker = { maxPerWindow: 3, windowMs: 60_000 }

  function resumable(taskIds: readonly string[]) {
    const asked: string[] = []
    const attempts: unknown[] = []
    const resumed: string[] = []
    const operations = {
      async listAutoResumeCandidates(): Promise<readonly TaskRecoveryAutoResumeCandidate[]> {
        asked.push('candidates')
        return taskIds.map((id) => ({
          id,
          status: 'interrupted',
          worktreePath: `/work/${id}`,
          workspacePruningAt: null,
          workspacePrunedAt: null,
        }))
      },
      taskIdsWithRepoPrepRow: async () => new Set<string>(),
      isAutoRecoverySuspended: async () => false,
      async recordAutoRecoveryAttempt({ taskId, config }: { taskId: string; config: unknown }) {
        attempts.push([taskId, config])
        return { suspended: false, attempts: 1 }
      },
      recordEvent: async () => undefined,
    } as unknown as TaskRecoveryOperations
    const command = createTaskAutoResumeCommand({
      operations,
      resume: async (taskId) => void resumed.push(taskId),
      retryRepoPrep: () => Promise.reject(new Error('no task here is still being prepared')),
    })
    return { command, asked, attempts, resumed }
  }

  test('go on, under the limit for repeated recoveries; an interrupted task that is not among them waits', async () => {
    const { command, attempts, resumed } = resumable(['task-1', 'task-2', 'task-3'])
    await command.resumeRecovered({ taskIds: ['task-1', 'task-3'], breaker })
    expect(resumed).toEqual(['task-1', 'task-3'])
    expect(attempts).toEqual([
      ['task-1', breaker],
      ['task-3', breaker],
    ])
  })

  test('go on when there is only one of them', async () => {
    const { command, resumed } = resumable(['task-1', 'task-2'])
    await command.resumeRecovered({ taskIds: ['task-2'], breaker })
    expect(resumed).toEqual(['task-2'])
  })

  // For the general resume of a start, no list means every interrupted task. Here an empty list means none.
  test('when there are none, no interrupted task is even looked for', async () => {
    const { command, asked, resumed } = resumable(['task-1'])
    await command.resumeRecovered({ taskIds: [], breaker })
    expect({ asked, resumed }).toEqual({ asked: [], resumed: [] })
    await command.run({ breaker })
    expect(resumed).toEqual(['task-1'])
  })
})

// Implementation gate: a step that did nothing at all left every test green. What a step does is above and in the files named
// at the top; here an application is composed as a daemon composes it, and the step is taken as the start takes it. (That a
// start tells how to make the first administrator is seen in `daemon-start`, on an installation that has none.)
describeEachProvider('RFC-739 — the steps, taken in a composed application', (h) => {
  const scopedSpies = useScopedSpy()
  const open = registerProviderHttpApplicationLifetime()

  async function composed() {
    const application = await open(h.applicationBinding, {
      token: 'rfc739-boot-steps',
      dbVersion: 1,
    })
    /** Takes a step of the start; what it said with this text. */
    const take = async (id: keyof typeof application.lifecycleSteps, says: string) => {
      const step = application.lifecycleSteps[id]
      if (step === NotApplicable) throw new Error(`no database engine leaves ${id} out`)
      return (await withLogLines(says, async () => step())).lines
    }
    return { application, take }
  }

  test('a call that was running when the last daemon ended is interrupted', async () => {
    const { take } = await composed()
    await seedCalls(h.db, [
      {
        id: 'call-of-the-last-daemon',
        purpose: 'system',
        systemKind: 'memory-distill',
        taskId: null,
        agentName: 'distiller',
        startedAt: 1,
        status: 'running',
        models: [],
      },
    ])
    const interrupted = () => take('observation-interrupt', 'observation calls interrupted')
    expect(await interrupted()).toMatchObject([{ count: 1 }])
    const { observationCalls } = tablesOf(h.db)
    expect(await h.db.select({ status: observationCalls.status }).from(observationCalls)).toEqual([
      { status: 'interrupted' },
    ])
    expect(await interrupted()).toEqual([])
  })

  test('the files of a stored skill that somebody deleted are back', async () => {
    const { application, take } = await composed()
    const { appHome } = application
    const skill = await createManagedSkill(
      h.db,
      { appHome },
      { name: 'deleted-by-hand', description: 'd', frontmatterExtra: {}, bodyMd: 'KEPT' },
    )
    const file = join(appHome, 'skills', skill.id, 'files', 'SKILL.md')
    const written = readFileSync(file, 'utf8')
    rmSync(dirname(file), { recursive: true })
    await take('skill-live-files', 'nothing is said about it')
    expect(readFileSync(file, 'utf8')).toBe(written)
  })

  test('the stored skill versions are checked', async () => {
    const { take } = await composed()
    expect(await take('resource-reverify', 'boot snapshot reverify')).toMatchObject([
      { verified: 0, quarantined: 0 },
    ])
  })

  // What it settles is in `rfc310-type-package-auto-upgrade`: a release that changes what a kind of employee may do.
  test('employees whose kind this release changed are settled', async () => {
    const { application, take } = await composed()
    const settled = scopedSpies
      .spy(application.runtime.digitalEmployee.maintenance, 'settleAutomaticUpgrades')
      .mockImplementation(async () => undefined)
    await take('employee-upgrade-settlement', 'nothing is said about it')
    expect(settled).toHaveBeenCalledTimes(1)
  })
})
