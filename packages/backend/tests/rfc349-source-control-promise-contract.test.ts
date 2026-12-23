// RFC-349 — guards the source-control provider boundary: application/public/
// composition stay provider-neutral and every credential operation is async.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..', '..', '..')

function read(path: string): string {
  return readFileSync(resolve(ROOT, path), 'utf8')
}

describe('RFC-349 source-control Promise contract', () => {
  test('provider mechanisms remain sealed in infrastructure adapters', () => {
    const neutralFiles = [
      'packages/backend/src/modules/source-control/application/repositoryTransportCredentials.ts',
      'packages/backend/src/modules/source-control/ports/repositoryTransportCredentialRepository.ts',
      'packages/backend/src/modules/source-control/public/commands.ts',
      'packages/backend/src/modules/source-control/public/queries.ts',
      'packages/backend/src/modules/source-control/public/participants.ts',
      'packages/backend/src/modules/source-control/composition.ts',
      // RFC-499: the publication transport moved into source-control's infrastructure.
      'packages/backend/src/modules/source-control/infrastructure/repositoryPublicationTransport.ts',
      // RFC-450: the connection service moved into integration's infrastructure.
      'packages/backend/src/modules/integration/infrastructure/codeHost/connections.ts',
    ]
    for (const path of neutralFiles) {
      const source = read(path)
      expect(source).not.toContain("from '@/platform/persistence/sqlite/databaseClient'")
      expect(source).not.toContain("from '@/db/schema'")
      expect(source).not.toContain("from '@/platform/persistence/sqlite/txSync'")
      expect(source).not.toContain('PostgresqlDatabaseClient')
    }

    // RFC-359 W4-B6：凭据仓库只有一份中立实现，两个 provider 共用；它只拿中立句柄，不得断言成任一 provider 的客户端。
    const neutral = read(
      'packages/backend/src/modules/source-control/infrastructure/repositoryTransportCredentialRepository.ts',
    )
    expect(neutral).toMatch(
      /import type \{[^}]*PersistenceDb[^}]*\} from '@\/platform\/persistence\/persistenceDb'/,
    )
    expect(neutral).not.toContain('PostgresqlDatabaseClient')
    expect(neutral).not.toMatch(/\bas\s+(?:unknown\s+as\s+)?DbClient\b/)
    expect(neutral).not.toContain('dbTxSync')
    expect(neutral).not.toContain('bun:sqlite')
  })

  test('public credential commands, queries, and selection return Promises', () => {
    // RFC-551: the own-credential command and query ports and the selection participant left source-control's public
    // (no other module read them); they are the module's own ports now and stay asynchronous.
    const ports = read(
      'packages/backend/src/modules/source-control/application/ports/repositoryTransportCredentials.ts',
    )
    expect(ports).toContain('Promise<OwnCodeHostPushCredentialSummary>')
    expect(ports).toContain('Promise<{ readonly removed: boolean }>')
    expect(ports).toContain('Promise<OwnCodeHostPushCredentialList>')
    expect(ports).toContain('Promise<RepositoryTransportCredentialSelection>')
  })

  test('repository transport HTTP consumers await the provider-neutral contracts', () => {
    const account = read(
      'packages/backend/src/modules/source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts',
    )
    const connections = read(
      'packages/backend/src/modules/integration/infrastructure/codeHost/connections.ts',
    )
    const routes = read('packages/backend/src/modules/integration/inbound/http/codeHostRoutes.ts')
    // RFC-450: the test-connection orchestration (and its stored-value read) moved into the use case.
    const connectionTest = read(
      'packages/backend/src/modules/integration/application/codeHostConnectionTest.ts',
    )

    expect(account).toContain('return await operation()')
    expect(account).toContain('await credentials.resolvePersonalForTest(')
    expect(connections).toContain(
      'interface RepositoryTransportConnectionAdministrationParticipant',
    )
    expect(connections).toContain(
      'await repositoryTransport.synchronizeAdminConnection(values, impact)',
    )
    expect(connections).not.toContain('dbTxSync')
    expect(routes).toContain('await service.upsert(')
    expect(routes).toContain('await service.remove(')
    expect(connectionTest).toContain('await service.resolve(')
  })

  test('publication composition consumes an injected closed repository', () => {
    const source = read(
      'packages/backend/src/modules/source-control/infrastructure/repositoryPublicationTransport.ts',
    )
    expect(source).toContain('readonly repository: RepositoryTransportCredentialRepository')
    expect(source).toContain('await repository.listConnections()')
    expect(source).toContain('await credentialSupply.resolveExecution(')
    expect(source).toContain('await repository.findConnection(')
    expect(source).not.toContain('new SQLiteRepositoryTransportCredentialRepository')
  })
})
