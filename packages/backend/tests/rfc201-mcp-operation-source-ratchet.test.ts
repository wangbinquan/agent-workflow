// RFC-201 T10.1 — production callsite ratchet: MCP mutations/probe/ACL must
// stay on the stable-id coordinator and raw probe I/O must not regain name-only
// dedup below the exact-operation boundary.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string): string =>
  readFileSync(resolve(import.meta.dir, '..', 'src/modules/resource-catalog', path), 'utf8')

const LOCKS = {
  // The route holds no coordinator; it delegates to the use cases.
  route: {
    at: 'inbound/http/mcpRoutes.ts',
    says: ['module.probes.probe('],
    never: ['mcpOperationCoordinator'],
  },
  // RFC-448: the three probe endpoints' orchestration is the resource-catalog probe use cases.
  probes: {
    at: 'application/mcps/probeOperations.ts',
    times: { 'coordinator.runExclusive': 3 },
    says: [
      'runDeduplicatedOperation',
      // RFC-349: the stable-id recheck reads through closed query/identity ports.
      'const current = await queries.get(authority, { id: resolved.id })',
      'const identity = await aclIdentity.load(resolved.id)',
      // RFC-285 B5: one helper makes the stale conflict (code + resource field).
      "staleConflictError('mcp'",
      "'resource-operation-superseded'",
    ],
    never: ['loadById: (_db'],
  },
  // RFC-364: seven diagnostic operations belong to the application owner.
  diagnostics: {
    at: 'application/mcps/diagnosticsOperations.ts',
    times: {
      'coordinator.runExclusive': 7,
      'const fresh = await visible(request, resolved.id)': 2,
    },
  },
  aggregate: {
    at: 'application/mcps/mcpApplication.ts',
    times: { 'coordinator.runExclusive': 3 },
  },
  // The raw transport has no mutable-name Promise map.
  rawProbe: {
    at: 'infrastructure/mcpProbe.ts',
    never: [
      [
        /new Map<[^>]*Promise<ProbeResult>/,
        'const inflight = new Map<string, Promise<ProbeResult>>()',
      ],
      'inflight.get(mcp.name)',
    ],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-201 MCP production callsite ratchet', () => {
  test('PUT/delete/rename/probe and generic ACL all use the stable-id coordinator; the raw transport stays without one', () => {
    expect(brokenPlaces(read, LOCKS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
