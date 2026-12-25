// RFC-713 design §3 "守卫" (RFC-294 P1, review-2026-12-16 R43) — the wiring that keeps the request-started long work
// and the provider switch's pause inside the freeze.
//
// Behaviour is locked by the rfc713 behaviour suites on both engines; these source locks keep the shape they depend on
// from quietly coming back: every module that launches long work takes the application's work admission as a required
// dependency, no Intent turn is fired outside it (`void fireTurn(` / `void dispatchIntentTurn(` are gone), the narrative
// hands the admission's signal to its run, the batch import hands it to every clone, the detached writes of this batch
// (the workgroup late kick, the observation bumps) run only through it, the statistic jobs fence their marks, the
// runtime-test pause has no cap of its own on a provider switch, the session's pause is a provider switch's stop with
// its ownership recorded first, the migration admission bounds it, and the failure detail never enters the manifest. The
// required field and the detached turns are fed forged sources at the end.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(import.meta.dir, '..', 'src')
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8')

/** The interface body named `name` in `source` (up to its closing brace at column 0). */
function interfaceBody(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name}`)
  if (start < 0) throw new Error(`interface ${name} not found`)
  return source.slice(start, source.indexOf('\n}', start))
}

/** The text from `start` up to the first line `end` (exclusive), for a function's own body. */
function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  if (from < 0) throw new Error(`${start} not found`)
  const to = source.indexOf(end, from + start.length)
  return source.slice(from, to < 0 ? undefined : to)
}

/** The Intent turns a file fires without waiting for them (outside the admission). */
const detachedIntentTurns = (source: string): string[] =>
  source.match(/void (?:fireTurn|dispatchIntentTurn)\(/g) ?? []

/** Whether the interface states the field as written: required, of exactly that type. */
const requires = (source: string, name: string, field: RegExp): boolean =>
  field.test(interfaceBody(source, name))

describe('RFC-713 the long work runs inside the application work admission', () => {
  test('every module that launches long work requires the admission', () => {
    const required: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        'modules/intent/application/dispatcher.ts',
        'IntentDispatchDeps',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'modules/intent/inbound/http/intentSessionRoutes.ts',
        'IntentSessionRouteDependencies',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'bootstrap/daemonModules/intent.ts',
        'DaemonIntentInput',
        /readonly applicationWork: ApplicationWork$/m,
      ],
      [
        'modules/workspace-insight/application/changeNarrative.ts',
        'ChangeNarrativeDeps',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'modules/source-control/infrastructure/local/repositoryBatchImport.ts',
        'RepoBatchImportDeps',
        /^ {2}work: ApplicationWork$/m,
      ],
      [
        'modules/task-execution/application/ports/workgroupTaskRoom.ts',
        'WorkgroupTaskRoomCommandDependencies',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'modules/run-observability/application/projection/projection.ts',
        'ObservationProjectionDeps',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'modules/run-observability/composition/runObservation.ts',
        'RunObservationInput',
        /readonly work: ApplicationWork$/m,
      ],
      [
        'bootstrap/daemonModules/digitalEmployee.ts',
        'DaemonDigitalEmployeeInput',
        /readonly applicationWork: ApplicationWork$/m,
      ],
    ]
    for (const [path, name, field] of required) {
      expect(requires(read(path), name, field), `${path} ${name}`).toBe(true)
    }
    // Inline dependency shapes (no named interface).
    const clarify = read('modules/collaboration/application/clarifyFollowup.ts')
    expect(
      between(
        clarify,
        'export function createClarifyFollowupOperations(',
        '): ClarifyFollowupOperations',
      ),
    ).toMatch(/readonly work: ApplicationWork$/m)
    expect(
      between(
        read('modules/collaboration/composition/collaborationRouteOperations.ts'),
        'export function composeCollaborationRouteOperations(input: {',
        '}): CollaborationRouteOperations',
      ),
    ).toMatch(/readonly work: ApplicationWork$/m)
    expect(
      between(
        read('modules/development-automation/application/graph-development/viewPlanning.ts'),
        'export function createGraphViewPlanning(deps: {',
        '}) {',
      ),
    ).toMatch(/readonly work: ApplicationWork$/m)
    expect(
      between(
        read('modules/development-automation/composition/graphDevelopment.ts'),
        'export function composeGraphDevelopment(input: {',
        '}) {',
      ),
    ).toMatch(/^ {2}work: ApplicationWork$/m)
    expect(
      between(
        read('modules/source-control/infrastructure/cachedRepositoryOperations.ts'),
        'export function composeCachedRepositoryOperations(input: {',
        '}): CachedRepositoryOperations',
      ),
    ).toMatch(/readonly work: ApplicationWork$/m)
    expect(
      between(
        read('modules/workspace-insight/composition/taskWorkspaceInsight.ts'),
        'export function composeTaskWorkspaceInsight(input: {',
        '}): TaskWorkspaceInsight',
      ),
    ).toContain("Pick<ChangeNarrativeDeps, 'runtimes' | 'runner' | 'work'>")
  })

  test('the application hands its own admission to each of them', () => {
    const application = read('bootstrap/daemonApplication.ts')
    // RFC-714: development automation (mission drives, terminal watches and observations) is the fourth.
    expect(application.match(/applicationWork: applicationWork\.work,/g)?.length).toBe(4)
    const http = read('bootstrap/daemonHttpComposition.ts')
    // Collaboration follow-ups, the narrative, the batch import, the workgroup room and run observation (beside
    // RFC-712's webhook ingress, replay and MCP surface).
    expect(http.match(/work: input\.applicationWork,/g)?.length).toBeGreaterThanOrEqual(7)
    for (const anchor of [
      'work: input.applicationWork,\n  })\n  const workgroupTaskRoom',
      // RFC-730: the narrative's run is task execution's participant over the narrative family.
      'binding: narrativeSystemAgentBinding,\n        }),\n        // RFC-713',
    ]) {
      expect(http).toContain(anchor)
    }
  })

  test('no Intent turn is fired outside the admission', () => {
    for (const path of [
      'modules/intent/inbound/http/intentSessionRoutes.ts',
      'modules/intent/application/dispatcher.ts',
    ]) {
      expect(detachedIntentTurns(read(path)), path).toEqual([])
    }
    const routes = read('modules/intent/inbound/http/intentSessionRoutes.ts')
    expect(routes.match(/await fireTurn\(/g)?.length).toBe(10)
    expect(routes).toContain('return launchReservedIntentTurn(')
    const dispatcher = read('modules/intent/application/dispatcher.ts')
    expect(dispatcher).toContain('const launched = deps.work.launch(')
    expect(dispatcher).toContain('{ abortOnClose: true },')
    // The chained successors: the graph repair is launched (refused → settled), a queued change activated only inside
    // admitted work.
    expect(dispatcher).toContain(
      'await launchReservedIntentTurn(deps, sessionId, actor, outcome.graphRepair)',
    )
    expect(dispatcher).toContain('await launchQueuedIntentWorkingSet(deps, sessionId, actor)')
    expect(dispatcher).not.toMatch(
      /}\s*finally\s*{[^]*?const next = await activateIntentWorkingSetChange\(/,
    )
    const engine = read('modules/intent/application/turnEngine.ts')
    expect(engine).toContain("return 'intent-run-provider-switch'")
    expect(engine).toContain('code: stoppedByAdmission ?? `intent-run-${result.status}`,')
  })

  test('the long work hands the admission signal to what it runs', () => {
    // RFC-730: the narrative hands the signal to task execution's narrative run, which hands it to the system agent.
    expect(read('modules/workspace-insight/application/changeNarrative.ts')).toContain(
      '    runtime,\n    signal,\n',
    )
    // RFC-731: that the admission stopped the run is asked of the admission's own signal (a user's cancel aborts the
    // combined one too), so a switch or a shutdown is recorded as interrupted, not as a failure.
    expect(read('modules/workspace-insight/application/changeNarrative.ts')).toContain(
      'applicationWorkAbortCause(admission)',
    )
    expect(read('modules/task-execution/infrastructure/changeNarrativeGeneration.ts')).toContain(
      'abortSignal: request.signal,',
    )
    const batch = read('modules/source-control/infrastructure/local/repositoryBatchImport.ts')
    expect(batch).toContain('REPOSITORY_IMPORT_WORK_KIND,')
    expect(batch).toMatch(/\/\/ RFC-713: the freeze's abort kills[^\n]*\n\s+signal,/)
    const clarify = read('modules/collaboration/application/clarifyFollowup.ts')
    expect(clarify).toContain('const launched = options.work.launch(')
    expect(clarify).toContain('inFlight.abort.abort(signal.reason)')
    const planning = read(
      'modules/development-automation/application/graph-development/viewPlanning.ts',
    )
    expect(planning).toContain("stoppedByAdmission ? 'interrupted'")
    expect(planning).toContain(
      "await update(running, 'interrupted', { request, error: ADMISSION_STOPPED })",
    )
  })

  test('the detached writes of this batch run only through the admission', () => {
    const room = read('modules/task-execution/application/workgroup/taskRoomCommands.ts')
    expect(room).toContain('const lateKick = dependencies.work.launch(')
    expect(room).not.toMatch(/setTimeout\(\(\) => {\s*\/\/[^\n]*\n[^]*?continueIfStillParked/)
    const projection = read('modules/run-observability/application/projection/projection.ts')
    const afterDeleted = between(projection, 'afterDeletedCommit(taskIds) {', '\n    },\n  }')
    expect(afterDeleted).not.toMatch(/void deps\.store\s*\.(mark|bumpVersions)\(/)
    expect(afterDeleted).toContain('deps.work.launch(OBSERVATION_VERSION_BUMP_WORK_KIND')
    const store = read('modules/run-observability/infrastructure/projection/projectionStore.ts')
    expect(store).toContain(
      "const launched = afterCommitWork.launch('observation-version-bump', bump)",
    )
    expect(read('modules/run-observability/composition/runObservation.ts')).toContain(
      'createProjectionStore(input.db, { report, afterCommitWork: input.work })',
    )
    const mirror = read('modules/source-control/infrastructure/local/repositoryMirrorCache.ts')
    expect(mirror).not.toMatch(/await withTimeout\(work,/)
    expect(mirror).toContain('const result = await withAbortingTimeout(')
  })

  test('the statistic jobs fence their marks; the runtime-test pause has no cap of its own on a switch', () => {
    const jobs = read('modules/run-observability/application/statistics/statisticJobs.ts')
    expect(interfaceBody(jobs, 'StatisticJobsDeps')).toMatch(
      /readonly marks: StatisticJobMarkFence$/m,
    )
    expect(jobs).toContain('const marksSettled = deps.marks.close()')
    expect(read('modules/run-observability/composition/runObservation.ts')).toContain(
      'jobMarks.mark(() => readMarks(taskIds, when))',
    )
    // RFC-739: how long each kind of stop waits is behaviour (`rfc713-provider-switch-detached-work.test.ts`, I-16).
    expect(read('bootstrap/daemonSession.ts')).toContain('service: runtime.mcpRuntimeTests,')
    const diagnostics = read('modules/resource-catalog/application/mcps/runtimeDiagnostics.ts')
    expect(diagnostics).toContain('await Promise.allSettled([...this.timerReconciles])')
    expect(diagnostics).not.toMatch(/void this\.reconcile\(\)/)
  })

  test("the session's pause is a provider switch's stop, owned first, bounded by the admission", () => {
    const session = read('bootstrap/daemonProviderRuntimeSession.ts')
    expect(session).toContain("const failures = await freezeRuntime('provider-switch')")
    expect(session).toContain("if (step === 'drain') active.drained = true")
    const controller = read('bootstrap/daemonProviderSession.ts')
    const pause = between(controller, 'async pauseBackgroundWriters(lifecycleInput', '\n    },')
    expect(pause.indexOf('pausedByOperationId = lifecycleInput.operationId')).toBeGreaterThan(0)
    expect(pause.indexOf('pausedByOperationId = lifecycleInput.operationId')).toBeLessThan(
      pause.indexOf('await current.pause(lifecycleInput)'),
    )
    const admission = read(
      'modules/system-operations/infrastructure/databaseMigrationDaemonAdmission.ts',
    )
    expect(admission).toContain(
      'const budgetEnd = Math.max(deadline, startedAt + pauseBudgetFloorMs)',
    )
    expect(admission).toContain("'database-admission-pause-timeout',")
    expect(admission).toContain('if (pausing) startRecoveryAfterFailedPause(input.operationId)')
    // The model-run handles stop their tick on a provider switch.
    const handles = read('bootstrap/daemonProviderRuntimeHandles.ts')
    expect(handles).toContain("tickAbort.abort('daemon-provider-runtime-paused')")
    const daemon = read('bootstrap/daemonSession.ts')
    expect(daemon).toContain('run: (_lifecycle, signal) => runtime.processInsights.tick(signal),')
    // RFC-739: that the round hands the signal to the tick is behaviour (`rfc739-distill-configuration.test.ts`).
    expect(daemon).toContain('run: (_lifecycle, signal) => memoryDistillRound(signal),')
  })

  test('the failure detail is recorded beside the manifest, never in it', () => {
    const domain = read('modules/system-operations/domain/databaseMigration.ts')
    const failureSchema = between(
      domain,
      'const DatabaseMigrationFailureSchema = z',
      'export type DatabaseMigrationFailure =',
    )
    expect(failureSchema).not.toContain('inFlight')
    expect(failureSchema).toContain('.strict()')
    const runner = read('modules/system-operations/application/databaseMigrationRunner.ts')
    expect(runner).toContain(
      'recordFailureDetail(operationId, failedAt, failure.detailCode, error)',
    )
    expect(
      read('modules/system-operations/infrastructure/fileDatabaseMigrationArtifactStore.ts'),
    ).toContain("export const DATABASE_MIGRATION_FAILURE_DETAIL_FILE = 'failure-detail.json'")
    // The Settings page's display is locked by the frontend suite (`rfc713-provider-switch-failures.test.tsx`).
  })

  test('negative control: an optional or missing admission and a detached turn are named', () => {
    const work = /readonly work: ApplicationWork$/m
    const deps = (member: string): string =>
      `export interface ForgedDeps {\n${member}\n}\nexport interface Other {\n  readonly work: ApplicationWork\n}\n`
    expect(requires(deps('  readonly work: ApplicationWork'), 'ForgedDeps', work)).toBe(true)
    expect(requires(deps('  readonly work?: ApplicationWork'), 'ForgedDeps', work)).toBe(false)
    expect(requires(deps('  readonly work: ApplicationWork | null'), 'ForgedDeps', work)).toBe(
      false,
    )
    expect(requires(deps('  readonly log: Logger'), 'ForgedDeps', work)).toBe(false)
    expect(
      detachedIntentTurns(
        'await fireTurn(deps, id)\nvoid fireTurn(deps, id)\nvoid dispatchIntentTurn(deps, id)\n',
      ),
    ).toEqual(['void fireTurn(', 'void dispatchIntentTurn('])
  })
})
