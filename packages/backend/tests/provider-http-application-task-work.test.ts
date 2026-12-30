// Locks the ending of task work in the application fixture (`helpers/providerHttpApplication.ts`) and the check after each
// case (`setup.ts`).
//
// Defect class: a case launches a task and ends while the task's drive goes on. In a shared process the next file takes over
// the same PostgreSQL pool, so the drive's statements land in that file's recording (nightly 52192403478:
// `rfc369-workgroup-mint-receipt` was red for a task `rfc349-call-workgroup-frozen-contract` had launched).
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type { SystemAgentRunOptions } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import type { SchedulerDriverPort } from '@/modules/task-execution/public/commands'
import { createSession } from './helpers/auth/sessionStore'
import { createAgent } from './helpers/model/resourceWrites'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { rejectionOf } from './helpers/rejectionOf'
import { createUser } from './helpers/userFixture'

const TOKEN = 'w'.repeat(64)

/** What `setup.ts` asks after each case. */
async function leftRunning(): Promise<readonly string[]> {
  const hooks = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')
  ] as { name: string; leftRunning?(): Promise<readonly string[]> }[]
  const hook = hooks.find(({ name }) => name === 'providerHttpApplicationTaskWork')
  if (hook?.leftRunning === undefined) throw new Error('the fixture did not register its check')
  return await hook.leftRunning()
}

/** A driver that runs until it is aborted or let go, and needs a moment to stop. */
function heldDriver() {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const seen = { aborted: false, ended: false }
  const driver: SchedulerDriverPort = {
    async drive({ signal }) {
      signal.addEventListener('abort', () => {
        seen.aborted = true
        released.resolve()
      })
      entered.resolve()
      await released.promise
      await Bun.sleep(50)
      seen.ended = true
    },
    async cancelChild() {},
    async resumeChild() {},
    isTaskActive: () => false,
  }
  return { driver, seen, entered: entered.promise, release: () => released.resolve() }
}

describeEachProviderHttpApplication(
  'the application fixture and the task work of a case',
  { token: TOKEN, opencodeVersion: '1.14.25', dbVersion: 1, tempPrefix: 'aw-task-work-' },
  (scope) => {
    async function launch(taskWorkGoesOnBecause?: string) {
      await seedTestDefaultOpencodeRuntime(scope.harness.db)
      const held = heldDriver()
      const application = await scope.open({
        schedulerDriver: held.driver,
        ...(taskWorkGoesOnBecause === undefined ? {} : { taskWorkGoesOnBecause }),
      })
      const agent = await createAgent(scope.harness.db, {
        name: 'held',
        description: '',
        outputs: [],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'hold',
      })
      const response = await application.app.request(`/api/agents/${agent.id}/tasks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'held',
          description: 'held',
          scratch: true,
          allowClarify: false,
        }),
      })
      expect(response.status, await response.clone().text()).toBe(201)
      const { id } = (await response.json()) as { id: string }
      await held.entered
      return { application, held, id }
    }

    test('the check names a running drive; the disposal aborts it and waits until it has ended', async () => {
      const { application, held, id } = await launch()
      expect(await leftRunning()).toEqual([`drive of task ${id}`])
      // An application nobody has disposed is asked again after every later case, until its work has ended.
      expect(await leftRunning()).toEqual([`drive of task ${id}`])
      expect(held.seen).toEqual({ aborted: false, ended: false })
      await application.dispose()
      expect(held.seen).toEqual({ aborted: true, ended: true })
      expect(await leftRunning()).toEqual([])
    })

    test('the disposal stops admitted work that would run on until it is told to stop', async () => {
      const { db } = scope.harness
      await seedTestDefaultOpencodeRuntime(db)
      const entered = Promise.withResolvers<void>()
      const seen = { aborted: false }
      const application = await scope.open({
        intentTestDependencies: {
          async runFn({ abortSignal }: SystemAgentRunOptions) {
            const stopped = Promise.withResolvers<void>()
            abortSignal?.addEventListener('abort', () => stopped.resolve())
            entered.resolve()
            await stopped.promise
            seen.aborted = true
            return {
              status: 'aborted',
              exitCode: null,
              eventText: '',
              stderrTail: '',
              durationMs: 1,
              scratchDir: '/tmp/unused',
              scratchRetained: false,
              outputEvidence: emptySystemAgentOutputEvidence(),
            }
          },
        },
      })
      const owner = await createUser(db, {
        username: 'owner',
        displayName: 'Owner',
        role: 'user',
        password: 'longEnoughPassword',
      })
      const session = await createSession({ db, userId: owner.id })
      const response = await application.app.request('/api/intent-sessions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hold' }),
      })
      expect(response.status, await response.clone().text()).toBe(201)
      await entered.promise
      expect(await leftRunning()).toEqual(['1 intent-turn'])
      expect(seen).toEqual({ aborted: false })
      await application.dispose()
      expect(seen).toEqual({ aborted: true })
      expect(await leftRunning()).toEqual([])
    })

    test('an application with a stated reason is neither ended nor checked; an empty reason is refused', async () => {
      const { application, held, id } = await launch('this case ends the drive itself, below')
      const { runtimeRegistry } = application.taskExecution.selected.executionModule
      expect(await leftRunning()).toEqual([])
      await application.dispose()
      expect(held.seen).toEqual({ aborted: false, ended: false })
      expect(runtimeRegistry.hasTask(id)).toBe(true)
      held.release()
      while (runtimeRegistry.tokenForTask(id) !== null) await Bun.sleep(5)
      // The drive's workspace finalization goes on after the drive is gone.
      expect(await application.applicationWork.drain(Date.now() + 5_000)).toEqual({ drained: true })
      expect(held.seen).toEqual({ aborted: false, ended: true })

      const refused = await rejectionOf(scope.open({ taskWorkGoesOnBecause: ' ' }))
      expect(String(refused)).toContain('must say why')
    })
  },
)

describe('tests/setup.ts', () => {
  test('turns the case red that left work running, by the name of the work, and only that case', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-left-running-'))
    try {
      writeFileSync(
        join(dir, 'left.test.ts'),
        `import { test } from 'bun:test'
const hooks = (globalThis[Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')] ??= [])
let left = []
hooks.push({ name: 'probe', leftRunning: async () => left.splice(0) })
test('ends clean', () => {})
test('leaves work', () => { left = ['drive of task T1', '2 intent-turn'] })
test('ends clean again', () => {})
`,
      )
      const run = Bun.spawnSync(
        [process.execPath, 'test', '--preload', join(import.meta.dir, 'setup.ts'), 'left.test.ts'],
        { cwd: dir, env: { ...process.env, CI: undefined, GITHUB_ACTIONS: undefined } },
      )
      const output = run.stdout.toString() + run.stderr.toString()
      expect(output).toContain(
        'Test ended while work it started still runs: drive of task T1, 2 intent-turn.',
      )
      expect(output).toMatch(/\(fail\) leaves work/)
      expect(output).toContain(' 2 pass')
      expect(output).toContain(' 1 fail')
      expect(run.exitCode).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
