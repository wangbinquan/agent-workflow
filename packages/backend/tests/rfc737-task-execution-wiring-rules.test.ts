// RFC-737: judgements that used to sit between the wires of task execution's composition files and now have a home of
// their own. Each case names what goes wrong when the judgement is lost.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  createOwnershipToken,
  createWorkerIdentity,
} from '@/modules/task-execution/domain/ownership'
import { ORCHESTRATOR_AGENT_ID } from '@/modules/task-execution/domain/orchestratorAgentIdentity'
import type { CanonRepo } from '@/modules/task-execution/application/ports/isolationHandle'
import type { TaskAgentRunFamily } from '@/modules/task-execution/application/ports/taskAgentRunFamily'
import type { TaskAgentRunPolicy } from '@/modules/task-execution/application/ports/taskAgentRun'
import type { NodeExecutionPersistence } from '@/modules/task-execution/application/ports/nodeExecutionPersistence'
import type { TaskRunRootSelection } from '@/modules/task-execution/application/ports/taskRunSelection'
import type {
  SchedulerRuntimeTopology,
  TaskDriveRequest,
} from '@/modules/task-execution/application/ports/taskExecutionTopology'
import type { BoundTaskRunFamilies } from '@/modules/task-execution/application/ports/taskRunSelection'
import type { HumanGateTaskLifecycle } from '@/modules/task-execution/application/ports/humanGateTaskLifecycle'
import type { AgentNodeExecutionPorts } from '@/modules/task-execution/application/ports/agentNodeExecution'
import type { WorkgroupHostExecutionRequest } from '@/modules/task-execution/application/ports/workgroupHostExecution'
import {
  judgeBranchActivation,
  type NodeBranchActivationPorts,
} from '@/modules/task-execution/application/nodeBranchActivation'
import { createTaskDrive } from '@/modules/task-execution/application/drive/taskDrive'
import { createServiceTaskResume } from '@/modules/task-execution/application/recovery/serviceTaskResume'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import { finalizeKeepingClaim } from '@/modules/task-execution/application/sourceTerminationExecution'
import { isolationRepositories } from '@/modules/task-execution/engine/kernel/isolationEffectRequest'
import { parkTaskAtHumanGate } from '@/modules/task-execution/application/parkTaskAtHumanGate'
import {
  readRunOutput,
  wrapperOutputRow,
} from '@/modules/task-execution/application/wrapperOutputs'
import {
  runTaskAgentWithFamily,
  withTaskRunFacilities,
  withTaskRunFields,
} from '@/modules/task-execution/application/runTaskAgent'
import { runWorkgroupHost } from '@/modules/task-execution/engine/node/agent-single/runWorkgroupHost'
import {
  selectNodeRunRuntime,
  type RuntimeSelectionBinding,
} from '@/modules/task-execution/application/nodeRunRuntimeSelection'
import { admitTaskExecution } from '@/modules/task-execution/application/taskExecutionAdmission'
import { bindTaskRunRootSelection } from '@/modules/task-execution/application/taskRunSelection'
import { killIdleRunProcessTree } from '@/modules/task-execution/infrastructure/idleRunProcessTree'
import { leaseRecoveryReceipt } from '@/modules/task-execution/infrastructure/crewstation/bootRecovery'

describe('what an agent run of a task works with', () => {
  const facilities = {
    observationInvocations: { name: 'observations' },
    memorySnapshots: { name: 'snapshots' },
    memoryInjectionQueries: { name: 'injection' },
    runtimeSessionLeases: { name: 'leases' },
    runtimeRegistry: { name: 'registry' },
    persistence: { name: 'persistence' },
  }
  const task = facilities as unknown as Parameters<typeof withTaskRunFacilities>[0]

  test("a merge or commit agent keeps its request's own stop signal and gets the task's facilities", () => {
    const own = new AbortController().signal
    const request = { nodeRunId: 'run-1', signal: own, persistence: 'of the request' }
    const run = withTaskRunFacilities(
      { ...task, signal: new AbortController().signal } as typeof task,
      request,
    )
    expect(run).toEqual({ ...request, ...facilities } as never)
    expect(run.signal).toBe(own)
  })

  test("a node's run stops with its task and is watched as configured, and says nothing about what was not given", () => {
    const request = { nodeRunId: 'run-2' } as never
    const signal = new AbortController().signal
    expect(
      withTaskRunFields({ ...task, signal, subagentLiveCapture: false } as never, request),
    ).toEqual({
      nodeRunId: 'run-2',
      ...facilities,
      signal,
      subagentLiveCapture: false,
    } as never)
    const plain = withTaskRunFields(task as never, request)
    expect(Object.hasOwn(plain, 'signal')).toBe(false)
    expect(Object.hasOwn(plain, 'subagentLiveCapture')).toBe(false)
  })

  test('the family is opened for this run and learns the places of all repositories of the task', () => {
    const scopes: Parameters<TaskAgentRunFamily['open']>[0][] = []
    const family = {
      open(scope: Parameters<TaskAgentRunFamily['open']>[0]) {
        scopes.push(scope)
        throw new Error('far enough')
      },
    } as unknown as TaskAgentRunFamily
    const policy = (repos: unknown) =>
      ({
        taskId: 'task-1',
        nodeRunId: 'run-3',
        templateMeta: { repos },
      }) as unknown as TaskAgentRunPolicy
    const scope = { purpose: 'node' } as never
    const mounted = policy([{ worktreePath: '/w/a' }, { worktreePath: '/w/b' }])
    expect(() => runTaskAgentWithFamily(family, mounted, scope)).toThrow('far enough')
    expect(() => runTaskAgentWithFamily(family, policy(undefined), scope)).toThrow('far enough')
    expect(scopes.map((given) => given.taskMountRefs().map(String))).toEqual([['/w/a', '/w/b'], []])
    expect(scopes[0]).toMatchObject({
      purpose: 'node',
      taskId: 'task-1',
      nodeRunId: 'run-3',
    } as never)
  })
})

test('an isolation binding names a repository by its source, its place in the task and its branch', () => {
  const repos = [
    { repoPath: '/src/a', worktreePath: '/w/a', mountPath: 'a', baseBranch: 'main', extra: 1 },
    { repoPath: '/src/b', worktreePath: '/w/b', mountPath: 'b', baseBranch: 'dev' },
  ] as unknown as CanonRepo[]
  expect(isolationRepositories(repos) as readonly unknown[]).toEqual([
    { repositoryRef: '/src/a', workspaceRef: '/w/a', mount: 'a', baseBranch: 'main' },
    { repositoryRef: '/src/b', workspaceRef: '/w/b', mount: 'b', baseBranch: 'dev' },
  ])
})

describe("a wrapper's outputs", () => {
  const archive = JSON.stringify({ v: 1, items: [] })
  const persistence = {
    listOutputs: async (runId: string) =>
      runId === 'run-1'
        ? [
            { portName: 'first', content: 'one', kind: 'text', archiveJson: null, active: true },
            { portName: 'second', content: 'two', kind: null, archiveJson: archive, active: false },
          ]
        : [],
  } as unknown as NodeExecutionPersistence

  test('a recorded output is found by its name; one that was not recorded is null, not empty', async () => {
    expect(await readRunOutput(persistence, 'run-1', 'second')).toEqual({
      content: 'two',
      kind: null,
      archiveJson: archive,
      active: false,
    })
    expect(await readRunOutput(persistence, 'run-1', 'third')).toBeNull()
    expect(await readRunOutput(persistence, 'run-2', 'first')).toBeNull()
  })

  test('an output is open unless it says otherwise', () => {
    const base = { nodeRunId: 'run-1', portName: 'out', content: 'x' }
    expect(wrapperOutputRow(base as never)).toEqual({
      portName: 'out',
      content: 'x',
      kind: null,
      archiveJson: null,
      active: true,
    })
    const closed = { ...base, kind: 'markdown', archiveJson: archive, active: false }
    expect(wrapperOutputRow(closed as never)).toEqual({
      portName: 'out',
      content: 'x',
      kind: 'markdown',
      archiveJson: archive,
      active: false,
    })
  })
})

describe('the runtime a run is frozen with', () => {
  const profile = {
    protocol: 'opencode',
    binaryPath: '/bin/oc',
    model: 'm',
    variant: 'v',
    temperature: 0.5,
    steps: 3,
    maxSteps: 9,
    isSandbox: true,
    extraArgs: undefined,
    configDir: '/cfg',
  }
  const binding = (runtime: object) => {
    const asked: unknown[] = []
    return {
      asked,
      binding: {
        capability: 'capability',
        participant: {
          freeze: async (capability: unknown, input: unknown) => {
            asked.push([capability, input])
            return 'frozen-1'
          },
        },
        readSnapshot: (reference: string) => {
          asked.push(reference)
          return runtime
        },
      } as unknown as RuntimeSelectionBinding,
    }
  }

  test("the chosen profile is written in the words of the run's row", async () => {
    const { asked, binding: selection } = binding(profile)
    expect(await selectNodeRunRuntime(selection)('of the agent', 'the default')).toEqual({
      protocol: 'opencode',
      binary: '/bin/oc',
      params: {
        model: 'm',
        variant: 'v',
        temperature: 0.5,
        steps: 3,
        maxSteps: 9,
        isSandbox: true,
        extraArgs: null,
      },
      configDir: '/cfg',
    } as never)
    expect(asked).toEqual([
      ['capability', { agentRuntime: 'of the agent', defaultRuntime: 'the default' }],
      'frozen-1',
    ])
  })

  test('a registered runtime keeps its identity for observation, and extra arguments stay', async () => {
    const observationIdentity = { registrationId: 'r' }
    const { binding: selection } = binding({ ...profile, observationIdentity, extraArgs: ['-x'] })
    const frozen = await selectNodeRunRuntime(selection)(null, undefined)
    expect(frozen).toMatchObject({ observationIdentity, params: { extraArgs: ['-x'] } } as never)
  })
})

describe('whether a task may run in the name of its owner', () => {
  const resources = { load: 'resources' }
  const identity = (granted: object | null) => {
    const asked: unknown[] = []
    return {
      asked,
      identity: {
        delegatedRequests: {
          forTaskExecution: async (request: unknown) => {
            asked.push(request)
            return granted
          },
        },
        taskExecutionResources: resources,
      } as never,
    }
  }
  const request = { taskId: 'task-1', ownerUserId: 'user-1', frozenReview: 'method-1' }

  test('an owner who may not is answered with null, and no resources are opened', async () => {
    const { identity: refused } = identity(null)
    const opened: unknown[] = []
    expect(await admitTaskExecution(refused, request, (a) => opened.push(a))).toBeNull()
    expect(opened).toEqual([])
  })

  test('the review the resources were frozen for is handed on, and is not part of the question', async () => {
    const { identity: admitting, asked } = identity({ authority: 'a', actor: 'b', context: 'c' })
    const opened = await admitTaskExecution(admitting, request, (authority, frozen) => [
      authority,
      frozen,
    ])
    expect(opened).toEqual([{ authority: 'a', actor: 'b', resources }, 'method-1'] as never)
    expect(asked).toEqual([{ taskId: 'task-1', ownerUserId: 'user-1' }])
  })
})

describe('one drive', () => {
  const request = { taskId: 'task-1' } as TaskDriveRequest
  const topology = { name: 'topology' } as unknown as SchedulerRuntimeTopology
  const families = { name: 'families' } as unknown as BoundTaskRunFamilies

  test('the engine starts with the families bound for this drive', async () => {
    const steps: unknown[] = []
    const drive = createTaskDrive({
      bind: async (given) => {
        steps.push(['bind', given])
        await Bun.sleep(1)
        steps.push('bound')
        return families
      },
      run: async (...given) => {
        steps.push(['run', ...given])
      },
    })
    await drive.drive(request, topology)
    expect(steps).toEqual([['bind', request], 'bound', ['run', request, families, topology]])
  })

  test('a drive whose families cannot be bound starts nothing', async () => {
    let ran = false
    const drive = createTaskDrive({
      bind: async () => {
        throw new Error('no family')
      },
      run: async () => {
        ran = true
      },
    })
    expect(await rejectionOf(drive.drive(request, topology))).toBe('no family')
    expect(ran).toBe(false)
  })

  test('a task the service continues itself runs with the configuration of that moment', async () => {
    const resumed: unknown[] = []
    let generation = 0
    const service = createServiceTaskResume({
      topology,
      children: {
        resume: async (input, given) => {
          resumed.push([input, given])
        },
      } as Parameters<typeof createServiceTaskResume>[0]['children'],
      runtimeOf: async (taskId) => ({ taskId, generation: ++generation }) as never,
    })
    await service.resume('task-1')
    await service.resume('task-1')
    expect(resumed).toEqual([
      [{ taskId: 'task-1', runtime: { taskId: 'task-1', generation: 1 } }, topology],
      [{ taskId: 'task-1', runtime: { taskId: 'task-1', generation: 2 } }, topology],
    ])
  })
})

describe("the deployment's run families, bound for one drive", () => {
  const prompts = { read() {}, store() {} }
  const artifacts = { read() {}, archive() {} }
  const selection = (parts: object = {}, configuration: unknown = undefined) =>
    ({
      configurationFor: () =>
        configuration ?? { kind: 'task-run-configuration', reference: { of: 'this drive' } },
      runs: {
        contentNamespace: { kind: 'task-run-content-namespace', reference: {} },
        nodeRunPrompts: prompts,
        portArtifacts: artifacts,
        taskAgentRunsFor: async () => 'agents',
        taskScriptRunsFor: async () => 'scripts',
        ...parts,
      },
    }) as unknown as TaskRunRootSelection
  const drive = { taskId: 'task-1', executionContext: { token: 1 }, signal: 'signal' } as never

  test('the script family is asked for once the agent family is there, with the same binding', async () => {
    const steps: unknown[] = []
    const root = bindTaskRunRootSelection(
      selection({
        taskAgentRunsFor: async (binding: object) => {
          await Bun.sleep(1)
          steps.push(['agents', binding])
          return 'agents'
        },
        taskScriptRunsFor: (binding: object) => {
          steps.push(['scripts', binding])
          return 'scripts'
        },
      }),
    )
    const owners = { owner: 'of the runs' }
    expect(await root.drive.bind(drive, owners as never)).toEqual({
      nodeRunPrompts: prompts,
      portArtifacts: artifacts,
      taskAgentRuns: 'agents',
      taskScriptRuns: 'scripts',
    } as never)
    expect(steps.map((step) => (step as unknown[])[0])).toEqual(['agents', 'scripts'])
    const [first, second] = steps.map((step) => (step as unknown[])[1])
    expect(second).toBe(first)
    expect(first).toMatchObject({
      owner: 'of the runs',
      taskId: 'task-1',
      configuration: { reference: { of: 'this drive' } },
    })
  })

  test('a drive without its configuration is refused before any family is opened', async () => {
    let opened = false
    const root = bindTaskRunRootSelection(
      selection(
        {
          taskAgentRunsFor: async () => {
            opened = true
          },
        },
        { kind: 'something else', reference: {} },
      ),
    )
    expect(await rejectionOf(root.drive.bind(drive, {} as never))).toContain('configuration')
    expect(opened).toBe(false)
  })
})

describe('waiting for a person', () => {
  const token = createOwnershipToken({
    taskId: 'task-1',
    identity: createWorkerIdentity({ ownerId: 'owner-1', daemonGeneration: 'daemon-1' }),
    epoch: 1,
    leaseUntil: 100,
    ownerRevision: 1,
  })
  const context = createTaskExecutionContext({
    intentId: 'intent-1',
    token,
    persistence: {} as never,
  })
  const prepared = { operationId: 'op', taskId: 'task-1' } as never
  const parked: unknown[] = []
  const lifecycle = {
    parkPrepared: async (input: unknown) => {
      parked.push(input)
      return 'parked'
    },
  } as unknown as HumanGateTaskLifecycle
  afterEach(() => {
    parked.length = 0
  })

  test("a drive parks its own task with the drive's hold on it", async () => {
    await parkTaskAtHumanGate(lifecycle, { prepared, executionContext: context, now: 5 })
    expect(parked).toEqual([{ prepared, token, now: 5 }])
  })

  test('the drive of another task parks nothing', async () => {
    const other = { operationId: 'op', taskId: 'task-2' } as never
    const refused = parkTaskAtHumanGate(lifecycle, { prepared: other, executionContext: context })
    expect(await rejectionOf(refused)).toBe('task-execution-context-task-mismatch')
    expect(parked).toEqual([])
  })

  test('outside a drive there is no hold to name', async () => {
    await parkTaskAtHumanGate(lifecycle, { prepared, now: 6 })
    expect(parked).toEqual([{ prepared, now: 6 }])
  })
})

test('a node nothing leads to is active, and nobody is asked', async () => {
  const unread = new Proxy({} as NodeBranchActivationPorts, {
    get(_target, name) {
      if (name === 'definition') return { nodes: [], edges: [] }
      if (name === 'taskId') return 'task-1'
      if (name === 'log') return undefined
      throw new Error(`${String(name)} is not needed here`)
    },
  })
  const node = { id: 'first', kind: 'agent-single' }
  expect(
    await judgeBranchActivation(unread, { node, iteration: 0, containerRunId: null } as never),
  ).toEqual({ kind: 'active' })
})

test("a host turn takes the orchestrator from the platform and everybody else from the task's resources", async () => {
  const asked: string[] = []
  const failing = (from: string) => {
    asked.push(from)
    return { kind: 'failed' as const, message: `${from} has none` }
  }
  const settled: unknown[] = []
  const ports = {
    task: { taskId: 'task-1' },
    resources: {
      syntheticInjection: (agent: { id: string }) => failing(`platform:${agent.id}`),
      injection: async (id: string) => failing(`task:${id}`),
    },
    ledger: {
      setNodeRunStatus: async (change: unknown) => {
        settled.push(change)
      },
    },
    status: { broadcastNodeStatus() {} },
  } as unknown as AgentNodeExecutionPorts
  const turn = (id: string) =>
    ({
      host: { agent: { id }, nodeRunId: 'run-1', nodeId: 'node-1' },
    }) as WorkgroupHostExecutionRequest
  expect(await runWorkgroupHost(ports, turn(ORCHESTRATOR_AGENT_ID))).toMatchObject({
    status: 'failed',
    errorMessage: `platform:${ORCHESTRATOR_AGENT_ID} has none`,
  })
  expect(await runWorkgroupHost(ports, turn('member-1'))).toMatchObject({
    status: 'failed',
    errorMessage: 'task:member-1 has none',
  })
  expect(asked).toEqual([`platform:${ORCHESTRATOR_AGENT_ID}`, 'task:member-1'])
  expect(settled).toHaveLength(2)
})

describe('around the task', () => {
  test('a workspace that could not be cleaned up keeps its claim and does not fail the termination', async () => {
    const warned: unknown[] = []
    const cleaned: string[] = []
    const finalize = finalizeKeepingClaim(
      {
        finalizeClaimedWorkspace: async (taskId) => {
          if (taskId === 'stuck') throw new Error('disk is busy')
          cleaned.push(taskId)
        },
      } as Parameters<typeof finalizeKeepingClaim>[0],
      { warn: (_message, fields) => void warned.push(fields) },
    )
    await finalize('stuck')
    await finalize('free')
    expect(cleaned).toEqual(['free'])
    expect(warned).toEqual([{ taskId: 'stuck', error: 'disk is busy' }])
  })

  test('a hosted service recovers by its lease: another lease is another receipt', () => {
    const lease = { epoch: 3, leaseId: 'lease-1', instanceId: 'instance-1' }
    const receipt = leaseRecoveryReceipt(lease)
    expect(receipt.daemonGeneration).toBe('instance-1')
    expect(receipt.receiptDigest).toMatch(/^[0-9a-f]{64}$|^sha256:/)
    expect(leaseRecoveryReceipt({ ...lease }).receiptDigest).toBe(receipt.receiptDigest)
    expect(leaseRecoveryReceipt({ ...lease, epoch: 4 }).receiptDigest).not.toBe(
      receipt.receiptDigest,
    )
  })

  test("an idle run's processes are ended only when they are the ones the run recorded", async () => {
    const child = Bun.spawn(['/bin/sleep', '60'], { stdout: 'ignore', stderr: 'ignore' })
    const run = {
      id: 'run-1',
      pid: child.pid,
      startedAt: Date.now(),
      spawnBinaryPath: '/bin/sleep',
      spawnLaunchNonce: null,
    }
    const kill = (change: object) => killIdleRunProcessTree({ ...run, ...change } as never)
    try {
      expect(await kill({ pid: null })).toBe('no-pid')
      expect(await kill({ startedAt: 0 })).toBe('window-expired')
      expect(await kill({ spawnBinaryPath: '/opt/another-program' })).toBe('command-mismatch')
      expect(await kill({ spawnLaunchNonce: 'of-another-start' })).toBe('command-mismatch')
      expect(child.exitCode).toBeNull()
      expect(await kill({})).toBe('killed')
    } finally {
      child.kill('SIGKILL')
      await child.exited
    }
  })
})

async function rejectionOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('it was not refused')
}
