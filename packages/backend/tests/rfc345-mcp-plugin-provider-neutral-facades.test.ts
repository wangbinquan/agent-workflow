import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const sourceRoot = resolve(import.meta.dir, '../src')
const source = (relative: string): string => readFileSync(resolve(sourceRoot, relative), 'utf8')

function publicInterface(sourceText: string, name: string): string {
  const start = sourceText.indexOf(`export interface ${name} {`)
  expect(start, `${name} interface start`).toBeGreaterThanOrEqual(0)
  const end = sourceText.indexOf('\n}', start)
  expect(end, `${name} interface end`).toBeGreaterThan(start)
  return sourceText.slice(start, end + 2)
}

const DATABASE_MECHANISM =
  /(?:@\/platform\/persistence\/sqlite\/|drizzle-orm|dbTxSync|DbClient|DbTxSync)/

describe('RFC-345 MCP and Plugin provider-neutral compatibility facades', () => {
  test('remaining business facades consume only injected Resource Catalog contracts', () => {
    for (const relative of ['modules/resource-catalog/application/mcps/probeRecords.ts']) {
      expect(source(relative), relative).not.toMatch(DATABASE_MECHANISM)
    }

    expect(existsSync(resolve(sourceRoot, 'services/mcp.ts'))).toBe(false)
    expect(existsSync(resolve(sourceRoot, 'services/plugin.ts'))).toBe(false)
    expect(source('modules/resource-catalog/inbound/http/pluginRoutes.ts')).toContain(
      'PluginOperationDescriptors',
    )
    expect(source('modules/resource-catalog/inbound/http/pluginRoutes.ts')).toContain(
      'PluginQueries',
    )
    // RFC-467: the MCP / plugin closure helpers (only the RFC-349 injection oracle used them) moved to the test helpers.
    expect(existsSync(resolve(sourceRoot, 'services/mcpClosure.ts'))).toBe(false)
    expect(existsSync(resolve(sourceRoot, 'services/pluginClosure.ts'))).toBe(false)
  })

  test('probe persistence has closed DTOs and real SQLite/PostgreSQL adapters', () => {
    // RFC-550: the probe DTOs and the store port left resource-catalog's public (no other module read them); they are the
    // module's own MCP ports now, and stay closed.
    const types = source('modules/resource-catalog/application/mcps/ports.ts')
    const participants = types
    const composition = source('modules/resource-catalog/composition/mcpProbeStore.ts')
    // RFC-359 W4-B2：两份 provider 适配合成一份（mcpProbeStore.ts），写事务走 resource-catalog 的统一原语。
    const shared = source('modules/resource-catalog/infrastructure/mcpProbeStore.ts')

    expect(types).toContain('export interface McpProbeRecord')
    expect(types).toContain('export interface McpProbeWrite')
    expect(participants).toContain('export interface McpProbeStore')
    const probeContracts = [
      publicInterface(types, 'McpProbeRecord'),
      publicInterface(types, 'McpProbeWrite'),
      publicInterface(participants, 'McpProbeStore'),
    ].join('\n')
    expect(probeContracts).not.toMatch(
      /\b(?:Omit|Pick|Partial|Record|unknown|object|DbClient|DbTxSync)\b/,
    )
    // RFC-359 W4-D16：探针 store 只有一份中立装配。
    expect(composition).toContain('composeMcpProbeStore')
    expect(composition).not.toMatch(/composeSqliteMcpProbeStore|composePostgresqlMcpProbeStore/)
    expect(shared).toContain('createMcpProbeStore')
    expect(shared).toContain('runResourceCatalogTransaction(db,')
    expect(shared).not.toMatch(/dbTxSync|PostgresqlDatabaseClient|DbClient/)
  })

  test('generation GC delegates provider reads to the module-owned command', () => {
    // RFC-456: the `services/pluginGenerationGc.ts` compatibility wrapper is retired; its maintenance binding moved
    // into the owner's composition (its other exports were identity forwards of the ones already there).
    expect(existsSync(resolve(sourceRoot, 'services/pluginGenerationGc.ts'))).toBe(false)
    const binding = source('modules/resource-catalog/composition/pluginGenerationGc.ts')

    expect(binding).toContain('command: PluginGenerationGcCommand')
    expect(binding).toContain('await opts.command.run({')
    expect(binding).toContain('export { createPluginGenerationFilesystemGcPort } from')
    expect(binding).not.toMatch(DATABASE_MECHANISM)
  })

  test('runtime-test leases are injected and awaited through the provider-neutral participant', () => {
    const runtimeTest = source('modules/resource-catalog/application/mcps/runtimeDiagnostics.ts')
    const stream = source('modules/resource-catalog/application/mcps/runtimeTestEventSink.ts')

    expect(runtimeTest).toContain('leaseOperations: McpRuntimeTestLeaseOperations')
    expect(runtimeTest).toContain('loadMcp: (mcpId: string) => Promise<Mcp | null>')
    expect(runtimeTest).toContain('return this.deps.loadMcp(mcpId)')
    expect(runtimeTest).not.toContain('McpServiceBinding')
    expect(runtimeTest).not.toContain('this.deps.mcp.catalog')
    expect(runtimeTest).not.toContain('getMcpById(this.deps.db')
    for (const operation of ['claimNew', 'preclaim', 'rotate', 'release', 'repairAfterReap']) {
      expect(runtimeTest, operation).toContain(`await this.deps.leaseOperations.${operation}(`)
      expect(runtimeTest, operation).not.toContain(
        `this.deps.leaseOperations.${operation}(this.deps.db`,
      )
    }
    expect(stream).toContain('previousSessionId?: string,\n    ) => Promise<void>')
  })
})
