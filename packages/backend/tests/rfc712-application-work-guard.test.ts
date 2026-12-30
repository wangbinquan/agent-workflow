// RFC-712 design §3 "守卫" — the wiring that keeps after-reply work inside the application's work admission.
//
// Behaviour is locked by the rfc712 behaviour suites on both engines; these source locks keep the shape they depend on
// from quietly coming back: the MCP transport and the webhook ingress take the admission as a required dependency, the
// detached writes of this batch (the MCP token audit, the ingress notifications, the workspace finalisation) run only
// through it, the runtime session holds it as a required third admission pair, the freeze closes and drains it before
// the pause, the admission primitive holds no module state, and the two request classifications do not come back. The two
// judgements that could go quiet (the freeze's order, the module state) are fed forged sources at the end.
// RFC-747 changed the text of the replay round's call (it names what could not be received); the lock follows it.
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

/** The freeze's steps, in the order they must run. */
const FREEZE_STEPS = [
  'await options.closeApplicationWork(lifecycle)',
  'waitForBusinessDrain(deadline)',
  'options.drainApplicationWork({ ...lifecycle, deadline })',
  // RFC-713: the pause runs within its own budget (`pauseWithinBudget` calls `pauseBackgroundWriters`).
  'await pauseWithinBudget(lifecycle, deadline)',
  "phase = 'frozen'",
]
/** The steps the freeze lacks, and those that run before the step they must follow. */
function freezeOrderFindings(admission: string): string[] {
  const freeze = admission.slice(admission.indexOf('const perform = (async'))
  const at = FREEZE_STEPS.map((step) => freeze.indexOf(step))
  return FREEZE_STEPS.flatMap((step, index) =>
    at[index]! < 0
      ? [`missing: ${step}`]
      : index > 0 && at[index]! < at[index - 1]!
        ? [`too early: ${step}`]
        : [],
  )
}

/** The top-level bindings that are not RFC-713's frozen refusal outcomes (`run`'s and `launch`'s: constants, not state). */
const moduleState = (primitive: string): string[] =>
  primitive
    .split('\n')
    .filter((line) => /^(?:export )?(?:let|var|const)\s/.test(line))
    .filter((line) => !/^const NOT_(?:ADMITTED|LAUNCHED)\b/.test(line))

describe('RFC-712 application work admission wiring', () => {
  test('the MCP transport requires the admission and runs every tool execution, audit included, through it', () => {
    const server = read('platform/mcp/server.ts')
    expect(interfaceBody(server, 'McpTransportDeps')).toMatch(/readonly work: ApplicationWork$/m)
    expect(server).toContain('await execution.work.run(')
    expect(server).toContain("longPoll ? 'mcp-long-poll' : 'mcp-tool'")
    expect(server).toContain('{ abortOnClose: longPoll }')
    expect(server).toContain('await audit?.(record)')
    expect(server.match(/await recordAudit\(\{/g)?.length).toBe(2)
    expect(server).not.toContain('void deps.tokenCallAudit.record')
    expect(server).toContain('outcome.admitted ? outcome.value : MAINTENANCE_TOOL_RESULT')
    expect(read('bootstrap/httpApplication.ts')).toContain('work: deps.applicationWork,')
  })

  test('watch_task is the declared long poll', () => {
    const tools = read('modules/task-execution/inbound/mcp/taskTools.ts')
    const watch = tools.slice(tools.indexOf("name: 'watch_task'"))
    expect(watch.slice(0, watch.indexOf('defineMcpTool('))).toContain('longPoll: true')
  })

  test('the webhook ingress requires the admission and the spool; its detached writes are admitted', () => {
    const receiver = read('modules/integration/application/receiveCodeHostWebhook.ts')
    const deps = interfaceBody(receiver, 'CodeHostWebhookReceiverDependencies')
    expect(deps).toMatch(/readonly work: ApplicationWork$/m)
    expect(deps).toMatch(/readonly spool: WebhookDeliverySpool$/m)
    expect(receiver).toContain("deps.work.run(\n        'webhook-ingress'")
    for (const path of [
      'modules/integration/application/verifiedWebhookIngress.ts',
      'modules/integration/application/replayWebhookDelivery.ts',
    ]) {
      const source = read(path)
      expect(source, path).not.toMatch(/void deps\.events\.(notify|nudge)\(/)
      expect(source, path).not.toContain('void deps.audit.touchEndpointLastDelivery(')
      expect(source, path).toContain(".run('event-notify'")
    }
  })

  test('the workspace finalisation is admitted', () => {
    const application = read('bootstrap/daemonApplication.ts')
    expect(application).toContain("'workspace-finalization',")
    expect(application).toContain(
      'async () => await workspaceMaintenance.finalizeClaimedWorkspace(taskId)',
    )
    expect(application).not.toContain(
      'finalizeWorkspace: (taskId) => workspaceMaintenance.finalizeClaimedWorkspace(taskId)',
    )
  })

  test('the runtime session holds the admission as a required third pair; the freeze drains it before the pause', () => {
    const session = read('bootstrap/daemonProviderRuntimeSession.ts')
    expect(interfaceBody(session, 'CreateDaemonProviderRuntimeSessionInput')).toMatch(
      /readonly applicationWork: ApplicationWorkControl$/m,
    )
    expect(read('bootstrap/daemonSession.ts')).toContain('applicationWork: input.applicationWork,')
    expect(
      freezeOrderFindings(
        read('modules/system-operations/infrastructure/databaseMigrationDaemonAdmission.ts'),
      ),
    ).toEqual([])
  })

  // RFC-712 implementation gate: the behaviour suites build the application and drive its admission directly, so they
  // stay green if the daemon session hands its runtime session a different admission than the one the application's
  // MCP transport and webhook ingress run through, or if the replay handle stops replaying. Lock that wiring.
  test("the daemon session controls the application's own admission and its handle replays the spool", () => {
    const session = read('bootstrap/daemonSession.ts')
    expect(session).toContain('applicationWork: application.applicationWork,')
    // RFC-739: that a round replays, and what it says, is behaviour (`rfc739-background-rounds.test.ts`).
    expect(session).toContain(
      'runWebhookSpoolReplayRound(runtime.webhookSpoolReplay, deliveryFailed, input.log),',
    )
    expect(session).toContain("'webhook-spool-replay': webhookSpoolReplayRuntimeFactory,")
    const application = read('bootstrap/daemonApplication.ts')
    expect(application.match(/createApplicationWork\(\)/g)).toHaveLength(1)
    expect(application).toContain('applicationWork: applicationWork.work,')
    expect(application).toContain('applicationWork: applicationWork.control,')
    expect(application).toContain('webhookSpoolReplay: http.webhookSpoolReplay,')
  })

  test('the admission primitive keeps no module state', () => {
    expect(moduleState(read('platform/background/applicationWork.ts'))).toEqual([])
  })

  test('negative control: a pause before the drain, a step gone, and a table at module level are named', () => {
    expect(
      freezeOrderFindings(
        [
          'await options.closeApplicationWork(lifecycle)',
          'const perform = (async () => {',
          '  await options.closeApplicationWork(lifecycle)',
          '  await pauseWithinBudget(lifecycle, deadline)',
          '  await options.drainApplicationWork({ ...lifecycle, deadline })',
          "  phase = 'frozen'",
          '})',
        ].join('\n'),
      ),
    ).toEqual([
      'missing: waitForBusinessDrain(deadline)',
      'too early: await pauseWithinBudget(lifecycle, deadline)',
    ])
    expect(
      moduleState(
        'const NOT_ADMITTED = Object.freeze({ admitted: false })\n' +
          'const inFlight = new Map<string, number>()\nexport let closed = false\n' +
          'export function run(): void {\n  const local = 1\n}\n',
      ),
    ).toEqual(['const inFlight = new Map<string, number>()', 'export let closed = false'])
  })
})
