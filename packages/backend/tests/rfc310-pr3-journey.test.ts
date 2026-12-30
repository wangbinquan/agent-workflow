// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-310 PR-3 —— 收口 journey：HTTP 面 + composition 装配的连接组织。
//
// fork 交付的部件测试（materialize/placement/questions/adapter-runner/...）
// 各自锁部件；本文件锁**接线**：
//   1. route 装配 composeDevelopmentAutomation：launch 成功后 direct 正文由
//      路由层 stash 为 evidence（digest 与 mission 冻结值对上）、mutation 后
//      fire-and-forget reconcile；
//   2. PR-3 正向三形态（plan.md §5）：正文-only／文件-only·正文+文件逐项指定
//      目标路径（claim + UploadPlan receipt）／sourceKey+externalId → mock
//      provider 三文件 bundle；三类都 pin 唯一 digest；
//   3. manifest / 逐文件 ranged-read HTTP 面（无 host path、mission 归属检查）；
//   4. source-refresh preview/apply（mock 换 revision 实测）与平台渠道
//      answers 提交；
//   5. 诚实接线边界：PR-3 无 repository facts collector/agent launcher，
//      mission 最终 blocked `collector-not-wired:repository`——「开单 ≠ 在跑」。
//   6. composition 的 sweepWakes（fireWake CAS 认领 + wake hint 消费）、
//      sweepExpiredUploads（TTL 回收）、recover 冒烟。
//
// 决定论：route 的 fire-and-forget reconcile 每次 mutation 只跑一轮 arm；
// 测试用同参 composition 实例做显式泵（OCC/decision 去重保证并发收敛），
// 对「必须尚未发生」的断言（manifest 404）用 admission-blocked mission
// （policy-content-missing 早退，materialize 永不运行）。
//
// RFC-359 AC-6 —— 这条 journey 锁的是「一份实现两个 provider 共用」之后的接线，
// 所以整组判据在两个引擎上各跑一遍：库由双引擎 HTTP 作用域给（每个用例一份干净库
// + 一个现装的真应用 + 专属 app home），`automation` 与应用共用同一个 app home
// ——用例要 unlink 应用刚落盘的 evidence blob，两者的 evidence 根必须是同一个。
// 原来放在 beforeAll 里的整套 fixture 因此改成 `seedFixture` 按用例重铺；只有
// requirement provider mock 与只读的 baseline git 仓仍是整文件一份。

import { createApplicationWork } from '@/platform/background/applicationWork'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'
import { createRepositoryIdentityQueries } from '@/modules/source-control/infrastructure/repositoryIdentityQueries'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import { composeDevelopmentMissionOperations } from '@/modules/development-automation/composition/missionOperations'
import { createFileRepositoryBaselineEffectsFactory } from '@/modules/development-automation/infrastructure/local/fileRepositoryBaselineEffects'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createLocalVerificationCommandEffectsFactory } from '@/modules/development-automation/composition/localVerificationCommands'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { Hono } from 'hono'
import { ulid } from 'ulid'

import {
  startRequirementProviderMock,
  type StartedRequirementProviderMock,
} from '@agent-workflow/system-mocks/development/requirement-provider'

import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  composeDevelopmentAutomation,
  composeDevelopmentAutomationMaintenanceCommands,
  type DevelopmentAutomationModule,
} from '../src/modules/development-automation/composition'
import { composeSelectedRequirementSourceRunnerFor } from '../src/modules/integration/composition/requirementSource'
import { createDevelopmentAdapterDefinitionRows } from '../src/modules/development-automation/infrastructure/developmentAdapterDefinitionRows'
import type { MissionRow } from '../src/modules/development-automation/application/ports/missionStore'
import {
  createUploadSessionPersistence,
  UPLOAD_SESSION_TTL_MS,
} from '../src/modules/development-automation/infrastructure/uploadSessionStore'
import { createAutomationPolicy, publishAutomationPolicy } from './helpers/digitalEmployeeStore'
import { defaultAutomationPolicyContent } from '../src/modules/development-automation/domain/automationPolicy'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'
import { composeDevelopmentPurposeRoot } from '@/bootstrap/developmentPurposeRoot'
import { standaloneSelections } from '@/bootstrap/standalone'
import { buildPr3Fixture, type ProviderPr3Fixture } from './helpers/rfc310Pr3Fixture'
import {
  composeStandaloneDevelopmentAutomationSelections,
  unusedDevelopmentProviders,
} from './helpers/developmentAutomation'
import { createMaintenanceStateStore } from '@/modules/system-operations/composition/maintenanceState'

setDefaultTimeout(120_000)

const DAEMON_TOKEN = 'a'.repeat(64)

// baseline git 仓只被读（facts collector 只跑 rev-parse / 目录扫描），与 provider
// 和用例都无关，因此整文件建一次；应用的 app home 由作用域按用例现建。
let repoHome = ''
let repoPath = ''

let mock: StartedRequirementProviderMock
let db: PersistenceDb
let fx: ProviderPr3Fixture
let app: Hono
let token: string
let historicalMissionOperations: ReturnType<typeof composeDevelopmentMissionOperations>
/** 上面那套操作自己的后台工作登记：launch 先返回，推进记在这里；应用的 dispose 管不到它。 */
let missionWork: ApplicationWorkControl
let historicalActor: Parameters<ReturnType<typeof composeDevelopmentMissionOperations>['launch']>[0]
let automation: DevelopmentAutomationModule
let nativeBlobPath: (sha256: string) => string
/** answers 用例专用 policy：规则只读 requirement facts（见该用例注释）。 */
let requirementOnlyPolicyId = ''

function seedExternal(externalId: string, revision: string, note: string): void {
  mock.mock.seed({
    externalId,
    revision,
    title: 'External demand',
    files: [
      {
        fileId: 'f1',
        name: 'body.md',
        role: 'body',
        mediaType: 'text/markdown',
        content: `# demand ${note}\n`,
      },
      {
        fileId: 'f2',
        name: 'design.md',
        role: 'design',
        mediaType: 'text/markdown',
        content: `design ${note}\n`,
      },
      {
        fileId: 'f3',
        name: 'notes.txt',
        role: 'attachment',
        mediaType: 'text/plain',
        content: `note ${note}\n`,
      },
    ],
  })
}

async function reqAs(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return app.request(path, { ...init, headers })
}

// Seed a mission admitted before epoch-2 cutover through the real legacy command/staging
// implementation. All subsequent requests use the live application; live admission stays closed.
async function seedHistoricalMission(input: { method: string; body: string }) {
  return historicalMissionOperations.launch(historicalActor, JSON.parse(input.body))
}

function launchBody(
  idempotencyKey: string,
  submission: unknown,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    idempotencyKey,
    repositoryId: 'repo-1',
    repositoryGroupId: null,
    submission,
    delivery: { kind: 'create-merge-request' },
    requestedEmployee: { id: fx.employeeId, revision: 1 },
    requestedPolicy: null,
    ...overrides,
  })
}

/** 显式泵：反复 reconcile 直到谓词满足（与路由 fire-and-forget 并发收敛）。 */
async function pumpUntil(
  missionId: string,
  predicate: (mission: MissionRow) => boolean | Promise<boolean>,
  // 预算按**墙钟**给，不按轮数：轮数 budget 在慢机器上会连带变长，量不到「等了多久」。
  //
  // ⚠️ 这条预算耗尽 ≠「太慢」。2026-09-06 收敛计时实测：单跑 73ms / 2 轮，整文件跑每条也都在
  // 110ms 内收敛；但同一天先后三次（本机一次、CI 两次、跨 ubuntu 与 macOS）出现**同一形态的红**
  // ——`status=working` 一路不动，把当时给的预算（先是 1600 轮，后是 90s）整个耗光。既然健康时
  // 是百毫秒级，耗光预算说明**任务停止推进了**（丢唤醒 / 竞态），不是慢；把预算调大只会更晚报红。
  // 待查项已记进 docs/audit-backlog.md（development-automation mission 偶发停在 working）。
  budgetMs = 90_000,
): Promise<MissionRow> {
  let lastError: unknown = null
  let rounds = 0
  const deadline = Date.now() + budgetMs
  for (let i = 0; Date.now() < deadline; i += 1) {
    rounds = i + 1
    const mission = await fx.store.getMission(missionId)
    if (mission === null) throw new Error(`mission disappeared: ${missionId}`)
    if (await predicate(mission)) return mission
    try {
      await automation.drive(missionId)
    } catch (err) {
      // 与路由 fire-and-forget reconcile 并发时允许单轮竞态输家（OCC/dedup），
      // 下一轮重试；持续失败由 rounds 耗尽兜底暴露。
      lastError = err
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25))
  }
  const last = await fx.store.getMission(missionId)
  // 耗尽时把**为什么停住**一并带出来。这条红在 2026-09-06/07 跨 5 个 commit、3 个 OS lane
  // 复现了 6 次，每次只留下 `status=working blockCode=null`——不足以归因，于是每个撞上的人
  // 都要重新查一遍。audit-backlog 记的验证办法就是「复现时 dump development_effects 的
  // (state, effect_kind)」：悬挂在 `prepared` 的自治 effect 是首要嫌疑（去重逃生门只认
  // `dispatched`），dump 出来就能一眼证实或排除，不必再赌能不能本地复现。
  const unsettled = await fx.store.listUnsettledEffects(missionId)
  const effectSummary =
    unsettled.length === 0 ? 'none' : unsettled.map((e) => `${e.effectKind}:${e.state}`).join(',')
  throw new Error(
    `pumpUntil exhausted after ${budgetMs}ms: status=${last?.status ?? 'gone'} blockCode=${last?.blockCode ?? 'null'}` +
      ` unsettledEffects=[${effectSummary}] rounds=${rounds}` +
      (lastError instanceof Error ? ` lastError=${lastError.message}` : ''),
  )
}

/** 被动等待（不 reconcile）：等 route fire-and-forget 的那一轮 arm 落定。 */
async function waitFor(predicate: () => boolean | Promise<boolean>, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (await predicate()) return
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25))
  }
  throw new Error('waitFor exhausted')
}

beforeAll(async () => {
  mock = await startRequirementProviderMock()
  // 路由装配读 AW_REQUIREMENT_MOCK_URL（composeSelectedRequirementSourceRunnerFor 在装配点
  // 读一次 env），因此它必须先于任何 `scope.open()` / composeDevelopmentAutomation 就位。
  process.env.AW_REQUIREMENT_MOCK_URL = mock.url

  // repo-1 需要可解析的 baseline（uploads 的 plan/placement 链）：真 git 仓 +
  // cached_repos 行。README 是 baseline 既有文件，docs/* 目标留空走 create。
  repoHome = mkdtempSync(resolve(tmpdir(), 'rfc310-journey-repo-'))
  repoPath = resolve(repoHome, 'repo-src')
  const git = (...args: string[]): void => {
    const proc = Bun.spawnSync({ cmd: ['git', ...args], cwd: repoPath })
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)
    }
  }
  mkdirSync(repoPath, { recursive: true })
  git('init', '-q')
  writeFileSync(resolve(repoPath, 'README.md'), '# baseline\n')
  git('add', 'README.md')
  git('-c', 'user.email=journey@test', '-c', 'user.name=journey', 'commit', '-q', '-m', 'baseline')
})

afterAll(async () => {
  await mock.close()
  delete process.env.AW_REQUIREMENT_MOCK_URL
  rmSync(repoHome, { recursive: true, force: true })
})

async function seedFixture(scope: ProviderHttpApplicationScope): Promise<void> {
  db = scope.harness.db
  // 每个用例都把 REQ-7 复位到 r1：source-refresh 用例会把 mock 推进到 r2，而 mock
  // 是整文件一份（`--randomize` 下用例顺序不定，跨引擎也共用同一个 mock 进程）。
  seedExternal('REQ-7', 'r1', 'v1')
  fx = await buildPr3Fixture({ db, external: { mockUrl: mock.url } })
  const { cachedRepos } = tablesOf(db)
  await insertOne(db, cachedRepos, {
    id: 'repo-1',
    urlHash: 'deadbeef',
    localPath: repoPath,
    lastFetchedAt: Date.now(),
    createdAt: Date.now(),
  })
  const opened = await scope.open()
  app = opened.app
  nativeBlobPath = (sha) => resolve(opened.appHome, 'evidence', 'blobs', sha.slice(0, 2), sha)
  const admin = await createUser(db, {
    username: 'admin-journey',
    displayName: 'Admin',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  token = (await createSession({ db, userId: admin.id })).token

  const requirementOnlyPolicy = await createAutomationPolicy(db, {
    name: 'pol-journey-requirement-only',
    ownerUserId: admin.id,
    draft: {
      ...defaultAutomationPolicyContent(),
      actionPriority: {
        rules: [
          {
            ruleId: 'impl-when-bundle-ready',
            when: [{ kind: 'boolean-is', fact: 'requirement.bundleComplete', value: true }],
            capabilityId: 'change.implement',
          },
        ],
      },
    },
  })
  await publishAutomationPolicy(db, { id: requirementOnlyPolicy.id, publishedBy: admin.id })
  requirementOnlyPolicyId = requirementOnlyPolicy.id
  // 与应用同一个 app home：evidence 根 = `<appHome>/evidence`，用例最后要 unlink
  // 应用刚经 HTTP 落盘的那个 blob，两个 EvidenceStore 必须指向同一棵目录。
  // RFC-431: the standalone profile's purposes and evidence store for the same app home.
  const standalone = standaloneSelections({ appHome: opened.appHome })
  const purposeRoot = composeDevelopmentPurposeRoot({
    selection: standalone.developmentPurposes,
    evidenceArtifacts: standalone.evidenceArtifacts,
  })
  automation = composeDevelopmentAutomation({
    ...composeStandaloneDevelopmentAutomationSelections({
      db,
      appHome: opened.appHome,
      evidenceArtifacts: purposeRoot.evidenceArtifacts,
      evidenceDocumentCommands: purposeRoot.requirement.documentCommands,
      requirementStaging: purposeRoot.requirement.staging,
    }),
    ...unusedDevelopmentProviders(),
    verificationCommands: createLocalVerificationCommandEffectsFactory(),
    db,
    appHome: opened.appHome,
    requirementSource: composeSelectedRequirementSourceRunnerFor(
      db,
      purposeRoot.requirement,
      createDevelopmentAdapterDefinitionRows,
    ),
  })
  const admitted = await admitTestDirectAuthority(
    opened.modules.core.identityAccess.directAuthority,
    { userId: admin.id, source: 'session' },
  )
  if (admitted === null) throw new Error('historical mission fixture authority unavailable')
  historicalActor = admitted.actor
  const { work, control } = createApplicationWork()
  missionWork = control
  historicalMissionOperations = composeDevelopmentMissionOperations({
    repositoryBaselines: createFileRepositoryBaselineEffectsFactory(),
    db,
    repositories: createRepositoryIdentityQueries(db),
    maintenanceState: createMaintenanceStateStore(db),
    automation,
    admissionLookup: fx.lookup,
    mrEffects: opened.modules.repository.developmentCodeHost.mrEffects,
    repositoryClaimKeys: opened.modules.repository.developmentCodeHost.claimKeys,
    legacyAdmissionsEnabled: async () => true,
    work,
  })
}

describeEachProviderHttpApplication(
  'RFC-310 PR-3 收口 journey —— HTTP 面 + composition 接线（双引擎）',
  {
    tempPrefix: 'rfc310-journey-home-',
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
  },
  (scope) => {
    beforeEach(async () => {
      await seedFixture(scope)
    })

    // 库交给下一条用例之前，停掉还在推进的 mission 并等完；否则它们的语句会落进后面的用例。
    afterEach(async () => {
      missionWork.close('daemon-shutdown')
      expect(await missionWork.drain(Date.now() + 10_000)).toEqual({ drained: true })
    })

    test('epoch-2 live HTTP rejects new legacy missions without creating a row', async () => {
      const before = await db.select().from(tablesOf(db).developmentMissions)
      const response = await reqAs('/api/code/missions', {
        method: 'POST',
        body: launchBody('retired-live-admission', {
          kind: 'direct',
          title: 'retired',
          body: 'body',
          uploads: [],
        }),
      })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'legacy-mission-admission-retired' })
      expect(await db.select().from(tablesOf(db).developmentMissions)).toEqual(before)
    })

    describe('rfc310 pr3 journey — direct body-only', () => {
      // bun test --randomize 会打乱同 describe 内的用例顺序：一条 journey 的先后
      // 步骤必须收在同一个 test 里，不得跨 test 共享 missionId。
      test('historical admission → stash → live HTTP manifest and streaming → honest facts-collector block', async () => {
        const res = await seedHistoricalMission({
          method: 'POST',
          body: launchBody('journey-direct-1', {
            kind: 'direct',
            title: 'Add feature',
            body: 'do the thing',
            uploads: [],
          }),
        })
        expect(res.created).toBe(true)
        const launched = res.body as {
          missionId: string
          status: string
          created: boolean
        }
        expect(launched.created).toBe(true)
        expect(launched.status).toBe('working')
        const missionId = launched.missionId

        // digest 在 launch 冻结；route stash 的 doc 必须与之对上（对不上 launch 就
        // 已 409，能走到这里即配对成立）。
        expect((await fx.store.getMission(missionId))!.sourceContentDigest).toMatch(
          /^[0-9a-f]{64}$/,
        )

        // PR-5 起 repositoryFacts collector 已接线：真 collector 对测试仓收集出
        // 空 Java 集 → implement 规则（set-contains-any java）诚实失配 block。
        const blocked = await pumpUntil(missionId, (m) => m.status === 'blocked')
        expect(blocked.blockCode).toBe('no-policy-match')

        const manifestRes = await reqAs(`/api/code/missions/${missionId}/requirement-manifest`)
        expect(manifestRes.status).toBe(200)
        const { manifest } = (await manifestRes.json()) as {
          manifest: {
            source: { kind: string }
            manifestDigest: string
            files: { relativePath: string; sha256: string; bytes: number; mediaType: string }[]
            totals: { files: number }
          }
        }
        expect(manifest.source.kind).toBe('direct')
        expect(manifest.manifestDigest).toMatch(/^[0-9a-f]{64}$/)
        expect(manifest.totals.files).toBe(1)
        expect(manifest.files[0]!.relativePath).toBe('body.md')

        const sha = manifest.files[0]!.sha256
        const base = `/api/code/missions/${missionId}/requirement-files/${sha}`

        const full = await reqAs(base)
        expect(full.status).toBe(200)
        expect(full.headers.get('accept-ranges')).toBe('bytes')
        expect(await full.text()).toBe('do the thing')

        const head = await reqAs(base, { headers: { range: 'bytes=0-1' } })
        expect(head.status).toBe(206)
        expect(head.headers.get('content-range')).toBe('bytes 0-1/12')
        expect(await head.text()).toBe('do')

        const tail = await reqAs(base, { headers: { range: 'bytes=-5' } })
        expect(tail.status).toBe(206)
        expect(await tail.text()).toBe('thing')

        const openEnd = await reqAs(base, { headers: { range: 'bytes=3-' } })
        expect(openEnd.status).toBe(206)
        expect(await openEnd.text()).toBe('the thing')

        const bad = await reqAs(base, { headers: { range: 'bytes=99-' } })
        expect(bad.status).toBe(416)
        expect(((await bad.json()) as { code: string }).code).toBe('range-not-satisfiable')

        // blob 池全局去重 ⇒ 归属检查必须挡「拿别的 mission 的 manifest 探不属于
        // 自己的 hash」；不在本 mission manifest 里的 hash 与不存在同形。
        const foreign = await reqAs(
          `/api/code/missions/${missionId}/requirement-files/${'0'.repeat(64)}`,
        )
        expect(foreign.status).toBe(404)
        expect(((await foreign.json()) as { code: string }).code).toBe('requirement-file-not-found')

        // 盘上 blob 丢失（备份还原不完整等）→ 诚实 404，不 500。放在最后：破坏性。
        unlinkSync(nativeBlobPath(sha))
        const gone = await reqAs(base)
        expect(gone.status).toBe(404)
        expect(((await gone.json()) as { code: string }).code).toBe('evidence-blob-missing')
      })

      test('manifest 404 while nothing has materialized (admission-blocked mission)', async () => {
        // 无 assignment、无 requestedEmployee ⇒ launch 即 blocked；reconcile 走
        // policy-content-missing 早退，materialize 永不运行——404 是确定性的。
        const res = await seedHistoricalMission({
          method: 'POST',
          body: launchBody(
            'journey-direct-unadmitted-1',
            { kind: 'direct', title: 'orphan', body: 'no employee', uploads: [] },
            { requestedEmployee: null, repositoryId: 'repo-without-assignment' },
          ),
        })
        expect(res.created).toBe(true)
        const launched = res.body as { missionId: string; status: string }
        expect(launched.status).toBe('blocked')
        const manifestRes = await reqAs(
          `/api/code/missions/${launched.missionId}/requirement-manifest`,
        )
        expect(manifestRes.status).toBe(404)
        expect(((await manifestRes.json()) as { code: string }).code).toBe(
          'requirement-manifest-not-found',
        )
      })
    })

    describe('rfc310 pr3 journey — direct uploads (file-only / body+file)', () => {
      async function uploadBytes(
        name: string,
        content: string,
      ): Promise<{ uploadRef: string; sha256: string }> {
        const res = await reqAs('/api/code/mission-input-uploads', {
          method: 'POST',
          headers: { 'x-upload-name': name, 'content-type': 'application/octet-stream' },
          body: content,
        })
        expect(res.status).toBe(201)
        return (await res.json()) as { uploadRef: string; sha256: string }
      }

      test('file-only launch claims the upload and pins plan + digest; replay is idempotent', async () => {
        const upload = await uploadBytes('spec.md', 'SPEC-CONTENT-1')
        const body = launchBody('journey-file-only-1', {
          kind: 'direct',
          title: 'Spec drop',
          body: null,
          uploads: [{ uploadRef: upload.uploadRef, repositoryTargetPath: 'docs/spec.md' }],
        })
        const res = await seedHistoricalMission({ method: 'POST', body })
        expect(res.created).toBe(true)
        const launched = res.body as { missionId: string; created: boolean }

        const mission = (await fx.store.getMission(launched.missionId))!
        expect(mission.sourceContentDigest).toMatch(/^[0-9a-f]{64}$/)
        expect(mission.uploadPlanRef).not.toBeNull()
        expect((await createUploadSessionPersistence(db).getUpload(upload.uploadRef))!.state).toBe(
          'claimed',
        )

        // 同 idempotencyKey 重放：200 + created:false + 同 mission，不重复 claim。
        const replay = await seedHistoricalMission({ method: 'POST', body })
        expect(replay.created).toBe(false)
        const replayed = replay.body as { missionId: string; created: boolean }
        expect(replayed.created).toBe(false)
        expect(replayed.missionId).toBe(launched.missionId)
      })

      test('body+file launch materializes the body manifest (uploads ride the seed chain)', async () => {
        const upload = await uploadBytes('notes.md', 'NOTES-CONTENT-1')
        const res = await seedHistoricalMission({
          method: 'POST',
          body: launchBody('journey-body-file-1', {
            kind: 'direct',
            title: 'Body plus file',
            body: 'body text here',
            uploads: [{ uploadRef: upload.uploadRef, repositoryTargetPath: 'docs/notes.md' }],
          }),
        })
        expect(res.created).toBe(true)
        const launched = res.body as { missionId: string }
        await pumpUntil(launched.missionId, (m) => m.status === 'blocked')
        const manifestRes = await reqAs(
          `/api/code/missions/${launched.missionId}/requirement-manifest`,
        )
        expect(manifestRes.status).toBe(200)
        const { manifest } = (await manifestRes.json()) as {
          manifest: { files: { relativePath: string }[]; totals: { files: number } }
        }
        // 现状（fork-H 判断，plan.md 交付注记）：direct manifest 只含正文文件；
        // 上传文件经 UploadPlan/SeedChangeRef 链入 workspace，不进 requirement
        // bundle 的 files 列表。repositoryPlacement 对齐留 PR-5。
        expect(manifest.totals.files).toBe(1)
        expect(manifest.files[0]!.relativePath).toBe('body.md')
      })
    })

    describe('rfc310 pr3 journey — external reference + source refresh', () => {
      // 同一条 journey 的先后步骤收在一个 test 里（--randomize 会打乱 test 顺序）。
      test('external three-file bundle → facts block → refresh preview/apply; non-external 422', async () => {
        const res = await seedHistoricalMission({
          method: 'POST',
          body: launchBody('journey-external-1', {
            kind: 'external-reference',
            externalId: 'REQ-7',
          }),
        })
        expect(res.created).toBe(true)
        const missionId = (res.body as { missionId: string }).missionId

        // PR-5 起 repositoryFacts collector 已接线：真 collector 对测试仓收集出
        // 空 Java 集 → implement 规则（set-contains-any java）诚实失配 block。
        const blocked = await pumpUntil(missionId, (m) => m.status === 'blocked')
        expect(blocked.blockCode).toBe('no-policy-match')

        const manifestRes = await reqAs(`/api/code/missions/${missionId}/requirement-manifest`)
        expect(manifestRes.status).toBe(200)
        const { manifest } = (await manifestRes.json()) as {
          manifest: {
            source: { kind: string; sourceRevision: string }
            files: { relativePath: string; role: string }[]
            totals: { files: number }
          }
        }
        expect(manifest.source.kind).toBe('external')
        expect(manifest.source.sourceRevision).toBe('r1')
        expect(manifest.totals.files).toBe(3)
        expect(manifest.files.map((f) => f.role).sort()).toEqual(['attachment', 'body', 'design'])

        const same = await reqAs(`/api/code/missions/${missionId}/source-refresh/preview`, {
          method: 'POST',
        })
        expect(same.status).toBe(200)
        const samePreview = (await same.json()) as {
          changed: boolean
          currentSourceRevision: string
        }
        expect(samePreview.changed).toBe(false)
        expect(samePreview.currentSourceRevision).toBe('r1')

        seedExternal('REQ-7', 'r2', 'v2')
        const changed = await reqAs(`/api/code/missions/${missionId}/source-refresh/preview`, {
          method: 'POST',
        })
        expect(changed.status).toBe(200)
        const changedPreview = (await changed.json()) as {
          changed: boolean
          newSourceRevision: string
        }
        expect(changedPreview.changed).toBe(true)
        expect(changedPreview.newSourceRevision).toBe('r2')

        const applied = await reqAs(`/api/code/missions/${missionId}/source-refresh`, {
          method: 'POST',
        })
        expect(applied.status).toBe(200)
        expect((await applied.json()) as object).toMatchObject({
          changed: true,
          sourceRevision: 'r2',
        })

        // apply 重置 requirement cells → 泵到重新物化出 r2 的 manifest。
        await pumpUntil(missionId, async () => {
          const manifest = await automation.materializer.getRequirementManifest(missionId)
          return manifest !== null && manifest.source.kind === 'external'
            ? manifest.source.sourceRevision === 'r2'
            : false
        })

        // 非 external mission：invalid-user-input → 422 not-external-source。
        const directRes = await seedHistoricalMission({
          method: 'POST',
          body: launchBody('journey-direct-for-refresh-1', {
            kind: 'direct',
            title: 'not external',
            body: 'x',
            uploads: [],
          }),
        })
        const directId = (directRes.body as { missionId: string }).missionId
        const refused = await reqAs(`/api/code/missions/${directId}/source-refresh/preview`, {
          method: 'POST',
        })
        expect(refused.status).toBe(422)
        expect(((await refused.json()) as { code: string }).code).toBe('not-external-source')

        const missing = await reqAs(
          '/api/code/missions/01ARZ3NDEKTSV4RRFFQ69G5FAV/source-refresh',
          {
            method: 'POST',
          },
        )
        expect(missing.status).toBe(404)
        expect(((await missing.json()) as { code: string }).code).toBe('mission-not-found')
      })
    })

    describe('rfc310 pr3 journey — platform-channel answers over HTTP', () => {
      test('publish → wrong ref 422 → submit → working → route block', async () => {
        // 澄清重派只拦截 block/run-agent-action，不拦 facts-collect（未澄清的需求
        // 不该起动作，但事实采集不必等澄清）。fixture 默认规则第二谓词读
        // repository.languages，会先落 collector-not-wired——本用例换成只读
        // requirement facts 的 policy，让规则直达 run-agent-action 被澄清拦下。
        const res = await seedHistoricalMission({
          method: 'POST',
          body: launchBody(
            'journey-answers-1',
            { kind: 'direct', title: 'Ask me things', body: 'ambiguous ask', uploads: [] },
            { requestedPolicy: { id: requirementOnlyPolicyId, revision: 1 } },
          ),
        })
        expect(res.created).toBe(true)
        const missionId = (res.body as { missionId: string }).missionId

        // 被动等 launch 的那一轮后台 reconcile 物化 bundle（它只跑一个 arm，之后
        // mission 停在 working）——绝不能自己泵：多泵一轮就推进到 facts-collect
        // blocked，问题集发布只对非 blocked 状态生效（blocked 出口是 retry 命令）。
        await waitFor(
          async () => (await automation.materializer.getRequirementManifest(missionId)) !== null,
        )
        const stashed = await automation.materializer.stashQuestionSet({
          missionId,
          origin: 'platform',
          channel: 'platform',
          questions: [
            { questionId: 'q1', text: 'which module?', answerKind: 'text', choices: null },
            {
              questionId: 'q2',
              text: 'blocking?',
              answerKind: 'single-choice',
              choices: ['yes', 'no'],
            },
          ],
        })
        expect(stashed.ok).toBe(true)
        if (!stashed.ok) return
        await pumpUntil(missionId, (m) => m.status === 'awaiting-information')

        // T61 detail 投影：awaiting-information 时 GET 详情带出待答问题集与
        // action/effects 区块（UI 的数据面锚）。
        const detailRes = await reqAs(`/api/code/missions/${missionId}`)
        expect(detailRes.status).toBe(200)
        const detail = (await detailRes.json()) as {
          questions: { questionSetRef: string; items: { questionId: string }[] } | null
          action: { lastOutcome: string | null }
          effects: unknown[]
        }
        expect(detail.questions).not.toBeNull()
        expect(detail.questions!.questionSetRef).toBe(stashed.questionSetRef)
        expect(detail.questions!.items.map((q) => q.questionId)).toEqual(['q1', 'q2'])
        expect(Array.isArray(detail.effects)).toBe(true)

        const wrongRef = await reqAs(`/api/code/missions/${missionId}/answers`, {
          method: 'POST',
          body: JSON.stringify({
            questionSetRef: 'not-the-pending-one',
            answers: [{ questionId: 'q1', answer: 'billing' }],
          }),
        })
        expect(wrongRef.status).toBe(422)
        expect(((await wrongRef.json()) as { code: string }).code).toBe('question-set-not-pending')

        const submitted = await reqAs(`/api/code/missions/${missionId}/answers`, {
          method: 'POST',
          body: JSON.stringify({
            questionSetRef: stashed.questionSetRef,
            answers: [
              { questionId: 'q1', answer: 'billing' },
              { questionId: 'q2', answer: 'yes' },
            ],
          }),
        })
        expect(submitted.status).toBe(200)
        const answer = (await submitted.json()) as { status: string; answerRevision: string }
        expect(answer.status).toBe('working')
        expect(answer.answerRevision).toMatch(/^[0-9a-f]{64}$/)

        // 提交即冻结：mission 已回 working，重放同 ref 撞 admissibility 关（409），
        // 不产生第二份 answer set。
        const replay = await reqAs(`/api/code/missions/${missionId}/answers`, {
          method: 'POST',
          body: JSON.stringify({
            questionSetRef: stashed.questionSetRef,
            answers: [{ questionId: 'q1', answer: 'billing' }],
          }),
        })
        expect(replay.status).toBe(409)
        expect(((await replay.json()) as { code: string }).code).toBe(
          'mission-command-not-awaiting-information',
        )

        // 答毕规则命中 run-agent-action；员工 route 读 repository.languages（无
        // facts collector ⇒ indeterminate）→ 诚实 template-route block。
        const blocked = await pumpUntil(missionId, (m) => m.status === 'blocked')
        expect(blocked.blockCode).toStartWith('template-route:')

        const trace = await reqAs(`/api/code/missions/${missionId}/decision-trace`)
        expect(trace.status).toBe(200)
        expect(((await trace.json()) as { items: unknown[] }).items.length).toBeGreaterThan(0)
      })
    })

    describe('rfc310 pr3 journey — composition sweeps and recovery', () => {
      test('sweepWakes claims due wakes once and drains wake hints; sweepExpiredUploads reaps TTL; recover smokes', async () => {
        const missionId = await fx.launchDirect('journey-sweep-1')
        const now = Date.now()

        await fx.store.armWake({
          id: ulid(),
          missionId,
          decisionId: 'journey-decision-1',
          reason: 'poll',
          resumeAt: now - 1_000,
          wakeSources: ['manual'],
          attemptOrdinal: 0,
          now,
        })
        const first = await automation.sweepWakes()
        expect(first.reconciled).toBeGreaterThanOrEqual(1)
        expect((await fx.store.getWake(missionId, 'journey-decision-1'))!.state).toBe('fired')
        // fired 行不再 due：安静 tick 恒 0（无 hint 时）。
        expect((await automation.sweepWakes()).reconciled).toBe(0)

        expect(
          (
            await fx.store.recordWakeHint({
              id: ulid(),
              missionId,
              source: 'webhook',
              deliveryKey: 'journey-delivery-1', // gitleaks:allow（幂等/去重键测试值，非凭据）
              now: Date.now(),
            })
          ).accepted,
        ).toBe(true)
        expect((await automation.sweepWakes()).reconciled).toBe(1)
        expect((await automation.sweepWakes()).reconciled).toBe(0)

        const uploads = createUploadSessionPersistence(db)
        await uploads.createUpload({
          actorUserId: 'admin',
          originalName: 'stale.bin',
          bytes: 4,
          sha256: 'e'.repeat(64),
          blobRef: 'e'.repeat(64),
          idempotencyKey: null,
          now: Date.now() - UPLOAD_SESSION_TTL_MS - 60_000,
        })
        const maintenance = composeDevelopmentAutomationMaintenanceCommands(db)
        expect(await maintenance.sweepExpiredUploads(Date.now(), 1_000)).toBeGreaterThanOrEqual(1)

        const recovered = await automation.recover()
        expect(recovered.settledFences).toBeGreaterThanOrEqual(0)
        expect(recovered.invalidatedEffects).toBeGreaterThanOrEqual(0)
        expect(recovered.firedWakes).toBeGreaterThanOrEqual(0)
      })
    })
  },
)
