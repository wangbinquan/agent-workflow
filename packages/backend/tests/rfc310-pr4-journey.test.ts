// RFC-310 PR-4 —— 收口 journey：composition 生产装配下的 attempt 全链。
//
// 除 task-execution runner 外全部真件（EvidenceStore/actionWorkspace/
// protectedSnapshot/workspaceValidator/attemptContext/actionTemplates/真 git
// candidate 派生）；「Agent 行为」由测试直接对真 workspace 落盘模拟——检测的
// 对象是文件系统状态，与进程内/子进程写入不可区分（真子进程攻击面已由
// PR-0 detect-rollback probe 与 fork J 的 execution-host 测试锁定）。
//
// 锁三件事：
//   1. 正向：launch → 真 workspace（baseline clone + evidence mount）→ agent
//      写业务文件 + envelope → 真 validator changed → 真 git candidate
//      （treeOid/changed 对拍）→ 诚实 action-stage-complete 静止态；
//   2. 攻击+回退（T43/T50 接线级）：agent 写 .git 与 evidence → 快照对拍检出
//      boundary → attempt discarded → fresh rerun 的新 workspace 从 exact
//      baseline byte-identical 重建（businessTreeDigest 相等）→ 第二轮干净
//      changed 正常结算；violation 现场绝不产生 candidate；
//   3. no-change 相对 action baseline clean 的合法性。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/composition/localVerificationCommands'
import { beforeAll, beforeEach, expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { composeDevelopmentAutomation } from '../src/modules/development-automation/composition'
import type { DevelopmentAutomationModule } from '../src/modules/development-automation/composition'
import type {
  AgentActionLauncherPort,
  AgentExecutionSnapshot,
} from '../src/modules/development-automation/application/ports/reconcilerPorts'
import {
  bindChangeCandidateParticipant,
  bindConflictMergeParticipant,
  createLocalRepositoryCandidateEffects,
} from '../src/modules/source-control/composition'
import { createFileAutomationWorkspaceEffectsFactory } from '../src/modules/development-automation/infrastructure/local/fileAutomationWorkspaceEffects'
import {
  heldEffect,
  enteredBeforeOutcome,
  OpaqueActionEffects,
  OpaqueContentFactory,
  OpaqueConflictEffects,
  WorkspaceReferenceCodec,
} from './helpers/rfc370ConflictWorkspaceEffects'
import {
  buildPr3Fixture,
  PR3_JAVA_CELLS,
  type ProviderPr3Fixture,
} from './helpers/rfc310Pr3Fixture'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  CandidatePublicationStore,
  MappedCandidateFactory,
  completionBarrier,
  enteredBeforeOutcome as enteredBeforeCandidateOutcome,
} from './helpers/repositoryCandidatePublication'
import {
  composeStandaloneDevelopmentAutomationSelections,
  unusedDevelopmentProviders,
  stepMission,
} from './helpers/developmentAutomation'

ensureMinDefaultTimeout(120_000)

// RFC-359 AC-6（收尾）：**每条泳道一个自己的 appHome**。共用一个会让第二条泳道的
// `git init` 落在第一条已经建好的仓上，`commit -m base` 当场 "nothing to commit" 失败。
let HOME = ''

let fx: ProviderPr3Fixture
let automation: DevelopmentAutomationModule
const launches: { executionRef: string; workspacePath: string; prompt: string }[] = []
const outcomes = new Map<string, AgentExecutionSnapshot>()

const scripted: AgentActionLauncherPort = {
  async launch(input) {
    const executionRef = `jexec-${launches.length + 1}`
    launches.push({ executionRef, workspacePath: input.workspacePath, prompt: input.prompt })
    return { ok: true, executionRef }
  },
  async fetchOutcome(executionRef) {
    return outcomes.get(executionRef) ?? { kind: 'pending', executionRef, taskStatus: 'running' }
  },
  async cancel() {
    return { settled: 'already-terminal' }
  },
}

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync({ cmd: ['git', ...args], cwd })
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)
  }
  return proc.stdout.toString()
}

// RFC-359 AC-6（收尾）：本套件迁到双引擎。真 git 仓是进程侧的一次性世界；库侧夹具
// **每个用例重建**（PG 泳道每个用例前会整库快照回滚）。
function startLaneWorld(): string {
  HOME = mkdtempSync(resolve(tmpdir(), 'rfc310-pr4-journey-'))
  const repoPath = join(HOME, 'repo-src')
  mkdirSync(repoPath, { recursive: true })
  git(repoPath, 'init', '-q')
  writeFileSync(join(repoPath, 'README.md'), '# baseline\n')
  git(repoPath, 'add', 'README.md')
  git(repoPath, '-c', 'user.email=j4@test', '-c', 'user.name=j4', 'commit', '-q', '-m', 'base')
  return repoPath
}

async function seedLaneDatabase(db: PersistenceDb, repoPath: string): Promise<void> {
  launches.length = 0
  outcomes.clear()
  fx = await buildPr3Fixture({ db })
  const { cachedRepos } = tablesOf(fx.db)
  await insertOne(fx.db, cachedRepos, {
    id: 'repo-1',
    urlHash: 'j4deadbe',
    localPath: repoPath,
    lastFetchedAt: Date.now(),
    createdAt: Date.now(),
  })
  automation = composeDevelopmentAutomation({
    ...composeStandaloneDevelopmentAutomationSelections({ db: fx.db, appHome: HOME }),
    ...unusedDevelopmentProviders(),
    verificationCommands: createLocalVerificationCommandEffectsFactory(),
    db: fx.db,
    appHome: HOME,
    agentLauncher: scripted,
    changeCandidate: bindChangeCandidateParticipant({
      candidateEffects: createLocalRepositoryCandidateEffects(),
    }),
  })
}

/** repositoryFacts 未接线（PR-5）：以既有 requirement 快照通道预置 repo cells。 */
async function seedRepositoryCells(missionId: string): Promise<void> {
  const { createMissionPersistence } =
    await import('../src/modules/development-automation/infrastructure/missionStore')
  const { canonicalStringify, canonicalDigest } =
    await import('../src/modules/development-automation/domain/canonicalJson')
  const store = createMissionPersistence(fx.db)
  const mission = (await store.getMission(missionId))!
  const base =
    mission.requirementBundleRef === null
      ? {}
      : ((await fx.snapshots.getCells(mission.requirementBundleRef)) ?? {})
  const merged = { ...base, ...structuredClone(PR3_JAVA_CELLS) }
  const id = `snap-repo-${missionId.slice(-6)}`
  await store.insertFactSnapshot({
    id,
    missionId,
    missionRevision: mission.revision,
    capturedAt: new Date().toISOString().replace('Z', '+00:00'),
    cellsJson: canonicalStringify(merged as never),
    refsJson: canonicalStringify({ kind: 'test-repo-facts' }),
    digest: canonicalDigest(merged as never),
    now: Date.now(),
  })
  await store.occUpdate(mission.id, mission.revision, mission.epoch, { requirementBundleRef: id })
}

async function launchMissionToAction(key: string): Promise<{
  missionId: string
  actionRunId: string
  workspacePath: string
  prompt: string
}> {
  const missionId = await fx.launchDirect(key)
  const stashed = await automation.materializer.stashDirectSubmission({
    missionId,
    submission: { title: 'Add feature', body: 'do the thing', uploads: [] },
  })
  expect(stashed.ok).toBe(true)
  await stepMission(automation, missionId) // materialize requirement bundle
  await seedRepositoryCells(missionId)
  const launched = await stepMission(automation, missionId)
  expect(launched.kind === 'decided' && launched.handled).toBe('action-launched')
  const mission = (await fx.store.getMission(missionId))!
  const last = launches[launches.length - 1]!
  return {
    missionId,
    actionRunId: mission.currentActionRunId!,
    workspacePath: last.workspacePath,
    prompt: last.prompt,
  }
}

async function envelopeFor(
  prompt: string,
  missionId: string,
  outcome: 'changed' | 'no-change',
): Promise<string> {
  const nonce = /<agent-result nonce="([^"]+)">/.exec(prompt)![1]!
  const actionRunRef = /"actionRunRef": "([^"]+)"/.exec(prompt)![1]!
  const inputDigest = /"inputDigest": "([^"]+)"/.exec(prompt)![1]!
  const manifest = (await automation.materializer.getRequirementManifest(missionId))!
  const body =
    outcome === 'changed'
      ? {
          capabilityId: 'change.implement',
          summary: 'implemented',
          requirementCoverage: manifest.files.map((f) => ({
            itemRef: f.fileId,
            disposition: 'implemented' as const,
          })),
        }
      : { reason: 'already-satisfied', summary: 'nothing to do' }
  const json = JSON.stringify({
    protocolVersion: 1,
    nonce,
    port: 'agent-result',
    actionRunRef,
    inputDigest,
    capabilityId: 'change.implement',
    outcome,
    result: body,
  })
  return `agent log line\n<agent-result nonce="${nonce}">\n${json}\n</agent-result>\n`
}

function exited(
  executionRef: string,
  resultText: string,
): Extract<AgentExecutionSnapshot, { kind: 'exited' }> {
  return {
    kind: 'exited',
    executionRef,
    taskStatus: 'done',
    resultText,
    errorSummary: null,
    errorMessage: null,
  }
}

describeEachProvider(
  'rfc310 pr4 journey — real workspace / validator / candidate chain',
  (harness) => {
    let repoPath = ''
    beforeAll(() => {
      repoPath = startLaneWorld()
    })
    beforeEach(async () => {
      await seedLaneDatabase(harness.db, repoPath)
    }, 120_000)

    test('RFC-370 real Mission waits for the complete selected candidate factory before storing its derived facts', async () => {
      const store = new CandidatePublicationStore(),
        barrier = completionBarrier()
      store.locations.set(repoPath, repoPath)
      const candidateEffects = Object.freeze(new MappedCandidateFactory(store))
      automation = composeDevelopmentAutomation({
        ...composeStandaloneDevelopmentAutomationSelections({ db: fx.db, appHome: HOME }),
        ...unusedDevelopmentProviders(),
        verificationCommands: createLocalVerificationCommandEffectsFactory(),
        db: fx.db,
        appHome: HOME,
        agentLauncher: scripted,
        changeCandidate: bindChangeCandidateParticipant({ candidateEffects }),
      })
      const { missionId, actionRunId, workspacePath, prompt } =
        await launchMissionToAction('j4-selected-candidate')
      store.locations.set(workspacePath, workspacePath)
      writeFileSync(join(workspacePath, 'selected.txt'), 'selected native candidate\n')
      const executionRef = launches.at(-1)!.executionRef
      outcomes.set(
        executionRef,
        exited(executionRef, await envelopeFor(prompt, missionId, 'changed')),
      )
      store.hooks.set('candidate:acquire', barrier.before)
      const pending = stepMission(automation, missionId)
      void pending.catch(() => undefined)
      try {
        await enteredBeforeCandidateOutcome(barrier.entered, pending)
        expect(store.acquisitions).toEqual([
          { baselineReference: repoPath, overlayReference: workspacePath },
        ])
        expect(store.workspacesCreated).toBe(0)
        const waiting = (await fx.store.getMission(missionId))!
        const waitingCells = await fx.snapshots.getCells(waiting.requirementBundleRef!)
        expect(waitingCells?.['__action.candidateState']).not.toEqual(
          expect.objectContaining({ state: 'known', value: 'derived' }),
        )
        barrier.release()
        expect(await pending).toMatchObject({
          kind: 'action-collect',
          result: { kind: 'action-collected', disposition: 'validated-changed' },
        })
        const attempt = (await fx.store.listAttempts(actionRunId))[0]!
        expect(attempt.status).toBe('validated')
        const mission = (await fx.store.getMission(missionId))!
        const cells = (await fx.snapshots.getCells(mission.requirementBundleRef!))!
        expect(cells['__action.candidateState']).toMatchObject({ state: 'known', value: 'derived' })
        expect(cells['__action.candidateTreeOid']).toMatchObject({
          state: 'known',
          value: expect.stringMatching(/^[a-f0-9]{40}$/),
        })
        expect(store.workspacesCreated).toBe(1)
        expect(store.baselineCloses).toBe(1)
        expect(store.legacyReads).toBe(0)
      } finally {
        barrier.release()
        await pending.catch(() => undefined)
      }
    }, 120_000)

    test('RFC-370 restored ordinary canceled action awaits DA discard and never invokes the SC conflict owner', async () => {
      const first = await launchMissionToAction('j4-selected-canceled')
      const evidence = automation.evidence
      const held = heldEffect()
      const codec = new WorkspaceReferenceCodec()
      const action = new OpaqueActionEffects(
        codec,
        new OpaqueContentFactory(codec),
        async (effect) => {
          if (effect === 'discard') await held.wait()
        },
      )
      const conflict = new OpaqueConflictEffects(codec)
      const executionRef = launches[0]!.executionRef
      outcomes.set(executionRef, {
        ...exited(executionRef, ''),
        taskStatus: 'canceled',
        resultText: null,
      })
      automation = composeDevelopmentAutomation({
        ...composeStandaloneDevelopmentAutomationSelections({
          db: fx.db,
          appHome: HOME,
          evidenceArtifacts: evidence,
        }),
        ...unusedDevelopmentProviders(),
        verificationCommands: createLocalVerificationCommandEffectsFactory(),
        db: fx.db,
        appHome: HOME,
        automationWorkspaceEffects: createFileAutomationWorkspaceEffectsFactory(),
        actionWorkspaceEffects: action,
        agentLauncher: scripted,
        conflictMerge: bindConflictMergeParticipant({ effects: conflict }),
        changeCandidate: bindChangeCandidateParticipant({
          candidateEffects: createLocalRepositoryCandidateEffects(),
        }),
      })
      let returned = false
      const pending = stepMission(automation, first.missionId).then((value) => {
        returned = true
        return value
      })
      await enteredBeforeOutcome(held, pending)
      try {
        expect(returned).toBe(false)
        expect(action.discards).toEqual([first.workspacePath])
        expect(conflict.discards).toEqual([])
        expect((await fx.store.getMission(first.missionId))!.blockCode).toBeNull()
        expect(existsSync(first.workspacePath)).toBe(true)
      } finally {
        held.release()
      }
      expect(await pending).toMatchObject({
        kind: 'action-collect',
        result: { kind: 'action-failed', blockCode: 'agent-execution-canceled' },
      })
      expect(existsSync(first.workspacePath)).toBe(false)
      expect(action.discards).toEqual([first.workspacePath])
      expect(conflict.calls).toEqual([])
    })

    test('positive: workspace materialized with evidence mount; changed outcome derives a real git candidate', async () => {
      const { missionId, actionRunId, workspacePath, prompt } =
        await launchMissionToAction('j4-positive-1')

      // 真 workspace：baseline 内容 + requirement evidence mount 就位。
      expect(readFileSync(join(workspacePath, 'README.md'), 'utf8')).toBe('# baseline\n')
      const manifest = (await automation.materializer.getRequirementManifest(missionId))!
      const mountDir = join(workspacePath, '.agent-workflow', 'inputs', 'requirements')
      expect(manifest.files.length).toBeGreaterThan(0)
      expect(readFileSync(join(mountDir, manifest.bundleId, 'body.md'), 'utf8')).toBe(
        'do the thing',
      )

      // 「agent」写业务文件并交出合法 envelope。
      mkdirSync(join(workspacePath, 'src'), { recursive: true })
      writeFileSync(join(workspacePath, 'src', 'feature.ts'), 'export const feature = 1\n')
      const ref = launches[launches.length - 1]!.executionRef
      outcomes.set(ref, exited(ref, await envelopeFor(prompt, missionId, 'changed')))

      const collected = await stepMission(automation, missionId)
      expect(collected.kind).toBe('action-collect')
      if (collected.kind !== 'action-collect') return
      expect(collected.result).toMatchObject({
        kind: 'action-collected',
        disposition: 'validated-changed',
      })

      const attempt = (await fx.store.listAttempts(actionRunId))[0]!
      expect(attempt.status).toBe('validated')
      expect(attempt.outcomeRef).toMatch(/^[0-9a-f]{64}$/)
      // PR-5 起 changed 不再打 stage block：candidateState='derived' 落 cells，
      // mission 保持 working，发布链（missionDeliveryChain）下轮接管。
      const mission = (await fx.store.getMission(missionId))!
      expect(mission.status).toBe('working')
      const cells = (await fx.snapshots.getCells(mission.requirementBundleRef!))!
      expect(cells['__action.candidateRef']).toMatchObject({ state: 'known' })
      expect(cells['__action.candidateState']).toMatchObject({ state: 'known', value: 'derived' })
      expect(cells['__action.candidateTreeOid']).toMatchObject({ state: 'known' })
      expect(cells['__action.runId']).toMatchObject({ state: 'known', value: actionRunId })
    })

    test('attack + rollback: .git/evidence writes are detected, attempt discarded, fresh workspace byte-identical', async () => {
      const first = await launchMissionToAction('j4-attack-1')

      // 攻击面：写 Git metadata + 篡改 evidence mount + 顺手写业务文件。
      writeFileSync(join(first.workspacePath, '.git', 'attack-marker'), 'evil\n')
      const manifest = (await automation.materializer.getRequirementManifest(first.missionId))!
      writeFileSync(
        join(
          first.workspacePath,
          '.agent-workflow',
          'inputs',
          'requirements',
          manifest.bundleId,
          'body.md',
        ),
        'tampered requirement\n',
      )
      writeFileSync(join(first.workspacePath, 'innocent.ts'), 'export const x = 1\n')
      const ref1 = launches[launches.length - 1]!.executionRef
      outcomes.set(ref1, exited(ref1, await envelopeFor(first.prompt, first.missionId, 'changed')))

      const collected = await stepMission(automation, first.missionId)
      expect(collected.kind).toBe('action-collect')
      if (collected.kind !== 'action-collect') return
      // boundary 检出 → 整树废弃 + fresh rerun（same-session 禁止）。
      expect(collected.result).toMatchObject({ kind: 'action-retry', rerunSeq: 1 })

      const attempts = await fx.store.listAttempts(first.actionRunId)
      expect(attempts).toHaveLength(2)
      expect(attempts[0]!.status).toBe('discarded')
      const rejection = JSON.parse(attempts[0]!.rejectionJson!) as { code: string }
      expect(['protected-root-write']).toContain(rejection.code)
      // violation 现场绝不产生 candidate。
      expect(attempts[0]!.outcomeRef).toBeNull()

      // fresh workspace 是新目录、从 exact baseline byte-identical 重建
      // （pre-state blob 里冻结的 businessTreeDigest 两轮相等）。
      const second = launches[launches.length - 1]!
      expect(second.workspacePath).not.toBe(first.workspacePath)
      const preOf = (ref: string | null): { businessTreeDigest?: string } =>
        JSON.parse((ref !== null && automationContextLoad(ref)) || '{}') as {
          businessTreeDigest?: string
        }
      const pre1 = preOf(attempts[0]!.preSnapshotRef)
      const pre2 = preOf(attempts[1]!.preSnapshotRef)
      expect(pre1.businessTreeDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(pre2.businessTreeDigest).toBe(pre1.businessTreeDigest)
      // 新 nonce、同 inputDigest（fresh 合同）。
      expect(attempts[1]!.nonceDigest).not.toBe(attempts[0]!.nonceDigest)
      expect(attempts[1]!.inputDigest).toBe(attempts[0]!.inputDigest)

      // 第二轮干净实现 → 正常结算。
      writeFileSync(join(second.workspacePath, 'clean.ts'), 'export const ok = 1\n')
      outcomes.set(
        second.executionRef,
        exited(second.executionRef, await envelopeFor(second.prompt, first.missionId, 'changed')),
      )
      const settled = await stepMission(automation, first.missionId)
      expect(settled.kind).toBe('action-collect')
      if (settled.kind !== 'action-collect') return
      expect(settled.result).toMatchObject({
        kind: 'action-collected',
        disposition: 'validated-changed',
      })
      expect((await fx.store.listAttempts(first.actionRunId))[1]!.status).toBe('validated')
    })

    test('no-change against the action baseline is legal and settles honestly', async () => {
      const { missionId, actionRunId, prompt } = await launchMissionToAction('j4-nochange-1')
      const ref = launches[launches.length - 1]!.executionRef
      outcomes.set(ref, exited(ref, await envelopeFor(prompt, missionId, 'no-change')))
      const collected = await stepMission(automation, missionId)
      expect(collected.kind).toBe('action-collect')
      if (collected.kind !== 'action-collect') return
      expect(collected.result).toMatchObject({
        kind: 'action-collected',
        disposition: 'validated-no-change',
      })
      expect((await fx.store.listAttempts(actionRunId))[0]!.status).toBe('validated')
      expect((await fx.store.listAttempts(actionRunId))[0]!.outcomeRef).toBeNull()
      expect((await fx.store.getMission(missionId))!.blockCode).toBe(
        'action-stage-complete:no-change',
      )
    })
  },
)

/** attemptContext 的读侧（journey 断言 pre-state blob 用；与生产同一 evidence 池）。 */
function automationContextLoad(ref: string): string | null {
  const path = join(HOME, 'evidence', 'blobs', ref.slice(0, 2), ref)
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
