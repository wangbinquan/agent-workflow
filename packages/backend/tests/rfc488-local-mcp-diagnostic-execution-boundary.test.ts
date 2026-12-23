// RFC-488 — 本机 MCP 诊断的运行（RFC-294 §4.7 运行时驱动一族第二步）。
//
// 行为（本机实现的纯函数，与原本机执行体逐项对拍）：真运行的启动上下文与包裹、假运行的最小计划、观测与续会话只在真运行带上、启动校验只对
// 真运行的成功轮次做且声明清单缺失时报错；`executable` 登记优先、缺省取驱动；跨轮会话支持与原生会话号取驱动。
// 谁可以取驱动一族由一般规则管（RFC-376 的跨模块门）。
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG_DIR_PROFILE,
  observationForVerification,
  verifyStartup,
  type DeclaredInjectionManifest,
  type Mcp,
} from '@agent-workflow/shared'
import { createLocalMcpDiagnosticRunner } from '@/modules/task-execution/composition/localMcpDiagnosticRunner'
// RFC-491: the runner and its two pure halves read the driver through bootstrap's native system-agent run providers.
import { localNativeSystemAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import {
  localMcpDiagnosticRunOptions,
  verifyLocalMcpDiagnosticTurn,
  type LocalMcpDiagnosticRunRequest,
} from '@/modules/task-execution/infrastructure/local/mcpDiagnosticRunner'
import { getRuntimeDriver } from '@/modules/runtime-management/infrastructure/drivers'
import type { AgentSpawnPlan } from '@/modules/runtime-management/infrastructure/drivers/types'
import type { SystemAgentRunResult } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { createLogger } from '@/platform/logging/logger'

const MCP = Object.freeze({ id: 'mcp-1', name: 'probe' }) as unknown as Mcp
const log = createLogger('rfc488-test')

function request(
  overrides: Partial<LocalMcpDiagnosticRunRequest> = {},
): LocalMcpDiagnosticRunRequest {
  const sink = {
    append: async () => {},
    markRootSessionResetPending: async () => {},
    setRootSessionId: async () => {},
    markTerminal: async () => {},
  }
  return {
    feature: 'mcp-runtime-test',
    protocol: 'claude-code',
    agentName: 'aw-mcp-runtime-test',
    systemPrompt: 'diagnose the MCP',
    prompt: 'list your tools',
    scratch: {
      parent: '/scratch/mcp-runtime-tests',
      name: 'session-1',
      root: '/persisted/session-1',
    },
    turn: { id: 'turn-2', seq: 2 },
    mcp: MCP,
    binary: '/bin/claude',
    runtime: {
      protocol: 'claude-code',
      model: 'model-a',
      variant: null,
      temperature: 0.5,
      steps: null,
      maxSteps: 7,
      isSandbox: true,
      configDirEnv: null,
      configDirName: 'custom-dir',
    },
    nativeSessionId: 'native-1',
    observe: async () => {
      throw new Error('not opened in this test')
    },
    resumeSessionId: 'native-1',
    timeoutMs: 1_000,
    maxEventTextBytes: 10,
    maxRawFrameBytes: 20,
    signal: new AbortController().signal,
    sink,
    beforeSpawn: async () => {},
    onSpawned: async () => {},
    ...overrides,
  }
}

const DECLARED: DeclaredInjectionManifest = {
  mcpServers: ['probe'],
  skippedDisabledMcps: [],
  skills: [],
  subagents: [],
  plugins: [],
  tools: null,
  droppedParams: [],
  unsupported: [],
  unobservable: [],
}

function result(overrides: Partial<SystemAgentRunResult> = {}): SystemAgentRunResult {
  return {
    status: 'ok',
    exitCode: 0,
    stderrTail: '',
    durationMs: 5,
    ...overrides,
  } as SystemAgentRunResult
}

const drivers = localNativeSystemAgentRunProviders.drivers

describe('RFC-488 ④ 本机实现的行为与原本机执行体一致', () => {
  test('真运行：选项、观测与续会话、启动上下文逐字段等于原组装', () => {
    const req = request()
    const opts = localMcpDiagnosticRunOptions(req, { fixture: false, log }, drivers)
    expect(opts).toMatchObject({
      feature: 'mcp-runtime-test',
      agentName: 'aw-mcp-runtime-test',
      systemPrompt: 'diagnose the MCP',
      prompt: 'list your tools',
      protocol: 'claude-code',
      runtimeBinary: '/bin/claude',
      model: 'model-a',
      scratchParent: '/scratch/mcp-runtime-tests',
      scratchName: 'session-1',
      timeoutMs: 1_000,
      maxEventTextBytes: 10,
      maxRawFrameBytes: 20,
      nativeIdentityAuthoritative: true,
      retainScratchOnSuccess: true,
      resumeSessionId: 'native-1',
    })
    expect(opts.abortSignal).toBe(req.signal)
    expect(opts.eventSink).toBe(req.sink)
    expect(opts.observe).toBe(req.observe)
    expect(opts.onSpawned).toBe(req.onSpawned)
    expect(opts.testPlanOverride).toBeUndefined()
    const ctx = opts.buildCtx!({
      driver: getRuntimeDriver('claude-code'),
      worktreePath: '/work',
      runDir: '/run',
      log,
    })
    const defaults = DEFAULT_CONFIG_DIR_PROFILE['claude-code']
    expect(ctx).toEqual({
      injection: { mcps: [MCP] },
      prompt: 'list your tools',
      agentName: 'aw-mcp-runtime-test',
      systemPrompt: 'diagnose the MCP',
      resolvedParamsByAgent: new Map([
        [
          'aw-mcp-runtime-test',
          {
            model: 'model-a',
            variant: null,
            temperature: 0.5,
            steps: null,
            maxSteps: 7,
            isSandbox: true,
          },
        ],
      ]),
      cwd: '/work',
      runRoot: join('/run', 'turns', 'turn-2'),
      configDir: { env: defaults.env, name: 'custom-dir' },
      runtimeBinary: '/bin/claude',
      freshAgentRun: true,
      ...getRuntimeDriver('claude-code').mcpTestSessionReference?.({
        turnSeq: 2,
        nativeSessionId: 'native-1',
      }),
      nodeRunId: 'turn-2',
      log,
    })
  })

  test('真运行的包裹只有两处：先过驱动的闸再过诊断的闸，清理时删掉本轮的 mcp-config.json', async () => {
    const order: string[] = []
    const opts = localMcpDiagnosticRunOptions(
      request({ beforeSpawn: async () => void order.push('diagnostic-gate') }),
      { fixture: false, log },
      drivers,
    )
    const runDir = mkdtempSync(join(tmpdir(), 'rfc488-'))
    try {
      const turnDir = join(runDir, 'turns', 'turn-2')
      mkdirSync(turnDir, { recursive: true })
      writeFileSync(join(turnDir, 'mcp-config.json'), '{}')
      writeFileSync(join(turnDir, 'inventory.json'), '{}')
      const base = {
        beforeSpawn: async () => void order.push('driver-gate'),
        cleanup: async () => void order.push('driver-cleanup'),
      } as unknown as AgentSpawnPlan
      const wrapped = await opts.wrapPlan!(base, {
        driver: getRuntimeDriver('claude-code'),
        worktreePath: '/work',
        runDir,
        log,
      })
      expect(Object.keys(wrapped).sort()).toEqual(['beforeSpawn', 'cleanup'])
      await wrapped.beforeSpawn!()
      expect(order).toEqual(['driver-gate', 'diagnostic-gate'])
      await wrapped.cleanup!()
      expect(order).toEqual(['driver-gate', 'diagnostic-gate', 'driver-cleanup'])
      expect(existsSync(join(turnDir, 'mcp-config.json'))).toBe(false)
      expect(existsSync(join(turnDir, 'inventory.json'))).toBe(true)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  test('观测与续会话只在调用方给了时带上（真运行）；假运行一律不带，并给最小计划', () => {
    const plain = localMcpDiagnosticRunOptions(
      request({ observe: undefined, resumeSessionId: undefined }),
      { fixture: false, log },
      drivers,
    )
    expect('observe' in plain).toBe(false)
    expect('resumeSessionId' in plain).toBe(false)
    const req = request()
    const fixture = localMcpDiagnosticRunOptions(req, { fixture: true, log }, drivers)
    expect('observe' in fixture).toBe(false)
    expect('resumeSessionId' in fixture).toBe(false)
    expect(fixture.buildCtx).toBeUndefined()
    expect(fixture.wrapPlan).toBeUndefined()
    expect(fixture.onSpawned).toBe(req.onSpawned)
    const plan = fixture.testPlanOverride!({
      driver: getRuntimeDriver('claude-code'),
      worktreePath: '/work',
      runDir: '/run',
      log,
    })
    expect(plan).toEqual({
      cmd: ['/bin/claude'],
      env: {},
      stdin: { mode: 'ignore' },
      beforeSpawn: req.beforeSpawn,
    })
  })

  test('启动校验只对真运行的成功轮次做；声明清单缺失时报错；结果与 shared 的判据一致', async () => {
    const req = request()
    expect(
      await verifyLocalMcpDiagnosticTurn(req, result(), { fixture: true }, drivers),
    ).toBeUndefined()
    expect(
      await verifyLocalMcpDiagnosticTurn(
        req,
        result({ status: 'timeout' }),
        { fixture: false },
        drivers,
      ),
    ).toBeUndefined()
    await expect(
      verifyLocalMcpDiagnosticTurn(req, result(), { fixture: false }, drivers),
    ).rejects.toThrow('mcp-test declared manifest missing from run result (assembly seam broken)')
    const driver = getRuntimeDriver('claude-code')
    const expected = verifyStartup(
      DECLARED,
      await observationForVerification(driver.capabilities, {
        claudeInit: null,
        loadSnapshot: async () => null,
      }),
    )
    expect(
      await verifyLocalMcpDiagnosticTurn(
        req,
        result({ declared: DECLARED }),
        { fixture: false },
        drivers,
      ),
    ).toEqual(expected)
  })

  test('跨轮会话支持、原生会话号与可执行文件取驱动，登记的可执行文件优先', () => {
    const runner = createLocalMcpDiagnosticRunner({}, localNativeSystemAgentRunProviders)
    for (const protocol of ['opencode', 'claude-code'] as const) {
      const driver = getRuntimeDriver(protocol)
      expect(runner.supportsSession(protocol)).toBe(driver.mcpTestSessionReference !== undefined)
      // claude-code mints a fresh UUID per call; opencode reports null (its server assigns the id).
      const sample = driver.createMcpTestNativeSessionId?.() ?? null
      const id = runner.createNativeSessionId(protocol)
      expect([protocol, id === null]).toEqual([protocol, sample === null])
      if (sample !== null) expect(id).not.toBe(sample)
      expect(runner.executable(protocol, '/registered/bin', {})).toBe('/registered/bin')
      const configuration = { opencodePath: '/custom/opencode', claudeCodePath: '/custom/claude' }
      expect(runner.executable(protocol, null, configuration)).toBe(
        driver.defaultBinary(configuration)[0],
      )
    }
  })
})
