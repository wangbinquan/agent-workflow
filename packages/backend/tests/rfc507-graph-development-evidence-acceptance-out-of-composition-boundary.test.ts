// RFC-507 — 图开发的执行端口、证据与验收（RFC-294 S10）。
//
// 行为（端口用内存替身）：材料核对、目标分支与续作基线、档案摘要表、验收的拒绝与幂等、当前证据目标的清理、请求验证与档案列表。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { canonicalJson, type GraphEvidenceBinding } from '@agent-workflow/shared'
import {
  createGraphDesignExecution,
  type GraphDesignExecutionDependencies,
} from '@/modules/development-automation/application/graph-development/designExecution'
import {
  createGraphEvidenceAcceptance,
  listGraphVerificationProfileContents,
} from '@/modules/development-automation/application/graph-development/evidenceAcceptance'
import { GRAPH_CONTEXT_TYPE } from '@/modules/development-automation/application/graph-development/employeeType'
import { graphDigest } from '@/modules/development-automation/domain/graph-development/model'
import { bookingDesign } from './helpers/graphDesign'

const TREE = 'c'.repeat(40)
const OTHER_TREE = 'd'.repeat(40)
const BASIS_DIGEST = 'b'.repeat(64)
const ENVIRONMENT = 'e'.repeat(64)
const BASELINE = { kind: 'commit', commitSha: 'a'.repeat(40) } as const
const GRAPH_WORK = {
  caseId: 'case-1',
  designId: 'design-1',
  repositoryId: 'repo-1',
  request: { body: 'b', kind: 'body', targetBranch: 'feature/x', uploads: [] },
  consumedRevision: 0,
  basisId: null,
  basisDigest: null,
  reviewReceiptId: null,
  reviewDecision: null,
  candidateRef: null,
  candidateTreeOid: null,
  evidenceIds: [],
  result: 'designing',
}

function execution(overrides: Partial<GraphDesignExecutionDependencies> = {}) {
  const calls: string[] = []
  const port = createGraphDesignExecution({
    executions: { read: async () => null } as never,
    readCase: async () => ({ projectionJson: JSON.stringify({ contexts: [] }) }),
    artifacts: { files: async () => [] } as never,
    humanSources: async (caseId, sources) => {
      calls.push(`human ${caseId} ${sources.length}`)
      return sources
    },
    reviewReceipt: async (request) => {
      calls.push(`receipt ${request.executionRef}`)
      return null
    },
    resolveBaseline: async (repositoryId, targetBranch) => {
      calls.push(`baseline ${repositoryId} ${targetBranch}`)
      return { baseline: { contentBaseline: BASELINE as never } }
    },
    continuationWorkspace: async (designId) => {
      calls.push(`continuation ${designId}`)
      return null
    },
    ...overrides,
  })
  return { port, calls }
}

const verificationRecord = (treeOid = TREE) => ({
  kind: 'verification',
  status: 'completed',
  createdAt: 3,
  payloadJson: JSON.stringify({
    basisId: 'basis-1',
    basisDigest: BASIS_DIGEST,
    implementationRoundRef: 'round-1',
    candidate: { treeOid },
    environmentDigest: ENVIRONMENT,
    profileDigests: {},
  }),
})
const evidenceLink = (profileRef: GraphEvidenceBinding['profileRef']): GraphEvidenceBinding => ({
  id: 'execution',
  kind: 'execution',
  basisDigest: BASIS_DIGEST,
  obligationIds: ['o1'],
  readSet: [],
  candidateTreeOid: TREE,
  commitSha: null,
  profileRef,
  environmentDigest: ENVIRONMENT,
  executionRef: 'run',
  artifactRef: 'report',
  artifactDigest: 'f'.repeat(64),
  ci: null,
  result: 'passed',
  summary: '执行通过',
  limitations: [],
  recordedAt: 1,
})

function acceptanceHarness(
  options: {
    records?: readonly unknown[]
    links?: readonly unknown[]
    record?: unknown
    stage?: () => unknown
    environment?: () => Promise<{ digest: string }>
    continuation?: () => Promise<unknown>
  } = {},
) {
  const calls: string[] = []
  let target: unknown
  const document = bookingDesign()
  const basis = {
    id: 'basis-1',
    digest: BASIS_DIGEST,
    readSet: [],
    obligationIds: ['o1', 'o2'],
    files: [{ path: 'design.md', digest: 'x' }],
    document: {
      schemaVersion: 1,
      caseId: 'case-1',
      obligations: [
        { id: 'o1', verification: { kind: 'manual' } },
        { id: 'o2', verification: { kind: 'automated' } },
      ],
    },
  }
  const acceptance = createGraphEvidenceAcceptance({
    store: {
      records: async () => options.records ?? [],
      links: async () => options.links ?? [],
      insertLink: async (link: { id: string }) => {
        calls.push(`link ${link.id}`)
      },
    },
    artifacts: {
      put: async (files: readonly { path: string; content: string }[]) => {
        calls.push(`put ${files.map((file) => `${file.path}=${file.content}`).join(',')}`)
        return { artifactRef: 'artifact-1', digest: 'f'.repeat(64) }
      },
    },
    commands: {
      basis: async () => ({ basis }),
      document: async () => ({ ...document, caseId: 'case-1' }),
      beginRecord: async () => options.record ?? { status: 'running', createdAt: 7 },
      finishRecord: async (_record: unknown, status: string) => {
        calls.push(`finish ${status}`)
      },
    },
    queries: {
      evidence: async (_id: string, value: unknown) => {
        target = value
        return { items: ['projected'] }
      },
    },
    profiles: {
      list: async () => [
        { id: 'p1', name: 'P1', publishedRevision: 2, archivedAt: null },
        { id: 'p2', name: 'P2', publishedRevision: 1, archivedAt: 5 },
        { id: 'p3', name: 'P3', publishedRevision: null, archivedAt: null },
      ],
      getRevision: async (id: string, revision: number) => ({
        revision,
        contentDigest: `${id}@${revision}`,
        contentJson: '{"steps":1}',
      }),
    },
    cases: {
      requestWork: async (request: { kind: string; payloadRef: unknown }) => {
        calls.push(`work ${request.kind}`)
        return { request }
      },
    },
    candidates: {
      stage: async (input: { baselineRepoPath: string; baselineSha: string }) => {
        calls.push(`stage ${input.baselineRepoPath} ${input.baselineSha}`)
        return options.stage
          ? options.stage()
          : { ok: true, treeOid: TREE, cleanup: async () => void calls.push('cleanup') }
      },
    },
    verification: {
      environment: async () =>
        options.environment ? options.environment() : { digest: ENVIRONMENT },
    },
    continuationWorkspace: async () => (options.continuation ? options.continuation() : null),
    workspaceState: async () => ({
      baselineRepoPath: '/repo',
      baseline: BASELINE,
      workspacePath: '/work',
    }),
    changed: (caseId: string) => {
      calls.push(`changed ${caseId}`)
    },
  } as never)
  return { acceptance, calls, target: () => target }
}

const ACCEPT_REQUEST = {
  requestId: 'r1',
  basisId: 'basis-1',
  candidateTreeOid: TREE,
  obligationIds: ['o1'],
  result: 'passed' as const,
  comment: 'ok',
}

describe('RFC-507 ④ 迁出的用例行为不变', () => {
  test('执行端口：材料全部可读时不抛，缺文件或摘要不符时抛原错误', async () => {
    const files = [
      { path: 'a.md', content: 'A' },
      { path: 'b.md', content: 'B' },
    ]
    const { port } = execution({ artifacts: { files: async () => files } as never })
    const basis = (expected: readonly { path: string; digest: string }[]) =>
      ({ files: expected }) as never
    const request = (expected: readonly { path: string; digest: string }[]) => ({
      caseId: 'case-1',
      basis: basis(expected),
      artifact: {} as never,
    })
    await port.assertMaterialsReadable(
      request([
        { path: 'a.md', digest: graphDigest('A') },
        { path: 'b.md', digest: graphDigest('B') },
      ]),
    )
    await expect(
      port.assertMaterialsReadable(request([{ path: 'a.md', digest: graphDigest('B') }])),
    ).rejects.toThrow('graph-material-unreadable:a.md')
    await expect(
      port.assertMaterialsReadable(
        request([
          { path: 'a.md', digest: graphDigest('A') },
          { path: 'c.md', digest: graphDigest('C') },
        ]),
      ),
    ).rejects.toThrow('graph-material-unreadable:c.md')
  })

  test('执行端口：目标分支取自图上下文、没有上下文时为 null；续作基线没有时为 null；产物与转发照旧', async () => {
    const withContext = execution({
      readCase: async () => ({
        projectionJson: JSON.stringify({
          contexts: [
            { typeId: 'other', stateJson: '{}' },
            { typeId: GRAPH_CONTEXT_TYPE, stateJson: JSON.stringify(GRAPH_WORK) },
          ],
        }),
      }),
    })
    expect(
      await withContext.port.resolveRepositoryBaseline({
        caseId: 'case-1',
        repositoryId: 'repo-1',
      }),
    ).toEqual(BASELINE as never)
    const without = execution()
    await without.port.resolveRepositoryBaseline({ caseId: 'case-1', repositoryId: 'repo-2' })
    expect([...withContext.calls, ...without.calls]).toEqual([
      'baseline repo-1 feature/x',
      'baseline repo-2 null',
    ])
    expect(
      await without.port.resolveImplementationBaseline!({
        caseId: 'case-1',
        designId: 'design-1',
        repositoryId: 'repo-1',
      }),
    ).toBeNull()
    const continued = execution({
      continuationWorkspace: async () => ({ baseline: BASELINE as never }),
    })
    expect(
      await continued.port.resolveImplementationBaseline!({
        caseId: 'case-1',
        designId: 'design-1',
        repositoryId: 'repo-1',
      }),
    ).toEqual(BASELINE as never)
    expect(await without.port.committedArtifacts({ caseId: 'case-1', executionRef: 'x' })).toEqual(
      [],
    )
    const facts = execution({
      executions: {
        read: async () => ({
          taskId: 'task-1',
          artifacts: [{ nodeRunId: 'n1', portName: 'out', digest: 'd1', content: 'C' }],
        }),
      } as never,
    })
    expect(await facts.port.committedArtifacts({ caseId: 'case-1', executionRef: 'x' })).toEqual([
      { taskId: 'task-1', nodeRunId: 'n1', outputPort: 'out', digest: 'd1', content: 'C' },
    ])
    await facts.port.humanSources({ caseId: 'case-1', sources: [] })
    await facts.port.reviewReceipt({ caseId: 'case-1', executionRef: 'run-1', basisDigest: 'x' })
    expect(facts.calls).toEqual(['human case-1 0', 'receipt run-1'])
  })

  test('证据：档案摘要表含已发布档案的两种键与证据钉住的修订，归档与未发布的不进表；读不到当前目标时照样投影', async () => {
    const links = [
      {
        id: 'delivery:1',
        kind: 'delivery',
        payloadJson: JSON.stringify({ commitSha: 'a'.repeat(40) }),
      },
      {
        id: 'execution',
        kind: 'evidence',
        payloadJson: canonicalJson(evidenceLink({ id: 'p9', revision: 4, digest: '9'.repeat(64) })),
      },
    ]
    const fresh = acceptanceHarness({ links })
    expect(await fresh.acceptance.evidence('design-1')).toEqual({
      items: ['projected'],
      candidate: null,
    } as never)
    expect(fresh.target()).toEqual({
      basisDigest: null,
      candidateTreeOid: null,
      profileDigests: { p1: 'p1@2', 'p1@2': 'p1@2', 'p9@4': 'p9@4' },
      environmentDigest: null,
      commitSha: 'a'.repeat(40),
    })
    // No verification yet: the current target is not read at all.
    expect(fresh.calls).toEqual([])
    const unreadable = acceptanceHarness({
      links,
      records: [verificationRecord()],
      continuation: async () => {
        throw new Error('graph-mr-workspace-missing')
      },
    })
    expect(await unreadable.acceptance.evidence('design-1')).toMatchObject({ candidate: null })
    expect(unreadable.target()).toMatchObject({
      basisDigest: BASIS_DIGEST,
      candidateTreeOid: null,
      commitSha: 'a'.repeat(40),
    })
  })

  test('验收：候选不符与义务无效各抛原错误、不写；同一请求已完成时返回原载荷；成功时写产物与链接、结束记录并通知', async () => {
    const stale = acceptanceHarness({ records: [verificationRecord()] })
    await expect(
      stale.acceptance.accept(
        'design-1',
        { ...ACCEPT_REQUEST, candidateTreeOid: OTHER_TREE },
        'u1',
      ),
    ).rejects.toThrow('graph-acceptance-candidate-mismatch')
    const missing = acceptanceHarness()
    await expect(missing.acceptance.accept('design-1', ACCEPT_REQUEST, 'u1')).rejects.toThrow(
      'graph-acceptance-candidate-mismatch',
    )
    for (const obligationIds of [[], ['o2'], ['o3']]) {
      const invalid = acceptanceHarness({ records: [verificationRecord()] })
      await expect(
        invalid.acceptance.accept('design-1', { ...ACCEPT_REQUEST, obligationIds }, 'u1'),
      ).rejects.toThrow('graph-acceptance-obligation-invalid')
      expect(
        invalid.calls.filter((call) => !call.startsWith('stage') && call !== 'cleanup'),
      ).toEqual([])
    }
    const done = acceptanceHarness({
      records: [verificationRecord()],
      record: { status: 'completed', payloadJson: '{"done":true}' },
    })
    expect(await done.acceptance.accept('design-1', ACCEPT_REQUEST, 'u1')).toEqual({ done: true })
    expect(done.calls).toEqual(['stage /repo ' + 'a'.repeat(40), 'cleanup'])
    const accepted = acceptanceHarness({ records: [verificationRecord()] })
    const evidence = (await accepted.acceptance.accept('design-1', ACCEPT_REQUEST, 'u1')) as {
      id: string
      artifactRef: string
      recordedAt: number
    }
    expect([evidence.id, evidence.artifactRef, evidence.recordedAt]).toEqual([
      'acceptance:r1',
      'artifact-1',
      7,
    ])
    expect(accepted.calls).toEqual([
      'stage /repo ' + 'a'.repeat(40),
      'cleanup',
      `put acceptance.json=${canonicalJson({ ...ACCEPT_REQUEST, actorUserId: 'u1', recordedAt: 7 })}`,
      'link acceptance:r1',
      'finish completed',
      'changed case-1',
    ])
  })

  test('当前证据目标：暂存成功时清理一次（读环境摘要抛错也一样），暂存失败不清理；续作给出远端头', async () => {
    const ok = acceptanceHarness()
    expect(await ok.acceptance.currentEvidenceTarget('design-1')).toEqual({
      candidateTreeOid: TREE,
      commitSha: null,
      environmentDigest: ENVIRONMENT,
    })
    expect(ok.calls).toEqual(['stage /repo ' + 'a'.repeat(40), 'cleanup'])
    const broken = acceptanceHarness({
      environment: async () => {
        throw new Error('environment-unreadable')
      },
    })
    await expect(broken.acceptance.currentEvidenceTarget('design-1')).rejects.toThrow(
      'environment-unreadable',
    )
    expect(broken.calls).toEqual(['stage /repo ' + 'a'.repeat(40), 'cleanup'])
    const unstaged = acceptanceHarness({ stage: () => ({ ok: false }) })
    expect(await unstaged.acceptance.currentEvidenceTarget('design-1')).toMatchObject({
      candidateTreeOid: null,
    })
    expect(unstaged.calls).toEqual(['stage /repo ' + 'a'.repeat(40)])
    const continued = acceptanceHarness({
      continuation: async () => ({
        baselineRepoPath: '/mr',
        baseline: { kind: 'commit', commitSha: '1'.repeat(40) },
        workspacePath: '/mr-work',
        remoteHeadSha: '2'.repeat(40),
      }),
    })
    expect(await continued.acceptance.currentEvidenceTarget('design-1')).toMatchObject({
      commitSha: '2'.repeat(40),
    })
    expect(continued.calls[0]).toBe('stage /mr ' + '1'.repeat(40))
  })

  test('请求验证与档案列表：请求产物与验证工作照旧；两种列表只列已发布、未归档的档案', async () => {
    const { acceptance, calls } = acceptanceHarness()
    expect(await acceptance.requestVerification('design-1', 'req-1')).toMatchObject({
      request: {
        kind: 'verification',
        caseId: 'case-1',
        requestId: 'req-1',
        withdrawReview: false,
      },
    })
    expect(calls).toEqual([
      `put request.json=${canonicalJson({ requestId: 'req-1', designId: 'design-1' })}`,
      'work verification',
    ])
    expect(await acceptance.verificationProfiles()).toEqual([
      { id: 'p1', name: 'P1', revision: 2, digest: 'p1@2' },
    ])
    expect(await acceptance.exportBasis('design-1', 'basis-1')).toEqual([
      { path: 'design.md', digest: 'x' },
    ] as never)
    const profiles = {
      list: async () => [
        { id: 'p1', name: 'P1', publishedRevision: 2, archivedAt: null },
        { id: 'p2', name: 'P2', publishedRevision: 1, archivedAt: 5 },
      ],
      getRevision: async (id: string, revision: number) => ({
        revision,
        contentDigest: `${id}@${revision}`,
        contentJson: '{"steps":1}',
      }),
    }
    expect(await listGraphVerificationProfileContents(profiles as never)).toEqual([
      { id: 'p1', name: 'P1', revision: 2, digest: 'p1@2', content: { steps: 1 } },
    ])
  })
})
