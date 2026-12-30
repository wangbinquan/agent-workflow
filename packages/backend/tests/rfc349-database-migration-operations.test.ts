// RFC-349 T9 — Settings/HTTP and CLI share one exact application surface;
// raw PostgreSQL URLs cannot enter its DTOs or observable operation status.
// RFC-746: the page gets the first 50 rows PostgreSQL cannot store, and its choice about them reaches the move.

import { describe, expect, test } from 'bun:test'
import { Hono, type MiddlewareHandler } from 'hono'
import {
  databaseMigrationPreflightViewSchema,
  databaseMigrationStatusViewSchema,
  startDatabaseMigrationInputSchema,
  type DatabaseMigrationSourceText,
} from '@agent-workflow/shared'
import { createDatabaseMigrationApplication } from '@/modules/system-operations/application/databaseMigrationApplication'
import type { DatabaseMigrationCoordinatorPort } from '@/modules/system-operations/application/ports/databaseMigrationCoordinator'
import type { DatabaseMigrationStatusView } from '@/modules/system-operations/public/types'
import { mountDatabaseMigrationRoutes } from '@/modules/system-operations/inbound/http/databaseMigrationRoutes'
import { ConflictError } from '@/platform/errors/domainErrors'
import { errorHandler } from '@/platform/http/errorResponse'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { buildActor } from './helpers/auth/actor'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import { createDatabaseMigrationOperationDescriptors } from '@/modules/system-operations/application/operationDescriptors'

const target = {
  provider: 'postgresql' as const,
  urlEnv: 'AGENT_WORKFLOW_DATABASE_URL',
  poolMax: 16,
  connectTimeoutMs: 10_000,
  statementTimeoutMs: 60_000,
  idleTimeoutMs: 30_000,
}

const status: DatabaseMigrationStatusView = {
  operationId: 'dbm_operation_12345678',
  revision: 0,
  phase: 'planned',
  sourceGenerationId: 'dbg_legacy_sqlite',
  targetProvider: 'postgresql',
  targetUrlEnv: target.urlEnv,
  target,
  targetDatabaseFingerprint: null,
  tableCounts: { source: 184, active: 178, archiveOnly: 6 },
  progress: {
    table: null,
    chunk: 0,
    tablesCompleted: 0,
    tablesTotal: 184,
    rowsCopied: 0,
    bytesCopied: 0,
    lastMigrationKey: [],
  },
  failure: null,
  cancelEligible: true,
  resumeEligible: false,
  rollback: { eligible: false, reason: 'pointer-not-switched' },
  firstLiveWriteAt: null,
  rolledBackAt: null,
  rollbackReceiptDigest: null,
  createdAt: 1,
  updatedAt: 1,
}
const overview = {
  provider: 'sqlite' as const,
  generationId: 'dbg_legacy_sqlite',
  schemaDigest: `sha256:${'a'.repeat(64)}`,
  databaseFingerprint: 'sqlite:fixture',
  serverVersion: null,
  operationId: null,
  target: null,
  source: { databaseFingerprint: 'sqlite:fixture', fileBytes: 4096, totalRows: 0 },
  tableCounts: status.tableCounts,
}
const preflight = {
  ok: true as const,
  databaseFingerprint: 'pg:fixture',
  serverMajor: 17,
  serverVersionNum: 170_000,
  serverEncoding: 'UTF8' as const,
  timezone: 'UTC' as const,
  databaseBytes: 8192,
  targetState: 'empty' as const,
  applicationTableCount: 0,
  metadataTableCount: 0,
  sourceDatabaseFingerprint: 'sqlite:fixture',
  sourceBytes: 4096,
  sourceRows: 0,
  sourceText: { rowCount: 0, fixedRowCount: 0, rows: [] } as DatabaseMigrationSourceText,
  tableCounts: status.tableCounts,
}
const digest = `sha256:${'b'.repeat(64)}`
const artifact = {
  operationId: status.operationId,
  kind: 'receipt' as const,
  fileName: `${status.operationId}-receipt.json`,
  contentType: 'application/json; charset=utf-8' as const,
  byteLength: 3,
  digest,
  fileDigest: digest,
  json: '{}\n',
}
const legacyTable = {
  operationId: status.operationId,
  table: 'code_artifacts',
  disposition: 'ARCHIVE_THEN_OMIT' as const,
  rowCount: 2,
  chunkCount: 1,
  firstKey: ['{"type":"text","value":"a"}'],
  lastKey: ['{"type":"text","value":"b"}'],
  rootDigest: digest,
  blobBytes: 0,
}

function fixture(answers: Partial<DatabaseMigrationCoordinatorPort> = {}) {
  const calls: string[] = []
  const coordinator: DatabaseMigrationCoordinatorPort = {
    async preflight() {
      calls.push('preflight')
      return preflight
    },
    async start() {
      calls.push('start')
      return status
    },
    async resume() {
      calls.push('resume')
      return status
    },
    async cancel() {
      calls.push('cancel')
      return status
    },
    async rollback() {
      calls.push('rollback')
      return status
    },
    async finalize() {
      calls.push('finalize')
      return status
    },
    async get() {
      calls.push('get')
      return status
    },
    async list() {
      calls.push('list')
      return [status]
    },
    async overview() {
      calls.push('overview')
      return overview
    },
    async readArtifact() {
      calls.push('readArtifact')
      return artifact
    },
    async inspectLegacyTable() {
      calls.push('inspectLegacyTable')
      return legacyTable
    },
    async readLegacyChunk() {
      calls.push('readLegacyChunk')
      return { ...artifact, kind: 'legacy-archive-chunk' as const }
    },
    async resumeInterrupted() {
      return null
    },
    ...answers,
  }
  const application = createDatabaseMigrationApplication(coordinator)
  return {
    calls,
    descriptors: createDatabaseMigrationOperationDescriptors(application),
  }
}

describe('RFC-349 database migration public operations', () => {
  test('uses exact codecs, two critical permissions and one idempotency field', async () => {
    const { descriptors, calls } = fixture()
    expect(descriptors.start.kind).toBe('idempotent-command')
    expect(descriptors.start.idempotencyKey.field).toBe('idempotencyKey')
    expect(descriptors.start.permissions).toEqual(['settings:write', 'backup:run'])
    const input = descriptors.start.input.parse({
      idempotencyKey: 'settings:2026-08-31:01',
      target,
    })
    expect(await descriptors.start.invoke({} as never, input)).toEqual(
      databaseMigrationStatusViewSchema.parse(status),
    )
    expect(calls).toEqual(['start'])
    expect(() => descriptors.start.input.parse({ ...input, unexpected: true })).toThrow()
  })

  test('exposes safe runtime overview and target preflight without a connection URL', async () => {
    const { descriptors, calls } = fixture()
    expect(await descriptors.overview.invoke({} as never, {})).toEqual(overview)
    expect(await descriptors.preflight.invoke({} as never, { target })).toEqual(preflight)
    expect(calls).toEqual(['overview', 'preflight'])
    expect(JSON.stringify({ overview, preflight })).not.toContain('postgresql://')
  })

  test('rejects raw connection URLs and secret-bearing target fields', () => {
    expect(
      startDatabaseMigrationInputSchema.safeParse({
        idempotencyKey: 'settings:2026-08-31:02',
        target: { ...target, urlEnv: 'postgresql://user:secret@db/app' },
      }).success,
    ).toBe(false)
    expect(
      startDatabaseMigrationInputSchema.safeParse({
        idempotencyKey: 'settings:2026-08-31:03',
        target: { ...target, url: 'postgresql://user:secret@db/app' },
      }).success,
    ).toBe(false)
    expect(JSON.stringify(status)).not.toContain('postgresql://')
  })

  test('exposes status, lifecycle and verified archive reads through the same application owner', async () => {
    const { descriptors, calls } = fixture()
    const context = {} as never
    const operation = { operationId: status.operationId }
    await descriptors.get.invoke(context, operation)
    await descriptors.list.invoke(context, {})
    await descriptors.resume.invoke(context, operation)
    await descriptors.cancel.invoke(context, operation)
    await descriptors.rollback.invoke(context, operation)
    await descriptors.finalize.invoke(context, operation)
    await descriptors.readArtifact.invoke(context, { ...operation, kind: 'receipt' })
    await descriptors.inspectLegacyTable.invoke(context, {
      ...operation,
      table: 'code_artifacts',
    })
    await descriptors.readLegacyChunk.invoke(context, {
      ...operation,
      table: 'code_artifacts',
      chunkIndex: 0,
    })
    expect(calls).toEqual([
      'get',
      'list',
      'resume',
      'cancel',
      'rollback',
      'finalize',
      'readArtifact',
      'inspectLegacyTable',
      'readLegacyChunk',
    ])
  })

  test('mounts artifact and bounded legacy reads as descriptor-backed HTTP routes', () => {
    const routesScope = useScopedRouteRegistry({ reset: true })
    try {
      const { descriptors } = fixture()
      mountDatabaseMigrationRoutes(new Hono(), descriptors, {} as never)
      const routes = allRouteMeta().map((route) => `${route.method} ${route.path}`)
      expect(routes).toContain('GET /api/database/migrations/:id/artifacts/:kind')
      expect(routes).toContain('GET /api/database/migrations/:id/legacy/:table')
      expect(routes).toContain('GET /api/database/migrations/:id/legacy/:table/chunks/:chunk')
    } finally {
      routesScope.restore()
    }
  })
})

describe('RFC-746 rows PostgreSQL cannot store, over HTTP', () => {
  const signedIn: MiddlewareHandler = async (c, next) => {
    c.set(
      'actor',
      buildActor({
        user: { id: 'u1', username: 'ada', displayName: 'Ada', role: 'admin', status: 'active' },
        source: 'session',
      }),
    )
    await next()
  }

  async function post(
    path: string,
    body: unknown,
    answers: Partial<DatabaseMigrationCoordinatorPort>,
  ): Promise<{ status: number; body: unknown }> {
    const routesScope = useScopedRouteRegistry({ reset: true })
    try {
      const app = new Hono()
      app.use('*', signedIn)
      app.onError(errorHandler)
      mountDatabaseMigrationRoutes(app, fixture(answers).descriptors, {
        contexts: { fromAuthority: () => ({}), queryFromAuthority: () => ({}) },
        directAuthority: { authorityForLegacyProjection: () => ({}) },
      } as never)
      const response = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    } finally {
      routesScope.restore()
    }
  }

  const found = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      table: 'clarify_rounds',
      key: [`round-${index}`],
      columns: ['title'],
      replaceable: true,
    }))

  test('the page gets the first 50 rows and the number of all of them', async () => {
    const answer = await post(
      '/api/database/migrations/preflight',
      { target },
      {
        preflight: async () => ({
          ...preflight,
          sourceText: { rowCount: 51, fixedRowCount: 0, rows: found(51) },
        }),
      },
    )

    expect(answer.status).toBe(200)
    expect(databaseMigrationPreflightViewSchema.parse(answer.body)).toEqual({
      ...preflight,
      sourceText: { rowCount: 51, fixedRowCount: 0, rows: found(50) },
    })
  })

  test('the choice to replace reaches the move, and a start without it says nothing about it', async () => {
    const started: unknown[] = []
    const answers: Partial<DatabaseMigrationCoordinatorPort> = {
      async start(input) {
        started.push(input)
        return status
      },
    }
    const request = { idempotencyKey: 'settings:2026-12-28:01', target }

    expect((await post('/api/database/migrations', request, answers)).status).toBe(202)
    expect(
      (await post('/api/database/migrations', { ...request, replaceNul: true }, answers)).status,
    ).toBe(202)

    expect(started).toStrictEqual([request, { ...request, replaceNul: true }])
  })

  test('a refused start answers 409 with the rows, so that the page can show where they are', async () => {
    const details = { count: 1, fixedRowCount: 0, rows: found(1) }
    const answer = await post(
      '/api/database/migrations',
      { idempotencyKey: 'settings:2026-12-28:02', target },
      {
        start: async () => {
          throw new ConflictError(
            'database-migration-source-text',
            'the move has not started',
            details,
          )
        },
      },
    )

    expect(answer).toMatchObject({
      status: 409,
      body: { code: 'database-migration-source-text', details },
    })
  })
})
