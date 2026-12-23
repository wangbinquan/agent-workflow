// RFC-487 — memory 与 doctor 经端口取运行时（RFC-294 §4.7 运行时驱动一族第一步）。
//
// 行为（双引擎）：memory 经 bootstrap 形状的绑定解析四种输入；它只保留端口声明的字段（runtime-management 的解析是超集）；doctor 的
// `probeRuntime` 把配置的 opencode 路径原样交给注入的探测、原样返回探测结果。
// 谁可以取驱动一族由一般规则管（RFC-376 的跨模块门：一族在 runtime-management 的 infrastructure 里）。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { createLocalDoctorDiagnosticsFactory } from '@/modules/system-operations/composition/localDoctorDiagnostics'
import type { DoctorRuntimeBinaryProbe } from '@/modules/system-operations/application/ports/doctorDiagnostics'
import { composeSystemOperationsTaskPorts } from '@/modules/task-execution/composition'
import { listSealedRepositoryUrls } from '@/modules/source-control/composition/sealedRepositoryUrls'
import { distillRuntimeProfile } from '@/modules/memory/application/distill/distillRuntimeProfile'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'
import { describeEachProvider } from './helpers/eachProvider'
import { runtimeManagementDistillRuntimes } from './helpers/memoryDistill'
import { composeRuntimeRegistryOperations } from './helpers/runtimeRegistryComposition'

const SRC = resolve(import.meta.dir, '..', 'src')

/** 类型拦不住：runtime-management 的解析是超集，少收一次照样编译；行为用例都自己接绑定，不经这个组合文件。 */
const LOCKS = {
  composition: { says: ['distillRuntimeProfile(await nativeRuntimeResolver.resolve(request))'] },
} satisfies Record<string, SourceLock>

describe('RFC-487 ② memory 的蒸馏运行时解析经 runtime-management', () => {
  test('memory 只保留端口声明的运行时字段（runtime-management 的解析是超集），蒸馏运行不变', () => {
    const identity = {
      registrationId: 'rfc487-r',
      configurationRevision: 3,
      acceptedName: 'rfc487',
    }
    const registered = {
      name: 'rfc487',
      protocol: 'claude-code' as const,
      binaryPath: null,
      configDir: { env: 'CLAUDE_CONFIG_DIR', name: '.claude' },
      model: 'rfc487-model',
      variant: 'rfc487-variant',
      temperature: 0.4,
      steps: 7,
      maxSteps: 9,
      isSandbox: true,
      extraArgs: ['--rfc487'],
      observationIdentity: identity,
    }
    expect(distillRuntimeProfile(registered)).toEqual({
      protocol: 'claude-code',
      binaryPath: null,
      model: 'rfc487-model',
      isSandbox: true,
      observationIdentity: identity,
    })
    const builtin = {
      name: 'opencode',
      protocol: 'opencode' as const,
      binaryPath: null,
      configDir: { env: 'OPENCODE_CONFIG_DIR', name: '.opencode' },
      model: null,
      variant: null,
      isSandbox: false,
    }
    expect(Object.keys(distillRuntimeProfile(builtin)).sort()).toEqual([
      'binaryPath',
      'isSandbox',
      'model',
      'protocol',
    ])
  })

  test('装配交出的就是收过的字段：换成原样转交会被认出', () => {
    expect(
      brokenClauses(
        readFileSync(join(SRC, 'modules/memory/composition.ts'), 'utf8'),
        LOCKS.composition,
      ),
    ).toEqual([])
    expect(blindClauses(LOCKS)).toEqual([])
    expect(
      brokenClauses(
        'binding.bindRuntime(await nativeRuntimeResolver.resolve(request))',
        LOCKS.composition,
      ),
    ).toEqual(['missing: distillRuntimeProfile(await nativeRuntimeResolver.resolve(request))'])
  })
})

describeEachProvider('RFC-487 ⑤ 经绑定的解析与探测', (harness) => {
  test('memory 经 bootstrap 形状的绑定解析四种输入，与此前 memory 自己的解析一致', async () => {
    const registry = composeRuntimeRegistryOperations(harness.db)
    await registry.createRuntime({
      name: 'rfc487-distill',
      protocol: 'claude-code',
      model: 'rfc487-model',
    })
    const row = await registry.getRuntime('rfc487-distill')
    if (row === null) throw new Error('runtime row missing')
    const runtimes = runtimeManagementDistillRuntimes(harness.db)
    const pick = (value: {
      readonly protocol: string
      readonly binaryPath: string | null
      readonly model: string | null
      readonly isSandbox: boolean
      readonly observationIdentity?: unknown
    }) => ({
      protocol: value.protocol,
      binaryPath: value.binaryPath,
      model: value.model,
      isSandbox: value.isSandbox,
      observationIdentity: value.observationIdentity,
    })

    // 已注册的名字：取该行的协议、二进制、模型与观测身份（id、probeFence、name）。
    expect(pick(await runtimes.resolve({ runtimeName: 'rfc487-distill' }))).toEqual({
      protocol: 'claude-code',
      binaryPath: null,
      model: 'rfc487-model',
      isSandbox: false,
      observationIdentity: {
        registrationId: row.id,
        configurationRevision: row.probeFence,
        acceptedName: 'rfc487-distill',
      },
    })
    // 内建协议名、没有登记行：回到该协议，参数为空，没有观测身份。
    expect(pick(await runtimes.resolve({ runtimeName: 'claude-code' }))).toEqual({
      protocol: 'claude-code',
      binaryPath: null,
      model: null,
      isSandbox: false,
      observationIdentity: undefined,
    })
    // 未知名字：回落 opencode。
    expect(pick(await runtimes.resolve({ runtimeName: 'rfc487-no-such-runtime' }))).toEqual({
      protocol: 'opencode',
      binaryPath: null,
      model: null,
      isSandbox: false,
      observationIdentity: undefined,
    })
    // 已弃用的模型（没有运行时名字）：opencode 加该模型。
    expect(pick(await runtimes.resolve({ deprecatedModel: 'rfc487-legacy-model' }))).toEqual({
      protocol: 'opencode',
      binaryPath: null,
      model: 'rfc487-legacy-model',
      isSandbox: false,
      observationIdentity: undefined,
    })
  })

  test('doctor 的 probeRuntime 把配置的 opencode 路径原样交给注入的探测、原样返回结果', async () => {
    const calls: unknown[] = []
    const result = { binary: '/opt/rfc487/opencode', version: '1.2.3', ran: true }
    const runtimeBinary: DoctorRuntimeBinaryProbe = {
      async probe(protocol, config) {
        calls.push([protocol, config])
        return result
      },
    }
    const diagnostics = createLocalDoctorDiagnosticsFactory(
      getLogicalSchemaContract(),
      persistenceSchemaBinding,
      composeSystemOperationsTaskPorts(),
      runtimeBinary,
      { listSealedUrls: listSealedRepositoryUrls },
    ).create({})
    expect(await diagnostics.probeRuntime('/opt/rfc487/opencode')).toBe(result)
    expect(calls).toEqual([['opencode', { opencodePath: '/opt/rfc487/opencode' }]])
  })
})
