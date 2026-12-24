// RFC-714 (RFC-294 P1, third batch; design §0 第 2 条, §1.1, §3 "A") — the mission drive (I-8) and the execution
// terminal watch / observation (I-12) under a provider switch's freeze, on both engines, with a real mission, the real
// action launcher, a real TaskEngine child (mock opencode) and the statement recorder as the oracle.
//
// Before RFC-714 the route drive was `void automation.drive(...)` and the terminal watch a signal-less 1 s poll: the
// freeze completed in 0 ms and the drive then wrote 36 statements into the frozen source (a whole task launch included);
// after cutover the poll read the closed source every second forever, and nothing woke the interrupted mission again
// (the durable wake had no production caller since RFC-395 II-b).
//
// The freeze is simulated as RFC-712/713's cases do (close the application's work admission, drain it within a
// deadline); "another application" is a second composition on the same database, standing in for the reopened source or
// the candidate after cutover. Cases:
//   1. an admitted drive stops between two steps, records its `mission-driver-interrupted` hint inside the drain and
//      writes nothing afterwards; the negative control (the HEAD shape: a detached drive) keeps writing after the drain;
//      the other application's sweep resumes the mission exactly once, and a sweep over its still-running attempt writes
//      nothing at all;
//   2. a drive the closed admission refuses leaves `mission-drive-deferred` inside the request; the sweep settles it;
//   3. the terminal watch is admitted work: the freeze ends it without a notification (and no development write), and
//      the other application's sweep re-derives the collect from the attempt row once the task has ended;
//   4. a sweep over a still-running SCRIPT action writes nothing either: the read-only probe asks the launcher collect
//      would ask (both launchers read the same task status today; the probe follows collect so they cannot disagree).
//
// "Writes nothing" is judged over the sweep's own statements (`helpers/ownStatements.ts`): the task it watches runs on the
// same database and keeps writing (its engine renews the owner lease). The sweep that resumes a mission is recorded the
// same way and must write, so an attribution that lost the sweep's statements fails there.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ulid } from 'ulid'
import { WORKFLOW_SCHEMA_VERSION } from '@agent-workflow/shared'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { sha256Hex } from '@/platform/contracts/hash'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { runGit } from '@/platform/execution/local/gitProcess'
import { launchMissionWithoutUploads } from '@/modules/development-automation/application/commands/launchMission'
import {
  composeDevelopmentAdmissionLookup,
  composeDevelopmentAutomation,
  createFileRepositoryBaselineEffectsFactory,
} from '@/modules/development-automation/composition'
import {
  createDevelopmentMissionExecutionTerminalObserver,
  createMissionTerminalObservations,
} from '@/modules/development-automation/composition/executionTerminalObserver'
import { composeDevelopmentMissionOperations } from '@/modules/development-automation/composition/missionOperations'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/composition/localVerificationCommands'
import { createMissionPersistence } from '@/modules/development-automation/infrastructure/missionStore'
import { getAgentById } from '@/modules/resource-catalog/infrastructure/legacy/agent'
import {
  bindChangeCandidateParticipant,
  createLocalRepositoryCandidateEffects,
  createRepositoryIdentityQueries,
} from '@/modules/source-control/composition'
import { createMaintenanceStateStore } from '@/modules/system-operations/composition/maintenanceState'
import { DIGITAL_EMPLOYEE_RESULT_PORT } from '@/modules/task-execution/domain/digitalEmployeeHost'
import { agentFixture, readTaskFixtures, workflowFixture } from './helpers/model'
import { legacyMissionScriptBody } from './fixtures/mock-opencode-legacy-mission'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createEachProviderTaskExecution } from './helpers/eachProviderTaskExecution'
import {
  composeStandaloneDevelopmentAutomationSelections,
  unusedDevelopmentProviders,
} from './helpers/developmentAutomation'
import { recordOwnStatements } from './helpers/ownStatements'
import { publishLegacyMissionConfiguration } from './helpers/rfc714MissionConfiguration'
import { workInFlight } from './helpers/applicationWorkFixture'

const CHILD = resolve(import.meta.dir, 'fixtures', 'mock-opencode-legacy-mission.ts')
const WRITE = /^(insert|update|delete|replace)\b/i

function writesOf(statements: ReadonlyArray<{ readonly sql: string }>): string[] {
  return statements
    .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
    .filter((sql) => WRITE.test(sql))
    .map((sql) => sql.slice(0, 90))
}

async function closeAndDrain(control: ReturnType<typeof createApplicationWork>['control']) {
  control.close()
  return await control.drain(Date.now() + 15_000)
}

interface MissionWorld {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly releasePath: string
  readonly execution: Awaited<ReturnType<typeof createEachProviderTaskExecution>>
  readonly lookup: ReturnType<typeof composeDevelopmentAdmissionLookup>
  readonly employeeId: string
  readonly repositoryId: string
  readonly userId: string
  /** One "application": its own work admission, launchers, observer and automation composition. */
  application(observed?: string[]): {
    readonly work: ReturnType<typeof createApplicationWork>
    readonly automation: ReturnType<typeof composeDevelopmentAutomation>
  }
  launchMission(key: string): Promise<string>
  cleanup(): Promise<void>
}

async function missionWorld(
  harness: ProviderHarness,
  label: string,
  /** The employee's action: an agent action, or a script action (its own launcher). */
  action: 'agent' | 'script' = 'agent',
): Promise<MissionWorld> {
  const { db } = harness
  const appHome = realpathSync(mkdtempSync(join(tmpdir(), `aw-rfc714-${label}-`)))
  const repoPath = join(appHome, 'repo')
  const releasePath = join(appHome, 'release')
  const capturePath = join(appHome, 'child.json')
  const overrides = {
    AGENT_WORKFLOW_HOME: appHome,
    RFC359_MISSION_RELEASE: releasePath,
    RFC359_MISSION_CAPTURE: capturePath,
  }
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  mkdirSync(repoPath)
  await runGit(repoPath, ['init', '-q', '-b', 'main'])
  await runGit(repoPath, ['config', 'user.name', 'RFC-714 Fixture'])
  await runGit(repoPath, ['config', 'user.email', 'rfc714@example.test'])
  writeFileSync(join(repoPath, 'pom.xml'), '<project/>\n')
  writeFileSync(join(repoPath, 'App.java'), 'class App {}\n')
  await runGit(repoPath, ['add', 'pom.xml', 'App.java'])
  await runGit(repoPath, ['commit', '-q', '-m', 'fixture'])
  const userId = ulid()
  const agentId = ulid()
  const repositoryId = ulid()
  const now = Date.now()
  const { users, cachedRepos } = tablesOf(db)
  await insertOne(db, users, {
    id: userId,
    username: `rfc714-${userId}`,
    displayName: 'RFC-714 Fixture',
    gitName: 'RFC-714 Fixture',
    email: 'rfc714@example.test',
    role: 'admin',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })
  await insertOne(db, cachedRepos, {
    id: repositoryId,
    urlHash: repositoryId,
    localPath: repoPath,
    defaultBranch: 'main',
    lastFetchedAt: now,
    createdAt: now,
  })
  await agentFixture(db, {
    id: agentId,
    name: 'rfc714-mission-agent',
    description: 'RFC-714 child fixture',
    outputs: JSON.stringify([DIGITAL_EMPLOYEE_RESULT_PORT]),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: 'Return the requested action result.',
    createdAt: now,
    updatedAt: now,
  })
  const scriptId = ulid()
  // The script action (when the employee routes to one) blocks on the same release file as the agent child.
  const scriptDefinition = JSON.stringify({
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [],
    nodes: [
      {
        id: 'rfc714-script',
        kind: 'script',
        language: 'node',
        script: legacyMissionScriptBody(CHILD),
        dependencies: [],
        env: { RFC359_MISSION_RELEASE: releasePath, RFC359_MISSION_CAPTURE: capturePath },
      },
    ],
    edges: [],
  })
  await workflowFixture(db, {
    id: scriptId,
    name: 'rfc714-mission-script',
    definition: scriptDefinition,
    version: 1,
    createdAt: now,
    updatedAt: now,
  })
  const employeeId = await publishLegacyMissionConfiguration(
    db,
    userId,
    action === 'agent'
      ? { kind: 'agent', agentRef: `${agentId}@1` }
      : {
          kind: 'script',
          language: 'node',
          scriptRef: `${scriptId}@${sha256Hex(scriptDefinition)}`,
        },
  )
  const execution = await createEachProviderTaskExecution(
    harness,
    {
      appHome,
      binaryOverride: [process.execPath, 'run', CHILD],
      scriptInterpreters: { node: process.execPath },
      defaultNodeRetries: 0,
      defaultPerNodeTimeoutMs: 20_000,
    },
    userId,
    { completionMode: 'background' },
  )
  const lookup = composeDevelopmentAdmissionLookup(db)
  const store = createMissionPersistence(db)
  const pending: Array<Promise<unknown>> = []
  const application = (observed: string[] = []) => {
    const work = createApplicationWork()
    const observer = createDevelopmentMissionExecutionTerminalObserver({
      db,
      drive: (missionId, options) => automation.drive(missionId, options),
      log: { warn: () => {} },
    })
    // The daemon's own wiring (RFC-737); the test only keeps hold of each admitted observation to wait for it.
    const observations = createMissionTerminalObservations({
      observer,
      work: {
        launch(kind, run, options) {
          const launched = work.work.launch(kind, run, options)
          if (launched.admitted) pending.push(launched.settled.catch(() => undefined))
          return launched
        },
      },
    })
    const observe = (ref: string) => {
      observed.push(ref)
      observations.agent(ref)
    }
    const launchers = execution.composeLegacyMissionLaunchers({
      agents: { get: (id) => getAgentById(db, id) },
      onAgentTerminal: observe,
      onScriptTerminal: observe,
      terminalPollMs: 10,
      work: work.work,
    })
    const automation = composeDevelopmentAutomation({
      ...composeStandaloneDevelopmentAutomationSelections({ db, appHome, admissionLookup: lookup }),
      ...unusedDevelopmentProviders(),
      verificationCommands: createLocalVerificationCommandEffectsFactory(),
      db,
      appHome,
      changeCandidate: bindChangeCandidateParticipant({
        candidateEffects: createLocalRepositoryCandidateEffects(),
      }),
      ...launchers,
    })
    return { work, automation }
  }
  return {
    db,
    appHome,
    releasePath,
    execution,
    lookup,
    employeeId,
    repositoryId,
    userId,
    application,
    async launchMission(key) {
      const submission = { kind: 'direct', title: 'Add feature', body: 'do the thing', uploads: [] }
      const launched = await launchMissionWithoutUploads(
        { store, lookup, now: Date.now },
        {
          idempotencyKey: `rfc714-${key}`,
          repositoryId,
          repositoryGroupId: null,
          submission,
          delivery: { kind: 'create-merge-request' },
          requestedEmployee: { id: employeeId, revision: 1 },
          requestedPolicy: null,
          actorUserId: userId,
        },
      )
      await application().automation.materializer.stashDirectSubmission({
        missionId: launched.missionId,
        submission: { title: submission.title, body: submission.body, uploads: [] },
      })
      return launched.missionId
    },
    async cleanup() {
      writeFileSync(releasePath, 'teardown release\n')
      try {
        for (const task of await readTaskFixtures(db)) {
          const deadline = Date.now() + 10_000
          while (execution.isActive(task.id) && Date.now() < deadline) await delay(20)
        }
        await Promise.allSettled(pending)
      } finally {
        execution.shutdown()
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        rmSync(appHome, { recursive: true, force: true })
      }
    },
  }
}

async function hintsOf(db: PersistenceDb, missionId: string) {
  const { developmentWakeHints } = tablesOf(db)
  return await db
    .select({
      deliveryKey: developmentWakeHints.deliveryKey,
      source: developmentWakeHints.source,
      consumedAt: developmentWakeHints.consumedAt,
    })
    .from(developmentWakeHints)
    .where(eq(developmentWakeHints.missionId, missionId))
}

async function attemptsOf(db: PersistenceDb, missionId: string) {
  const { developmentActionRuns, developmentAgentAttempts } = tablesOf(db)
  return await db
    .select({ id: developmentAgentAttempts.id, status: developmentAgentAttempts.status })
    .from(developmentAgentAttempts)
    .innerJoin(
      developmentActionRuns,
      eq(developmentAgentAttempts.actionRunId, developmentActionRuns.id),
    )
    .where(eq(developmentActionRuns.missionId, missionId))
}

async function waitFor(predicate: () => Promise<boolean>, label: string, ms = 20_000) {
  const deadline = Date.now() + ms
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`${label} timed out`)
    await delay(20)
  }
}

describeEachProvider('RFC-714 A — mission drives under a provider switch freeze', (harness) => {
  test('an admitted drive stops between steps inside the drain; another application resumes it exactly once', async () => {
    const world = await missionWorld(harness, 'drive')
    try {
      const missionId = await world.launchMission('drive')
      const source = world.application()
      // The route drive as RFC-714 launches it; the freeze closes the admission while step 1 runs.
      const launched = source.work.work.launch(
        'mission-drive',
        (signal) => source.automation.drive(missionId, { signal }),
        { abortOnClose: true },
      )
      expect(launched.admitted).toBe(true)
      expect(await closeAndDrain(source.work.control)).toEqual({ drained: true })
      const outcome = await (launched as { settled: Promise<{ stop: string }> }).settled
      expect(outcome.stop).toBe('aborted')
      const mission = await createMissionPersistence(world.db).getMission(missionId)
      expect((await hintsOf(world.db, missionId)).map((hint) => hint.deliveryKey)).toEqual([
        `mission-driver-interrupted:${missionId}:${mission!.revision}`,
      ])
      // Frozen: nothing more reaches the source.
      const recording = harness.recordStatements()
      await delay(300)
      recording.stop()
      expect(writesOf(recording.statements)).toEqual([])
      expect(await readTaskFixtures(world.db)).toEqual([])

      // The next application's sweep resumes it: the hint is consumed and the mission reaches its action launch once.
      const next = world.application()
      const resuming = await recordOwnStatements(harness, () => next.automation.sweepWakes())
      expect(resuming.result.reconciled).toBe(1)
      expect(writesOf(resuming.statements).length).toBeGreaterThan(0)
      expect((await hintsOf(world.db, missionId)).every((hint) => hint.consumedAt !== null)).toBe(
        true,
      )
      expect(await attemptsOf(world.db, missionId)).toHaveLength(1)
      expect(await readTaskFixtures(world.db)).toHaveLength(1)
      // A sweep over the still-running attempt reads its execution and writes nothing at all.
      // (Driving it would not be read-only: each reconcile records a new wait decision, a fact snapshot and a revision.)
      for (let pass = 0; pass < 3; pass += 1) {
        const quiet = await recordOwnStatements(harness, () => next.automation.sweepWakes())
        expect(quiet.result.reconciled).toBe(0)
        expect(quiet.statements.length).toBeGreaterThan(0)
        expect(writesOf(quiet.statements)).toEqual([])
      }
      expect(await readTaskFixtures(world.db)).toHaveLength(1)
      writeFileSync(world.releasePath, 'release\n')
      await waitFor(
        async () => (await attemptsOf(world.db, missionId))[0]?.status === 'validated',
        'attempt settlement',
      )
      expect(await attemptsOf(world.db, missionId)).toHaveLength(1)
    } finally {
      await world.cleanup()
    }
  }, 90_000)

  test('concurrent drives of one mission launch its action exactly once (the single flight)', async () => {
    const world = await missionWorld(harness, 'flight')
    try {
      const missionId = await world.launchMission('flight')
      const app = world.application()
      const outcomes = await Promise.all([
        app.automation.drive(missionId),
        app.automation.drive(missionId),
        app.automation.drive(missionId),
      ])
      expect(outcomes[0]!.stop).toBe('async-boundary')
      expect(await readTaskFixtures(world.db)).toHaveLength(1)
      expect(await attemptsOf(world.db, missionId)).toHaveLength(1)
    } finally {
      await world.cleanup()
    }
  }, 90_000)

  test('negative control: a detached drive (the HEAD shape) keeps writing after the drain', async () => {
    const world = await missionWorld(harness, 'detached')
    try {
      const missionId = await world.launchMission('detached')
      const source = world.application()
      const detached = source.automation.drive(missionId)
      const recording = harness.recordStatements()
      expect(await closeAndDrain(source.work.control)).toEqual({ drained: true })
      await detached
      recording.stop()
      expect(writesOf(recording.statements).length).toBeGreaterThan(0)
    } finally {
      await world.cleanup()
    }
  }, 90_000)

  test('a refused route drive leaves its deferred hint inside the request; the sweep settles the mission', async () => {
    const world = await missionWorld(harness, 'refused')
    try {
      const missionId = await world.launchMission('refused')
      const source = world.application()
      source.work.control.close()
      const operations = composeDevelopmentMissionOperations({
        repositoryBaselines: createFileRepositoryBaselineEffectsFactory(),
        db: world.db,
        repositories: createRepositoryIdentityQueries(world.db),
        maintenanceState: createMaintenanceStateStore(world.db),
        automation: source.automation,
        admissionLookup: world.lookup,
        mrEffects: {} as never,
        repositoryClaimKeys: {} as never,
        legacyAdmissionsEnabled: async () => true,
        work: source.work.work as ApplicationWork,
      })
      // The route launch (I-8's main path): the mission is admitted and stashed inside the request, its drive refused.
      const created = await operations.launch(
        { userId: world.userId } as never,
        {
          idempotencyKey: 'rfc714-refused-launch',
          repositoryId: world.repositoryId,
          repositoryGroupId: null,
          submission: { kind: 'direct', title: 'Add feature', body: 'do the thing', uploads: [] },
          delivery: { kind: 'create-merge-request' },
          requestedEmployee: { id: world.employeeId, revision: 1 },
          requestedPolicy: null,
        } as never,
      )
      const launchedId = (created.body as { missionId: string }).missionId
      const mission = await createMissionPersistence(world.db).getMission(launchedId)
      expect((await hintsOf(world.db, launchedId)).map((hint) => hint.deliveryKey)).toEqual([
        `mission-drive-deferred:${launchedId}:${mission!.revision}`,
      ])
      expect(await attemptsOf(world.db, launchedId)).toEqual([])
      // A refused cancel's drive leaves its hint too (the cancel itself settled in the request).
      await operations.cancel(missionId)
      expect((await hintsOf(world.db, missionId)).map((hint) => hint.source)).toEqual([
        'mission-drive-deferred',
      ])
      const next = world.application()
      expect((await next.automation.sweepWakes()).reconciled).toBe(2)
      expect(await attemptsOf(world.db, launchedId)).toHaveLength(1)
      expect((await createMissionPersistence(world.db).getMission(missionId))?.status).toBe(
        'canceled',
      )
    } finally {
      await world.cleanup()
    }
  }, 90_000)

  test('the terminal watch ends with the admission and never notifies; the sweep collects the attempt from its row', async () => {
    const world = await missionWorld(harness, 'watch')
    try {
      const missionId = await world.launchMission('watch')
      const observed: string[] = []
      const source = world.application(observed)
      expect((await source.automation.drive(missionId)).stop).toBe('async-boundary')
      expect(await workInFlight(source.work.control)).toEqual({ 'action-terminal-watch': 1 })
      expect(await closeAndDrain(source.work.control)).toEqual({ drained: true })
      // The task ends after the freeze: the aborted watch never notifies, nothing development-owned is written.
      const recording = harness.recordStatements()
      writeFileSync(world.releasePath, 'release\n')
      await waitFor(
        async () => (await readTaskFixtures(world.db))[0]?.status === 'done',
        'task completion',
      )
      await delay(200)
      recording.stop()
      expect(observed).toEqual([])
      expect(writesOf(recording.statements).filter((sql) => sql.includes('development_'))).toEqual(
        [],
      )
      expect(['claimed', 'running']).toContain(
        (await attemptsOf(world.db, missionId))[0]?.status ?? 'missing',
      )
      const next = world.application()
      await next.automation.sweepWakes()
      expect(await attemptsOf(world.db, missionId)).toEqual([
        expect.objectContaining({ status: 'validated' }),
      ])
      // Once: a second pass finds nothing in flight.
      await next.automation.sweepWakes()
      expect(await attemptsOf(world.db, missionId)).toHaveLength(1)
    } finally {
      await world.cleanup()
    }
  }, 90_000)
  test('a mission canceled while its action ran is not driven by every sweep once the action ended', async () => {
    // Implementation gate: cancel leaves the mission terminal with its current attempt claimed; a terminal reconcile
    // never collects it, so the in-flight pass drove the mission on every tick, forever (a BEGIN IMMEDIATE and 11 reads
    // per mission each 30 s, `reconciled` counting the no-op).
    const world = await missionWorld(harness, 'canceled')
    try {
      const missionId = await world.launchMission('canceled')
      const app = world.application()
      expect((await app.automation.drive(missionId)).stop).toBe('async-boundary')
      const operations = composeDevelopmentMissionOperations({
        repositoryBaselines: createFileRepositoryBaselineEffectsFactory(),
        db: world.db,
        repositories: createRepositoryIdentityQueries(world.db),
        maintenanceState: createMaintenanceStateStore(world.db),
        automation: app.automation,
        admissionLookup: world.lookup,
        mrEffects: {} as never,
        repositoryClaimKeys: {} as never,
        legacyAdmissionsEnabled: async () => true,
        work: app.work.work as ApplicationWork,
      })
      expect((await operations.cancel(missionId)).status).toBe('canceled')
      writeFileSync(world.releasePath, 'release\n')
      await waitFor(
        async () => (await readTaskFixtures(world.db))[0]?.status === 'done',
        'task completion',
      )
      // The action's terminal watch polls (about once a second): when it sees the task end, the observer records the
      // execution's hint and drives the (terminal) mission, which consumes it. Let that settle before recording the
      // sweeps — under load it otherwise lands inside the recording window, a write that is the observer's, not the
      // sweep's (seen once on PostgreSQL during RFC-715's centralized verification).
      await waitFor(async () => {
        const hints = await hintsOf(world.db, missionId)
        return (
          hints.some((hint) => hint.source === 'agent-execution' && hint.consumedAt !== null) &&
          (await app.work.control.drain(Date.now())).drained
        )
      }, 'terminal observation')
      // Task execution may still close its launch intent meanwhile (seen once on PostgreSQL in RFC-715's centralized
      // verification): that write is not the sweep's own.
      for (let pass = 0; pass < 2; pass += 1) {
        const quiet = await recordOwnStatements(harness, () => app.automation.sweepWakes())
        expect(quiet.result.reconciled).toBe(0)
        expect(quiet.statements.length).toBeGreaterThan(0)
        expect(writesOf(quiet.statements)).toEqual([])
      }
    } finally {
      await world.cleanup()
    }
  }, 90_000)
  test('a sweep over a still-running script action writes nothing', async () => {
    const world = await missionWorld(harness, 'script', 'script')
    try {
      const missionId = await world.launchMission('script')
      const source = world.application()
      expect((await source.automation.drive(missionId)).stop).toBe('async-boundary')
      expect(await attemptsOf(world.db, missionId)).toEqual([
        expect.objectContaining({ status: expect.stringMatching(/^(claimed|running)$/) }),
      ])
      // The script runs (blocked on its release file): each pass reads its execution read-only and writes nothing;
      // driving the mission instead would record a wait decision, a fact snapshot and a revision on every pass.
      for (let pass = 0; pass < 3; pass += 1) {
        const quiet = await recordOwnStatements(harness, () => source.automation.sweepWakes())
        expect(quiet.result.reconciled).toBe(0)
        expect(quiet.statements.length).toBeGreaterThan(0)
        expect(writesOf(quiet.statements)).toEqual([])
      }
      writeFileSync(world.releasePath, 'release\n')
      await waitFor(
        async () => (await attemptsOf(world.db, missionId))[0]?.status === 'validated',
        'script attempt settlement',
      )
      expect(await attemptsOf(world.db, missionId)).toHaveLength(1)
    } finally {
      await world.cleanup()
    }
  }, 90_000)
})
