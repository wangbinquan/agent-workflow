// RFC-714 (RFC-294 P1, third batch; design §3 "守卫") — the source shapes the provider-switch freeze relies on after
// RFC-714, locked so a refactor cannot quietly undo them:
//   A  the mission drive after a route mutation, the execution terminal watch and the terminal observation run as the
//      application's admitted, abortable work (no `void automation.drive`, no `void input.observer.agent(…)`, no
//      signal-less terminal wait); the durable mission wake is a registered session handle whose first admitted tick
//      after each start recovers and whose every tick sweeps, as admitted abortable work (`wakeRounds`), probing an
//      in-flight execution read-only through the launcher collect asks — and its mission progress COUNTS as a live write
//      (never inside the uncounted scope);
//   B  `runUncountedWrites` appears only in the registered writers (a new exemption must edit this ledger: an exemption
//      that hides a write the source cannot recompute makes an instant rollback lossy); the daemon's PostgreSQL client
//      takes `countsAsLiveWrite` from the runtime's live-write horizon; the maintenance service follows the window;
//   C  `memory-distill-recover-running` is no close participant (a frozen source's close writes nothing).
// Every detector runs on a synthetic negative control first.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_CLOSE_PARTICIPANTS,
} from '@/bootstrap/daemonLifecycleProgram'

const SRC = join(import.meta.dir, '../src')
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (name.endsWith('.ts')) out.push(path)
  }
  return out
}

/** Calls of `runUncountedWrites(` per file (the definition file excluded). */
function uncountedWriters(files: ReadonlyMap<string, string>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [path, text] of files) {
    if (path === 'platform/persistence/liveWriteHorizon.ts') continue
    const count = text.match(/\brunUncountedWrites\(/g)?.length ?? 0
    if (count > 0) out[path] = count
  }
  return out
}

const DETACHED_MISSION_WORK = [
  /void\s+automation\s*\.\s*drive\(/,
  /void\s+(?:\w+\s*\.\s*)*\w*[oO]bserver\s*\./,
  /void\s+env\s*\.\s*awaitTerminal\(/,
]

function detachedMissionWork(text: string): string[] {
  return DETACHED_MISSION_WORK.filter((pattern) => pattern.test(text)).map(String)
}

/** The registered uncounted writers and how many scopes each declares (design §0 第 3.2 条). */
const UNCOUNTED_WRITERS: Readonly<Record<string, number>> = Object.freeze({
  // The memory-distill and process-insight handles' `beforeStart` repairs.
  'bootstrap/daemonSession.ts': 2,
  // The post-ready steps (resource reverify, the admin hint).
  'bootstrap/daemonLifecycleProgram.ts': 1,
  // Run observation's projection, backfill, retention, hint merger and statistic jobs (one wrapper over all of them).
  'modules/run-observability/composition/runObservation.ts': 1,
  // The session and PAT last-used touch.
  'modules/identity-access/infrastructure/authPersistence.ts': 2,
})

describe('RFC-714 A — mission drives, terminal watches and observations are admitted work', () => {
  test('negative control: the detached shapes are detected', () => {
    expect(detachedMissionWork('  void automation.drive(missionId).then(() => {})')).toHaveLength(1)
    expect(detachedMissionWork('void input.observer.agent(ref)')).toHaveLength(1)
    expect(detachedMissionWork('void terminalObserver.script(ref)')).toHaveLength(1)
    expect(detachedMissionWork('void env\n  .awaitTerminal(ref, 10)')).toHaveLength(1)
  })

  test('no development-automation, task-execution or bootstrap file starts them detached', () => {
    for (const dir of ['modules/development-automation', 'modules/task-execution', 'bootstrap']) {
      for (const path of sourceFiles(join(SRC, dir))) {
        expect(detachedMissionWork(readFileSync(path, 'utf8')), relative(SRC, path)).toEqual([])
      }
    }
  })

  test('the route drive, the watch and the observation launch on the admission with abortOnClose', () => {
    const handlers = read('modules/development-automation/application/missionOperationHandlers.ts')
    expect(handlers).toContain("deps.work.launch(\n      'mission-drive',")
    expect(handlers).toContain('{ abortOnClose: true }')
    // The admitted work hands its signal to the drive (it stops between steps when the admission closes).
    expect(handlers).toContain('(signal) => automation.drive(missionId, { signal })')
    expect(handlers).toContain('mission-drive-deferred:${missionId}:${mission.revision}')
    const runners = read('modules/task-execution/application/actionExecutionRunners.ts')
    expect(runners).toContain('env.work.launch(\n    ACTION_TERMINAL_WATCH_WORK_KIND,')
    expect(runners).toContain(
      'await env.awaitTerminal(executionRef, env.terminalPollMs ?? 1_000, signal)',
    )
    // RFC-737: the module admits its observations; the bundle hands it the application's admission.
    const observations = read(
      'modules/development-automation/application/executionTerminalObserver.ts',
    )
    expect(observations).toContain(
      'input.work.launch(MISSION_TERMINAL_OBSERVATION_WORK_KIND, run, {',
    )
    expect(observations).toContain('abortOnClose: true,')
    const bundle = read('bootstrap/daemonModules/developmentAutomation.ts')
    expect(bundle).toContain(
      'createMissionTerminalObservations({\n    work: input.applicationWork,',
    )
    expect(bundle.match(/work: input\.applicationWork,/g)).toHaveLength(5)
  })

  test('every drive of the composition goes through its single flight', () => {
    const composition = read('modules/development-automation/composition.ts')
    expect(composition).toContain('const drive = createMissionDriveCoalescer(')
    expect(composition).toContain('missionDrive.bind(drive)')
    expect(composition).toContain('drive: (missionId, options) => drive(missionId, options),')
    expect(composition).toMatch(
      /recover: \(options\) =>\s+recoverMissions\(reconcileDeps, persistence\.recoveryReaders, drive, options\?\.signal\),/,
    )
  })

  test('the sweep probes an in-flight execution read-only, through the launcher collect asks', () => {
    const sweep = read('modules/development-automation/application/missionWakeSweep.ts')
    expect(sweep).toContain('if (await inFlightAttemptStillRunning(deps, actionRunId)) return null')
    // The probe asks the launcher collect would ask (agent or script), never a fixed one: the two cannot disagree.
    expect(sweep).not.toContain('agentLauncher.fetchOutcome')
    const orchestrator = read(
      'modules/development-automation/application/agentActionOrchestrator.ts',
    )
    expect(orchestrator).toContain('const inFlight = await inFlightAttemptOf(deps, actionRunId)')
    expect(orchestrator.match(/inFlightAttemptOf\(deps, actionRunId\)/g)).toHaveLength(2)
  })

  test('the durable wake is a registered handle; its recovery and sweep are counted business progress', () => {
    expect(DAEMON_BACKGROUND_JOBS.map(({ id }) => id)).toContain('development-wake')
    const session = read('bootstrap/daemonSession.ts')
    const at = session.indexOf("id: 'development-wake',")
    expect(at).toBeGreaterThan(0)
    const handle = session.slice(at, session.indexOf('})', session.indexOf('onError', at)))
    expect(handle).toContain('intervalMs: DAEMON_CADENCE.developmentWakeSweep')
    // RFC-739: that a start only marks the recovery due (no I/O: it would hold start-up and resume behind every recovered
    // drive) and which round makes it is behaviour now (`rfc739-background-rounds.test.ts`); the handle hands on both halves.
    expect(session).toContain(
      'const missionWakeRounds = runtime.developmentAutomationModules.wakeRounds',
    )
    expect(handle).toContain('beforeStart: missionWakeRounds.startPeriod,')
    expect(handle).toContain('run: missionWakeRounds.run,')
    expect(handle).not.toContain('.recover(')
    expect(handle).not.toContain('runUncountedWrites')
    expect(session).toContain("'development-wake': developmentWakeRuntimeFactory,")
    // The tick is admitted, abortable work: a freeze aborts its drives with the route drives.
    const bundle = read('bootstrap/daemonModules/developmentAutomation.ts')
    expect(bundle).toMatch(
      /const wakeRounds = createDevelopmentMissionWakeRounds\(\{\s+work: input\.applicationWork,/,
    )
    const tick = read('modules/development-automation/application/missionWakeTick.ts')
    expect(tick).toMatch(/deps\.work\.launch\(\s+MISSION_WAKE_SWEEP_WORK_KIND,/)
    expect(tick).toMatch(/options\.recover\s+\? await deps\.recover\(\{ signal \}\)/)
    expect(tick).toContain('await deps.sweepWakes({ signal })')
    expect(tick).toContain('{ abortOnClose: true },')
    expect(tick).toContain('if (!launched.admitted) return false')
  })
})

describe('RFC-714 B — the uncounted writers and the horizon wiring', () => {
  const files = new Map(
    sourceFiles(SRC).map((path) => [relative(SRC, path), readFileSync(path, 'utf8')] as const),
  )

  test('negative control: a new scope in an unregistered file is detected', () => {
    const overrides = new Map(files)
    overrides.set(
      'modules/task-execution/application/sneaky.ts',
      'await runUncountedWrites(() => launchTask())',
    )
    expect(uncountedWriters(overrides)).not.toEqual(UNCOUNTED_WRITERS)
  })

  test('runUncountedWrites appears only in the registered writers', () => {
    // The corpus floor: an emptied scan root must not pass.
    expect(files.size).toBeGreaterThanOrEqual(2000)
    expect(uncountedWriters(files)).toEqual(UNCOUNTED_WRITERS)
  })

  test('the daemon PostgreSQL client counts through the runtime horizon; the hosted client keeps its barrier', () => {
    const runtime = read('platform/persistence/databaseProviderRuntime.ts')
    expect(runtime).toContain('countsAsLiveWrite: liveWriteHorizon.countsAsLiveWrite,')
    expect(runtime).toContain(
      'onFirstLiveWriteCommitted: liveWriteHorizon.firstLiveWriteCommitted,',
    )
    const hosted = read('modules/system-operations/composition/crewstationDeployment.ts')
    expect(hosted).toContain('countsAsLiveWrite: barrier.isEnforcing,')
  })

  test('the session starts serving and releases the fence before any handle starts', () => {
    const session = read('bootstrap/daemonProviderRuntimeSession.ts')
    const resume = session.slice(session.indexOf('resume(lifecycleInput) {'))
    const serving = resume.indexOf('input.liveWriteHorizon?.startServing()')
    const release = resume.indexOf('input.writeFence?.release()')
    const firstStart = resume.indexOf('await factory.start(lifecycleInput)')
    expect(serving).toBeGreaterThan(0)
    expect(release).toBeGreaterThan(0)
    expect(serving).toBeLessThan(firstStart)
    expect(release).toBeLessThan(firstStart)
  })

  test('rollback and finalize wait, bounded, for the run tail on the target lock (design gate B4 / N1)', () => {
    const coordinator = read(
      'modules/system-operations/infrastructure/databaseMigrationCoordinator.ts',
    )
    expect(coordinator).toMatch(
      /async rollback\(input: DatabaseMigrationOperationInput\) \{\s+return await afterRunSettles\(input\.operationId,/,
    )
    expect(coordinator).toMatch(
      /async finalize\(input: DatabaseMigrationOperationInput\) \{[\s\S]{0,200}?const status = await afterRunSettles\(input\.operationId,/,
    )
    expect(coordinator).toContain(
      'if (!isDatabaseMigrationTargetProbeUnavailable(error) || now() >= deadline) throw error',
    )
  })

  test('only a daemon session holds the horizon, before its first boot step; an unheld runtime counts (the CLI)', () => {
    const session = read('bootstrap/daemonSession.ts')
    const hold = session.indexOf('input.provider.liveWriteHorizon.holdUntilServing()')
    expect(hold).toBeGreaterThan(0)
    expect(hold).toBeLessThan(session.indexOf('await input.provider.primeRollbackWindow()'))
    const holders = [...files].filter(([, text]) => /\.holdUntilServing\(\)/.test(text))
    expect(holders.map(([path]) => path)).toEqual(['bootstrap/daemonSession.ts'])
    expect(read('platform/persistence/liveWriteHorizon.ts')).toContain('let serving = true')
  })

  test('the maintenance service follows the rollback window; finalize closes it', () => {
    const session = read('bootstrap/daemonSession.ts')
    expect(session).toContain('rollbackWindow: liveWriteHorizon,')
    expect(session).toContain("onFinalized: () => liveWriteHorizon.closeWindow('finalized'),")
    expect(session).toContain('await input.provider.primeRollbackWindow()')
  })
})

describe('RFC-714 C — a frozen source closes without writing', () => {
  test('memory-distill-recover-running is no close participant; the recovery runs in its handle beforeStart', () => {
    expect(DAEMON_CLOSE_PARTICIPANTS.map(({ id }) => id)).not.toContain(
      'memory-distill-recover-running',
    )
    const session = read('bootstrap/daemonSession.ts')
    expect(session).not.toContain("id: 'memory-distill-recover-running'")
    expect(session).toContain(
      'beforeStart: () => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning()),',
    )
  })

  test('the fence engages only after a successful pause', () => {
    const session = read('bootstrap/daemonProviderRuntimeSession.ts')
    const pause = session.slice(session.indexOf('pause(lifecycleInput) {'))
    const failures = pause.indexOf(
      "throw lifecycleFailure('failed to pause daemon provider runtime session'",
    )
    const engage = pause.indexOf('input.writeFence?.engage()')
    expect(failures).toBeGreaterThan(0)
    expect(engage).toBeGreaterThan(failures)
  })
})
