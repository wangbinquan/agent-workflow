// Runtime-neutral E2E model stand-in contract.
//
// This test deliberately derives both invocations from the production spawn
// builders. A historical task scenario can therefore be replayed without a
// provider while still exercising the exact OpenCode argv and Claude Code
// stdin/stream-json seams that production uses.

import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildClaudeSpawn } from '../src/modules/runtime-management/infrastructure/drivers/claudeCode/spawn'
import { buildCommand } from '../src/modules/runtime-management/infrastructure/drivers/opencode/spawn'

type Protocol = 'opencode' | 'claude-code'

interface InvocationResult {
  status: number | null
  stdout: string
  stderr: string
}

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const STUB = resolve(REPO_ROOT, 'packages', 'system-mocks', 'src', 'runtime', 'dispatch.ts')
const scratch: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aw-runtime-scenario-'))
  scratch.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function invoke(
  protocol: Protocol,
  options: {
    prompt: string
    agent: string
    planFile: string
    stateDir: string
    worktree: string
    resumeSessionId?: string
  },
): InvocationResult {
  const scenarioEnv = {
    AW_STUB_MODE: 'runtime-scenario',
    SCENARIO_PLAN_FILE: options.planFile,
    SCENARIO_STATE_DIR: options.stateDir,
  }

  if (protocol === 'opencode') {
    const cmd = buildCommand(
      {
        opencodeCmd: [process.execPath, 'run', STUB],
        agent: { name: options.agent },
        resumeSessionId: options.resumeSessionId,
      },
      options.prompt,
    )
    const result = spawnSync(cmd[0]!, cmd.slice(1), {
      cwd: options.worktree,
      env: { ...process.env, ...scenarioEnv },
      encoding: 'utf8',
    })
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }

  const attemptDir = join(options.stateDir, `attempt-${crypto.randomUUID()}`)
  const spawnPlan = buildClaudeSpawn({
    claudeCmd: [process.execPath, 'run', STUB],
    prompt: options.prompt,
    systemPromptText: `[AW_SCENARIO_AGENT:${options.agent}]`,
    resumeSessionId: options.resumeSessionId,
    attemptDir,
    worktreePath: options.worktree,
  })
  const result = spawnSync(spawnPlan.cmd[0]!, spawnPlan.cmd.slice(1), {
    cwd: options.worktree,
    env: { ...spawnPlan.env, ...scenarioEnv },
    input: spawnPlan.stdin?.mode === 'pipe' ? spawnPlan.stdin.data : undefined,
    encoding: 'utf8',
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function writePlan(root: string, agents: Record<string, unknown[]>): string {
  const file = join(root, 'plan.json')
  writeFileSync(file, JSON.stringify({ version: 1, agents }))
  return file
}

function prompt(task: string, node: string, nonce: string): string {
  return [
    `AW_SCENARIO_TASK=${task}`,
    `AW_SCENARIO_NODE=${node}`,
    'preserve this exact input',
    `<workflow-output nonce="${nonce}">`,
  ].join('\n')
}

describe('runtime-scenario deterministic stand-in', () => {
  for (const protocol of ['opencode', 'claude-code'] as const) {
    test(`${protocol}: production spawn contract carries output, session, tokens and worktree effects`, () => {
      const root = tempDir()
      const stateDir = join(root, 'state')
      const worktree = join(root, 'worktree')
      mkdirSync(worktree)
      const planFile = writePlan(root, {
        worker: [
          {
            requirePrompt: ['preserve this exact input'],
            output: { answer: '{{protocol}}/{{task}}/{{node}}/{{callIndex}}' },
            writeFiles: { 'proof/result.txt': '{{protocol}} proof' },
            sessionId: 'session-{{protocol}}-0',
            tokens: { input: 17, output: 5, cacheRead: 4, cacheCreate: 3 },
          },
        ],
      })
      const result = invoke(protocol, {
        prompt: prompt(`${protocol}-task`, 'worker-node', 'nonce-happy'),
        agent: 'worker',
        planFile,
        stateDir,
        worktree,
      })

      expect(`${result.stderr}\n${result.stdout}`).not.toContain('stub-runtime-scenario:')
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('nonce-happy')
      expect(result.stdout).toContain(`${protocol}/${protocol}-task/worker-node/0`)
      expect(result.stdout).toContain(`session-${protocol}-0`)
      expect(result.stdout).toContain(protocol === 'opencode' ? '"input":17' : '"input_tokens":17')
      expect(readFileSync(join(worktree, 'proof', 'result.txt'), 'utf8')).toBe(`${protocol} proof`)

      const trace = JSON.parse(readFileSync(join(stateDir, 'trace.jsonl'), 'utf8')) as {
        protocol: Protocol
        callIndex: number
        resumeSessionId: string | null
      }
      expect(trace).toMatchObject({ protocol, callIndex: 0, resumeSessionId: null })
    })

    test(`${protocol}: one plan covers clarify, malformed text, clean runtime error and crash`, () => {
      const root = tempDir()
      const stateDir = join(root, 'state')
      const worktree = join(root, 'worktree')
      mkdirSync(worktree)
      const planFile = writePlan(root, {
        failure: [
          {
            clarify: { question: 'Need approval?', choices: ['yes', 'no'] },
            sessionId: 'resume-me',
          },
          { rawText: 'assistant omitted the output envelope' },
          { terminalError: 'provider rejected request' },
          { exitCode: 23, stderr: 'simulated process crash' },
        ],
      })
      const base = {
        agent: 'failure',
        planFile,
        stateDir,
        worktree,
      }

      const clarify = invoke(protocol, {
        ...base,
        prompt: prompt(`${protocol}-failure`, 'same-node', 'nonce-failure'),
      })
      expect(clarify.status).toBe(0)
      expect(clarify.stdout).toContain('<workflow-clarify')
      expect(clarify.stdout).toContain('Need approval?')

      const malformed = invoke(protocol, {
        ...base,
        prompt: prompt(`${protocol}-failure`, 'same-node', 'nonce-failure'),
        resumeSessionId: 'resume-me',
      })
      expect(malformed.status).toBe(0)
      expect(malformed.stdout).toContain('assistant omitted the output envelope')
      expect(malformed.stdout).not.toContain('<workflow-output nonce=')

      const terminalError = invoke(protocol, {
        ...base,
        prompt: prompt(`${protocol}-failure`, 'same-node', 'nonce-failure'),
      })
      expect(terminalError.status).toBe(0)
      expect(terminalError.stdout).toContain('provider rejected request')
      expect(terminalError.stdout).toContain(
        protocol === 'opencode' ? '"type":"error"' : '"subtype":"error"',
      )

      const crash = invoke(protocol, {
        ...base,
        prompt: prompt(`${protocol}-failure`, 'same-node', 'nonce-failure'),
      })
      expect(crash.status).toBe(23)
      expect(crash.stderr).toContain('simulated process crash')

      const traces = readFileSync(join(stateDir, 'trace.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { callIndex: number; resumeSessionId: string | null })
      expect(traces.map((trace) => trace.callIndex)).toEqual([0, 1, 2, 3])
      expect(traces[1]?.resumeSessionId).toBe('resume-me')
    })

    test(`${protocol}: silent exit records stderr diagnostics without native stdout`, () => {
      const root = tempDir()
      const stateDir = join(root, 'state')
      const worktree = join(root, 'worktree')
      mkdirSync(worktree)
      const planFile = writePlan(root, {
        silent: [
          {
            silentExit: true,
            stderr: 'diagnostic-only/{{protocol}}/{{callIndex}}',
          },
        ],
      })
      const result = invoke(protocol, {
        prompt: prompt(`${protocol}-silent`, 'silent-node', 'nonce-silent'),
        agent: 'silent',
        planFile,
        stateDir,
        worktree,
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`diagnostic-only/${protocol}/0\n`)
      const trace = JSON.parse(readFileSync(join(stateDir, 'trace.jsonl'), 'utf8')) as {
        protocol: Protocol
        task: string
        callIndex: number
        resumeSessionId: string | null
      }
      expect(trace).toMatchObject({
        protocol,
        task: `${protocol}-silent`,
        callIndex: 0,
        resumeSessionId: null,
      })
    })
  }

  // The nightlies of 2026-12-25 (WebKit, macOS): the first of two timed-out runs had no late output at all. The
  // stand-in counted its delay from its own start, so a slow start left it no time before it had to exit.
  test.skipIf(process.platform === 'win32')(
    'an output that is to come too late is written after the stop signal, however early the signal comes',
    async () => {
      const root = tempDir()
      const stateDir = join(root, 'state')
      const worktree = join(root, 'worktree')
      mkdirSync(worktree)
      const planFile = writePlan(root, {
        late: [
          {
            delayMs: 200,
            delayFromTermination: true,
            terminationDelayMs: 2_000,
            output: { answer: 'written-after-the-signal' },
          },
        ],
      })
      const cmd = buildCommand(
        { opencodeCmd: [process.execPath, 'run', STUB], agent: { name: 'late' } },
        prompt('late-task', 'late-node', 'nonce-late'),
      )
      const child = Bun.spawn({
        cmd,
        cwd: worktree,
        env: {
          ...process.env,
          AW_STUB_MODE: 'runtime-scenario',
          SCENARIO_PLAN_FILE: planFile,
          SCENARIO_STATE_DIR: stateDir,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      })
      let written = ''
      const reading = (async () => {
        const decoder = new TextDecoder()
        for await (const chunk of child.stdout) written += decoder.decode(chunk, { stream: true })
      })()
      try {
        // It has read its plan, and holds the output back for longer than the delay itself.
        const deadline = Date.now() + 20_000
        while (!existsSync(join(stateDir, 'trace.jsonl')) && Date.now() < deadline) {
          await Bun.sleep(20)
        }
        expect(existsSync(join(stateDir, 'trace.jsonl'))).toBe(true)
        await Bun.sleep(600)
        expect(written).toBe('')

        child.kill('SIGTERM')
        expect(await child.exited).toBe(143)
        await reading
        expect(written).toContain('written-after-the-signal')
      } finally {
        child.kill('SIGKILL')
        await child.exited
      }
    },
  )

  test('the timed-out runs of the webhook matrix ask for exactly that', () => {
    const helper = readFileSync(
      resolve(REPO_ROOT, 'e2e/helpers/rfc294WebhookRuntimeFailures.ts'),
      'utf8',
    )
    expect(helper).toMatch(/delayMs: TIMEOUT_STUB_DELAY_MS,\s+delayFromTermination: true,/)
  })

  // The case of the time limit counts on a stand-in that is stopped before it answers. When limit and answer both came
  // after ten seconds, the answer was first now and then, and the case saw a finished node.
  test('the workflow matrix stops a node well before the stand-in that oversleeps would answer', () => {
    const milliseconds = (file: string, pattern: RegExp) =>
      Number(
        readFileSync(resolve(REPO_ROOT, file), 'utf8').match(pattern)?.[1]?.replaceAll('_', ''),
      )
    const limit = milliseconds(
      'e2e/helpers/workflowMatrix.ts',
      /export const MATRIX_NODE_TIMEOUT_MS = ([\d_]+)/,
    )
    const answers = milliseconds(
      'packages/system-mocks/src/runtime/mode-workflow-matrix.ts',
      /mode === 'timeout'[^]*?await Bun\.sleep\(([\d_]+)\)/,
    )
    expect(answers - limit).toBeGreaterThanOrEqual(3_000)
  })
})
