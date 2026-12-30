// RFC-746 B: what the upgrade that adds `memories.reference_memory_id` must not lose.
//
// There are two ways into the new schema. A database of v0.20.0 or later takes the steps between the versions, and its table
// gets an empty column. The other is the converter of v0.19.2 and older, which goes row by row and sets a row aside that leaves
// one column of the target open: without a value for the new column every memory was set aside, and the upgrade still reported
// success. No installation reaches the converter any more (RFC-749); as long as it is in the program it has to stay right. The
// release matrix (`release-upgrade-matrix-*`) runs both ways on the released samples, which hold one approved memory. Here is
// one memory of every kind.
//
// The version is found by what it adds, not by its number: when another version lands first, this one is generated again.
import { expect, test } from 'bun:test'
import { QUARANTINED_FUSION_SKILL_ID } from '@agent-workflow/shared'
import { persistenceHistory } from '@/bootstrap/persistenceHead'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { conversion as fusionConversion } from '@/modules/knowledge-evolution/infrastructure/migration/fusionProvenanceRule'
import { conversion as memoryConversion } from '@/modules/memory/infrastructure/migration/legacyBootMemoryRule'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { runConversion } from '@/platform/persistence/migration/conversion/engine'
import { memoryIds } from '@/platform/persistence/migration/conversion/generic/references'
import type { DecodedSourceRow } from '@/platform/persistence/migration/sourceTypes'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { admitHistory } from '@/platform/persistence/schema/history/admission'
import {
  applyHistoryVersions,
  installHistoryHead,
} from '@/platform/persistence/schema/history/apply'
import { parameters } from '@/platform/persistence/schema/history/connection'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
import { describeR2Providers, type R2Harness } from './helpers/rfc395R2Harness'
import { frozenValues } from './helpers/rfc395V2/frozenValues'
import { describeV2Providers } from './helpers/rfc395V2Harness'
import { V2MemorySink } from './helpers/rfc395V2MemorySink'

const COLUMN = 'reference_memory_id'
const TIMEOUT = 180_000

/** One memory of every kind; `replaced` is pointed back at `in-use` afterwards, because each names the other. */
const KINDS: readonly DecodedSourceRow[] = [
  { id: 'replaced', status: 'superseded' },
  { id: 'in-use', status: 'approved', supersedes_id: 'replaced' },
  { id: 'of-an-agent', status: 'approved', scope_type: 'agent', scope_id: 'agent-a' },
  {
    id: 'waiting',
    status: 'candidate',
    source_kind: 'clarify',
    distill_job_id: 'job',
    distill_action: 'update_of',
  },
  { id: 'turned-down', status: 'rejected', distill_action: 'duplicate_of' },
  { id: 'put-away', status: 'archived', scope_type: 'repo', scope_id: 'repo-a' },
  {
    id: 'in-a-skill',
    status: 'fused',
    fused_into_skill: 'style',
    fused_into_skill_id: QUARANTINED_FUSION_SKILL_ID,
    fused_into_skill_version: 2,
    fused_at: 5,
  },
]
const MEMORIES = KINDS.map((memory) => frozenValues('memories', memory))
const POINT_BACK = "SET superseded_by_id = 'in-use' WHERE id = 'replaced'"

const byId = (rows: readonly Readonly<Record<string, unknown>>[]) =>
  [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))

function session(h: R2Harness) {
  return h.provider === 'sqlite' ? sqliteHistorySession(h.sqlite) : postgresqlHistorySession(h.pool)
}

async function insertMemory(h: R2Harness, values: Readonly<Record<string, unknown>>) {
  const names = Object.keys(values)
  await h.native.execute(
    `INSERT INTO ${h.table('memories')} (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${parameters(h.native, names.length)})`,
    Object.values(values),
  )
}

describeR2Providers('RFC-746 — the step from the version before', (h) => {
  test(
    'every memory keeps every value, gets an empty reference, and still points at the others',
    async () => {
      const history = persistenceHistory()
      const at = history.findIndex(
        ({ contract: { edge } }) =>
          edge?.kind === 'add-column' && edge.tableId === 'memories' && edge.column === COLUMN,
      )
      const before = history[at - 1]!
      const after = history[at]!
      await h.installFixture(`${before[h.provider].digest}:rfc746`, () =>
        installHistoryHead(session(h), {
          version: before,
          generationId: h.provider === 'postgresql' ? h.runtime.generationId : 'rfc746-upgrade',
          installPath: 'test-baseline',
          metaTables: EPOCH2_META_TABLES,
          now: () => 1,
        }),
      )
      for (const memory of MEMORIES) await insertMemory(h, memory)
      await h.native.execute(`UPDATE ${h.table('memories')} ${POINT_BACK}`)
      const read = async () => byId(await h.native.execute(`SELECT * FROM ${h.table('memories')}`))
      const stored = await read()
      expect(stored).toHaveLength(MEMORIES.length)

      expect(
        await applyHistoryVersions(session(h), {
          versions: [after],
          metaTables: EPOCH2_META_TABLES,
        }),
      ).toBeTrue()
      expect(await read()).toEqual(stored.map((row) => ({ ...row, [COLUMN]: null })))
      // What a start checks: the tables on this server are the ones the version describes.
      const admitted = await admitHistory(session(h), {
        binary: after,
        metaTables: EPOCH2_META_TABLES,
        catalogCache: persistenceSchemaBinding.history.catalogCache!(),
      })
      expect(admitted.contract.version).toBe(after.contract.version)

      // The reference has no foreign key: it may name a memory that was never here, and it stays when the one it names is
      // deleted. The pointers between memories do have one, also after SQLite has rebuilt the table.
      const candidate = { status: 'candidate', distill_action: 'conflict_with' }
      await insertMemory(h, {
        ...frozenValues('memories', { ...candidate, id: 'names-one' }),
        [COLUMN]: 'in-use',
      })
      await insertMemory(h, {
        ...frozenValues('memories', { ...candidate, id: 'names-none' }),
        [COLUMN]: 'never-was',
      })
      await h.native.execute(`DELETE FROM ${h.table('memories')} WHERE id = 'in-use'`)
      const left = new Map((await read()).map((row) => [row.id, row]))
      expect(left.get('names-one')![COLUMN]).toBe('in-use')
      expect(left.get('names-none')![COLUMN]).toBe('never-was')
      expect(left.get('replaced')!.superseded_by_id).toBeNull()
    },
    TIMEOUT,
  )
})

describeV2Providers(
  'RFC-746 — the conversion of a database of v0.19.2 or older',
  (h) => {
    test(
      'every memory arrives with every value and an empty reference; none is set aside',
      async () => {
        await h.install()
        await h.write('memories', MEMORIES)
        await h.sourceHarness.native.execute(
          `UPDATE ${h.sourceHarness.table('memories')} ${POINT_BACK}`,
        )
        // The rules of a real conversion, in the mode a first start ran it in.
        const input = await h.input(
          [fusionConversion, memoryConversion, { rules: [], validators: [], lookups: [memoryIds] }],
          { resolution: 'automatic' },
        )
        try {
          const originals = (await input.source.readChunk('memories', null, 100)).decodedRows
          expect(originals).toHaveLength(MEMORIES.length)
          const sink = new V2MemorySink()
          const summary = await runConversion(input, sink)
          expect(summary.status).toBe('converted')
          expect(summary.resolutions?.setAside).toEqual({ total: 0, rows: [] })
          expect(byId(sink.rows('memories'))).toEqual(
            byId(originals.map((row) => ({ ...row, [COLUMN]: null }))),
          )
        } finally {
          await input.source.close()
        }
      },
      TIMEOUT,
    )
  },
  { initialSourceVersion: 'head' },
)
