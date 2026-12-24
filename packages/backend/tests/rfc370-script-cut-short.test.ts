// RFC-370 — a script node that a stop, a switch of the database or a cancel has cut short has not failed.
//
// Until 2026-12 that held only once its process was there. While its packages were being installed, the end of the
// service counted as a failed installation: the node was `failed` with `script-deps-install-failed` and the task with it,
// so that a person had to retry what the next service would have done by itself.
import { expect, test } from 'bun:test'
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
  type WorkflowNode,
} from '@agent-workflow/shared'
import type { ScriptNodeExecutionPorts } from '@/modules/task-execution/application/ports/scriptNodeExecution'
import { ScriptDepsInstallError } from '@/modules/task-execution/application/ports/taskScriptRunFamily'
import { runOneScriptAttempt } from '@/modules/task-execution/engine/node/script/runOneScriptAttempt'
import type { ScriptAttemptArgs } from '@/modules/task-execution/engine/node/script/types'

type Outcome = Awaited<ReturnType<ScriptNodeExecutionPorts['process']['runScriptProcess']>>

function attempt(input: {
  readonly packages?: readonly string[]
  readonly install?: () => Promise<never>
  readonly process?: () => Promise<Outcome>
}) {
  const stop = new AbortController()
  const written: unknown[] = []
  const shown: string[] = []
  const settled: string[] = []
  const ports = {
    policy: { appHome: '/home' },
    task: { taskId: 'task', gitUserName: null, gitUserEmail: null, scopeRoot: '/work', repos: [] },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    ledger: {
      loadEnvelopeNonce: async () => 'nonce',
      appendEvent: async () => undefined,
      async setNodeRunStatus({ to, reason, extra }: Record<string, unknown>) {
        const { errorMessage, failureCode, exitCode } =
          (extra as { identity?: Record<string, unknown> } | undefined)?.identity ?? {}
        if (to !== 'running') written.push({ to, reason, errorMessage, failureCode, exitCode })
      },
    },
    process: {
      prepareRunContent: () => ({}),
      dependencyInterpreter: () => ({}),
      runtimeParameters: () => '{}',
      ensureDependencies: input.install,
      async runScriptProcess({ beforeStart }: { beforeStart(start: unknown): Promise<void> }) {
        await beforeStart({})
        return await input.process!()
      },
    },
    effect: {
      createProcessEffectAttemptObserver: () => ({
        beforeSpawn: async () => undefined,
        settle: async (result: { outcome: string }) => {
          settled.push(result.outcome)
        },
      }),
    },
    status: {
      broadcastNodeStatus: (_task: string, _run: string, _node: string, status: string) =>
        shown.push(status),
    },
  } as unknown as ScriptNodeExecutionPorts
  const args = {
    signal: stop.signal,
    node: {
      id: 'script',
      kind: 'script',
      language: 'node',
      script: '',
      dependencies: input.packages ?? [],
    } as unknown as WorkflowNode,
    nodeRunId: 'run',
    iteration: 0,
    retryIndex: 0,
    inputs: {},
    interpreter: {},
    isoHandle: null,
    isReadonly: false,
    language: 'node',
  } as unknown as ScriptAttemptArgs
  return { stop, written, shown, settled, run: () => runOneScriptAttempt(ports, args) }
}

const cuts = [
  ['the service stops', DAEMON_SHUTDOWN_ABORT_REASON, 'interrupted', 'daemon-shutdown'],
  [
    'the database is switched',
    PROVIDER_SESSION_PAUSE_ABORT_REASON,
    'interrupted',
    'daemon-shutdown',
  ],
  ['a person cancels the task', undefined, 'canceled', 'canceled'],
] as const

for (const [what, reason, to, message] of cuts) {
  test(`${what} while the packages of a script are being installed: the run is ${to}`, async () => {
    const f = attempt({
      packages: ['left-pad@1.3.0'],
      install: async () => {
        f.stop.abort(reason)
        throw new ScriptDepsInstallError('npm install failed', 'killed by SIGTERM')
      },
    })
    expect(await f.run()).toEqual({ kind: 'canceled', message })
    expect(f.written).toEqual([
      {
        to,
        reason: 'script-aborted',
        errorMessage: undefined,
        failureCode: undefined,
        exitCode: undefined,
      },
    ])
    expect(f.shown).toEqual([to])
  })

  // A process that has ended is settled; one that goes on without this service is left to the next one.
  for (const outcome of ['aborted', 'detached'] as const)
    test(`${what} while the script is at work (${outcome}): the run is ${to}`, async () => {
      const f = attempt({
        process: async () => {
          f.stop.abort(reason)
          return {
            result: { outcome, exitCode: outcome === 'aborted' ? 143 : null },
            failureCode: null,
          } as unknown as Outcome
        },
      })
      expect(await f.run()).toEqual({ kind: 'canceled', message })
      expect(f.written).toEqual([
        {
          to,
          reason: 'script-aborted',
          errorMessage: undefined,
          failureCode: undefined,
          exitCode: outcome === 'aborted' ? 143 : null,
        },
      ])
      expect(f.shown).toEqual(['running', to])
      expect(f.settled).toEqual(outcome === 'aborted' ? ['aborted'] : [])
    })
}

test('packages that cannot be installed are a failure of the script', async () => {
  const f = attempt({
    packages: ['left-pad@0.0.0'],
    install: async () => {
      throw new ScriptDepsInstallError('npm install failed', 'no matching version')
    },
  })
  expect(await f.run()).toMatchObject({ kind: 'failed', message: 'script-deps-install-failed' })
  expect(f.written).toEqual([
    {
      to: 'failed',
      reason: 'script-deps-install-failed',
      errorMessage: 'npm install failed\nno matching version',
      failureCode: 'script-deps-install-failed',
      exitCode: undefined,
    },
  ])
})
