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

// RFC-638: the last `services/` file moved into source-control and the directory is gone; the classic facades it once held
// (RFC-345) were retired earlier (RFC-466 / RFC-470), so the scan below has nothing left to read.
const classicFacadeFiles = (
  existsSync(resolve(backendRoot, 'src/services')) ? typescriptFiles('src/services') : []
).filter((file) => {
  const relative = file.slice(resolve(backendRoot, 'src/services').length + 1)
  return (
    /^skill[^/]*\.ts$/.test(relative) ||
    /^workflow[^/]*\.ts$/.test(relative) ||
    relative === 'workgroups.ts' ||
    relative.startsWith('workgroup/')
  )
})

describe('RFC-345 classic facade provider neutralization', () => {
  test('compatibility services contain no database mechanism or business branches', () => {
    for (const file of classicFacadeFiles) {
      const text = readFileSync(file, 'utf8')
      expect(text).toMatch(/RFC-345 (?:narrow archive-decoder )?compatibility facade/)
      expect(text).toContain('@/modules/resource-catalog/infrastructure/legacy/')
      expect(text).not.toMatch(
        /from ['"](?:@\/platform\/persistence\/sqlite\/|drizzle-orm)|\bDbClient\b|\bDbTxSync\b|\bdbTxSync\b|\.select\(|\.insert\(|\.update\(|\.delete\(/,
      )
    }
  })

  // RFC-359 W4-D14/D15：Agent / Workflow 聚合已是一份中立实现，不再有 sqlite* / postgresql* 孪生可查。
  test('SQLite adapters consume owner infrastructure without crossing back through facades', () => {
    for (const path of [
      'src/modules/resource-catalog/infrastructure/skillRepository.ts',
      // RFC-359 W9：`sqlitePackageSkillTree.ts` 与 PG 那半合成了中立的 `packageSkillTree.ts`
      // （一份实现两个引擎共用）。判据跟着它走。
      'src/modules/resource-catalog/infrastructure/packageSkillTree.ts',
    ]) {
      const text = source(path)
      // 判据按**行为**取、不按**字面量**取：要证的是「读自己模块的 legacy 层」，
      // 而同模块内既可以写别名（`@/modules/resource-catalog/infrastructure/legacy/…`）
      // 也可以写相对路径（`./legacy/…`）——合一后的中立实现用的正是后者。
      // 只认别名会把「换了个写法做同一件事」误判成「没做」，这是本波实撞过的一类判据错误
      // （见 `docs/dev-gotchas.md` §「守卫的 absent 锚点只写强侧的字面量」）。
      expect(text).toMatch(
        /(?:@\/modules\/resource-catalog\/infrastructure\/legacy\/|from '\.\/legacy\/)/,
      )
      expect(text).not.toMatch(/@\/services\/(?:skill|workflow|workgroups|workgroup\/)/)
    }
  })

  // RFC-345 T9: bootstrap used to hand Resource Catalog its OWN row mappers back
  // through the compatibility services (server.ts / bootstrap/daemonStart.ts imported
  // rowToAgent / rowToWorkflowDetail / rowToWorkgroup only to pass them into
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
      'rowToAgent',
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
    for (const bootstrap of [
      'src/bootstrap/httpRoutes.ts',
      'src/bootstrap/httpApplication.ts',
      'src/bootstrap/daemonHttpComposition.ts',
      'src/bootstrap/daemonModules/resourceCatalog.ts',
      'src/bootstrap/daemonStart.ts',
      'src/bootstrap/daemonApplication.ts',
    ]) {
      expect(source(bootstrap), bootstrap).not.toMatch(
        /from '@\/services\/(?:agent|workflow|workflow\.validator|workgroups|resourceAcl)'/,
      )
    }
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
