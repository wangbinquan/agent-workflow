// RFC-396 H6, hosted acceptance 2026-10-28, Case 01M5ZZCVCM0S9Y9JNQRQRPVW1V:
// explicit re-implementation may retain the completed tree, including after MR handoff.
// RFC-748: an implementation that stopped before its report leaves a tree as well, so what counts is a round that got as
// far as its tool, no longer a stored report; the fixture has these rounds, as the product does.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { canonicalJson } from '@agent-workflow/shared'
import { createGraphEmployeeWorkspace } from '@/modules/development-automation/infrastructure/graph-development/employeeWorkspace'
import { createFileAutomationWorkspaceEffectsFactory } from '@/modules/development-automation/infrastructure/local/fileAutomationWorkspaceEffects'
import { graphEmployeeRuntimeCodec } from '@/modules/development-automation/application/graph-development/employeeCodec'
import { createGraphExecutionConsumption } from '@/modules/development-automation/application/graph-development/executionConsumption'
import { describeEachProvider } from './helpers/eachProvider'
import { graphFixture, workspaceWithoutRepairs } from './helpers/graphDesign'
import { repoRef, wsRef } from './helpers/workspaceRefs'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describeEachProvider('RFC-396 H6 unchanged implementation rounds', (harness) => {
  async function fixture(continuation: boolean) {
    const home = mkdtempSync(join(tmpdir(), 'rfc396-h6-'))
    homes.push(home)
    const f = await graphFixture(harness.db)
    const document = await f.commands.document('design-a')
    const basis = (
      await f.commands.preview(document.id, {
        requestId: 'basis',
        expectedRevision: document.revision,
        includedElementIds: ['booking'],
      })
    ).basis
    const initial = JSON.parse(
      graphEmployeeRuntimeCodec.buildInitialCaseJson(
        JSON.stringify({
          caseRef: 'case-a',
          employeeRef: { id: 'employee', revision: 1 },
          workScopeJson: '{"kind":"task"}',
          intake: {
            kind: 'body',
            body: 'booking',
            target: { repositoryId: 'repo-a' },
            uploads: [],
          },
        }),
      ),
    )
    const work = { ...JSON.parse(initial.primaryContextJson), designId: document.id }
    const payload = await f.artifacts.put([
      {
        path: 'request.json',
        content: canonicalJson({
          requestId: 'request',
          basisId: basis.id,
          reviewReceiptId: 'receipt',
          basisDigest: basis.digest,
          review: { decision: 'approved', basisDigest: basis.digest },
        }),
      },
    ])
    const requested = await f.commands.beginRecord(
      document.id,
      'implementation:request',
      'implementation',
      {},
    )
    await f.commands.finishRecord(requested, 'accepted', { payload, eventId: 'implement' })
    let roundRef = 'first'
    const plan = () => ({
      roundRef,
      executionNonce: roundRef,
      caseRef: { id: 'case-a' },
      employeeTypeRef: { typeId: 'graph-development', revision: 2 },
      workItemRef: 'implement-change',
      inputEnvelopeJson: canonicalJson({
        contextsJson: canonicalJson([
          {
            id: 'context',
            revision: 1,
            typeId: 'graph-development.design-context',
            stateJson: canonicalJson(work),
          },
        ]),
        eventJson: canonicalJson({ eventId: 'implement', payloadArtifactRef: payload.artifactRef }),
      }),
    })
    const original = join(home, 'original'),
      continued = join(home, 'continued')
    for (const path of [original, continued]) {
      mkdirSync(join(path, '.git'), { recursive: true })
      writeFileSync(join(path, '.git', 'HEAD'), 'original metadata')
      writeFileSync(join(path, 'booking.ts'), 'previous implementation')
    }
    const state = (workspacePath: string) => ({
      workspacePath: wsRef(workspacePath),
      baselineRepoPath: repoRef(home),
      baseline: basis.document.repositoryBaseline!,
      targetBranch: 'main',
      remoteHeadSha: 'a'.repeat(40),
    })
    const workspaceRecord = await f.commands.beginRecord(document.id, 'workspace', 'workspace', {})
    await f.commands.finishRecord(workspaceRecord, 'ready', state(original))
    const rounds = {
      frozenPlan: async () => ({ caseId: 'case-a', planJson: canonicalJson(plan()) }),
      lastSettledRound: async () => null,
    }
    const consumption = createGraphExecutionConsumption({
      ...f,
      rounds,
      executions: { read: async () => null },
      humanInputs: { clarificationRounds: async () => [], reviewDecision: async () => null },
    })
    const unexpectedWorkspaceOperation = async () => {
      throw new Error('unexpected-workspace-operation')
    }
    const workspace = createGraphEmployeeWorkspace({
      ...f,
      ...workspaceWithoutRepairs,
      rounds,
      appHome: home,
      factory: createFileAutomationWorkspaceEffectsFactory(),
      sourceControl: {
        checkpoint: async () => ({ checkpointDigest: '1'.repeat(64) }),
        materialize: unexpectedWorkspaceOperation,
        rematerialize: unexpectedWorkspaceOperation,
        settle: unexpectedWorkspaceOperation,
        fetchRemoteHead: unexpectedWorkspaceOperation,
        restore: unexpectedWorkspaceOperation,
        resolveBaseline: unexpectedWorkspaceOperation,
        importCommit: unexpectedWorkspaceOperation,
      },
      repositoryPreparation: {
        prepare: async () => ({ id: 'repo-a', localPath: repoRef(home), defaultBranch: 'main' }),
      },
      inputArtifacts: {
        copyBlobTo() {
          throw new Error('unexpected-upload')
        },
      },
      consumeResult: consumption.consume,
      verificationProfiles: async () => [],
      continuationWorkspace: async () => (continuation ? state(continued) : null),
    })
    const began = (id: string, workItemRef = 'implement-change') => {
      const { rounds: known } = f.caseWork
      if (known.every((round) => round.id !== id))
        f.caseWork.rounds = [
          { id, workItemRef, state: 'running', createdAt: known.length },
          ...known,
        ]
    }
    const result = {
      traceProposals: [],
      testRefs: [],
      limitations: ['Platform verification is pending'],
      deliveryContent: { commitMessage: 'booking', title: 'booking', description: '' },
    }
    const outputJson = canonicalJson({ summary: 'Implementation report', result })
    return {
      ...f,
      workspace,
      path: continuation ? continued : original,
      result,
      began,
      async prepare(ref = 'first', ordinal = 1) {
        roundRef = ref
        began(ref)
        return workspace.prepare({
          planJson: canonicalJson(plan()),
          attemptJson: canonicalJson({ ordinal, mode: 'resume' }),
        })
      },
      validate: () => workspace.validate({ roundRef, taskStatus: 'done', outputJson }),
      async earlier(ref = 'earlier') {
        if (f.caseWork.rounds.every((round) => round.id !== ref)) await this.prepare(ref)
        await f.store.insertLink({
          designId: document.id,
          id: `implementation:${ref}`,
          kind: 'execution',
          payloadJson: canonicalJson({
            kind: 'implementation',
            basisId: basis.id,
            basisDigest: basis.digest,
            roundRef: ref,
            result,
          }),
          createdAt: 1,
        })
      },
    }
  }
  for (const continuation of [false, true]) {
    const label = continuation ? 'MR continuation' : 'original workspace'
    test(`${label}: the first implementation and a same-round replay still require a change`, async () => {
      const f = await fixture(continuation)
      await f.prepare()
      expect(await f.validate()).toMatchObject({
        ok: false,
        errorCode: 'graph-workspace-outcome-workspace-mismatch',
      })
      await f.earlier('first')
      expect(await f.validate()).toMatchObject({
        ok: false,
        errorCode: 'graph-workspace-outcome-workspace-mismatch',
      })
    })
    test(`${label}: unchanged re-implementation consumes a new report and code-feedback proposal`, async () => {
      const f = await fixture(continuation)
      await f.earlier()
      await f.prepare('again')
      expect(await f.validate()).toEqual({ ok: true })
      expect(await f.validate()).toEqual({ ok: true })
      const link = (await f.store.links('design-a')).find(
        (link) => link.id === 'implementation:again',
      )!
      expect(JSON.parse(link.payloadJson)).toMatchObject({ roundRef: 'again', result: f.result })
      const proposal = await f.queries.proposal('design-a', 'code-feedback:again')
      expect(proposal.invocationRef).toBe('again')
      expect(proposal.document.concerns.at(-1)?.statement).toBe(f.result.limitations[0])
    })
    test(`${label}: unchanged files are accepted after an implementation that stopped before its report, not after a round that wrote nothing`, async () => {
      const f = await fixture(continuation)
      f.began('design', 'design-and-clarify')
      await f.prepare('design')
      f.began('without-tool')
      await f.prepare('first')
      expect(await f.validate()).toMatchObject({
        ok: false,
        errorCode: 'graph-workspace-outcome-workspace-mismatch',
      })
      await f.prepare('again')
      expect(await f.validate()).toEqual({ ok: true })
    })
    // RFC-748 hands the failure of a verification only to a round that a repair started.
    test(`${label}: a re-implementation without a repair gets the input of the first round, byte by byte`, async () => {
      const f = await fixture(continuation)
      async function given(round: string) {
        const scene = await f.prepare(round)
        if (scene.kind !== 'repository') throw new Error('an implementation needs a repository')
        const folder = join(f.path, '.agent-workflow', 'inputs', 'graph', round)
        return {
          input: scene.contractProjectionJson!.replaceAll(`/graph/${round}`, '/graph/<round>'),
          instructions: scene.materialInstructions,
          files: Object.fromEntries(
            readdirSync(folder, { recursive: true, withFileTypes: true })
              .filter((entry) => entry.isFile())
              .map((entry) => join(entry.parentPath, entry.name))
              .map((path) => [
                relative(folder, path).replaceAll('\\', '/'),
                readFileSync(path, 'utf8'),
              ]),
          ),
        }
      }
      const first = await given('first')
      expect(first.instructions).toBeUndefined()
      const { materials } = JSON.parse(first.input) as {
        materials: { basis: { files: { path: string; content: string }[] } }
      }
      expect(Object.keys(materials).sort()).toEqual([
        'authoringRules',
        'basis',
        'capabilityCatalog',
        'document',
        'materialDirectory',
        'planningBudget',
        'request',
        'reviewDocumentPath',
        'verificationProfiles',
      ])
      // The folder of the round holds the approved basis and nothing else.
      expect(first.files).toEqual(
        Object.fromEntries(materials.basis.files.map(({ path, content }) => [path, content])),
      )
      await f.earlier('first')
      expect(await given('again')).toEqual(first)
    })
    test(`${label}: changed paths and retries retain the round's first snapshot`, async () => {
      const f = await fixture(continuation)
      await f.earlier()
      await f.prepare('again')
      writeFileSync(join(f.path, 'booking.ts'), 'corrected implementation')
      writeFileSync(join(f.path, 'test.ts'), 'new test')
      await f.prepare('again', 2)
      const first = JSON.parse((await f.store.record('design-a', 'scene:again:1'))!.payloadJson)
      const retry = JSON.parse((await f.store.record('design-a', 'scene:again:2'))!.payloadJson)
      expect(retry.business).toEqual(first.business)
      expect(await f.validate()).toEqual({ ok: true })
    })
    for (const root of ['.git/HEAD', '.agent-workflow/inputs/graph/again/design.json'])
      test(`${label}: unchanged business files do not bypass ${root} validation`, async () => {
        const f = await fixture(continuation)
        await f.earlier()
        await f.prepare('again')
        writeFileSync(join(f.path, root), 'changed protected material')
        expect(await f.validate()).toMatchObject({
          ok: false,
          errorCode: 'graph-workspace-protected-root-write',
        })
        expect(
          (await f.store.links('design-a')).some((link) => link.id === 'implementation:again'),
        ).toBe(false)
      })
  }
})
