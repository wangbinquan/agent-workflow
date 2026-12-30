// RFC-401 T4（design §10.1）—— AtomicApply 的持久 claim / lease / fencing。
//
// 此前恢复判据是「不在本进程活跃快照且 updatedAt 超过十分钟」：另一进程中超过十分钟的 staging 可能被补偿，而被补偿的那个
// 进程仍会继续提交；committed 之后的尾部每轮都被前滚。本文件锁定新协议（两个场景 × 两种 provider）：
//   · 前台 claim 与 journal 行同一事务落下（令牌、lease_epoch 1、60 s 租约），apply 完成后尾部 complete、租约释放；
//   · 未过期的租约不能被恢复接管；过期后接管成功（lease_epoch + 1），接管者执行补偿 / 前滚；
//   · 被接管的旧持有者提交被 fencing 拒绝（场景的 `transitionLost('lease')`），领域写入不落库、它也不补偿；
//   · 长 staging 续租，租约不过期；
//   · 提交后尾部未完成（pending）由恢复前滚一次后记为 complete，下一轮不再前滚；
//   · 旧版本留下的 journal（没有 claim 行）被恢复接管。
//
// RFC-747：没做完的前滚以抛错表示（此前是返回 false），行上留下的是 `retryable` 那一句说明，收敛的结果写明是哪一条。
//
// 恢复按旧列表误删已完成写入的文件（两次在主 CI 里看到：run 49926195087，2026-12-16；run 51895189079，2026-12-26；都是
// e2e/fusion-access.spec.ts 的 INTENT-X3 答 409 `fusion-skill-unversioned`。自 9498cca64，2026-11-02 起）。恢复先列出 journal、
// 再逐条接管；一次写入在列出时还是 prepared、在接管之前做完并释放了租约，接管就会成功，此前的恢复仍按列表里的旧行补偿，
// 把刚写好的文件删掉。本文件在机制层锁定（intent 与资源包两个场景）：接管之后重读 journal 行，动作按重读到的行决定。
// 计数器分不出新旧代码（旧代码的写回 0 行，也报 `{ failed: 0, rolledForward: 0 }`），所以断言看恢复调用与 claim 行。
import { beforeEach, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { createAtomicApplyClaimStore } from '@/platform/atomic-apply/infrastructure/claimStore'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { ATOMIC_APPLY_LEASE_MS, atomicApplyRecoveryClaims } from '@/platform/atomic-apply/lease'
import { createAtomicApply } from '@/platform/atomic-apply/stateMachine'
import type {
  AtomicApplyErrors,
  AtomicApplyJournal,
  AtomicApplyRow,
} from '@/platform/contracts/atomicApply'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createIntentApplyJournal } from '@/modules/intent/infrastructure/intentApplyJournal'
import { intentApplyArtifactCodecs } from '@/modules/intent/infrastructure/intentApplyArtifactCodec'
import { createResourcePackageAtomicJournal } from '@/modules/resource-catalog/infrastructure/resourcePackageAtomicJournal'
import { resourcePackageArtifactCodecs } from '@/modules/resource-catalog/infrastructure/resourcePackageArtifactCodec'
import { describeEachProvider } from './helpers/eachProvider'

const OWNER = 'rfc401-lease-owner'
const SESSION = 'rfc401-lease-session'
const DRAFT = 'rfc401-lease-draft'
const errors: AtomicApplyErrors<AtomicApplyRow> = {
  failedReplay: (row) => new Error(`failed:${row.error}`),
  unsettledReplay: () => new Error('unsettled'),
  claimLost: () => new Error('claim-lost'),
  transitionLost: (phase) => new Error(`cas-lost:${phase}`),
  failed: (error) => String(error),
  compensationIncomplete: () => 'retryable: compensation incomplete',
  committedIncomplete: 'retryable: committed tail incomplete',
}
type Receipt = { journalId: string }

for (const scene of ['intent', 'resource-package'] as const) {
  describeEachProvider(`RFC-401 T4 ${scene} durable claim / lease / fencing`, (harness) => {
    let now = 1_000
    let journal: AtomicApplyJournal<PersistenceTx, string, string>
    const claims = createAtomicApplyClaimStore(scene)
    // 工件只用插件 id 指代；落库的是两个场景各自的信封。
    const encodeArtifacts = (pluginIds: readonly string[]) =>
      scene === 'intent'
        ? intentApplyArtifactCodecs.encode(
            pluginIds.map((pluginId) => ({
              kind: 'plugin-install',
              pluginId,
              generationId: 'g1',
              generationDir: `plugins/${pluginId}/g1`,
            })),
          )
        : resourcePackageArtifactCodecs.encode(
            pluginIds.map((pluginId) => ({
              kind: 'plugin-install',
              operationId: 'op',
              pluginId,
              generationId: 'g1',
              generationDirectory: `plugins/${pluginId}/g1`,
            })),
          )
    const emptyArtifacts = () => encodeArtifacts([])

    beforeEach(async () => {
      now = 1_000
      const { users, intentSessions, intentDrafts } = tablesOf(harness.db)
      await insertOne(harness.db, users, {
        id: OWNER,
        username: OWNER,
        displayName: 'before',
        role: 'user',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      await insertOne(harness.db, intentSessions, {
        id: SESSION,
        ownerUserId: OWNER,
        title: 'lease',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      await insertOne(harness.db, intentDrafts, {
        id: DRAFT,
        sessionId: SESSION,
        revision: 1,
        draftHash: 'hash-a',
        contextRevision: 0,
        changesetJson: '{}',
        createdAt: 1,
      })
      if (scene === 'intent') {
        const port = createIntentApplyJournal(harness.db)
        journal = {
          ...port,
          find: (tx, key) => port.find(tx, { sessionId: SESSION, clientMutationId: key }),
          insert: (tx, row, key) =>
            port.insert(tx, row, {
              sessionId: SESSION,
              clientMutationId: key,
              draftId: DRAFT,
              draftHash: 'hash-a',
            }),
        }
      } else {
        const port = createResourcePackageAtomicJournal(harness.db)
        journal = {
          ...port,
          find: (tx, key) => port.find(tx, { scope: 'package', key }),
          insert: (tx, row, key) =>
            port.insert(tx, row, { scope: 'package', key, actorUserId: OWNER }),
        }
      }
    })

    function machine(
      options: { readonly renewEveryMs?: number; readonly clock?: () => number } = {},
    ) {
      return createAtomicApply({
        journal,
        claims,
        codecs: { encode: encodeArtifacts },
        receipt: { decode: (json: string) => JSON.parse(json) as Receipt, encode: JSON.stringify },
        errors,
        id: ulid,
        token: ulid,
        now: options.clock ?? (() => now),
        ...(options.renewEveryMs === undefined ? {} : { renewEveryMs: options.renewEveryMs }),
      })
    }

    async function claimed(apply = machine(), key = ulid()) {
      const result = await apply.claim({
        key,
        beforeLookup: async () => undefined,
        prepare: async () => ({ insert: key, value: key }),
      })
      if (result.kind !== 'claimed') throw new Error('expected claim')
      return { apply, journalId: result.journalId }
    }

    async function claimRow(journalId: string) {
      const { atomicApplyClaims } = tablesOf(harness.db)
      return first(
        harness.db
          .select()
          .from(atomicApplyClaims)
          .where(
            and(eq(atomicApplyClaims.scene, scene), eq(atomicApplyClaims.journalId, journalId)),
          ),
      )
    }

    /** 写入进行中（尚未提交）时恢复读到的列表。 */
    async function listedWhilePrepared(journalId: string) {
      const listing = await journal.list()
      expect(listing.map((row) => [row.id, row.state])).toEqual([[journalId, 'prepared']])
      return listing
    }

    async function journalRow(journalId: string) {
      return (await journal.list()).find((row) => row.id === journalId)
    }

    async function displayName() {
      const { users } = tablesOf(harness.db)
      return (await first(harness.db.select().from(users).where(eq(users.id, OWNER))))?.displayName
    }

    function execute(
      apply: ReturnType<typeof machine>,
      journalId: string,
      options: {
        readonly beforeCommit?: (
          recordArtifact: (pluginId: string) => Promise<void>,
        ) => Promise<void>
        readonly afterCommit?: () => Promise<boolean | void>
        readonly compensations?: string[]
        readonly failCommit?: boolean
      } = {},
    ) {
      return apply.execute({
        journalId,
        prepare: async (recordArtifact) => {
          await options.beforeCommit?.(recordArtifact)
          return undefined
        },
        async commit(tx, id) {
          const { users } = tablesOf(tx)
          await tx.update(users).set({ displayName: id }).where(eq(users.id, OWNER))
          if (options.failCommit === true) throw new Error('domain-commit-failed')
          return { receipt: { journalId: id } }
        },
        afterCommit: options.afterCommit ?? (async () => undefined),
        compensate: async () => {
          options.compensations?.push(journalId)
          return []
        },
        committedFailure: async () => undefined,
      })
    }

    function recovery(
      calls: string[],
      options: {
        readonly incompleteRollForward?: boolean
        /** 恢复用这份较早读到的列表，而不是现读。 */
        readonly listing?: readonly AtomicApplyRow[]
        /** 恢复已经读过时钟、claim 事务尚未开始的那一刻。 */
        readonly beforeClaim?: () => Promise<void>
        /** 收下恢复拿到的 journal 行。 */
        readonly seen?: AtomicApplyRow[]
        readonly journal?: typeof journal
        readonly claims?: typeof claims
      } = {},
    ) {
      const recoveryClaims = atomicApplyRecoveryClaims(
        options.journal ?? journal,
        options.claims ?? claims,
      )
      return createAtomicApplyRecovery(
        [
          {
            key: scene,
            list: async () => options.listing ?? (await journal.list()),
            compareAndSet: recoveryClaims.compareAndSet,
            async claim(row, claim) {
              await options.beforeClaim?.()
              return recoveryClaims.claim(row, claim)
            },
            async recover(row, action) {
              calls.push(`${action}:${row.id}`)
              options.seen?.push(row)
              if (action === 'roll-forward' && options.incompleteRollForward === true)
                throw new Error('the publication is not done')
            },
            errors: {
              abandoned: 'crashed before commit',
              retryable: () => 'retryable: recovery failed',
            },
            warn() {},
            warnScene() {},
          },
        ],
        () => now,
      )
    }

    test('the front claim lands with the journal row; a completed apply marks the tail complete and releases the lease', async () => {
      const { apply, journalId } = await claimed()
      expect(await claimRow(journalId)).toMatchObject({
        leaseEpoch: 1,
        claimExpiresAt: now + ATOMIC_APPLY_LEASE_MS,
        tailState: 'none',
      })
      now += 10
      await execute(apply, journalId)
      expect(await claimRow(journalId)).toMatchObject({
        leaseEpoch: 1,
        tailState: 'complete',
        claimExpiresAt: now,
      })
      expect((await journalRow(journalId))?.state).toBe('committed')
      // 尾部已完成：恢复不再前滚它。
      const calls: string[] = []
      expect(await recovery(calls).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 0,
      })
      expect(calls).toEqual([])
    })

    test('a live lease cannot be taken over; after expiry recovery takes it over and compensates', async () => {
      const { journalId } = await claimed()
      const calls: string[] = []
      // 另一个进程的在途 apply：租约未过期，恢复不动它（此前十分钟内也不动，但过了十分钟就会补偿在途的 staging）。
      now += ATOMIC_APPLY_LEASE_MS - 1
      expect(await recovery(calls).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 0,
      })
      expect(calls).toEqual([])
      now += 2
      expect(await recovery(calls).converge({ [scene]: [] } as never)).toEqual({
        failed: 1,
        rolledForward: 0,
      })
      expect(calls).toEqual([`compensate:${journalId}`])
      expect((await journalRow(journalId))?.state).toBe('failed')
      expect(await claimRow(journalId)).toMatchObject({ leaseEpoch: 2, claimExpiresAt: now })
    })

    test('an old holder whose claim was taken over cannot commit and does not compensate', async () => {
      const { apply, journalId } = await claimed()
      const compensations: string[] = []
      const calls: string[] = []
      await expect(
        execute(apply, journalId, {
          compensations,
          async beforeCommit() {
            // 旧持有者在 staging 中停顿超过租约；恢复接管并补偿。
            now += ATOMIC_APPLY_LEASE_MS + 1
            await recovery(calls).converge({ [scene]: [] } as never)
          },
        }),
      ).rejects.toThrow('cas-lost:lease')
      expect(calls).toEqual([`compensate:${journalId}`])
      expect(compensations).toEqual([])
      expect(await displayName()).toBe('before')
      expect((await journalRow(journalId))?.state).toBe('failed')
    })

    test('a long staging renews its lease so recovery cannot take it over', async () => {
      let clock = Date.now()
      const apply = machine({ renewEveryMs: 5, clock: () => clock })
      const { journalId } = await claimed(apply)
      const calls: string[] = []
      await execute(apply, journalId, {
        async beforeCommit() {
          // 时钟走过一个租约，期间续租不断推进 claim_expires_at。
          for (let i = 0; i < 4; i += 1) {
            clock += ATOMIC_APPLY_LEASE_MS / 3
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          now = clock
          await recovery(calls).converge({ [scene]: [] } as never)
        },
      })
      expect(calls).toEqual([])
      expect((await journalRow(journalId))?.state).toBe('committed')
      expect(await displayName()).toBe(journalId)
    })

    test('an incomplete post-commit tail is rolled forward once, then marked complete', async () => {
      const { apply, journalId } = await claimed()
      await execute(apply, journalId, { afterCommit: async () => false })
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'pending' })
      const calls: string[] = []
      // 尾部失败时已释放租约：恢复立即可接管（不必等十分钟）。
      expect(await recovery(calls).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 1,
      })
      expect(calls).toEqual([`roll-forward:${journalId}`])
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'complete', leaseEpoch: 2 })
      expect((await journalRow(journalId))?.error).toBeNull()
      await recovery(calls).converge({ [scene]: [] } as never)
      expect(calls).toEqual([`roll-forward:${journalId}`])
    })

    test('a roll-forward that stays incomplete keeps the tail pending for the next run', async () => {
      const { apply, journalId } = await claimed()
      await execute(apply, journalId, { afterCommit: async () => false })
      const calls: string[] = []
      expect(
        await recovery(calls, { incompleteRollForward: true }).converge({ [scene]: [] } as never),
      ).toEqual({
        failed: 0,
        rolledForward: 0,
        failure: {
          piece: `${scene} ${journalId}`,
          code: 'job-failed',
          message: 'the publication is not done',
        },
      })
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'pending' })
      expect((await journalRow(journalId))?.error).toBe('retryable: recovery failed')
      await recovery(calls).converge({ [scene]: [] } as never)
      expect(calls).toEqual([`roll-forward:${journalId}`, `roll-forward:${journalId}`])
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'complete' })
    })

    test('a write that finished after recovery listed it is left alone', async () => {
      const { apply, journalId } = await claimed()
      let listing: readonly AtomicApplyRow[] = []
      await execute(apply, journalId, {
        async beforeCommit() {
          listing = await listedWhilePrepared(journalId)
        },
      })
      const finished = await claimRow(journalId)
      expect(finished).toMatchObject({ tailState: 'complete', leaseEpoch: 1, claimExpiresAt: now })
      const calls: string[] = []
      expect(await recovery(calls, { listing }).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 0,
      })
      expect(calls).toEqual([])
      // 接管没有留下痕迹：令牌、纪元与尾部都是写入者留下的样子。
      expect(await claimRow(journalId)).toEqual(finished)
      expect(await journalRow(journalId)).toMatchObject({ state: 'committed', error: null })
    })

    test('a write that committed but left its tail open after recovery listed it is rolled forward in the same run', async () => {
      const { apply, journalId } = await claimed()
      let listing: readonly AtomicApplyRow[] = []
      await execute(apply, journalId, {
        async beforeCommit() {
          listing = await listedWhilePrepared(journalId)
        },
        afterCommit: async () => false,
      })
      expect(await journalRow(journalId)).toMatchObject({
        state: 'committed',
        error: errors.committedIncomplete,
      })
      const calls: string[] = []
      expect(await recovery(calls, { listing }).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 1,
      })
      expect(calls).toEqual([`roll-forward:${journalId}`])
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'complete', leaseEpoch: 2 })
      // 列表里的行没有备注；清不清备注也要看重读到的行。
      expect(await journalRow(journalId)).toMatchObject({ state: 'committed', error: null })
    })

    // 锁的是：只有工件取自列表那一行、其余都取重读的行。列出时工件还没记下，前滚就什么也不发布，却把尾部记为完成，再没有下一次。
    test('a write that recorded its artifacts after recovery listed it is rolled forward from the artifacts it recorded', async () => {
      const { apply, journalId } = await claimed()
      let listing: readonly AtomicApplyRow[] = []
      await execute(apply, journalId, {
        async beforeCommit(recordArtifact) {
          listing = await listedWhilePrepared(journalId)
          await recordArtifact('recorded-later')
        },
        afterCommit: async () => false,
      })
      expect(listing[0]?.preparedArtifactsJson).toBe(emptyArtifacts())
      const calls: string[] = []
      const seen: AtomicApplyRow[] = []
      expect(await recovery(calls, { listing, seen }).converge({ [scene]: [] } as never)).toEqual({
        failed: 0,
        rolledForward: 1,
      })
      expect(calls).toEqual([`roll-forward:${journalId}`])
      expect(seen.map((row) => row.preparedArtifactsJson)).toEqual([
        encodeArtifacts(['recorded-later']),
      ])
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'complete', leaseEpoch: 2 })
      expect(await journalRow(journalId)).toMatchObject({ state: 'committed', error: null })
    })

    test('a write that failed and compensated itself after recovery listed it is not compensated again', async () => {
      const { apply, journalId } = await claimed()
      const compensations: string[] = []
      let listing: readonly AtomicApplyRow[] = []
      await expect(
        execute(apply, journalId, {
          compensations,
          failCommit: true,
          async beforeCommit() {
            listing = await listedWhilePrepared(journalId)
          },
        }),
      ).rejects.toThrow('domain-commit-failed')
      expect(compensations).toEqual([journalId])
      const settled = await claimRow(journalId)
      const failed = await journalRow(journalId)
      expect(settled).toMatchObject({ tailState: 'none', leaseEpoch: 1, claimExpiresAt: now })
      expect(failed?.state).toBe('failed')
      const calls: string[] = []
      await recovery(calls, { listing }).converge({ [scene]: [] } as never)
      expect(calls).toEqual([])
      expect(await claimRow(journalId)).toEqual(settled)
      expect(await journalRow(journalId)).toEqual(failed)
    })

    test('a journal that is gone when recovery claims it leaves no claim row behind', async () => {
      const listing: readonly AtomicApplyRow[] = [
        {
          id: ulid(),
          state: 'prepared',
          preparedArtifactsJson: emptyArtifacts(),
          receiptJson: null,
          error: null,
          updatedAt: now,
        },
      ]
      const calls: string[] = []
      await recovery(calls, { listing }).converge({ [scene]: [] } as never)
      expect(calls).toEqual([])
      expect(await claimRow(listing[0]!.id)).toBeUndefined()
    })

    test('an abandoned write is recovered from the row as it is at the claim, not as it was listed', async () => {
      const { journalId } = await claimed()
      const listing = await listedWhilePrepared(journalId)
      // 列出之后写入者又写过一次 journal，然后消失：没有人提交，租约到期。
      now += 5
      await journal.transaction((tx) =>
        journal.compareAndSet(tx, journalId, 'prepared', { error: 'noted later', updatedAt: now }),
      )
      const calls: string[] = []
      // 租约还在：恢复不动它。
      await recovery(calls, { listing }).converge({ [scene]: [] } as never)
      expect(calls).toEqual([])
      expect(await claimRow(journalId)).toMatchObject({ leaseEpoch: 1, tailState: 'none' })
      now += ATOMIC_APPLY_LEASE_MS
      const seen: AtomicApplyRow[] = []
      expect(await recovery(calls, { listing, seen }).converge({ [scene]: [] } as never)).toEqual({
        failed: 1,
        rolledForward: 0,
      })
      expect(calls).toEqual([`compensate:${journalId}`])
      expect(seen).toMatchObject([{ state: 'prepared', error: 'noted later', updatedAt: 1_005 }])
      expect(await journalRow(journalId)).toMatchObject({
        state: 'failed',
        error: 'crashed before commit',
      })
      expect(await claimRow(journalId)).toMatchObject({ leaseEpoch: 2, claimExpiresAt: now })
    })

    test.each(['pending', 'complete'] as const)(
      'the lease is taken over first and the journal row read after it (tail %s)',
      async (tail) => {
        // 次序在 PostgreSQL 上要紧：先读再接管，两句之间仍可能有一次提交。这里在接管之前那一刻让写入做完。
        const { apply, journalId } = await claimed()
        const staged = Promise.withResolvers<void>()
        const proceed = Promise.withResolvers<void>()
        const writing = execute(apply, journalId, {
          async beforeCommit() {
            staged.resolve()
            await proceed.promise
          },
          afterCommit: async () => tail === 'complete',
        })
        await staged.promise
        const order: string[] = []
        const finish = async () => {
          proceed.resolve()
          await writing
        }
        // SQLite 的写事务独占整个库，claim 事务里等不到另一次提交：写入在事务之前做完，这里只看次序。
        const exclusive = harness.capabilities.isolation === 'exclusive'
        const calls: string[] = []
        await recovery(calls, {
          listing: await listedWhilePrepared(journalId),
          ...(exclusive ? { beforeClaim: finish } : {}),
          claims: {
            ...claims,
            async takeOver(tx, claim, at) {
              if (!exclusive) await finish()
              order.push('take over')
              return claims.takeOver(tx, claim, at)
            },
          },
          journal: {
            ...journal,
            read(tx, id) {
              order.push('read')
              return journal.read(tx, id)
            },
          },
        }).converge({ [scene]: [] } as never)
        // 在事务之前就已做完的记录，只读一次 claim 行就放过。
        expect(order).toEqual(exclusive && tail === 'complete' ? [] : ['take over', 'read'])
        expect(calls).toEqual(tail === 'complete' ? [] : [`roll-forward:${journalId}`])
        // 尾部已完成时接管整个回滚，纪元不动。
        expect(await claimRow(journalId)).toMatchObject({
          tailState: 'complete',
          leaseEpoch: tail === 'complete' ? 1 : 2,
        })
      },
    )

    test('a claim that waited while the writer finished is held: its clock was read before the transaction', async () => {
      const { apply, journalId } = await claimed()
      const staged = Promise.withResolvers<void>()
      const proceed = Promise.withResolvers<void>()
      const writing = execute(apply, journalId, {
        async beforeCommit() {
          staged.resolve()
          await proceed.promise
        },
        afterCommit: async () => false,
      })
      await staged.promise
      const calls: string[] = []
      // `converge` 在 claim 事务之前读时钟；写入者在这之后才释放租约，释放时刻晚于恢复手里的“现在”，于是接管不到。
      await recovery(calls, {
        async beforeClaim() {
          now += 5
          proceed.resolve()
          await writing
        },
      }).converge({ [scene]: [] } as never)
      expect(calls).toEqual([])
      expect(await claimRow(journalId)).toMatchObject({
        tailState: 'pending',
        leaseEpoch: 1,
        claimExpiresAt: now,
      })
      // 没有丢：下一轮前滚。
      await recovery(calls).converge({ [scene]: [] } as never)
      expect(calls).toEqual([`roll-forward:${journalId}`])
      expect(await claimRow(journalId)).toMatchObject({ tailState: 'complete' })
    })

    test('a journal left by an older version (no claim row) is taken over by recovery', async () => {
      const journalId = ulid()
      await journal.transaction((tx) =>
        journal.insert(
          tx,
          {
            id: journalId,
            state: 'prepared',
            preparedArtifactsJson: emptyArtifacts(),
            receiptJson: null,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
          ulid(),
        ),
      )
      expect(await claimRow(journalId)).toBeUndefined()
      const calls: string[] = []
      expect(await recovery(calls).converge({ [scene]: [] } as never)).toEqual({
        failed: 1,
        rolledForward: 0,
      })
      expect(calls).toEqual([`compensate:${journalId}`])
      expect(await claimRow(journalId)).toMatchObject({ leaseEpoch: 1, claimExpiresAt: now })
    })
  })
}
