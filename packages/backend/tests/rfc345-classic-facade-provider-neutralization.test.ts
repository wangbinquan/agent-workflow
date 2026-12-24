import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const backendRoot = resolve(import.meta.dir, '..')

function source(path: string): string {
  return /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(backendRoot, path), 'utf8')
}

function typescriptFiles(path: string): string[] {
  const absolute = resolve(backendRoot, path)
  return readdirSync(absolute).flatMap((entry) => {
    const child = resolve(absolute, entry)
    if (statSync(child).isDirectory()) return typescriptFiles(child.slice(backendRoot.length + 1))
    return child.endsWith('.ts') ? [child] : []
  })
}

// The two scans this file began with have nothing left to read: `services/` with the classic facades is gone (RFC-466,
// RFC-470, RFC-638), and so are the adapters that wrapped resource-catalog's old skill files (RFC-738).
describe('RFC-345 classic facade provider neutralization', () => {
  // RFC-345 T9: bootstrap used to hand Resource Catalog its OWN row mappers back
  // through the compatibility services (server.ts / bootstrap/daemonStart.ts imported
  // the agent, workflow and workgroup mappers only to pass them into
  // composeIntegrationTriggerResourceBinding). The PostgreSQL twin never needed
  // them, which is the proof the SQLite adapter can read its own legacy module.
  test('integration-trigger snapshots read their own row mappers, not bootstrap-injected ones', () => {
    const adapter = source(
      'src/modules/resource-catalog/infrastructure/aggregateAdapters/integrationTriggerResourceSnapshots.ts',
    )
    // RFC-359 W4-D1 / D18：合一后读的是 Resource Catalog 自己的中立行映射器（workgroup 的那份随 D18 挪进 workgroupRepository.ts）。
    expect(adapter).toContain("from '../agentPersistence'")
    expect(adapter).toContain("from '../workflowPersistence'")
    expect(adapter).toContain("from '../workgroupRepository'")
    for (const mapper of [
      'rowToWorkflowDetail',
      'rowToWorkgroup',
      'agentFromPersistenceRow',
      'workflowFromPersistenceRow',
      'workgroupFromRows',
    ]) {
      expect(adapter, mapper).not.toContain(`dependencies.${mapper}`)
      expect(adapter, `${mapper} declared as an injected dependency`).not.toMatch(
        new RegExp(`readonly ${mapper}:`),
      )
    }
  })

  // RFC-345 T9: the three bootstrap seams that used to borrow Resource Catalog's
  // own symbols through the compatibility services — row mappers, the dynamic
  // workflow validation context and the rename fence — are now sourced from the
  // module itself, so no composition root imports a classic facade.
  test('bootstrap composes Resource Catalog seams from the module, not from the facades', () => {
    expect(source('src/modules/resource-catalog/composition/workflowOperations.ts')).toContain(
      'export function composeDynamicWorkflowValidationContext',
    )
    expect(source('src/modules/resource-catalog/application/resourceAuthorization.ts')).toContain(
      'assertNameUnchangedForEditor,',
    )
  })

  test('Resource Catalog does not hide legacy reference or ACL mechanics behind service imports', () => {
    const offenders = typescriptFiles('src/modules/resource-catalog').filter((file) =>
      /@\/services\/(?:resourceRefs|importRefs|resourceAcl)(?:['"]|\/)/.test(
        readFileSync(file, 'utf8'),
      ),
    )
    expect(offenders.map((file) => file.slice(backendRoot.length + 1))).toEqual([])
  })

  // RFC-359 W4-D23c：Skill 是最后一个还有 provider 原生孪生的经典聚合。它退役后这里不再有
  // 「PostgreSQL 那份保持原生」可锁——改锁**只剩一份**：装配只有一个入口，四个 postgresqlSkill*
  // 实现文件（共 3342 行）已不存在，两个数据库跑同一条技能目录。
  test('Skill catalog has exactly one composition and no provider-native twin', () => {
    const composition = source('src/modules/resource-catalog/composition/skillOperations.ts')
    expect(composition).toContain('composeSkillCatalogFromAdapters')
    expect(composition).toContain('export function composeSkillCatalog(')
    expect(composition).not.toContain('composePostgresqlSkillCatalog')
    expect(composition).not.toMatch(/PostgresqlDatabaseClient|createSqlite/)
    for (const retired of [
      'postgresqlSkillRepository.ts',
      'postgresqlSkillContentLifecycle.ts',
      'postgresqlSkillZipImport.ts',
      'postgresqlSkillCatalogBoot.ts',
    ]) {
      expect(
        existsSync(resolve(backendRoot, 'src/modules/resource-catalog/infrastructure', retired)),
        `${retired} must stay retired`,
      ).toBe(false)
    }
  })
})
