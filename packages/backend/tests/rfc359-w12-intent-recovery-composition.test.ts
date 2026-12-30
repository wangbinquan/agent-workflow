// The recovery inputs are persisted crash states and real plugin generations.
// No artifact compensation, publication result, or database operation is mocked.
//
// 恢复按旧列表误删已完成写入的文件（docs/audit-backlog.md 的 “e2e `fusion-access.spec.ts:200` 先红后绿”）：写入在恢复列出之后、
// 接管之前提交，恢复曾按列表里的旧行补偿它，刚装好的插件目录被删。rfc401-atomic-apply-lease.test.ts 只在机制层用手搭的场景锁
// 它；这里跑真实的 intent 场景与磁盘上的插件目录——场景若不把接管后重读的行交给恢复，只有这里会红。
//
// RFC-747：恢复每小时一次，没恢复成的记录下一次再试；收敛的结果写明第一条没恢复成的是哪一条、为什么，这一次运行据此算失败。
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { createAtomicApplyClaimStore } from '@/platform/atomic-apply/infrastructure/claimStore'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE } from '@/modules/intent/application/journalConvergence'
import { composeIntentApplyRecoveryScene } from '@/modules/intent/composition/applyMaintenance'
import { intentApplyArtifactCodecs } from '@/modules/intent/infrastructure/intentApplyArtifactCodec'
import { createIntentApplyJournal } from '@/modules/intent/infrastructure/intentApplyJournal'
import type { IntentApplyArtifact as IntentJournalArtifactV1 } from '@/modules/resource-catalog/public/types'
import { createLogger } from '@/platform/logging/logger'
import { describeEachProvider } from './helpers/eachProvider'
import { composeStandaloneIntentArtifacts } from './helpers/intentApply'

const pluginBytes = 'export default function recoveredPlugin() { return "published-generation" }\n'
const staleTimestamp = () => Date.now() - 3_600_000
const log = createLogger('rfc359-intent-recovery-composition')

describeEachProvider('RFC-359 W12 Intent recovery complete composition', (harness) => {
  const directories: string[] = []
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true })
  })

  function environment() {
    const appHome = mkdtempSync(join(tmpdir(), 'aw-w12-intent-recovery-'))
    directories.push(appHome)
    const pluginsDir = join(appHome, 'plugins')
    mkdirSync(pluginsDir)
    return { appHome, pluginsDir }
  }

  // RFC-359 —— 两个 provider 共用同一份恢复装配。此处此前是 `isolation === 'exclusive'` 的二分。
  function compose(
    input: { appHome: string; pluginsDir: string },
    /** 恢复已经读完列表、还没有接管任何一条的那一刻。 */
    afterListing: () => Promise<void> = async () => undefined,
  ) {
    const scene = composeIntentApplyRecoveryScene({
      db: harness.db,
      artifacts: composeStandaloneIntentArtifacts({ db: harness.db, ...input }),
      log,
    })
    return createAtomicApplyRecovery([
      {
        ...scene,
        async list() {
          const listed = await scene.list()
          await afterListing()
          return listed
        },
      },
    ])
  }

  function generation(pluginsDir: string) {
    const pluginId = ulid()
    const generationId = ulid()
    const generationDir = join(pluginsDir, pluginId, 'generations', generationId)
    mkdirSync(generationDir, { recursive: true })
    const entry = join(generationDir, 'index.js')
    writeFileSync(entry, pluginBytes)
    const artifact: IntentJournalArtifactV1 = {
      kind: 'plugin-install',
      pluginId,
      generationId,
      generationDir,
    }
    return { pluginId, generationId, generationDir, entry, artifact }
  }

  async function journal(input: {
    state: 'prepared' | 'applying' | 'committed'
    artifacts: readonly IntentJournalArtifactV1[]
    /** RFC-401 T4：另一个进程仍在途的 apply——持有未过期的持久 claim。 */
    fresh?: boolean
    corrupt?: boolean
  }) {
    const sessionId = ulid()
    const id = ulid()
    const timestamp = input.fresh ? Date.now() : staleTimestamp()
    const { intentSessions, intentApplyJournal } = tablesOf(harness.db)
    await insertOne(harness.db, intentSessions, {
      id: sessionId,
      ownerUserId: 'recovery-fixture-owner',
      title: 'Recovery fixture',
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    const preparedArtifactsJson = input.corrupt
      ? 'not-json'
      : intentApplyArtifactCodecs.encode(input.artifacts)
    const receiptJson =
      input.state === 'committed'
        ? JSON.stringify({ journalId: id, commitSeq: 1, applied: [] })
        : null
    await insertOne(harness.db, intentApplyJournal, {
      id,
      sessionId,
      clientMutationId: ulid(),
      draftId: ulid(),
      draftHash: 'recovery-draft-hash',
      state: input.state,
      preparedArtifactsJson,
      receiptJson,
      error: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    if (input.fresh) {
      const { atomicApplyClaims } = tablesOf(harness.db)
      await insertOne(harness.db, atomicApplyClaims, {
        scene: 'intent',
        journalId: id,
        claimedBy: 'another-daemon',
        leaseEpoch: 1,
        claimExpiresAt: Date.now() + 3_600_000,
        tailState: 'none',
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    }
    return { id, preparedArtifactsJson, receiptJson }
  }

  async function readJournal(id: string) {
    const { intentApplyJournal } = tablesOf(harness.db)
    const [row] = await harness.db
      .select()
      .from(intentApplyJournal)
      .where(eq(intentApplyJournal.id, id))
    if (row === undefined) throw new Error(`journal ${id} disappeared`)
    return row
  }

  /** 另一个进程里的写入走完它剩下的步骤：提交（插件行、receipt、尾部 pending），然后发布完成或留下未完成的尾部，释放租约。 */
  async function finishApply(
    id: string,
    published: ReturnType<typeof generation>,
    tail: 'complete' | 'pending',
  ) {
    const port = createIntentApplyJournal(harness.db)
    const claims = createAtomicApplyClaimStore('intent')
    const fence = { journalId: id, token: 'another-daemon' }
    const { plugins } = tablesOf(harness.db)
    await port.transaction(async (tx) => {
      const at = Date.now()
      expect(
        await claims.renew(tx, { ...fence, expiresAt: at + 60_000, tail: 'pending' }, at),
      ).toBe(true)
      await insertOne(tx, plugins, {
        id: published.pluginId,
        name: 'Installed plugin',
        spec: 'installed-plugin@1.0.0',
        sourceKind: 'npm',
        cachedPath: published.entry,
        installedAt: at,
        createdAt: at,
        updatedAt: at,
      })
      // 只有列出时还是 prepared 的行才提交得了。
      expect(
        await port.compareAndSet(tx, id, 'prepared', {
          state: 'committed',
          receiptJson: JSON.stringify({ journalId: id, commitSeq: 1, applied: [] }),
          updatedAt: at,
        }),
      ).toBe(true)
    })
    await port.transaction(async (tx) => {
      const at = Date.now()
      if (tail === 'pending')
        await port.compareAndSet(tx, id, 'committed', {
          error: INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE,
          updatedAt: at,
        })
      expect(await claims.renew(tx, { ...fence, expiresAt: at, tail }, at)).toBe(true)
    })
  }

  async function storedRows() {
    const { atomicApplyClaims, intentApplyJournal, plugins } = tablesOf(harness.db)
    return {
      journals: await harness.db.select().from(intentApplyJournal),
      claims: await harness.db.select().from(atomicApplyClaims),
      plugins: await harness.db.select().from(plugins),
    }
  }

  test('an apply that finished after recovery listed it keeps its plugin folder and its rows', async () => {
    const input = environment()
    const published = generation(input.pluginsDir)
    const { id } = await journal({
      state: 'prepared',
      artifacts: [published.artifact],
      fresh: true,
    })
    let finished: Awaited<ReturnType<typeof storedRows>> | undefined
    const receipt = await compose(input, async () => {
      await finishApply(id, published, 'complete')
      finished = await storedRows()
    }).converge({ intent: [] })
    expect(readFileSync(published.entry, 'utf8')).toBe(pluginBytes)
    expect(receipt).toEqual({ failed: 0, rolledForward: 0 })
    expect(finished).toMatchObject({
      journals: [{ id, state: 'committed', error: null }],
      claims: [{ journalId: id, tailState: 'complete', leaseEpoch: 1 }],
      plugins: [{ id: published.pluginId, cachedPath: published.entry }],
    })
    expect(await storedRows()).toEqual(finished!)
  })

  test('an apply that committed but did not publish after recovery listed it is rolled forward, not compensated', async () => {
    const input = environment()
    const published = generation(input.pluginsDir)
    const { id } = await journal({
      state: 'prepared',
      artifacts: [published.artifact],
      fresh: true,
    })
    const receipt = await compose(input, () => finishApply(id, published, 'pending')).converge({
      intent: [],
    })
    expect(readFileSync(published.entry, 'utf8')).toBe(pluginBytes)
    expect(receipt).toEqual({ failed: 0, rolledForward: 1 })
    expect(await storedRows()).toMatchObject({
      journals: [{ id, state: 'committed', error: null }],
      claims: [{ journalId: id, tailState: 'complete', leaseEpoch: 2 }],
      plugins: [{ id: published.pluginId, cachedPath: published.entry }],
    })
  })

  test('stale uncommitted generations are removed while active and fresh journals remain intact', async () => {
    const input = environment()
    const stale = generation(input.pluginsDir)
    const active = generation(input.pluginsDir)
    const fresh = generation(input.pluginsDir)
    const staleJournal = await journal({ state: 'prepared', artifacts: [stale.artifact] })
    const activeJournal = await journal({ state: 'applying', artifacts: [active.artifact] })
    const freshJournal = await journal({
      state: 'prepared',
      artifacts: [fresh.artifact],
      fresh: true,
    })
    const originalActive = await readJournal(activeJournal.id)
    const originalFresh = await readJournal(freshJournal.id)

    expect(await compose(input).converge({ intent: [activeJournal.id] })).toEqual({
      failed: 1,
      rolledForward: 0,
    })
    expect(existsSync(stale.generationDir)).toBe(false)
    expect(await readJournal(staleJournal.id)).toMatchObject({
      state: 'failed',
      error: 'daemon-restart before commit',
    })
    expect(await readJournal(activeJournal.id)).toEqual(originalActive)
    expect(await readJournal(freshJournal.id)).toEqual(originalFresh)
    expect(readFileSync(active.entry, 'utf8')).toBe(pluginBytes)
    expect(readFileSync(fresh.entry, 'utf8')).toBe(pluginBytes)

    // A new composition owns the same persisted journal and filesystem state.
    expect(await compose(input).converge({ intent: [] })).toEqual({
      failed: 1,
      rolledForward: 0,
    })
    expect(existsSync(active.generationDir)).toBe(false)
    expect(readFileSync(fresh.entry, 'utf8')).toBe(pluginBytes)
    // RFC-401 T4：在途与否由持久 claim 判定（此前是 updatedAt 的十分钟窗口）。另一个进程的租约过期后，恢复才能接管并补偿。
    const { atomicApplyClaims } = tablesOf(harness.db)
    await harness.db
      .update(atomicApplyClaims)
      .set({ claimExpiresAt: staleTimestamp() })
      .where(eq(atomicApplyClaims.journalId, freshJournal.id))
    expect(await compose(input).converge({ intent: [] })).toEqual({
      failed: 1,
      rolledForward: 0,
    })
    expect(existsSync(fresh.generationDir)).toBe(false)
    expect(await compose(input).converge({ intent: [] })).toEqual({
      failed: 0,
      rolledForward: 0,
    })
  })

  test('deleted plugin finishes; a present row with a missing entry remains retryable', async () => {
    const input = environment()
    const recover = () => compose(input).converge({ intent: [] })
    // RFC-395 II-a A6：删除插件是明确的完成处置。
    const deleted = generation(input.pluginsDir)
    const finished = await journal({ state: 'committed', artifacts: [deleted.artifact] })
    expect(await recover()).toEqual({ failed: 0, rolledForward: 1 })
    expect(await readJournal(finished.id)).toMatchObject({ state: 'committed', error: null })
    expect(readFileSync(deleted.entry, 'utf8')).toBe(pluginBytes)

    // 有行但无入口文件：前滚未完成，尾部保持 pending、记为 retryable，下一轮再前滚。
    const published = generation(input.pluginsDir)
    const committed = await journal({ state: 'committed', artifacts: [published.artifact] })
    const { plugins } = tablesOf(harness.db)
    await insertOne(harness.db, plugins, {
      id: published.pluginId,
      name: 'Recovered plugin',
      spec: published.entry,
      sourceKind: 'file',
      cachedPath: published.entry,
      installedAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    rmSync(published.entry)
    expect(await recover()).toEqual({
      failed: 0,
      rolledForward: 0,
      failure: {
        piece: `intent ${committed.id}`,
        code: 'job-failed',
        message: `intent-apply-plugin-publication-missing:${published.pluginId}`,
      },
    })
    expect((await readJournal(committed.id)).error).toBe(
      INTENT_APPLY_COMMITTED_ROLL_FORWARD_RETRYABLE,
    )
    expect(existsSync(published.generationDir)).toBe(true)

    writeFileSync(published.entry, pluginBytes)
    expect(await recover()).toEqual({ failed: 0, rolledForward: 1 })
    const completed = await readJournal(committed.id)
    expect(completed).toMatchObject({
      state: 'committed',
      error: null,
      receiptJson: committed.receiptJson,
      preparedArtifactsJson: committed.preparedArtifactsJson,
    })
    expect(readFileSync(published.entry, 'utf8')).toBe(pluginBytes)
    // RFC-401 T4：尾部完成后不再前滚（此前每轮都重放全部 committed 行）；持久状态、receipt 与已发布字节不变。
    expect(await recover()).toEqual({ failed: 0, rolledForward: 0 })
    expect(await readJournal(committed.id)).toEqual(completed)
    expect(readFileSync(published.entry, 'utf8')).toBe(pluginBytes)
  })

  test('an unreadable recovery journal stays visible and leaves its generation untouched', async () => {
    const input = environment()
    const published = generation(input.pluginsDir)
    const corrupt = await journal({
      state: 'prepared',
      artifacts: [published.artifact],
      corrupt: true,
    })
    expect(await compose(input).converge({ intent: [] })).toEqual({
      failed: 0,
      rolledForward: 0,
      failure: {
        piece: `intent ${corrupt.id}`,
        code: 'IntentApplyArtifactDecodeError',
        message: 'intent apply journal artifacts are not valid JSON',
      },
    })
    const retained = await readJournal(corrupt.id)
    expect(retained.state).toBe('prepared')
    expect(retained.preparedArtifactsJson).toBe('not-json')
    expect(retained.error).toStartWith('retryable: artifact decode failed:')
    expect(readFileSync(published.entry, 'utf8')).toBe(pluginBytes)
  })
})
