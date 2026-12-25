// RFC-731 — a change narrative's generation when the daemon stops, switches its database or starts again.
//
// Why this file exists: the generation's state lived in the process, so a daemon that stopped mid-run came back with no
// trace of it, and a provider switch, which aborts the run, recorded an ordinary failure for sixty seconds. The task's row
// now says `interrupted`: written inside the admission's drain when the process still can, by the next start when it
// could not. The use case runs here on the real record of both engines with its model run held; no model program starts.
//   · design §2.4: the shutdown does not wait for a generation, and the next start ends what it left running;
//   · design §2.4: both reasons an admission closes for are recorded as interrupted, before the drain completes;
//   · design §6: canceling and interrupting, in either order — the first one to reach the row stays;
//   · design §6: an end the database never takes: the drain still completes, nothing rejects unhandled, the next start
//     records it (a hosted instance that lost its execution right mid-run looks like this);
//   · the start-up step logs what it changed, and nothing when there was nothing.
// The step's place in the boot program and that its failure does not stop a start are in `rfc379-daemon-lifecycle.test.ts`;
// whole applications are in `rfc731-change-narrative-two-applications.test.ts`.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/composition'
import {
  cancelChangeNarrative,
  triggerChangeNarrative,
  type ChangeNarrativeDeps,
} from '@/modules/workspace-insight/application/changeNarrative'
import { createRunningNarratives } from '@/modules/workspace-insight/application/changeNarrativeRuns'
import type { ChangeNarrativeRecords } from '@/modules/workspace-insight/application/ports/changeNarrativeRecords'
import {
  composeChangeNarrativeInterrupt,
  composeChangeNarrativeRecords,
} from '@/modules/workspace-insight/composition'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  APPLICATION_WORK_CLOSED_REASON,
  APPLICATION_WORK_SHUTDOWN_REASON,
} from '@/platform/contracts/applicationWork'
import type { Logger } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  heldRunner,
  narrativeRow,
  seedNarrativeRow,
  seedNarrativeTask,
  settleAfterCase,
  type HoldOptions,
} from './helpers/changeNarrativeFixture'
import { lifecycle, runtimeSession } from './helpers/daemonLifecycle'
import { describeEachProvider } from './helpers/eachProvider'
import { registerProviderFixtureCleanup } from './helpers/providerFixtureCleanup'
import { useScopedEnv } from './helpers/scopedEnv'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'

const scopedEnv = useScopedEnv()

interface LogLine {
  readonly level: 'info' | 'warn' | 'error'
  readonly message: string
  readonly fields: Record<string, unknown>
}

function recordingLog() {
  const lines: LogLine[] = []
  const at =
    (level: LogLine['level']) =>
    (message: string, fields: Record<string, unknown> = {}) =>
      void lines.push({ level, message, fields })
  const log: Logger = {
    debug() {},
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => log,
  }
  return { lines, log }
}

/** One application's generation on the case's database: its own admission and abort table, its model runs held. */
function narrativeApplication(
  db: PersistenceDb,
  options: HoldOptions & { readonly finish?: ChangeNarrativeRecords['finish'] } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'aw-rfc731-lifecycle-'))
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
  registerProviderFixtureCleanup(db, async () => rmSync(home, { recursive: true, force: true }))
  const model = heldRunner(options)
  const { work, control } = createApplicationWork()
  const { lines, log } = recordingLog()
  const pauses: number[] = []
  const stored = composeChangeNarrativeRecords(db)
  const deps: ChangeNarrativeDeps = {
    workspace: localCodeReviewReads(createTaskInsightSnapshotQuery(db)),
    records: { ...stored, finish: options.finish ?? stored.finish },
    running: createRunningNarratives(),
    runtimes: {
      freeze: async () => ({
        purpose: 'change-narrative',
        name: 'opencode',
        protocol: 'opencode',
        configDir: { env: 'OPENCODE_CONFIG_DIR', name: 'opencode' },
        model: null,
        isSandbox: false,
      }),
    },
    runner: model.runner,
    work,
    now: Date.now,
    pause: async (ms) => void pauses.push(ms),
    log,
  }
  settleAfterCase(db, { held: [model], work: [control] })
  return {
    model,
    control,
    lines,
    pauses,
    generate: (taskId: string) => triggerChangeNarrative(deps, taskId),
    cancel: (taskId: string) => cancelChangeNarrative(deps, taskId),
    drained: async () =>
      expect(await control.drain(Date.now() + 10_000)).toEqual({ drained: true }),
  }
}

/** The start-up step of the next process on the same database; what it logged. */
async function nextStart(db: PersistenceDb): Promise<readonly LogLine[]> {
  const { lines, log } = recordingLog()
  await composeChangeNarrativeInterrupt({ db, log })()
  return lines
}

describeEachProvider('RFC-731 the change narrative over shutdown, switch and start', (h) => {
  test("the daemon's shutdown does not wait: the next start leaves the row interrupted", async () => {
    // A model program that takes its time to stop: the abort does not end the run.
    const app = narrativeApplication(h.db, { ignoreAbort: true })
    const session = await runtimeSession({ applicationWork: app.control })
    await session.resume(lifecycle)
    const { id } = await seedNarrativeTask(h.db)
    await app.generate(id)
    await app.model.entered

    await session.close({ reason: 'daemon-shutdown' })
    expect(app.model.signal().reason).toBe(APPLICATION_WORK_SHUTDOWN_REASON)
    expect(await app.control.drain(Date.now())).toEqual({
      drained: false,
      inFlight: { 'change-narrative': 1 },
    })
    const left = await narrativeRow(h.db, id)
    expect(left).toMatchObject({ attemptState: 'running', attemptFinishedAt: null })

    await nextStart(h.db)
    const interrupted = await narrativeRow(h.db, id)
    expect(interrupted).toEqual({
      ...left!,
      attemptState: 'interrupted',
      attemptFinishedAt: expect.any(Number),
    })
    // The model answers after all: too late, on every column.
    app.model.release()
    await app.drained()
    expect(await narrativeRow(h.db, id)).toEqual(interrupted)
  })

  test('the shutdown and switch reasons both record interrupted inside the drain, not failed', async () => {
    for (const [reason, signalReason] of [
      ['daemon-shutdown', APPLICATION_WORK_SHUTDOWN_REASON],
      ['provider-switch', APPLICATION_WORK_CLOSED_REASON],
    ] as const) {
      const app = narrativeApplication(h.db)
      const { id } = await seedNarrativeTask(h.db)
      const earlier = await seedNarrativeRow(h.db, { taskId: id })
      await app.generate(id)
      await app.model.entered
      const running = await narrativeRow(h.db, id)

      app.control.close(reason)
      await app.drained()
      // Read right after the drain: a switch copies the database at this point.
      expect(await narrativeRow(h.db, id)).toEqual({
        ...running!,
        narrativeJson: earlier.narrativeJson,
        attemptState: 'interrupted',
        attemptFinishedAt: expect.any(Number),
        attemptErrorCode: null,
        attemptError: null,
      })
      expect(app.model.signal().reason).toBe(signalReason)
      expect(app.lines).toEqual([])
    }
  })

  test('cancel before the admission closes: canceled stays; after: interrupted stays', async () => {
    const before = narrativeApplication(h.db, { ignoreAbort: true })
    const first = await seedNarrativeTask(h.db)
    await before.generate(first.id)
    await before.model.entered
    await before.cancel(first.id)
    const canceled = await narrativeRow(h.db, first.id)
    expect(canceled).toMatchObject({ attemptState: 'canceled' })
    // The run has not stopped yet when the admission closes: it ends with a cause to record, on a row that is not its.
    before.control.close('provider-switch')
    before.model.finish({ ok: false, status: 'aborted' })
    await before.drained()
    expect(await narrativeRow(h.db, first.id)).toEqual(canceled)

    const after = narrativeApplication(h.db)
    const second = await seedNarrativeTask(h.db)
    await after.generate(second.id)
    await after.model.entered
    after.control.close('provider-switch')
    await after.drained()
    const interrupted = await narrativeRow(h.db, second.id)
    expect(interrupted).toMatchObject({ attemptState: 'interrupted' })
    await after.cancel(second.id)
    expect(await narrativeRow(h.db, second.id)).toEqual(interrupted)
  })

  test('the end can never be written: the drain completes, one warning, no unhandled rejection; the next start makes the row interrupted', async () => {
    const tried: string[] = []
    const app = narrativeApplication(h.db, {
      finish: async (_taskId, _attemptId, outcome) => {
        tried.push(outcome.state)
        throw new Error('the database is gone')
      },
    })
    const { id } = await seedNarrativeTask(h.db)
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      await app.generate(id)
      await app.model.entered
      app.model.finish()
      await app.drained()
      // An unhandled rejection is reported after the current turn.
      await new Promise<void>((resolve) => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', onRejection)
    }
    expect(rejections).toEqual([])
    expect(tried).toEqual(['done', 'done', 'done'])
    expect(app.pauses).toEqual([200, 400])
    expect(app.lines).toEqual([
      {
        level: 'warn',
        message: 'change narrative end was not recorded',
        fields: { taskId: id, state: 'done', error: 'the database is gone' },
      },
    ])
    const left = await narrativeRow(h.db, id)
    expect(left).toMatchObject({ attemptState: 'running', narrativeJson: null })

    await nextStart(h.db)
    expect(await narrativeRow(h.db, id)).toEqual({
      ...left!,
      attemptState: 'interrupted',
      attemptFinishedAt: expect.any(Number),
    })
  })

  test('the boot step logs one line when it changed something and none otherwise', async () => {
    expect(await nextStart(h.db)).toEqual([])
    const finished = await seedNarrativeTask(h.db)
    const done = await seedNarrativeRow(h.db, { taskId: finished.id })
    expect(await nextStart(h.db)).toEqual([])

    for (let left = 0; left < 2; left += 1) {
      const { id } = await seedNarrativeTask(h.db)
      await seedNarrativeRow(h.db, { taskId: id, attemptState: 'running' })
    }
    expect(await nextStart(h.db)).toEqual([
      { level: 'info', message: 'change narratives interrupted', fields: { count: 2 } },
    ])
    expect(await narrativeRow(h.db, finished.id)).toEqual(done)
    // Nothing runs any more: the start after that has nothing to say.
    expect(await nextStart(h.db)).toEqual([])
  })
})
