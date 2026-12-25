// RFC-739 (design §6): the task image's workspace command — a table of operations, the request it decodes, the outcome file it
// leaves and the exit code it ends with — used to be one long function of the assembly root with a branch per operation.
// Guarded here is what the control plane depends on: every operation reaches the one owner that names it with everything it
// was given; a name nobody serves is refused by the workspace's own operations; the outcome is written whole, or said on stderr
// when it cannot be written; a stopped container stops the operation; and nothing of the command stays behind in the process.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeWorkspaceTaskImageOperation } from '@/bootstrap/workspaceTaskImage'
import { DomainError } from '@/platform/errors/domainErrors'
import {
  createWorkspaceHelperOperations,
  runWorkspaceHelperCommand,
  writeWorkspaceHelperOutcome,
  type WorkspaceHelperCall,
  type WorkspaceHelperOperations,
} from '@/platform/crewstation/workspaceHelper'
import { workspaceHelperArguments } from '@/platform/crewstation/workspaceProtocol'
import { useScopedEnv } from './helpers/scopedEnv'
import { useScopedSpy } from './helpers/scopedSpy'

describe('which owner serves an operation', () => {
  function table() {
    const calls: { readonly owner: string; readonly call: WorkspaceHelperCall }[] = []
    const owner = (name: string) => (call: WorkspaceHelperCall) => {
      calls.push({ owner: name, call })
      return `answer of ${name}`
    }
    const execute = createWorkspaceHelperOperations({
      owners: [
        { operations: ['archive'], run: owner('archives') },
        { operations: ['observe', 'poll'], run: owner('observers') },
      ],
      otherwise: owner('workspace'),
    })
    return { calls, execute }
  }

  test('the one that names it, with the name, the input, the stop signal and the volume', async () => {
    const { calls, execute } = table()
    const { signal } = new AbortController()
    expect(await execute('poll', { cursor: 7 }, signal, '/volume')).toBe('answer of observers')
    expect(await execute('archive', 'input', undefined, '/volume')).toBe('answer of archives')
    expect(calls).toEqual([
      {
        owner: 'observers',
        call: { operation: 'poll', input: { cursor: 7 }, signal, volumeRoot: '/volume' },
      },
      {
        owner: 'archives',
        call: { operation: 'archive', input: 'input', signal: undefined, volumeRoot: '/volume' },
      },
    ])
  })

  test("without a volume it is the task container's own", async () => {
    const { calls, execute } = table()
    await execute('archive', null)
    expect(calls[0]!.call.volumeRoot).toBe('/work')
  })

  test('a name nobody serves goes to the owner of the workspace, which knows what to refuse', async () => {
    const { calls, execute } = table()
    // Also names every object has: the table is a table, not an object asked for its members.
    for (const operation of ['arbitrary', 'constructor', 'toString', ''])
      expect(await execute(operation, 1, undefined, '/volume')).toBe('answer of workspace')
    expect(calls.map((entry) => [entry.owner, entry.call.operation])).toEqual([
      ['workspace', 'arbitrary'],
      ['workspace', 'constructor'],
      ['workspace', 'toString'],
      ['workspace', ''],
    ])
  })

  test('a refusal of the owner is the refusal of the operation, thrown at once or later', async () => {
    const refused = new Error('refused')
    const execute = createWorkspaceHelperOperations({
      owners: [
        {
          operations: ['now'],
          run: () => {
            throw refused
          },
        },
        { operations: ['later'], run: () => Promise.reject(refused) },
      ],
      otherwise: () => undefined,
    })
    await expect(execute('now', null)).rejects.toBe(refused)
    await expect(execute('later', null)).rejects.toBe(refused)
  })

  test('two owners of one operation cannot be assembled: the second would never be asked', () => {
    const run = () => undefined
    expect(() =>
      createWorkspaceHelperOperations({
        owners: [
          { operations: ['archive', 'poll'], run },
          { operations: ['poll'], run },
        ],
        otherwise: run,
      }),
    ).toThrow('workspace-helper-operation-has-two-owners:poll')
  })
})

describe("the task image's own table", () => {
  /** What the hosted adapters send for work that is not the workspace's own, at least one name of every owner. */
  const SENT_TO_OTHER_OWNERS = [
    'archive-task-files',
    'code-review',
    'delete-task-content',
    'development-adapter',
    'development-tree',
    'development-workspace',
    'evidence-files',
    'file-info',
    'fusion-workspace',
    'mcp-probe',
    'observer-dispose',
    'observer-resolve',
    'observer-run',
    'plugin-installation',
    'repository-remote',
    'run-script',
    'script-interpreter',
    'system-workspace',
    'validate-output',
    'verification-command',
  ]

  // A row that is missing is seen by nobody before a hosted task asks for the operation: everything local calls the owner.
  test('serves every one of them: none falls through to the workspace, which does not know it', async () => {
    const volume = mkdtempSync(join(tmpdir(), 'rfc739-task-image-'))
    try {
      const refusal = (operation: string) =>
        executeWorkspaceTaskImageOperation(operation, null, undefined, volume).then(
          () => 'served an empty request',
          (error: unknown) => String(error),
        )
      const unknown = 'workspace-helper-operation-unknown'
      expect(await refusal('arbitrary')).toContain(unknown)
      const refusals: Record<string, string> = {}
      for (const operation of SENT_TO_OTHER_OWNERS) refusals[operation] = await refusal(operation)
      // Each owner refuses the empty request itself, by its own reading of what it needs.
      expect(
        Object.entries(refusals).filter(
          ([, said]) => said.includes(unknown) || said === 'served an empty request',
        ),
      ).toEqual([])
    } finally {
      rmSync(volume, { recursive: true, force: true })
    }
  })
})

describe('one command of the task image', () => {
  const KEY = 'AW_RFC739_WORKSPACE_HELPER'
  const env = useScopedEnv()
  let volume: string
  let resultPath: string
  let stderr: string[]

  beforeEach(() => {
    volume = mkdtempSync(join(tmpdir(), 'rfc739-workspace-helper-'))
    resultPath = join(volume, '.aw/command-results/run-1.json')
    stderr = []
    useScopedSpy()
      .spy(console, 'error')
      .mockImplementation((...said: unknown[]) => {
        stderr.push(said.join(' '))
      })
  })
  afterEach(() => rmSync(volume, { recursive: true, force: true }))

  const request = (operation: string, input: unknown, result = resultPath) =>
    workspaceHelperArguments(operation, input, result).slice(2)
  const run = (
    chunks: readonly string[],
    execute: WorkspaceHelperOperations,
    environment: () => Readonly<Record<string, string>> = () => ({}),
  ) => runWorkspaceHelperCommand({ chunks, environment, execute, volumeRoot: volume })
  const outcome = () => JSON.parse(readFileSync(resultPath, 'utf8')) as unknown

  test('leaves the value in the outcome file, says nothing itself and ends with 0', async () => {
    const seen: unknown[] = []
    const code = await run(
      request('poll', { cursor: 7 }),
      async (operation, input, signal, root) => {
        seen.push(operation, input, signal?.aborted, root)
        return { items: ['a'] }
      },
    )
    expect(code).toBe(0)
    expect(seen).toEqual(['poll', { cursor: 7 }, false, volume])
    expect(outcome()).toEqual({ ok: true, value: { items: ['a'] } })
    expect(stderr).toEqual([])
    expect(readdirSync(join(volume, '.aw/command-results'))).toEqual(['run-1.json'])
    if (process.platform !== 'win32') expect(statSync(resultPath).mode & 0o777).toBe(0o600)
  })

  test('an outcome is put in place whole, never written into the file somebody may be reading', async () => {
    expect(await run(request('poll', {}), async () => 'first')).toBe(0)
    const reader = join(volume, 'the-file-a-reader-has-open')
    linkSync(resultPath, reader)
    expect(await run(request('poll', {}), async () => 'second')).toBe(0)
    expect(outcome()).toEqual({ ok: true, value: 'second' })
    expect(JSON.parse(readFileSync(reader, 'utf8'))).toEqual({ ok: true, value: 'first' })
  })

  test('an operation without an answer leaves an explicit nothing', async () => {
    expect(await run(request('release', {}), async () => undefined)).toBe(0)
    expect(outcome()).toEqual({ ok: true, value: null })
  })

  test('a refused operation leaves its code, status and details for the caller and ends with 1', async () => {
    const refused = new DomainError('employee-case-taken', 'Somebody else has it', 'conflict', {
      caseId: 'case-1',
    })
    expect(await run(request('take', {}), () => Promise.reject(refused))).toBe(1)
    expect(outcome()).toEqual({
      ok: false,
      error: {
        code: 'employee-case-taken',
        message: 'Somebody else has it',
        status: 409,
        details: { caseId: 'case-1' },
      },
    })
    expect(stderr).toEqual(['employee-case-taken: Somebody else has it'])
  })

  test('what the operations read from the environment is there before the request is decoded', async () => {
    env.unset('AW_RFC739_WORKSPACE_HELPER')
    const seen: unknown[] = []
    const environment = (given: string) => () => ({ [KEY]: given })
    await run(
      request('poll', {}),
      async () => {
        seen.push(process.env[KEY])
      },
      environment('credentials'),
    )
    expect(seen).toEqual(['credentials'])
    // A request nobody can read is refused after the environment was prepared, and has no file to say so in.
    expect(await run(['not base64 json'], async () => null, environment('again'))).toBe(1)
    expect(process.env[KEY]).toBe('again')
    expect(stderr).toHaveLength(1)
  })

  test('a request that cannot be decoded runs nothing and leaves no outcome', async () => {
    let ran = 0
    const execute: WorkspaceHelperOperations = async () => {
      ran += 1
    }
    expect(await run([], execute)).toBe(1)
    expect(stderr).toEqual(['Error: hosted-workspace-input-exceeds-command-limit'])
    expect(ran).toBe(0)
    expect(existsSync(join(volume, '.aw'))).toBe(false)
  })

  test('an outcome that cannot be recorded is said on stderr beside the failure itself, and still ends with 1', async () => {
    // Where the outcome belongs there is a directory: neither the answer nor the failure can be written.
    mkdirSync(resultPath, { recursive: true })
    expect(await run(request('poll', {}), async () => 'answer')).toBe(1)
    expect(stderr).toHaveLength(2)
    expect(stderr[0]).toStartWith('workspace helper could not record its outcome: ')
    expect(stderr[1]).not.toContain('could not record its outcome')
  })

  test('an outcome is never written outside the task volume', async () => {
    const outside = join(volume, '..', 'rfc739-outside.json')
    expect(() => writeWorkspaceHelperOutcome(outside, { ok: true, value: 1 }, volume)).toThrow(
      'workspace-helper-path-outside-work-volume',
    )
    expect(await run(request('poll', {}, outside), async () => 'answer')).toBe(1)
    expect(existsSync(outside)).toBe(false)
  })

  for (const signalName of ['SIGTERM', 'SIGINT'] as const)
    test(`${signalName} stops the operation, and the command leaves no listener behind`, async () => {
      const before = process.listeners(signalName)
      const own = () => process.listeners(signalName).filter((each) => !before.includes(each))
      const started = Promise.withResolvers<void>()
      const command = run(request('poll', {}), (_operation, _input, signal) => {
        started.resolve()
        return new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new Error('stopped')))
        })
      })
      await started.promise
      const [listener, ...others] = own()
      expect(listener).toBeDefined()
      expect(others).toEqual([])
      ;(listener as () => void)()
      expect(await command).toBe(1)
      expect(outcome()).toMatchObject({ ok: false, error: { message: 'stopped' } })
      expect(own()).toEqual([])
    })

  test('a command that ran to its end leaves no listener behind either', async () => {
    const counts = () => (['SIGTERM', 'SIGINT'] as const).map((name) => process.listenerCount(name))
    const before = counts()
    await run(request('poll', {}), async () => null)
    expect(counts()).toEqual(before)
  })
})
