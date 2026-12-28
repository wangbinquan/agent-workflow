import { createUnboundCodeHistoryReader } from './helpers/codeHistory'
import {
  seedCodeHistoryRows,
  preparedHistoryFixtureReader,
  seedCapabilityCell,
  seedEmptyCodeHistory,
} from './helpers/legacyCapabilitySeed'
// RFC-359 W8 / W12 —— 能力矩阵与代码度量的双引擎行为对拍。
// W8 钉住的页面内容在 W12 合一后仍须成立：两个真实数据库通过同一个
// code-history 组合层返回相同的矩阵行和度量计数。
// RFC-741：能力早已不能执行，矩阵对每一格都答 `retired`，不再现算就绪、缺项与修复入口。下面几条
// 沿用原来的种子——条件齐全、缺唤醒来源、没选模板、模板已删、关着、认不出代码平台——只是答案都一样了。
// 矩阵只读配置表、只读一次，格子多少都一样。

import { agentFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { DEFAULT_METRICS_WINDOW_MS } from '@/modules/development-automation/application/code-history/codeMetricsQuery'
import { composeCodeHistoryQueries } from '@/modules/development-automation/composition/codeHistoryQueries'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import type {
  CodeMatrixRow,
  CodeMetricsSummary,
} from '@/modules/development-automation/application/ports/code-history/codeQueries'

const NOW = 1_700_000_000_000
const REPO = 'group/app'
const GITLAB_ENDPOINT = 'ep-gitlab'
const GITHUB_ENDPOINT = 'ep-github'

// ---------------------------------------------------------------------------
// 两个真实数据库使用同一个生产组合层
// ---------------------------------------------------------------------------

async function renderMatrix(
  harness: ProviderHarness,
  repoId: string,
): Promise<readonly CodeMatrixRow[]> {
  return composeCodeHistoryQueries(harness.db, createUnboundCodeHistoryReader()).matrix.forRepo(
    repoId,
  )
}

/** 读矩阵并报出它查了哪几张表（一项一条语句，联表用逗号连着），以及每条语句按什么排序。 */
async function matrixReads(
  harness: ProviderHarness,
  repoId: string,
): Promise<{
  rows: readonly CodeMatrixRow[]
  tables: readonly string[]
  orders: readonly (string | null)[]
}> {
  const recording = harness.recordStatements()
  try {
    const rows = await renderMatrix(harness, repoId)
    const tables = recording.selects().map(({ sql }) =>
      // PostgreSQL 的语句带 schema 名，SQLite 的不带。
      [...sql.matchAll(/\b(?:from|join)\s+(?:"[^"]+"\.)?"([^"]+)"/gi)]
        .map((match) => match[1])
        .join(','),
    )
    // 列名前的表名（PostgreSQL 还带 schema 名）去掉，只留列与方向。
    const orders = recording
      .selects()
      .map(({ sql }) => /\border by\s+(.+)$/is.exec(sql)?.[1]?.replace(/"[^"]+"\./g, '') ?? null)
    return { rows, tables, orders }
  } finally {
    recording.stop()
  }
}

/** 一格的整行回答：只有这四个值随格子变。 */
function retiredRow(
  cell: Pick<CodeMatrixRow, 'capability' | 'enabled' | 'templateId'>,
): CodeMatrixRow {
  return { repoId: REPO, ...cell, readiness: 'retired', issues: [], repairActions: [] }
}

async function renderMetrics(harness: ProviderHarness): Promise<CodeMetricsSummary> {
  return composeCodeHistoryQueries(
    harness.db,
    await preparedHistoryFixtureReader(harness.db),
  ).metrics.summary({ now: NOW })
}

/** 页面按能力名读这张表；比较前按能力名排定，免得「顺序」把「内容」的红盖住。 */
function byCapability(rows: readonly CodeMatrixRow[]): CodeMatrixRow[] {
  return [...rows].sort((a, b) => (a.capability < b.capability ? -1 : 1))
}

// ---------------------------------------------------------------------------
// 种子
// ---------------------------------------------------------------------------

/** 一个能配得通的部署：一个启用的 gitlab endpoint + 一个 gitlab 连接 + 一个仓库。 */
async function seedGitlabDeployment(db: PersistenceDb): Promise<void> {
  const { webhookEndpoints, codeHostConnections, cachedRepos } = tablesOf(db)
  await insertOne(db, webhookEndpoints, {
    id: GITLAB_ENDPOINT,
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_w8_gitlab',
    secretEnc: 'sealed',
    enabled: true,
  })
  await insertOne(db, codeHostConnections, {
    provider: 'gitlab',
    baseUrl: 'https://gitlab.example.com/api/v4',
    repositoryUrlPrefixesJson: JSON.stringify(['https://gitlab.example.com/']),
    tokenEnc: 'sealed',
    tokenHint: 'abcd',
    connectionGeneration: 'gen-gitlab',
    updatedAt: NOW,
  })
  await insertOne(db, cachedRepos, {
    id: REPO,
    urlHash: 'aabbccdd',
    urlRedacted: 'https://gitlab.example.com/group/app.git',
    localPath: '/tmp/repos/app',
    lastFetchedAt: NOW,
    createdAt: NOW,
  })
}

async function seedAgent(db: PersistenceDb, id: string): Promise<void> {
  await agentFixture(db, { id, name: id, bodyMd: 'x', createdAt: NOW, updatedAt: NOW })
}

async function seedTemplate(
  db: PersistenceDb,
  input: { id: string; capability: string; agentBySlot: Readonly<Record<string, string>> },
): Promise<void> {
  const { capabilityTemplates } = tablesOf(db)
  await insertOne(db, capabilityTemplates, {
    id: input.id,
    name: input.id,
    capability: input.capability,
    agentBySlotJson: JSON.stringify(input.agentBySlot),
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedTrigger(
  db: PersistenceDb,
  input: { id: string; endpointId: string; capability: string; events: readonly string[] },
): Promise<void> {
  const { webhookTriggers } = tablesOf(db)
  await insertOne(db, webhookTriggers, {
    id: input.id,
    name: input.id,
    endpointId: input.endpointId,
    ownerUserId: 'u1',
    repoScope: JSON.stringify({ kind: 'paths', paths: [REPO] }),
    eventTypes: JSON.stringify(input.events),
    launchKind: 'code-round',
    launchRefId: input.capability,
    launchPayload: JSON.stringify({ capability: input.capability }),
    autoRegisterRepos: false,
  })
}

async function seedCell(
  db: PersistenceDb,
  input: { repoId?: string; capability: string; templateId: string | null; enabled: boolean },
): Promise<void> {
  const repoId = input.repoId ?? REPO
  const { repoCapabilityConfig } = tablesOf(db)
  await insertOne(db, repoCapabilityConfig, {
    id: `cell-${repoId}-${input.capability}`,
    repoId,
    capability: input.capability,
    templateId: input.templateId,
    enabled: input.enabled,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedFinding(
  db: PersistenceDb,
  input: {
    id: string
    capability: string
    published: boolean
    resolvedAt: number | null
    codeChangedAt: number | null
    createdAt: number
  },
): Promise<void> {
  await seedCodeHistoryRows(db, 'code_findings', {
    id: input.id,
    codeHostEndpointId: GITLAB_ENDPOINT,
    stableProjectId: 'proj-1',
    anchorKind: 'mr',
    anchorId: 'mr-1',
    capability: input.capability,
    fingerprint: input.id,
    externalId: input.published ? `thread-${input.id}` : null,
    resolvedAt: input.resolvedAt,
    codeChangedAt: input.codeChangedAt,
    createdAt: input.createdAt,
    lastSeenAt: input.createdAt,
  })
}

async function seedRound(
  db: PersistenceDb,
  input: {
    id: string
    workItemId: string
    roundSeq: number
    outcome: 'published' | 'awaiting' | 'failed' | 'canceled' | 'superseded' | null
    startedAt: number
    endedAt: number | null
  },
): Promise<void> {
  await seedCodeHistoryRows(db, 'code_work_rounds', {
    id: input.id,
    workItemId: input.workItemId,
    roundSeq: input.roundSeq,
    epoch: 1,
    outcome: input.outcome,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
  })
}

async function seedWorkItem(
  db: PersistenceDb,
  input: { id: string; capability: string },
): Promise<void> {
  await seedCodeHistoryRows(db, 'code_work_items', {
    id: input.id,
    codeHostEndpointId: GITLAB_ENDPOINT,
    stableProjectId: 'proj-1',
    capability: input.capability,
    anchorKind: 'mr',
    anchorId: input.id,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

// ---------------------------------------------------------------------------

describeEachProvider('RFC-359 W8 —— 能力矩阵 / 代码度量的双引擎对拍', (harness) => {
  beforeEach(async () => {
    await seedEmptyCodeHistory(harness.db)
  })
  test('能力矩阵：条件齐全、缺东西、关着的格子都答已退役，存下的选择原样给出', async () => {
    const db = harness.db
    await seedGitlabDeployment(db)
    await seedAgent(db, 'agent-reviewer')
    await seedAgent(db, 'agent-cifixer')
    await seedTemplate(db, {
      id: 'tpl-review',
      capability: 'mr-review',
      agentBySlot: { reviewer: 'agent-reviewer' },
    })
    await seedTemplate(db, {
      id: 'tpl-cifix',
      capability: 'ci-fix',
      agentBySlot: { 'ci-fixer': 'agent-cifixer' },
    })
    await seedTrigger(db, {
      id: 'tr-review',
      endpointId: GITLAB_ENDPOINT,
      capability: 'mr-review',
      events: ['mr_opened'],
    })
    // ci-fix 的 trigger 只订阅了 MR 事件 —— 没有 pipeline_* 就没有唤醒源（AC-14d）。
    await seedTrigger(db, {
      id: 'tr-cifix',
      endpointId: GITLAB_ENDPOINT,
      capability: 'ci-fix',
      events: ['mr_opened'],
    })

    // 五种从前答得完全不同的格子：mr-review 条件齐全（从前答 ready），ci-fix 没有唤醒来源，
    // mr-comment-fix 没选模板，requirement 的模板已删，mr-monitor 关着（从前答 disabled）。
    await seedCell(db, { capability: 'mr-review', templateId: 'tpl-review', enabled: true })
    await seedCell(db, { capability: 'ci-fix', templateId: 'tpl-cifix', enabled: true })
    await seedCell(db, { capability: 'mr-comment-fix', templateId: null, enabled: true })
    await seedCell(db, { capability: 'requirement', templateId: 'tpl-deleted', enabled: true })
    await seedCell(db, { capability: 'mr-monitor', templateId: 'tpl-review', enabled: false })

    // 逐字钉死，`toEqual` 两侧才不是「空 == 空」。
    const expected: CodeMatrixRow[] = [
      retiredRow({ capability: 'ci-fix', enabled: true, templateId: 'tpl-cifix' }),
      retiredRow({ capability: 'mr-comment-fix', enabled: true, templateId: null }),
      retiredRow({ capability: 'mr-monitor', enabled: false, templateId: 'tpl-review' }),
      retiredRow({ capability: 'mr-review', enabled: true, templateId: 'tpl-review' }),
      retiredRow({ capability: 'requirement', enabled: true, templateId: 'tpl-deleted' }),
    ]
    expect(byCapability(await renderMatrix(harness, REPO))).toEqual(expected)
  })

  test('能力矩阵：只读配置表、只读一次，增加格子也一样', async () => {
    const db = harness.db
    await seedGitlabDeployment(db)
    await seedAgent(db, 'agent-reviewer')
    await seedTemplate(db, {
      id: 'tpl-review',
      capability: 'mr-review',
      agentBySlot: { reviewer: 'agent-reviewer' },
    })
    await seedCell(db, { capability: 'mr-review', templateId: 'tpl-review', enabled: true })

    const single = await matrixReads(harness, REPO)
    expect(single.rows.map((row) => row.capability)).toEqual(['mr-review'])
    expect(single.tables).toEqual(['repo_capability_config'])

    for (const capability of ['ci-fix', 'mr-comment-fix', 'requirement', 'mr-monitor']) {
      await seedCell(db, { capability, templateId: 'tpl-review', enabled: true })
    }

    const multiple = await matrixReads(harness, REPO)
    expect(byCapability(multiple.rows).map((row) => row.capability)).toEqual([
      'ci-fix',
      'mr-comment-fix',
      'mr-monitor',
      'mr-review',
      'requirement',
    ])
    expect(multiple.tables).toEqual(['repo_capability_config'])
    // 顺序是语句要的，不是碰巧：在用例的小库上，两个引擎都经（仓库，能力）的唯一索引读，去掉 ORDER BY 或改按
    // 别的列排，回来的行可能还是这个顺序，查回答的用例分不出来，只能看语句。离开用例的库就不一定：另造的一张
    // 四行小表带同样的唯一索引，PostgreSQL 17 答的是写入的顺序。
    expect(multiple.orders).toEqual(['"capability" asc'])
  })

  test('能力矩阵：仓库 URL 认不出归属哪个代码托管，也只答已退役', async () => {
    const db = harness.db
    // 两个 provider 都配了 endpoint（真实部署：一边 GitLab 一边 GitHub），
    // 而这个仓库的 URL 哪个连接的前缀都不匹配 —— 认不出归属。从前答 `misconfigured` 加
    // `code-host-unconfigured`；现在不再判断归属，与别的格子答得一样。
    await seedGitlabDeployment(db)
    const { webhookEndpoints, codeHostConnections, cachedRepos } = tablesOf(db)
    await insertOne(db, webhookEndpoints, {
      id: GITHUB_ENDPOINT,
      name: 'gh',
      provider: 'github',
      urlToken: 'aw_whk_w8_github',
      secretEnc: 'sealed',
      enabled: true,
    })
    await insertOne(db, codeHostConnections, {
      provider: 'github',
      baseUrl: 'https://api.github.com',
      repositoryUrlPrefixesJson: JSON.stringify([]),
      tokenEnc: 'sealed',
      tokenHint: 'wxyz',
      connectionGeneration: 'gen-github',
      updatedAt: NOW,
    })
    // 覆盖掉 gitlab 部署种下的仓库 URL：换成谁都不认的自建域名。
    await db.delete(cachedRepos)
    await insertOne(db, cachedRepos, {
      id: REPO,
      urlHash: 'ddccbbaa',
      urlRedacted: 'https://git.internal.example/group/app.git',
      localPath: '/tmp/repos/app',
      lastFetchedAt: NOW,
      createdAt: NOW,
    })
    await seedAgent(db, 'agent-reviewer')
    await seedTemplate(db, {
      id: 'tpl-review',
      capability: 'mr-review',
      agentBySlot: { reviewer: 'agent-reviewer' },
    })
    await seedTrigger(db, {
      id: 'tr-review',
      endpointId: GITLAB_ENDPOINT,
      capability: 'mr-review',
      events: ['mr_opened'],
    })
    await seedCell(db, { capability: 'mr-review', templateId: 'tpl-review', enabled: true })

    expect(await renderMatrix(harness, REPO)).toEqual([
      retiredRow({ capability: 'mr-review', enabled: true, templateId: 'tpl-review' }),
    ])
  })

  test('能力矩阵：表里存着的旧状态不影响回答', async () => {
    const db = harness.db
    await seedCapabilityCell(db, {
      repoId: REPO,
      capability: 'ci-fix',
      templateId: null,
      enabled: true,
      readiness: 'misconfigured',
      readinessIssues: [{ code: 'no-binding', detail: 'stored when the cell was saved' }],
      now: NOW,
    })
    await seedCapabilityCell(db, {
      repoId: REPO,
      capability: 'mr-review',
      templateId: 'tpl-review',
      enabled: true,
      readiness: 'ready',
      now: NOW,
    })
    // 种子确实把两种旧状态存进去了，否则下面的断言证明不了「不看」。
    const { repoCapabilityConfig } = tablesOf(db)
    const stored = await db
      .select({ readiness: repoCapabilityConfig.readiness })
      .from(repoCapabilityConfig)
    expect(stored.map((row) => row.readiness).sort()).toEqual(['misconfigured', 'ready'])

    expect(byCapability(await renderMatrix(harness, REPO))).toEqual([
      retiredRow({ capability: 'ci-fix', enabled: true, templateId: null }),
      retiredRow({ capability: 'mr-review', enabled: true, templateId: 'tpl-review' }),
    ])
  })

  test('能力矩阵：一个格子都没有的仓库只读配置后返回空表', async () => {
    const { rows, tables } = await matrixReads(harness, 'group/never-configured')
    expect(rows).toEqual([])
    expect(tables).toEqual(['repo_capability_config'])
  })

  test('代码度量：两引擎的统一读面保留四桶、分组计数、顺序与窗口', async () => {
    const db = harness.db
    const inWindow = NOW - 1_000

    // 采纳四桶：published/adopted/quietFix/disagreed/outstanding 各自可分辨。
    await seedFinding(db, {
      id: 'f-adopted',
      capability: 'mr-review',
      published: true,
      resolvedAt: NOW,
      codeChangedAt: NOW,
      createdAt: inWindow,
    })
    await seedFinding(db, {
      id: 'f-quiet',
      capability: 'mr-review',
      published: true,
      resolvedAt: null,
      codeChangedAt: NOW,
      createdAt: inWindow,
    })
    await seedFinding(db, {
      id: 'f-disagreed',
      capability: 'ci-fix',
      published: true,
      resolvedAt: NOW,
      codeChangedAt: null,
      createdAt: inWindow,
    })
    await seedFinding(db, {
      id: 'f-outstanding',
      capability: 'ci-fix',
      published: true,
      resolvedAt: null,
      codeChangedAt: null,
      createdAt: inWindow,
    })
    // 没发布过的（externalId 为空）从来没出现在任何人面前，不算未采纳。
    await seedFinding(db, {
      id: 'f-unpublished',
      capability: 'mr-review',
      published: false,
      resolvedAt: null,
      codeChangedAt: null,
      createdAt: inWindow,
    })
    // 窗口之外的不该被算进来。
    await seedFinding(db, {
      id: 'f-too-old',
      capability: 'mr-review',
      published: true,
      resolvedAt: null,
      codeChangedAt: null,
      createdAt: NOW - DEFAULT_METRICS_WINDOW_MS - 1,
    })

    await seedWorkItem(db, { id: 'wi-review', capability: 'mr-review' })
    await seedWorkItem(db, { id: 'wi-cifix', capability: 'ci-fix' })
    // 同一个 (capability, outcome, endedAt) 上放两轮 —— 分组计数必须是 2，
    // 而不是把两行各记一次、也不是把数字当字符串拼成 "011"。
    await seedRound(db, {
      id: 'r-pub-1',
      workItemId: 'wi-review',
      roundSeq: 1,
      outcome: 'published',
      startedAt: inWindow,
      endedAt: NOW,
    })
    await seedRound(db, {
      id: 'r-pub-2',
      workItemId: 'wi-review',
      roundSeq: 2,
      outcome: 'published',
      startedAt: inWindow,
      endedAt: NOW,
    })
    await seedRound(db, {
      id: 'r-failed',
      workItemId: 'wi-review',
      roundSeq: 3,
      outcome: 'failed',
      startedAt: inWindow,
      endedAt: NOW,
    })
    // outcome 为空但已结束 = incomplete；outcome 为空且没结束 = 只计入 rounds。
    await seedRound(db, {
      id: 'r-incomplete',
      workItemId: 'wi-cifix',
      roundSeq: 1,
      outcome: null,
      startedAt: inWindow,
      endedAt: NOW,
    })
    await seedRound(db, {
      id: 'r-running',
      workItemId: 'wi-cifix',
      roundSeq: 2,
      outcome: null,
      startedAt: inWindow,
      endedAt: null,
    })
    // 窗口之外的一轮不该被算进来。
    await seedRound(db, {
      id: 'r-too-old',
      workItemId: 'wi-cifix',
      roundSeq: 3,
      outcome: 'published',
      startedAt: NOW - DEFAULT_METRICS_WINDOW_MS - 1,
      endedAt: NOW,
    })

    const expected: CodeMetricsSummary = {
      windowMs: DEFAULT_METRICS_WINDOW_MS,
      adoption: [
        {
          capability: 'ci-fix',
          published: 2,
          adopted: 0,
          quietFix: 0,
          disagreed: 1,
          outstanding: 1,
        },
        {
          capability: 'mr-review',
          published: 2,
          adopted: 1,
          quietFix: 1,
          disagreed: 0,
          outstanding: 0,
        },
      ],
      runs: [
        { capability: 'ci-fix', rounds: 2, published: 0, failed: 0, awaiting: 0, incomplete: 1 },
        { capability: 'mr-review', rounds: 3, published: 2, failed: 1, awaiting: 0, incomplete: 0 },
      ],
    }

    expect(await renderMetrics(harness)).toEqual(expected)
  })

  test('代码度量：一行都没有时返回空面板', async () => {
    const rendered = await renderMetrics(harness)
    const empty: CodeMetricsSummary = {
      windowMs: DEFAULT_METRICS_WINDOW_MS,
      adoption: [],
      runs: [],
    }
    expect(rendered).toEqual(empty)
  })
})
