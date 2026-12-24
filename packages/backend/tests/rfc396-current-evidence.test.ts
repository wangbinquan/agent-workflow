import { openApplicationWork } from './helpers/applicationWorkFixture'
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { composeDevelopmentEmployeeStores } from '@/bootstrap/developmentEmployeeStores'
import { canonicalJson, type GraphEvidenceBinding } from '@agent-workflow/shared'
import { composeGraphDevelopment } from '@/modules/development-automation/composition/graphDevelopment'
import { bookingDesign, graphFixture } from './helpers/graphDesign'
import { describeEachProvider } from './helpers/eachProvider'
import { repoRef, wsRef } from './helpers/workspaceRefs'
import { projectGraphEvidence } from '@/modules/development-automation/domain/graph-development/evidence'

const scopedSpies = useScopedSpy()

test('evidence uses the approved exact profile revision instead of silently switching to the newest release', () => {
  const oldDigest = 'a'.repeat(64)
  const evidence: GraphEvidenceBinding = {
    id: 'execution',
    kind: 'execution',
    basisDigest: 'b'.repeat(64),
    obligationIds: ['unique'],
    readSet: [],
    candidateTreeOid: 'c'.repeat(40),
    commitSha: null,
    profileRef: { id: 'checks', revision: 1, digest: oldDigest },
    environmentDigest: 'e'.repeat(64),
    executionRef: 'run',
    artifactRef: 'report',
    artifactDigest: 'f'.repeat(64),
    ci: null,
    result: 'passed',
    summary: '执行通过',
    limitations: [],
    recordedAt: 1,
  }
  const target = {
    document: bookingDesign(),
    basisDigest: evidence.basisDigest,
    candidateTreeOid: evidence.candidateTreeOid,
    environmentDigest: evidence.environmentDigest,
    commitSha: null,
    profileDigests: { checks: '2'.repeat(64), 'checks@1': oldDigest },
  }
  expect(projectGraphEvidence(evidence, target).freshness).toBe('current')
  expect(
    projectGraphEvidence(evidence, {
      ...target,
      profileDigests: { checks: oldDigest, 'checks@1': '' },
    }),
  ).toMatchObject({ freshness: 'stale', reasons: ['different-verification-profile'] })
})

describeEachProvider('RFC-396 current workspace evidence projection', (harness) => {
  test('a repair invalidates the retained green result before a new verification, and cannot be accepted as the old tree', async () => {
    const f = await graphFixture(harness.db)
    const document = await f.commands.document('design-a')
    document.elements.push({
      id: 'notification',
      kind: 'requirement',
      revision: 1,
      label: '独立通知',
      description: '独立通知',
      sourceIds: ['request'],
      obligationIds: ['notify'],
    })
    document.obligations.push({
      ...document.obligations[0]!,
      id: 'notify',
      statement: '独立通知验收',
      elementIds: ['notification'],
      concernIds: [],
    })
    const changedDocument = await f.commands.change('design-a', {
      expectedRevision: document.revision,
      requestId: 'separate-scope',
      document,
    })
    const preview = await f.commands.preview('design-a', {
      requestId: 'evidence-basis',
      expectedRevision: changedDocument.revision,
      includedElementIds: ['booking'],
    })
    const { basis } = await f.commands.basis('design-a', preview.basis.id)
    const tree = 'c'.repeat(40)
    let currentTree = tree
    let staging: 'ready' | 'failed' | 'throws' = 'ready'
    let environmentUnavailable = false
    let stagedCount = 0,
      cleanupCount = 0
    const calls: unknown[] = []
    // Unused external boundaries deliberately have no implementation: this
    // exercises the production composition/query path without running a Task.
    type Input = Parameters<typeof composeGraphDevelopment>[0]
    const graph = composeGraphDevelopment({
      work: openApplicationWork(),
      db: harness.db,
      stores: composeDevelopmentEmployeeStores(harness.db, undefined),
      appHome: '/tmp/rfc396-current-evidence',
      cases: f.cases,
      artifacts: {} as Input['artifacts'],
      pipelineArtifacts: {} as Input['pipelineArtifacts'],
      rounds: {} as Input['rounds'],
      humanInputs: {} as Input['humanInputs'],
      executions: {} as Input['executions'],
      workspace: {} as Input['workspace'],
      content: {} as Input['content'],
      publication: undefined,
      changed: () => undefined,
      candidates: {
        async stage(input: unknown) {
          calls.push(input)
          if (staging === 'throws') throw new Error('candidate workspace temporarily unavailable')
          if (staging === 'failed')
            return {
              ok: false,
              code: 'candidate-workspace-failed',
              detail: 'candidate workspace temporarily unavailable',
            }
          stagedCount++
          return {
            ok: true,
            treeOid: currentTree,
            ws: '/tmp/rfc396-current-evidence/staged',
            async cleanup() {
              cleanupCount++
            },
          }
        },
      } as Input['candidates'],
      verification: {
        async environment() {
          if (environmentUnavailable) throw new Error('environment temporarily unavailable')
          return { digest: 'e'.repeat(64), description: 'evidence fixture' }
        },
        create() {
          throw new Error('unexpected-verification-execution')
        },
      },
      async readCase() {
        throw new Error('unexpected-case-read')
      },
      assist: {
        async generate() {
          throw new Error('unexpected-assist')
        },
      },
    })
    const spies = [
      scopedSpies.spy(graph.commands, 'document').mockImplementation(f.commands.document),
      scopedSpies.spy(graph.commands, 'basis').mockImplementation(f.commands.basis),
      scopedSpies.spy(graph.workspace, 'state').mockResolvedValue({
        workspacePath: wsRef('/tmp/rfc396-current-evidence/workspace'),
        baselineRepoPath: repoRef('/tmp/rfc396-current-evidence/repository'),
        baseline: basis.document.repositoryBaseline!,
        targetBranch: 'main',
        remoteHeadSha: 'a'.repeat(40),
      }),
    ]
    try {
      const record = await f.commands.beginRecord(
        'design-a',
        'verification:old',
        'verification',
        {},
      )
      await f.commands.finishRecord(record, 'completed', {
        basisId: basis.id,
        basisDigest: basis.digest,
        candidate: { treeOid: tree },
        environmentDigest: 'e'.repeat(64),
        profileDigests: {},
      })
      const evidence: GraphEvidenceBinding = {
        id: 'acceptance:old',
        kind: 'acceptance',
        basisDigest: basis.digest,
        obligationIds: ['unique'],
        readSet: basis.readSet,
        candidateTreeOid: tree,
        commitSha: null,
        profileRef: null,
        environmentDigest: null,
        executionRef: null,
        artifactRef: null,
        artifactDigest: null,
        ci: null,
        result: 'passed',
        summary: '人工核对通过',
        limitations: [],
        recordedAt: 1,
      }
      await f.store.insertLink({
        designId: 'design-a',
        id: evidence.id,
        kind: 'evidence',
        payloadJson: canonicalJson(evidence),
        createdAt: 1,
      })
      const verified = await graph.evidence('design-a')
      expect(verified.obligations[0]?.state).toBe('passed')
      expect(verified.candidate?.obligationIds).toEqual(['unique'])
      await expect(
        graph.accept(
          'design-a',
          {
            requestId: 'outside-acceptance',
            basisId: basis.id,
            candidateTreeOid: tree,
            obligationIds: ['notify'],
            result: 'passed',
            comment: '不属于本次实现',
          },
          'reviewer',
        ),
      ).rejects.toThrow('graph-acceptance-obligation-invalid')
      currentTree = 'd'.repeat(40)
      const changed = await graph.evidence('design-a')
      expect(changed.evidence[0]).toMatchObject({
        freshness: 'stale',
        reasons: ['different-candidate-content'],
      })
      expect(changed.obligations[0]?.state).toBe('pending')
      expect(changed.candidate).toBeNull()
      expect(calls.at(-1)).toMatchObject({
        overlayRoot: '/tmp/rfc396-current-evidence/workspace',
        baselineSha: 'a'.repeat(40),
      })
      await expect(
        graph.accept(
          'design-a',
          {
            requestId: 'late-acceptance',
            basisId: basis.id,
            candidateTreeOid: tree,
            obligationIds: ['unique'],
            result: 'passed',
            comment: '旧页面提交',
          },
          'reviewer',
        ),
      ).rejects.toThrow('graph-acceptance-candidate-mismatch')
      expect(await f.store.record('design-a', 'acceptance:late-acceptance')).toBeNull()
      expect(cleanupCount).toBe(stagedCount)
      currentTree = tree
      // Neither a typed staging failure nor an unreadable workspace may fall
      // back to the retained passing record's tree.
      for (const failure of ['failed', 'throws'] as const) {
        staging = failure
        const unavailable = await graph.evidence('design-a')
        expect(unavailable.evidence[0]?.freshness).toBe('stale')
        expect(unavailable.obligations[0]?.state).toBe('pending')
        expect(unavailable.candidate).toBeNull()
        expect(cleanupCount).toBe(stagedCount)
      }
      staging = 'ready'
      environmentUnavailable = true
      const unreadableEnvironment = await graph.evidence('design-a')
      expect(unreadableEnvironment.evidence[0]?.freshness).toBe('stale')
      expect(unreadableEnvironment.obligations[0]?.state).toBe('pending')
      expect(unreadableEnvironment.candidate).toBeNull()
      // The environment read occurs after staging and must not leak that stage.
      expect(cleanupCount).toBe(stagedCount)
      environmentUnavailable = false
      expect((await graph.evidence('design-a')).obligations[0]?.state).toBe('passed')
      spies[2]!.mockRejectedValue(new Error('workspace temporarily unavailable'))
      expect((await graph.evidence('design-a')).obligations[0]?.state).toBe('pending')
      expect(cleanupCount).toBe(stagedCount)
    } finally {
      spies.forEach((spy) => spy.mockRestore())
    }
  })
})
