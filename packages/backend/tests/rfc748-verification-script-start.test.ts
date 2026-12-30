// RFC-748 design §9: a check script that is found and cannot be started is a failed step that says why, on this
// machine, in a task container, and when the container's helper program is of an earlier version. Before, the start
// error ended the whole verification and nobody learned that a script lacked its permission to run. A machine that is
// short of something, or a folder that is gone, says nothing about the script and stays an error the platform retries.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  VerificationCommandEffects,
  VerificationStep,
} from '@/modules/development-automation/application/ports/verificationCommandEffects'
import { runVerificationProfileWithEffects } from '@/modules/development-automation/application/verificationRunner'
import {
  programCannotStart,
  type VerificationProfileContent,
} from '@/modules/development-automation/domain/verificationProfile'
import { createCrewStationVerificationCommandEffectsFactory } from '@/modules/development-automation/infrastructure/crewstation/crewstationVerification'
import { executeTaskImageVerification } from '@/modules/development-automation/infrastructure/crewstation/taskImageVerification'
import { EvidenceStore } from '@/modules/development-automation/infrastructure/local/fileEvidenceStore'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/infrastructure/local/verificationCommandEffects'
import {
  parseWorkspaceHelperOutcome,
  workspaceHelperFailureOf,
  workspaceHelperValue,
  type WorkspaceHelper,
} from '@/platform/crewstation/workspaceProtocol'
import { assertWorkVolumeWritersSettled } from '@/platform/crewstation/workVolumeWriters'
import { hostDirectoryVolume } from './helpers/workspaceRefs'
import { useScopedSpy } from './helpers/scopedSpy'

const posixTest = test.skipIf(process.platform === 'win32')
const spies = useScopedSpy()
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const step = (stepId: string, change: Partial<VerificationStep> = {}): VerificationStep => ({
  stepId,
  programRef: `repo:checks/${stepId}`,
  argsRef: null,
  timeoutMs: 10_000,
  networkProfileRef: 'default',
  successExitCodes: [0],
  evidenceSelectors: [{ kind: 'file-glob', value: 'reports/*.txt' }],
  ...change,
})
const profile = (
  steps: VerificationStep[],
  stopPolicy: VerificationProfileContent['stopPolicy'] = 'first-failure',
): VerificationProfileContent => ({ schemaVersion: 1, steps, stopPolicy, maxParallel: 1 })

function world() {
  const root = mkdtempSync(join(tmpdir(), 'rfc748-start-'))
  roots.push(root)
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, 'checks'), { recursive: true })
  mkdirSync(join(workspace, 'reports'))
  // Left by an earlier run: a program that never started reported nothing.
  writeFileSync(join(workspace, 'reports', 'old.txt'), 'of an earlier run')
  const evidence = new EvidenceStore(join(root, 'evidence'))
  return {
    root,
    workspace,
    evidence,
    script(name: string, text: string, mode = 0o755) {
      writeFileSync(join(workspace, 'checks', name), text)
      chmodSync(join(workspace, 'checks', name), mode)
    },
    log: (ref: string | null) => (ref === null ? null : evidence.contexts.load(ref)),
  }
}
type World = ReturnType<typeof world>

/** Answers of a task container as they arrive: what its helper program throws travels as code and message. */
function container(answer: (method: string, value: unknown) => Promise<unknown>) {
  const methods: string[] = []
  const helper: WorkspaceHelper = {
    async call<T>(_taskId: string, operation: string, value: unknown) {
      expect(operation).toBe('verification-command')
      const { method } = value as { method: string }
      methods.push(method)
      const outcome = await answer(method, value).then(
        (result) => ({ ok: true, value: result ?? null }),
        (error: unknown) => ({ ok: false, error: workspaceHelperFailureOf(error) }),
      )
      return workspaceHelperValue<T>(parseWorkspaceHelperOutcome(JSON.stringify(outcome)))
    },
  }
  return { helper, methods }
}
function hosted(w: World, answer: Parameters<typeof container>[0]) {
  const { helper, methods } = container(answer)
  const retained = new Set<string>()
  const effects = createCrewStationVerificationCommandEffectsFactory({
    helper,
    locations: hostDirectoryVolume('case-a'),
    retainWorkspace: (reference, keep) => {
      if (keep) retained.add(reference)
      else retained.delete(reference)
    },
  }).create({ evidence: w.evidence })
  return { effects, methods, retained }
}
/** Where runs on this machine keep their output while they last. */
const outputFolders = () =>
  readdirSync(tmpdir()).filter((name) => name.startsWith('aw-verify-out-'))
const ENGINES: readonly {
  readonly name: string
  readonly create: (w: World) => {
    readonly effects: VerificationCommandEffects
    readonly settled: () => void
  }
}[] = [
  {
    name: 'on this machine',
    create: (w) => {
      const before = outputFolders()
      return {
        effects: createLocalVerificationCommandEffectsFactory().create({ evidence: w.evidence }),
        settled: () => expect(outputFolders()).toEqual(before),
      }
    },
  },
  {
    name: 'in a task container',
    create: (w) => {
      const { effects, retained } = hosted(w, (_method, value) =>
        executeTaskImageVerification(value, undefined, w.root),
      )
      return {
        effects,
        settled: () => {
          // The workspace can be dropped again and the run left nothing behind.
          expect([...retained]).toEqual([])
          expect(() => assertWorkVolumeWritersSettled(w.root, w.workspace)).not.toThrow()
        },
      }
    },
  },
]

test('only the machine and the folder are no fault of the script', () => {
  const script = "posix_spawn '/ws/checks/unit'"
  for (const [error, expected] of [
    [`EACCES: permission denied, ${script}`, true],
    [`ENOEXEC: exec format error, ${script}`, true],
    // The interpreter named in the first line is missing, or that line ends the way Windows ends it.
    [`ENOENT: no such file or directory, ${script}`, true],
    [`E2BIG: argument list too long, ${script}`, true],
    [`EAGAIN: resource temporarily unavailable, ${script}`, false],
    [`EMFILE: too many open files, ${script}`, false],
    [`ENFILE: file table overflow, ${script}`, false],
    [`ENOMEM: not enough memory, ${script}`, false],
    [
      `ENOENT: no such file or directory, ${script} [working directory does not exist: '/ws'; executable not found: '/ws/checks/unit']`,
      false,
    ],
  ] as const)
    expect([error, programCannotStart(error)]).toEqual([error, expected])
})

for (const engine of ENGINES)
  describe(`a script that cannot start, ${engine.name}`, () => {
    for (const fault of [
      {
        name: 'has no permission to run',
        text: '#!/bin/sh\nexit 0\n',
        mode: 0o644,
        code: 'EACCES',
      },
      {
        name: 'names an interpreter that is not there',
        text: '#!/no/such/interpreter\nexit 0\n',
        mode: 0o755,
        code: 'ENOENT',
      },
    ])
      posixTest(
        `one that ${fault.name} is a failed step with the reason in its log`,
        async () => {
          const w = world()
          w.script('unit', fault.text, fault.mode)
          w.script('lint', '#!/bin/sh\nprintf checked\n')
          const { effects, settled } = engine.create(w)
          const run = (stopPolicy: VerificationProfileContent['stopPolicy']) =>
            runVerificationProfileWithEffects(effects, {
              workspacePath: w.workspace,
              profile: profile([step('unit'), step('lint')], stopPolicy),
            })
          const receipt = await run('collect-all')
          expect(receipt.ok).toBe(false)
          const [unit, lint] = receipt.steps
          expect(unit).toMatchObject({
            stepId: 'unit',
            ok: false,
            exitCode: null,
            timedOut: false,
            notStarted: 'failed',
            evidenceFiles: [],
          })
          const log = w.log(unit!.outputTailRef)
          expect(log).toStartWith(`${fault.code}: `)
          expect(log).toContain(join('checks', 'unit'))
          // One script says nothing about the next.
          expect(lint).toMatchObject({ stepId: 'lint', ok: true, exitCode: 0 })
          // A task container ends the output with a line break of its own.
          expect(w.log(lint!.outputTailRef)).toMatch(/^checked\n?$/)
          settled()
          // It counts as the first failure like any other.
          expect((await run('first-failure')).steps.map((s) => s.stepId)).toEqual(['unit'])
          settled()
        },
        30_000,
      )

    for (const code of ['EAGAIN', 'EMFILE'])
      posixTest(
        `a machine that answers ${code} ends the attempt, and the next one runs the script`,
        async () => {
          const w = world()
          w.script('unit', '#!/bin/sh\nprintf checked\n')
          const { effects, settled } = engine.create(w)
          const input = { workspacePath: w.workspace, profile: profile([step('unit')]) }
          const message = `${code}: the machine is short of it, posix_spawn '/any/program'`
          const spawn = spies.spy(Bun, 'spawn').mockImplementation((() => {
            throw Object.assign(new Error(message), { code })
          }) as never)
          await expect(runVerificationProfileWithEffects(effects, input)).rejects.toThrow(message)
          expect(spawn).toHaveBeenCalledTimes(1)
          spawn.mockRestore()
          settled()
          expect(await runVerificationProfileWithEffects(effects, input)).toMatchObject({
            ok: true,
            steps: [{ stepId: 'unit', exitCode: 0 }],
          })
        },
        30_000,
      )

    posixTest('a folder that is gone ends the attempt', async () => {
      const w = world()
      w.script('unit', '#!/bin/sh\nexit 0\n')
      const { effects } = engine.create(w)
      const program = (await effects.resolveProgram({
        programRef: step('unit').programRef,
        argsRef: null,
        workspaceRef: w.workspace,
      }))!
      expect(program).not.toBeNull()
      rmSync(w.workspace, { recursive: true, force: true })
      await expect(
        (async () =>
          await effects.execute({ program, workspaceRef: w.workspace, step: step('unit') }))(),
      ).rejects.toThrow()
    })

    posixTest('a script that is not there is told apart from one that cannot start', async () => {
      const w = world()
      const { effects, settled } = engine.create(w)
      const receipt = await runVerificationProfileWithEffects(effects, {
        workspacePath: w.workspace,
        profile: profile([step('unit')]),
      })
      expect(receipt.steps).toEqual([
        expect.objectContaining({
          stepId: 'unit',
          ok: false,
          exitCode: null,
          notStarted: 'missing',
          outputTailRef: null,
        }),
      ])
      settled()
    })
  })

posixTest('a repeated request for a script that could not start gets the same answer', async () => {
  const w = world()
  w.script('unit', '#!/bin/sh\nexit 0\n', 0o644)
  const request = {
    method: 'run',
    path: w.workspace,
    id: crypto.randomUUID(),
    step: step('unit'),
  }
  const first = await executeTaskImageVerification(request, undefined, w.root)
  expect(first).toMatchObject({ exitCode: null, timedOut: false })
  // The answer got lost and the request is sent once more: it reports the run it was about.
  w.script('unit', '#!/bin/sh\nexit 0\n')
  expect(await executeTaskImageVerification(request, undefined, w.root)).toEqual(first)
  expect(() => assertWorkVolumeWritersSettled(w.root, w.workspace)).not.toThrow()
  await executeTaskImageVerification({ method: 'dispose', id: request.id }, undefined, w.root)
  expect(existsSync(join(w.root, 'verification-runs', request.id))).toBe(false)
})

describe('a helper program of an earlier version', () => {
  const EARLIER = 'hosted-verification-spawn-failed: '
  /** It throws for a program it cannot start, writes no receipt, and so has nothing it could dispose of. */
  const earlier = (startError: string) => async (method: string) => {
    if (method === 'resolve') return true
    if (method === 'run') throw new Error(EARLIER + startError)
    throw Object.assign(new Error("ENOENT: no such file or directory, open 'result.json'"), {
      code: 'ENOENT',
    })
  }
  const run = (effects: VerificationCommandEffects, w: World) =>
    runVerificationProfileWithEffects(effects, {
      workspacePath: w.workspace,
      profile: profile([step('unit')]),
    })

  test('its refusal is the same failed step, and nothing is asked of it afterwards', async () => {
    const w = world()
    const error = "EACCES: permission denied, posix_spawn '/work/ws/checks/unit'"
    const { effects, methods, retained } = hosted(w, earlier(error))
    const receipt = await run(effects, w)
    expect(receipt.steps).toEqual([
      expect.objectContaining({
        ok: false,
        exitCode: null,
        notStarted: 'failed',
        evidenceFiles: [],
      }),
    ])
    expect(w.log(receipt.steps[0]!.outputTailRef)).toBe(error)
    expect(methods).toEqual(['resolve', 'run'])
    expect([...retained]).toEqual([])
  })

  test('a machine that is short of something stays an error there too, and the workspace is free again', async () => {
    const w = world()
    const error = "EAGAIN: resource temporarily unavailable, posix_spawn '/work/ws/checks/unit'"
    const { effects, methods, retained } = hosted(w, earlier(error))
    await expect(run(effects, w)).rejects.toThrow(error)
    expect(methods).toEqual(['resolve', 'run'])
    expect([...retained]).toEqual([])
  })

  test('an answer that never arrived keeps the workspace: the script may still be writing', async () => {
    const w = world()
    const { effects, retained } = hosted(w, async (method) => {
      if (method === 'resolve') return true
      throw new Error('platform response unknown')
    })
    await expect(run(effects, w)).rejects.toThrow('platform response unknown')
    expect([...retained]).toEqual([w.workspace])
  })
})
