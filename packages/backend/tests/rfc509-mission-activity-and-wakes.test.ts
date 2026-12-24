// RFC-509 — 开发自动化的活动周期、终态唤醒、选定内容核对、案例详情投影、作业模板与 graph@2 类型包（RFC-294 S10）。
//
// 行为（端口用内存替身）。位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import {
  createDevelopmentActivityWorkerCycle,
  type DevelopmentActivityWorker,
} from '@/modules/development-automation/application/activityOperations'
import {
  createDevelopmentEmployeeCaseDetailProjection,
  projectDevelopmentEmployeeCaseDetail,
} from '@/modules/development-automation/application/employeeCaseDetailProjection'
import { mergeRequestLifecycleDescriptor } from '@/modules/development-automation/application/employeeTypePackage'
import { selectedRequirementMaterializerContent } from '@/modules/development-automation/application/evidenceStaging'
import { createMissionExecutionTerminalObserver } from '@/modules/development-automation/application/executionTerminalObserver'
import {
  buildGraphDeliveryJobs,
  GRAPH_MR_JOB_ID,
  GRAPH_MR_PIPELINE_JOB_ID,
} from '@/modules/development-automation/application/graph-development/deliveryJobs'
import {
  createGraphDeliveryLifecycleRuntimeCodec,
  createGraphDeliveryLifecycleTypePackage,
  GRAPH_DELIVERY_EMPLOYEE_TYPE,
  type GraphDeliveryLifecycleRuntimeCodec,
} from '@/modules/development-automation/application/graph-development/deliveryLifecycle'
import type { EvidenceDocumentCommands } from '@/modules/development-automation/application/evidenceDocumentCommands'
import type { EvidenceStagingFactory } from '@/modules/development-automation/application/ports/evidenceStaging'
import type {
  EmployeeCaseDetailProjectionInputV1,
  EmployeeTypePackageRegistration,
} from '@/modules/digital-employee/public/types'

// ④ Behaviour, through the new locations with in-memory ports.

describe('RFC-509 ④ 活动周期', () => {
  type Answers = {
    channel?: 'completed' | 'idle'
    outbox?: 'completed' | 'retried' | 'idle'
    dispatch?: 'launched' | 'retried' | 'settled' | 'idle'
    delivery?: boolean
    reaction?: string | null
    execution?: 'completed' | 'retried' | 'failed' | 'pending' | 'idle'
  }
  const worker = (answers: Answers, log: string[]): DevelopmentActivityWorker => ({
    async publishOneChannelResult() {
      log.push('channel')
      return answers.channel ?? 'idle'
    },
    async runOneOutbox() {
      log.push('outbox')
      return answers.outbox ?? 'idle'
    },
    async dispatchOneReaction() {
      log.push('dispatch')
      return answers.dispatch ?? 'idle'
    },
    async pumpOneDelivery() {
      log.push('delivery')
      return answers.delivery ?? false
    },
    async planOneReaction() {
      log.push('reaction')
      return answers.reaction ?? null
    },
    async inspectOneExecution() {
      log.push('execution')
      return answers.execution ?? 'idle'
    },
  })

  test('第一个不空闲的活动胜出，后面的不再问；全部空闲时返回执行巡检的结果', async () => {
    const cases: readonly [Answers, unknown, readonly string[]][] = [
      [{ channel: 'completed' }, { activity: 'channel', state: 'completed' }, ['channel']],
      [{ outbox: 'retried' }, { activity: 'outbox', state: 'retried' }, ['channel', 'outbox']],
      [
        { dispatch: 'launched', outbox: 'idle' },
        { activity: 'dispatch', state: 'launched' },
        ['channel', 'outbox', 'dispatch'],
      ],
      [
        { delivery: true },
        { activity: 'delivery', state: 'completed' },
        ['channel', 'outbox', 'dispatch', 'delivery'],
      ],
      [
        { reaction: 'round-7' },
        { activity: 'reaction', state: 'round-7' },
        ['channel', 'outbox', 'dispatch', 'delivery', 'reaction'],
      ],
      [
        { execution: 'pending' },
        { activity: 'execution', state: 'pending' },
        ['channel', 'outbox', 'dispatch', 'delivery', 'reaction', 'execution'],
      ],
      [
        {},
        { activity: 'execution', state: 'idle' },
        ['channel', 'outbox', 'dispatch', 'delivery', 'reaction', 'execution'],
      ],
    ]
    for (const [answers, result, calls] of cases) {
      const log: string[] = []
      const operations = createDevelopmentActivityWorkerCycle(worker(answers, log))
      expect(Object.isFrozen(operations)).toBe(true)
      expect(await operations.runOneWorkerCycle()).toEqual(result as never)
      expect(log).toEqual([...calls])
    }
  })
})

describe('RFC-509 ④ 执行终态唤醒', () => {
  const observerFixture = (missionId: string | null, drive: 'ok' | 'rejects' | 'step-budget') => {
    const log: unknown[] = []
    const warnings: unknown[] = []
    let n = 0
    const observer = createMissionExecutionTerminalObserver({
      store: {
        async recordWakeHint(input) {
          log.push(['record', input])
          return { accepted: true }
        },
      },
      missionIdOfExecutionRef: async (executionRef) => {
        log.push(['lookup', executionRef])
        return missionId
      },
      drive: async (id) => {
        log.push(['drive', id])
        if (drive === 'rejects') throw new Error('drive-boom')
        return drive === 'ok'
          ? { steps: 1, stop: 'fixed-point' }
          : { steps: 64, stop: 'step-budget' }
      },
      log: { warn: (message, fields) => void warnings.push([message, fields]) },
      newId: () => `id-${++n}`,
      now: () => 1_000 + n,
    })
    return { observer, log, warnings }
  }

  test('找不到所属 mission 时不记唤醒提示、不驱动', async () => {
    const { observer, log } = observerFixture(null, 'ok')
    expect(await observer.agent('exec-1')).toBeUndefined()
    expect(log).toEqual([['lookup', 'exec-1']])
  })

  test('记一条唤醒提示（id 与时刻取自装配传入的函数）再驱动；agent 与 script 的投递键前缀不同', async () => {
    const { observer, log } = observerFixture('mission-1', 'ok')
    await observer.agent('exec-1')
    await observer.script('exec-2')
    expect(log).toEqual([
      ['lookup', 'exec-1'],
      [
        'record',
        {
          id: 'id-1',
          missionId: 'mission-1',
          source: 'agent-execution',
          deliveryKey: 'agent-exec:exec-1',
          now: 1_001,
        },
      ],
      ['drive', 'mission-1'],
      ['lookup', 'exec-2'],
      [
        'record',
        {
          id: 'id-2',
          missionId: 'mission-1',
          source: 'agent-execution',
          deliveryKey: 'script-exec:exec-2',
          now: 1_002,
        },
      ],
      ['drive', 'mission-1'],
    ])
    expect(Object.isFrozen(observer)).toBe(true)
  })

  test('驱动失败不外抛，只记一条警告；唤醒提示已经落库', async () => {
    const { observer, log, warnings } = observerFixture('mission-1', 'rejects')
    expect(await observer.agent('exec-1')).toBeUndefined()
    expect(log.map((entry) => (entry as unknown[])[0])).toEqual(['lookup', 'record', 'drive'])
    expect(warnings).toEqual([
      [
        'development mission drive after execution terminal failed',
        { missionId: 'mission-1', err: 'drive-boom' },
      ],
    ])
  })

  test('驱动用完步数预算时记一条警告；走到不动点时不出声', async () => {
    const budget = observerFixture('mission-1', 'step-budget')
    await budget.observer.script('exec-1')
    expect(budget.warnings).toEqual([
      [
        'development mission drive reached its bounded step budget',
        { missionId: 'mission-1', steps: 64 },
      ],
    ])
    const quiet = observerFixture('mission-1', 'ok')
    await quiet.observer.script('exec-1')
    expect(quiet.warnings).toEqual([])
  })
})

describe('RFC-509 ④ 选定内容核对', () => {
  const staging = {
    namespace: { kind: 'evidence-staging-namespace', reference: { name: 'requirement' } },
    create: () => undefined,
  } as unknown as EvidenceStagingFactory
  const documentCommands = { writeDocument: () => undefined } as unknown as EvidenceDocumentCommands

  test('暂存工厂合格、文档写入器在场时原样交出', () => {
    const content = selectedRequirementMaterializerContent({ staging, documentCommands })
    expect(content.staging).toBe(staging)
    expect(content.documentCommands).toBe(documentCommands)
  })

  test('缺文档写入器或它没有 writeDocument 时抛原文错误；暂存工厂不合格时先抛暂存的错误', () => {
    for (const commands of [undefined, {} as EvidenceDocumentCommands])
      expect(() =>
        selectedRequirementMaterializerContent({ staging, documentCommands: commands }),
      ).toThrow(/^requirement-selected-content-incomplete:documentCommands$/)
    expect(() =>
      selectedRequirementMaterializerContent({
        staging: { namespace: null } as unknown as EvidenceStagingFactory,
        documentCommands: undefined,
      }),
    ).toThrow(/^evidence-staging-factory-incomplete$/)
  })
})

describe('RFC-509 ④ 案例详情投影', () => {
  type Context = EmployeeCaseDetailProjectionInputV1['contexts'][number]
  const snapshot = (
    launchOrigin: EmployeeCaseDetailProjectionInputV1['case']['launchOrigin'],
    contexts: readonly Context[],
  ): EmployeeCaseDetailProjectionInputV1 => ({
    schemaVersion: 1,
    case: {
      id: 'case-509',
      typeRef: { typeId: 'development', revision: 10 },
      launchOrigin,
      primaryContextId: 'context-issue',
    },
    contexts,
    rounds: [],
  })
  const context = (
    id: string,
    typeId: string,
    stateJson: string,
    updatedAt: number,
    schemaVersion = 1,
  ): Context => ({ id, typeId, schemaVersion, stateJson, artifactRefs: [], updatedAt })
  const issue = (body: string) =>
    JSON.stringify({
      status: 'active',
      subjectRef: 'repo-1:issue-42',
      repositoryRef: 'repo-1',
      request: {
        kind: 'body',
        body,
        externalId: null,
        uploads: [],
        executionOptions: {},
      },
      materialArtifactRefs: [],
      deliveryContent: null,
    })
  const unknown = (source: string) => ({
    source,
    ingressRef: null,
    kind: 'unknown',
    subjectRef: null,
    repositoryRef: null,
    body: null,
    externalId: null,
    uploads: [],
    executionOptions: {},
    advancedOptions: {},
  })

  test('没有议题上下文时输入为未知，工作区、变更候选与交付留空', () => {
    expect(
      projectDevelopmentEmployeeCaseDetail({ snapshot: snapshot('api', []), workspace: null }),
    ).toEqual({
      schemaVersion: 1,
      input: unknown('api'),
      workspace: null,
      changeCandidate: null,
      delivery: null,
    } as never)
  })

  test('取同类型里最新的上下文；只认 1 版；状态解析失败时该部分留空而不是整个案例不可读', () => {
    const latest = projectDevelopmentEmployeeCaseDetail({
      snapshot: snapshot('event', [
        context('old', 'development.issue-handling', issue('old body'), 1),
        context('new', 'development.issue-handling', issue('new body'), 2),
      ]),
      workspace: null,
    })
    expect(latest.input).toMatchObject({
      source: 'event',
      ingressRef: 'issue',
      kind: 'event',
      body: 'new body',
    })
    for (const contexts of [
      [context('v2', 'development.issue-handling', issue('x'), 1, 2)],
      [context('bad', 'development.issue-handling', '{not json', 1)],
      [context('shape', 'development.issue-handling', JSON.stringify({ status: 'active' }), 1)],
    ])
      expect(
        projectDevelopmentEmployeeCaseDetail({
          snapshot: snapshot('api', contexts),
          workspace: null,
        }).input,
      ).toEqual(unknown('api') as never)
  })

  test('参与者解析输入、按案例读工作区，交出与直接投影相同的 JSON', async () => {
    const reads: string[] = []
    const participant = createDevelopmentEmployeeCaseDetailProjection({
      async getByCaseId(caseId) {
        reads.push(caseId)
        return null
      },
    })
    const input = snapshot('api', [context('new', 'development.issue-handling', issue('body'), 2)])
    expect(participant.typeId).toBe('development')
    expect(await participant.projectJson(JSON.stringify(input))).toBe(
      JSON.stringify(projectDevelopmentEmployeeCaseDetail({ snapshot: input, workspace: null })),
    )
    expect(reads).toEqual(['case-509'])
  })
})

describe('RFC-509 ④ 内建作业模板', () => {
  const tool = (id: string, workItemRef: string, extra: Record<string, unknown> = {}) => ({
    id,
    publishedRevision: 3,
    selection: 'selectable',
    content: { typeRef: GRAPH_DELIVERY_EMPLOYEE_TYPE, workItemRef, ...extra },
  })
  const catalog = (tools: readonly ReturnType<typeof tool>[], log: string[] = []) => ({
    listJson(typeRefJson: string, workItemRef: string) {
      log.push(`${typeRefJson} ${workItemRef}`)
      return JSON.stringify(tools.filter((entry) => entry.content.workItemRef === workItemRef))
    },
  })
  const DEFAULTS = [
    'design-and-clarify',
    'review-design',
    'implement-change',
    'repair-feedback',
    'repair-conflict',
  ]
  const route = { routeRef: 'build', displayName: 'Build', description: '', fallback: true }
  const complete = [
    ...DEFAULTS.map((workItemRef) => tool(`tool-${workItemRef}`, workItemRef)),
    tool('tool-classify', 'classify-pipeline', { dispatchRouteDefinitions: [route] }),
    tool('tool-repair', 'repair-pipeline', {
      acceptedDispatchRoutes: [{ classifierWorkItemRef: 'classify-pipeline', routeRefs: ['*'] }],
    }),
  ]

  test('缺工具、分类器没有恰好一条兜底路由、某条路由没有修复者时各抛原文错误', () => {
    expect(() => buildGraphDeliveryJobs({ catalog: catalog([]) })).toThrow(
      /^graph-mr-job-tool-missing:design-and-clarify$/,
    )
    const hidden = { ...tool('tool-hidden', 'design-and-clarify'), selection: 'hidden' }
    expect(() => buildGraphDeliveryJobs({ catalog: catalog([hidden]) })).toThrow(
      /^graph-mr-job-tool-missing:design-and-clarify$/,
    )
    const noRoutes = complete.map((entry) =>
      entry.id === 'tool-classify' ? tool('tool-classify', 'classify-pipeline') : entry,
    )
    expect(() => buildGraphDeliveryJobs({ catalog: catalog(noRoutes) })).toThrow(
      /^graph-mr-job-classifier-routes-missing$/,
    )
    const noRepairer = complete.filter((entry) => entry.id !== 'tool-repair')
    expect(() => buildGraphDeliveryJobs({ catalog: catalog(noRepairer) })).toThrow(
      /^graph-mr-job-repair-route-missing:build$/,
    )
  })

  test('没有流水线连接时留一项待配置；有连接时交出适配器绑定且没有待配置项', () => {
    const log: string[] = []
    const draft = buildGraphDeliveryJobs({ catalog: catalog(complete, log) })
    expect(log[0]).toBe(`${JSON.stringify(GRAPH_DELIVERY_EMPLOYEE_TYPE)} design-and-clarify`)
    expect(draft.defaultJob.id).toBe(GRAPH_MR_JOB_ID)
    expect(draft.pipelineJobDraft.id).toBe(GRAPH_MR_PIPELINE_JOB_ID)
    expect(draft.defaultJob.content.defaultToolBindings).toEqual(
      DEFAULTS.map((workItemRef) => ({
        workItemRef,
        slotRef: 'default',
        registrationRef: { id: `tool-${workItemRef}`, revision: 3 },
      })),
    )
    expect(draft.pipelineJobDraft.content.orderedDispatchConfigurations).toEqual([
      {
        classifierWorkItemRef: 'classify-pipeline',
        routes: [
          {
            ...route,
            destinationWorkItemRef: 'repair-pipeline',
            registrationRef: { id: 'tool-repair', revision: 3 },
          },
        ],
      },
    ])
    expect(draft.pipelineJobDraft.content.defaultAdapterBindings).toEqual([])
    expect(draft.requiredConfiguration).toEqual([
      {
        laneId: 'care-pipeline',
        slotRef: 'primary',
        purpose: 'pipeline-gate',
        label: '企业流水线连接',
        href: draft.configurationHref,
      },
    ])
    const adapterRef = { id: 'adapter-ci', revision: 4 }
    const connected = buildGraphDeliveryJobs({
      catalog: catalog(complete),
      pipelineAdapterRef: adapterRef,
    })
    expect(connected.pipelineJobDraft.content.defaultAdapterBindings).toEqual([
      { laneId: 'care-pipeline', slotRef: 'primary', adapterRef },
    ])
    expect(connected.requiredConfiguration).toEqual([])
  })
})

describe('RFC-509 ④ graph@2 类型包与编解码', () => {
  const descriptor = (workItems: readonly Record<string, unknown>[]) =>
    JSON.stringify({
      typeRef: { typeId: 'graph-development', revision: 1 },
      workIntakeAuthoring: {
        advancedOptions: [{ optionRef: 'publication-branch' }, { optionRef: 'other' }],
      },
      workContracts: [{ contract: 'core' }],
      authoringManifest: { lifecycleRegions: [{ region: 'core' }], workItems },
      contextTypes: [],
      eventSources: [],
      eventTypes: [],
      attentionRules: [],
      reactionRules: [],
      invocationContracts: [],
    })
  const registration = (
    workItems: readonly Record<string, unknown>[],
    log: string[],
  ): EmployeeTypePackageRegistration => ({
    descriptorJson: descriptor(workItems),
    parseWorkScopeJson: (json) => json,
    summarizeWorkScopeJson: () => 'summary',
    validateContractFixtureJson(json) {
      log.push(`core ${json}`)
      return 'core-ok'
    },
  })
  const DELIVER = {
    workItemRef: 'deliver-result',
    regionId: 'core-region',
    responsibilityLaneId: 'core-lane',
  }

  test('graph@1 没有交付工作项时抛原文错误', () => {
    const development = { validateContractFixtureJson: () => 'development-ok' }
    expect(() =>
      createGraphDeliveryLifecycleTypePackage(registration([], []), development),
    ).toThrow(/^graph-delivery-work-item-missing$/)
  })

  test('并入 MR 生命周期：类型版本、交付工作项的后继、共享交付工作项的区域与次序；契约夹具按前缀交给图或开发登记对象', () => {
    const log: string[] = []
    const development: Pick<EmployeeTypePackageRegistration, 'validateContractFixtureJson'> = {
      validateContractFixtureJson(json) {
        log.push(`${this === development ? 'development' : 'detached'} ${json}`)
        return 'development-ok'
      },
    }
    const core = registration([DELIVER], log)
    const composed = createGraphDeliveryLifecycleTypePackage(core, development)
    const parsed = JSON.parse(composed.descriptorJson) as {
      typeRef: unknown
      workContracts: unknown[]
      workIntakeAuthoring: { advancedOptions: { optionRef: string; label?: unknown }[] }
      authoringManifest: { workItems: Record<string, unknown>[] }
    }
    expect(parsed.typeRef).toEqual(GRAPH_DELIVERY_EMPLOYEE_TYPE)
    expect(parsed.workContracts).toEqual([
      { contract: 'core' },
      ...mergeRequestLifecycleDescriptor.workContracts,
    ])
    expect(
      parsed.workIntakeAuthoring.advancedOptions.map((option) => option.label ?? null),
    ).toEqual([{ 'zh-CN': 'MR 源分支', 'en-US': 'MR source branch' }, null])
    expect(parsed.authoringManifest.workItems).toEqual([
      { ...DELIVER, nextWorkItemRefs: ['publish-mr', 'observe-mr'] },
      ...mergeRequestLifecycleDescriptor.workItems.map((item) =>
        item.regionId === 'delivery'
          ? {
              ...item,
              regionId: 'core-region',
              responsibilityLaneId: 'core-lane',
              order: item.order + 100,
            }
          : item,
      ),
    ])
    expect(composed.parseWorkScopeJson).toBe(core.parseWorkScopeJson)
    const graphFixture = JSON.stringify({ contract: { contractId: 'graph-development.design' } })
    const otherFixture = JSON.stringify({ contract: { contractId: 'development.publish' } })
    expect(composed.validateContractFixtureJson(graphFixture)).toBe('core-ok')
    expect(composed.validateContractFixtureJson(otherFixture)).toBe('development-ok')
    expect(log).toEqual([`core ${graphFixture}`, `development ${otherFixture}`])
  })

  const codec = (log: string[]): GraphDeliveryLifecycleRuntimeCodec => ({
    typeId: 'graph-development',
    buildInitialCaseJson() {
      log.push('core.buildInitialCaseJson')
      return JSON.stringify({
        primaryContextTypeId: 'graph-development.design',
        primaryContextJson: JSON.stringify({ request: { body: 'x' } }),
        extra: 1,
      })
    },
    validateContextJson(typeId, json) {
      log.push(`core.validateContextJson ${typeId}`)
      return json
    },
    resolveAttentionSubjectsJson: () => '[]',
    selectReactionToolSlotJson: () => 'core-slot',
    assembleReactionInputJson: () => 'core-input',
    validateReactionOutputJson: () => 'core-output',
    resolveReactionSettlementJson: () => JSON.stringify({ settled: 'core' }),
    buildInvokedCaseJson: () => 'core-invoked',
    buildInvocationStartedOutputJson: () => 'core-started',
    buildInvocationResultOutputJson: () => 'core-result',
  })

  test('graph@2 的新案例给主上下文的请求记 MR 交付；更早的版本原样交给图', () => {
    const log: string[] = []
    const runtime = createGraphDeliveryLifecycleRuntimeCodec(codec(log))
    const older = JSON.stringify({ employeeTypeRef: { typeId: 'graph-development', revision: 1 } })
    expect(runtime.buildInitialCaseJson(older)).toBe(codec([]).buildInitialCaseJson(older))
    const current = JSON.stringify({
      employeeTypeRef: { typeId: 'graph-development', revision: 2 },
    })
    const launch = JSON.parse(runtime.buildInitialCaseJson(current)) as {
      primaryContextJson: string
      extra: number
    }
    expect(JSON.parse(launch.primaryContextJson)).toEqual({
      request: { body: 'x', deliveryMode: 'merge-request' },
    })
    expect(launch.extra).toBe(1)
    const v4 = createGraphDeliveryLifecycleRuntimeCodec(codec([]))
    const latest = JSON.parse(
      v4.buildInitialCaseJson(
        JSON.stringify({
          employeeTypeRef: GRAPH_DELIVERY_EMPLOYEE_TYPE,
        }),
      ),
    ) as { primaryContextJson: string }
    expect(JSON.parse(latest.primaryContextJson)).toEqual({
      request: { body: 'x', deliveryMode: 'merge-request', designVersion: 2 },
    })
    expect(log).toEqual([
      'core.buildInitialCaseJson',
      'core.buildInitialCaseJson',
      'core.validateContextJson graph-development.design',
    ])
    expect(runtime.typeId).toBe('graph-development')
    expect(
      runtime.selectReactionToolSlotJson(JSON.stringify({ workItemRef: 'review-design' })),
    ).toBe('core-slot')
  })

  test('交付结算在 MR 已发布且是 MR 交付时转去看护；任一条件不满足时原样交出', () => {
    const runtime = createGraphDeliveryLifecycleRuntimeCodec(codec([]))
    const settlement = (candidateStatus: string, allowed: readonly string[]) =>
      JSON.stringify({
        workItemRef: 'deliver-result',
        allowedNextWorkItemRefs: allowed,
        outputJson: JSON.stringify({
          status: 'ok',
          contextPatches: [
            {
              contextTypeId: 'development.change-candidate',
              stateJson: JSON.stringify({ status: candidateStatus }),
            },
            {
              contextTypeId: 'graph-development.design',
              stateJson: JSON.stringify({ request: { deliveryMode: 'merge-request' } }),
            },
          ],
        }),
      })
    expect(
      JSON.parse(runtime.resolveReactionSettlementJson(settlement('published', ['observe-mr']))),
    ).toEqual({
      settled: 'core',
      nextWorkItemRef: 'observe-mr',
      caseState: 'active',
    })
    for (const json of [
      settlement('draft', ['observe-mr']),
      settlement('published', ['publish-mr']),
    ])
      expect(runtime.resolveReactionSettlementJson(json)).toBe(JSON.stringify({ settled: 'core' }))
  })
})
