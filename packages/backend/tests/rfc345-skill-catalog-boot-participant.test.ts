import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createSkillCatalogBootParticipant } from '../src/modules/resource-catalog/application/skills/skillCatalogBootParticipant'

const sourceRoot = resolve(import.meta.dir, '../src/modules/resource-catalog')
const source = (path: string): string => readFileSync(resolve(sourceRoot, path), 'utf8')

describe('RFC-345 provider-owned Skill Catalog boot participant', () => {
  test('exposes the four ordered normal boot stages through one frozen nominal capability', async () => {
    const calls: string[] = []
    const participant = createSkillCatalogBootParticipant({
      async recoverOperations() {
        calls.push('identity')
        return { failed: 1, rolledForward: 2 }
      },
      activateAvailabilityGate() {
        calls.push('gate')
      },
      async reconcileLiveFiles() {
        calls.push('reconcile')
      },
      async reverifySnapshots() {
        calls.push('reverify')
        return { verified: 8, quarantined: 9 }
      },
    })

    expect(Object.isFrozen(participant)).toBe(true)
    expect(await participant.recoverOperations()).toEqual({ failed: 1, rolledForward: 2 })
    participant.activateAvailabilityGate()
    await participant.reconcileLiveFiles()
    expect(await participant.reverifySnapshots()).toEqual({ verified: 8, quarantined: 9 })
    expect(calls).toEqual(['identity', 'gate', 'reconcile', 'reverify'])
  })

  test('keeps provider clients and transactions outside the closed public surface', () => {
    const participants = source('public/participants.ts')
    const contract = participants.slice(
      participants.indexOf('export interface SkillCatalogBootParticipant'),
      participants.indexOf('declare const taskExecutionResourceSnapshotInTxBrand'),
    )
    const application = source('application/skills/skillCatalogBootParticipant.ts')
    const brands = source('domain/participantBrands.ts')

    expect(contract).toContain('recoverOperations()')
    expect(contract).toContain('activateAvailabilityGate()')
    expect(contract).toContain('reconcileLiveFiles()')
    expect(contract).not.toContain('backfillLegacyVersions()')
    expect(contract).toContain('reverifySnapshots()')
    expect(contract).not.toMatch(/DbClient|DbTx|Postgresql|drizzle|Actor|unknown/)
    expect(brands).toContain('export const skillCatalogBootParticipantBrand: unique symbol')
    expect(application).toContain('[skillCatalogBootParticipantBrand]')
    expect(application).not.toMatch(/as unknown|WeakSet/)
  })

  // RFC-359 W4-D23c：启动状态机也只剩一份——`composeSkillCatalogBoot` 一个入口，两个 daemon 共用，
  // 底下是中立事务的崩溃安全机器。PostgreSQL 那份 1418 行原生重写已退役，
  // 它此前还整条略过了身份迁移屏障末尾的引用完整性复核（合一时按「好的那份」补齐）。
  test('boot binds one state machine for both engines, with no provider-native twin', () => {
    const composition = source('composition/skillCatalogBoot.ts')
    const adapter = source('infrastructure/skills/skillCatalogBootAdapter.ts')

    expect(composition).toContain('export function composeSkillCatalogBoot')
    expect(composition).not.toMatch(
      /composeSqliteSkillCatalogBoot|composePostgresqlSkillCatalogBoot/,
    )
    // RFC-370 selects storage effects once; both engines still use this machine.
    // RFC-749: the scene of today's writes is the only thing the start settles; the operations of older releases are gone.
    expect(adapter).toContain('createSkillApplyRecoveryScene({')
    expect(adapter).not.toMatch(/recoverSkillOperations|skillOperation/i)
    expect(adapter).not.toContain('runSkillIdentityMigrationBarrier(')
    expect(adapter).toContain('reconcileSkillLiveFiles(db, content)')
    expect(adapter).toContain('runBootSnapshotReverify(db, content)')
    // RFC-738: the deployment's content comes whole; nothing here falls back to the daemon's own disk.
    expect(adapter).toContain('readonly content: SkillContentBinding')
    expect(adapter).not.toMatch(/createFileSkill|\?\?/)
    expect(adapter).toContain('PersistenceDb')
    expect(adapter).not.toMatch(/\bDbClient\b|PostgresqlDatabaseClient|createSqlite|fallback/)

    expect(
      existsSync(resolve(sourceRoot, 'infrastructure', 'postgresqlSkillCatalogBoot.ts')),
      'postgresqlSkillCatalogBoot.ts must stay retired',
    ).toBe(false)
  })
})
