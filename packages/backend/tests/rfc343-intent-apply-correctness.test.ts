import { intentApplyArtifactCodecs } from '@/modules/intent/infrastructure/intentApplyArtifactCodec'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：崩溃收敛改走生产维护装配，保留补偿与前滚断言。
// RFC-747：收敛的结果带上第一条没恢复成的记录与原因。
// RFC-343 / RFC-294 P0-B — Intent apply must not be weaker than BundleApply:
// bounded lock cardinality, durable/retryable compensation, a versioned and
// complete artifact oracle, corruption fail-closed, and committed roll-forward.
//
// RFC-359（AC-6）—— **改成双引擎**。这个文件此前钉死在 `createInMemoryDb` 上，不是因为它测的
// 东西与引擎有关，而是因为**生产签名当时只收 `DbClient`**：apply 引擎、工件生命周期、收敛器
// 三件都只有 SQLite 那一份。§5ea 把那三件合成一份中立实现之后这条限制没了——
// 同一份 body 现在在两个引擎上各跑一遍，其中「已提交的技能版本尾巴」那一格是真正吃库的：
// 它跨三次收敛读写 `intent_apply_journal` 与盘上的版本目录。RFC-749：那一格原来摆的是旧发布留下的写入记录，那条路已经删除，
// 现在用今天的写入摆出同一个断点（库已提交、文件还没换上）。
//
// 会话串行锁那两格是**进程内**的，与库无关；留在双引擎里跑两遍无害。RFC-699（RFC-294 S20，intent）：锁不再是模块级 Map，
// 而是每台 apply 引擎在 `createIntentApplyEngine` 里自己造的 `createAtomicApplyLock()`（bootstrap 每个应用组合一台引擎），
// 于是这两格直接驱动引擎用的同一个原语、各用各的实例——计数天然不会被别的用例或引擎腿污染。

import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { insertOne } from '@/platform/persistence/singleInsert'

import { first as firstRow } from '@/platform/persistence/queryHelpers'
import { composeIntentApplyRecoveryScene } from '@/modules/intent/composition/applyMaintenance'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { buildActor } from './helpers/auth/actor'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import { createFileIntentSkillArtifactOwner } from '@/modules/resource-catalog/infrastructure/local/fileIntentApplyArtifactOwners'
import { createSkillMutationParticipant } from '@/modules/resource-catalog/infrastructure/skills/skillMutationParticipant'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createAtomicApplyLock } from '@/platform/atomic-apply/keyedLock'
import { decodeIntentJournalArtifacts } from '@/modules/intent/infrastructure/migration/intentApplyLegacyCodec'
import type {
  IntentJournalArtifactV1,
  StagedSkillVersionRecord,
} from '@/modules/intent/domain/journalArtifacts'
import { createManagedSkillWithFiles } from './helpers/skillUseCases'
import { composeStandaloneIntentArtifacts } from './helpers/intentApply'
import { legacyIntentJournal } from './helpers/legacyIntentJournal'
import { livePromises } from './helpers/livePromises'

const OWNER_ID = 'rfc343-intent-owner'

let db: PersistenceDb
let appHome: string
let sessionId: string

const actor = buildActor({
  user: {
    id: OWNER_ID,
    username: OWNER_ID,
    displayName: 'RFC-343 owner',
    role: 'admin',
    status: 'active',
  },
  source: 'daemon',
})

async function seedFixture(harness: ProviderHarness): Promise<void> {
  db = harness.db
  appHome = mkdtempSync(join(tmpdir(), 'aw-rfc343-intent-'))
  sessionId = ulid()
  const now = Date.now()
  const { users, intentSessions } = tablesOf(db)
  await insertOne(db, users, {
    id: OWNER_ID,
    username: OWNER_ID,
    displayName: 'RFC-343 owner',
    role: 'admin',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })
  await insertOne(db, intentSessions, {
    id: sessionId,
    ownerUserId: OWNER_ID,
    title: 'RFC-343 Intent apply',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })
}

afterEach(() => {
  rmSync(appHome, { recursive: true, force: true })
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function stagedFixture(): StagedSkillVersionRecord {
  return {
    skillId: 'skill-1',
    skillName: 'skill-one',
    opId: 'op-1',
    publishId: 'publish-1',
    newVersion: 2,
    newHash: 'sha256:fixture',
    filesDir: '/tmp/skill-1/files',
    versionDir: '/tmp/skill-1/versions/v2',
    stagingDir: '/tmp/skill-1/.staged-publish-1',
    noop: null,
  }
}

async function seedJournal(
  state: 'prepared' | 'applying' | 'committed',
  preparedArtifactsJson: string,
): Promise<string> {
  const id = ulid()
  const stale = Date.now() - 11 * 60 * 1000
  const { intentApplyJournal } = tablesOf(db)
  await insertOne(db, intentApplyJournal, {
    id,
    sessionId,
    clientMutationId: ulid(),
    draftId: ulid(),
    draftHash: `sha256:${ulid()}`,
    state,
    preparedArtifactsJson,
    receiptJson:
      state === 'committed' ? JSON.stringify({ journalId: id, commitSeq: 1, applied: [] }) : null,
    createdAt: stale,
    updatedAt: stale,
  })
  return id
}

describeEachProvider('RFC-343 Intent apply 正确性（双引擎）', (harness) => {
  beforeEach(async () => {
    await seedFixture(harness)
  })

  describe('session apply lock identity', () => {
    test('one that finishes does not let a newcomer past the one still waiting', async () => {
      const applyLock = createAtomicApplyLock()
      const firstGate = deferred()
      const secondGate = deferred()
      const order: string[] = []
      const work = (name: string, gate: Promise<void>) =>
        applyLock.run('same-session', async () => {
          order.push(`${name} starts`)
          await gate
          order.push(`${name} ends`)
        })
      const first = work('first', firstGate.promise)
      const second = work('second', secondGate.promise)
      firstGate.resolve()
      await first
      const third = work('third', Promise.resolve())
      await Bun.sleep(1)
      expect(order).toEqual(['first starts', 'first ends', 'second starts'])

      secondGate.resolve()
      await Promise.all([second, third])
      expect(order.slice(3)).toEqual(['second ends', 'third starts', 'third ends'])
    })

    test('completed sessions leave nothing behind in the process', async () => {
      const applyLock = createAtomicApplyLock()
      const before = livePromises()
      for (let index = 0; index < 5_000; index += 1)
        await applyLock.run(`session-${index}`, async () => {})
      expect(livePromises() - before).toBeLessThan(500)
      // The lock outlives the count, and with it whatever it might have kept.
      await applyLock.run('session-0', async () => {})
    })
  })

  describe('versioned journal artifact codec', () => {
    test('reads the complete skill-version publish oracle back', async () => {
      const artifacts: IntentJournalArtifactV1[] = [
        { kind: 'skill-version-stage', staged: stagedFixture() },
      ]
      expect(decodeIntentJournalArtifacts(legacyIntentJournal(artifacts))).toEqual(artifacts)
    })

    test('rejects malformed envelopes and the lossy legacy skill-version shape', async () => {
      expect(() => decodeIntentJournalArtifacts('{not-json')).toThrow(/not valid JSON/)
      expect(() =>
        decodeIntentJournalArtifacts(
          JSON.stringify({ version: 2, artifacts: [{ kind: 'skill-version-stage' }] }),
        ),
      ).toThrow(/envelope is invalid/)
      expect(() =>
        decodeIntentJournalArtifacts(
          JSON.stringify([
            {
              kind: 'skill-version-stage',
              skillId: 'skill-1',
              opId: 'op-1',
              stagingDir: '/tmp/incomplete',
            },
          ]),
        ),
      ).toThrow(/legacy skill-version-stage artifact is incomplete/)
    })

    test('rejects a V1 artifact when any required publish-oracle field is removed', async () => {
      const envelope = JSON.parse(
        legacyIntentJournal([{ kind: 'skill-version-stage', staged: stagedFixture() }]),
      ) as { artifacts: Array<{ staged: Record<string, unknown> }> }
      delete envelope.artifacts[0]!.staged.newHash
      expect(() => decodeIntentJournalArtifacts(JSON.stringify(envelope))).toThrow(
        /envelope is invalid/,
      )
    })

    test('keeps pre-generation legacy plugin rows readable without inventing a path', async () => {
      expect(
        decodeIntentJournalArtifacts(JSON.stringify([{ kind: 'plugin-install', pluginId: 'p1' }])),
      ).toEqual([{ kind: 'legacy-plugin-install-untracked', pluginId: 'p1' }])
    })

    test('corrupt prepared and committed rows remain truthful and are not counted as converged', async () => {
      const preparedId = await seedJournal('prepared', '{broken')
      const committedId = await seedJournal(
        'committed',
        JSON.stringify({ scene: 'intent', version: 3, artifacts: [{ kind: 'unknown' }] }),
      )

      expect(
        await createAtomicApplyRecovery([
          composeIntentApplyRecoveryScene({
            artifacts: composeStandaloneIntentArtifacts({
              db: db,
              appHome,
              pluginsDir: join(appHome, 'plugins'),
            }),
            db,
          }),
        ]).converge({ intent: [] }),
      ).toEqual({
        failed: 0,
        rolledForward: 0,
        failure: {
          piece: expect.stringMatching(new RegExp(`^intent (${preparedId}|${committedId})$`)),
          code: 'IntentApplyArtifactDecodeError',
          message: expect.any(String),
        },
      })
      const { intentApplyJournal } = tablesOf(db)
      const prepared = await firstRow(
        db.select().from(intentApplyJournal).where(eq(intentApplyJournal.id, preparedId)),
      )
      const committed = await firstRow(
        db.select().from(intentApplyJournal).where(eq(intentApplyJournal.id, committedId)),
      )
      expect(prepared?.state).toBe('prepared')
      expect(prepared?.error).toContain('artifact decode failed')
      expect(committed?.state).toBe('committed')
      expect(committed?.error).toContain('artifact decode failed')
    })
  })

  describe('committed skill-version convergence', () => {
    test('a persisted complete artifact publishes the exact unfinished version tail once', async () => {
      const skill = await createManagedSkillWithFiles(
        db,
        { appHome },
        { name: 'intent-tail', description: 'v1', ownerUserId: OWNER_ID, actor },
        (filesDir) => {
          writeFileSync(
            join(filesDir, 'SKILL.md'),
            '---\nname: intent-tail\ndescription: v1\n---\n\nbody v1\n',
          )
        },
      )
      // An update that Intent committed and that a crash cut off before its files were published.
      const plan = await createFileIntentSkillArtifactOwner({ db, appHome }).planUpdate({
        authority: {} as DirectAuthenticatedAuthority,
        operationId: ulid(),
        current: skill,
        payload: { name: 'intent-tail', description: 'v2', bodyMd: 'body v2', files: [] },
      })
      const { artifact } = plan
      if (artifact.kind !== 'skill-version-stage') throw new Error('expected a version write')
      const staged = await plan.stage()
      await databaseSessionFor(db).transaction((tx) =>
        createSkillMutationParticipant(tx).version({
          skillId: skill.id,
          versionIndex: artifact.version,
          contentKind: staged.contentKind,
          contentHash: staged.contentHash,
          livePath: staged.managedPath,
          versionPath: staged.filesPath,
          fence: {},
          source: 'editor',
          summary: null,
          fusionId: null,
          restoredFromVersion: null,
          authorUserId: OWNER_ID,
          description: 'v2',
          now: Date.now(),
        }),
      )
      const journalId = await seedJournal('committed', intentApplyArtifactCodecs.encode([artifact]))

      expect(
        readFileSync(join(appHome, 'skills', skill.id, 'files', 'SKILL.md'), 'utf8'),
      ).toContain('body v1')
      rmSync(artifact.stagingDirectory, { recursive: true, force: true })
      expect(
        await createAtomicApplyRecovery([
          composeIntentApplyRecoveryScene({
            artifacts: composeStandaloneIntentArtifacts({
              db: db,
              appHome,
              pluginsDir: join(appHome, 'plugins'),
            }),
            db,
          }),
        ]).converge({ intent: [] }),
      ).toEqual({
        failed: 0,
        rolledForward: 0,
        failure: expect.objectContaining({ piece: `intent ${journalId}` }),
      })
      const { intentApplyJournal } = tablesOf(db)
      expect(
        await firstRow(
          db
            .select({ error: intentApplyJournal.error })
            .from(intentApplyJournal)
            .where(eq(intentApplyJournal.id, journalId)),
        ),
      ).toEqual({
        error: 'retryable: committed roll-forward incomplete; inspect intent apply logs',
      })

      cpSync(artifact.versionDirectory, artifact.stagingDirectory, { recursive: true })
      expect(
        await createAtomicApplyRecovery([
          composeIntentApplyRecoveryScene({
            artifacts: composeStandaloneIntentArtifacts({
              db: db,
              appHome,
              pluginsDir: join(appHome, 'plugins'),
            }),
            db,
          }),
        ]).converge({ intent: [] }),
      ).toEqual({
        failed: 0,
        rolledForward: 1,
      })
      expect(
        await firstRow(
          db
            .select({ error: intentApplyJournal.error })
            .from(intentApplyJournal)
            .where(eq(intentApplyJournal.id, journalId)),
        ),
      ).toEqual({ error: null })
      expect(
        readFileSync(join(appHome, 'skills', skill.id, 'files', 'SKILL.md'), 'utf8'),
      ).toContain('body v2')
      expect(existsSync(artifact.stagingDirectory)).toBe(false)

      // The retained audit row is seen again. RFC-401 T4: its tail is recorded complete, so the next convergence no longer
      // rolls it forward at all.
      expect(
        await createAtomicApplyRecovery([
          composeIntentApplyRecoveryScene({
            artifacts: composeStandaloneIntentArtifacts({
              db: db,
              appHome,
              pluginsDir: join(appHome, 'plugins'),
            }),
            db,
          }),
        ]).converge({ intent: [] }),
      ).toEqual({
        failed: 0,
        rolledForward: 0,
      })
      expect(
        readFileSync(join(appHome, 'skills', skill.id, 'files', 'SKILL.md'), 'utf8'),
      ).toContain('body v2')
    })
  })
})
