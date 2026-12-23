// RFC-349 — Digital Employee and Development Automation expose only named
// async ports above composition; provider mechanisms remain in adapters.

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const BACKEND = resolve(import.meta.dir, '..')
const BANNED_PROVIDER_MECHANISMS = [
  /from\s+['"]@\/platform\/persistence\/sqlite(?:\/|['"])/,
  /from\s+['"](?:bun:sqlite|drizzle-orm)/,
  /\bDbClient\b/,
  /\bDbTxSync\b/,
  /\bPostgresqlDatabaseClient\b/,
] as const

interface CandidateSource {
  readonly file: string
  readonly source: string
}

function files(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

function businessFiles(moduleName: string): string[] {
  const root = join(BACKEND, 'src', 'modules', moduleName)
  // RFC-436：两个模块的 HTTP 绑定在本模块 inbound/，同样不得触及 DB 机制。
  return ['application', 'domain', 'inbound', 'public'].flatMap((layer) => files(join(root, layer)))
}

export function providerMechanismViolations(candidates: readonly CandidateSource[]): string[] {
  return candidates.flatMap(({ file, source }) =>
    BANNED_PROVIDER_MECHANISMS.flatMap((matcher) =>
      matcher.test(source) ? [`${file} => ${String(matcher)}`] : [],
    ),
  )
}

describe('RFC-349 Digital Employee / Development Automation provider boundary', () => {
  test('business, public, route and owned service facades contain no DB mechanism', () => {
    const candidates = [
      ...businessFiles('digital-employee'),
      ...businessFiles('development-automation'),
      // RFC-579: the three HTTP bindings moved into development-automation's inbound layer.
      ...[
        'developmentConfigRoutes.ts',
        'developmentMissionRoutes.ts',
        'missionInputUploadRoutes.ts',
      ].map((name) =>
        join(BACKEND, 'src', 'modules', 'development-automation', 'inbound', 'http', name),
      ),
      // RFC-544: the template module left services/ for development-automation's domain and application, which
      // businessFiles('development-automation') above already covers.
      // RFC-471: the delivery bridge left `services/developmentDeliveryDeps.ts` for this composition file.
      join(
        BACKEND,
        'src',
        'modules',
        'development-automation',
        'composition',
        'developmentDelivery.ts',
      ),
    ]
    expect(candidates.length).toBeGreaterThanOrEqual(10)
    const violations = providerMechanismViolations(
      candidates.map((file) => ({
        file: relative(BACKEND, file),
        source: readFileSync(file, 'utf8'),
      })),
    )
    expect(violations).toEqual([])
  })

  test('negative fixture: a business import of a provider mechanism is rejected', () => {
    expect(
      providerMechanismViolations([
        {
          file: 'src/modules/digital-employee/application/authoring.ts',
          source: "import { sql } from 'drizzle-orm'",
        },
      ]),
    ).toEqual([
      'src/modules/digital-employee/application/authoring.ts => /from\\s+[\'"](?:bun:sqlite|drizzle-orm)/',
    ])
  })

  test('both live providers have authoring/runtime/mission/config/upload adapters', () => {
    const digital = new Set(
      files(join(BACKEND, 'src', 'modules', 'digital-employee', 'infrastructure')).map((path) =>
        relative(join(BACKEND, 'src', 'modules', 'digital-employee', 'infrastructure'), path),
      ),
    )
    const development = new Set(
      files(join(BACKEND, 'src', 'modules', 'development-automation', 'infrastructure')).map(
        (path) =>
          relative(
            join(BACKEND, 'src', 'modules', 'development-automation', 'infrastructure'),
            path,
          ),
      ),
    )
    expect(
      [
        'authoringStore.ts',
        'runtimeStore.ts',
        'inputUploadStore.ts',
        'reactionRoundQueries.ts',
        'integrationTriggerParticipant.ts',
        'writerCutoverPersistence.ts',
      ].filter((name) => !digital.has(name)),
    ).toEqual([])
    expect(
      [
        'configResourceStore.ts',
        'developmentConfigPersistence.ts',
        'assignmentStore.ts',
        'missionStore.ts',
        'playbookSagaStore.ts',
        'uploadSessionStore.ts',
        'cutoverStore.ts',
        'reconcilerReaders.ts',
        'missionReadModels.ts',
        'uploadPlanStore.ts',
        'missionInputUploadPersistence.ts',
        'migrationAssets.ts',
      ].filter((name) => !development.has(name)),
    ).toEqual([])
  })

  test('PostgreSQL adapters do not cast to SQLite, shadow, or deasync', () => {
    const source = ['digital-employee', 'development-automation']
      .flatMap((moduleName) =>
        files(join(BACKEND, 'src', 'modules', moduleName, 'infrastructure')).filter((file) =>
          /\/postgresql[^/]+\.ts$/.test(file),
        ),
      )
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    expect(source).not.toMatch(/\bas\s+(?:unknown\s+as\s+)?DbClient\b/)
    expect(source).not.toContain('createInMemoryDb')
    expect(source).not.toContain('bun:sqlite')
    expect(source).not.toContain('deasync')
  })

  test('atomic trigger snapshot and maintenance owners expose closed factories', () => {
    const digital = readFileSync(
      join(BACKEND, 'src', 'modules', 'digital-employee', 'composition.ts'),
      'utf8',
    )
    const development = readFileSync(
      join(BACKEND, 'src', 'modules', 'development-automation', 'composition.ts'),
      'utf8',
    )
    expect(digital).toContain('composeDigitalEmployeeIntegrationTriggerParticipant')
    expect(digital).toContain('composeAsyncDigitalEmployeeIntegrationTriggerParticipant')
    expect(digital).toContain('createDigitalEmployeeIntegrationTriggerParticipantIn')
    // RFC-359 W4-D6c：作者面读投影与 bootstrap 读面只剩 provider-中立的一份工厂。
    expect(digital).toContain('composeDigitalEmployeeBootstrapReadsFor')
    expect(digital).toContain('createDigitalEmployeeAuthoringReads')
    expect(digital).not.toContain('composeSqliteDigitalEmployeeBootstrapReads')
    expect(digital).not.toContain('createPostgresqlDigitalEmployeeAuthoringReads')
    // RFC-359 AC-1（plan §5fu）：`composeDigitalEmployeeMaintenanceCommands` 是
    // `composeDigitalEmployeeMaintenanceCommands` 的纯别名，已随这一批退役。判据的**意图不变**
    // ——「维护命令这条路在 digital-employee 的装配面上出得来」——只是它现在叫本名。
    expect(digital).toContain('composeDigitalEmployeeMaintenanceCommands')
    expect(digital).toContain('composeDigitalEmployeeWriterCutover')
    expect(development).toContain('composeDevelopmentAutomationMaintenanceCommands')
    // RFC-359 W4-D12：维护装配只剩一份中立入口，不再有 provider 命名的孪生。
    expect(development).not.toContain('composePostgresqlDevelopmentAutomationMaintenanceCommands')
  })
})
