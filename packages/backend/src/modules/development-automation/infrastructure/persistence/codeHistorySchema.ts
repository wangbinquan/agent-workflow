// RFC-395 activation: this context declares the live epoch-2 schema directly.
// The persistence owner stays `code-capability/history`: it is part of every published schema-history version (contract
// digest), not a module path. `tests/architecture/tableOwnership.ts` maps it to development-automation.
import { column as c, defineContribution } from '@/platform/persistence/schema/dsl'
import { materializeDrizzle } from '@/platform/persistence/schema/drizzle'
import { historyQuerySchemaContribution } from './codeHistoryQuerySchema'

const historyOwner = defineContribution('code-capability/history')

const codeHistoryArchivesDefinition = historyOwner.table({
  version: 1,
  unique: [
    {
      name: 'code_history_archives_source',
      columns: ['source_generation', 'source_contract', 'source_table'],
      nulls: 'distinct',
    },
  ],
  foreignKeys: [],
  checks: [],
  indexes: [],
  migrationPolicy: 'KEEP',
  id: 'code_history_archives',
  schemaSymbol: 'codeHistoryArchives',
  retention: {
    class: 'owner-managed-business',
    rule: 'Retain as live business or recovery state until the owning bounded context approves a replacement contract.',
  },
  columns: {
    id: c.id('id', { primary: true }),
    formatVersion: c.int('format_version'),
    sourceContract: c.text('source_contract'),
    sourceGeneration: c.id('source_generation'),
    sourceTable: c.text('source_table'),
    rowCount: c.int('row_count'),
    rootDigest: c.text('root_digest'),
    createdAt: c.epochMs('created_at'),
    contentRefJson: c.jsonText('content_ref_json', {
      document: { kind: 'content-ref', version: 1, inlineBytesColumn: 'content_inline_bytes' },
    }),
    contentInlineBytes: c.bytes('content_inline_bytes', { nullable: true }),
  },
  primaryKey: ['id'],
  migrationKey: ['id'],
})

export const codeHistoryArchives = materializeDrizzle(codeHistoryArchivesDefinition).table

const codeHistoryIdIndexDefinition = historyOwner.table({
  version: 1,
  unique: [],
  foreignKeys: [
    {
      name: 'code_history_id_index_archive_fk',
      columns: ['archive_id'],
      foreignTable: 'code_history_archives',
      foreignColumns: ['id'],
      onDelete: 'no action',
      onUpdate: 'no action',
      lifecycle: 'The package remains addressable while any original-ID lookup refers to it.',
    },
  ],
  checks: [],
  indexes: [
    {
      name: 'code_history_id_index_archive',
      unique: false,
      nulls: 'distinct',
      columns: [
        { kind: 'column', name: 'archive_id' },
        { kind: 'column', name: 'record_ordinal' },
      ],
      where: null,
    },
  ],
  migrationPolicy: 'KEEP',
  id: 'code_history_id_index',
  schemaSymbol: 'codeHistoryIdIndex',
  retention: {
    class: 'owner-managed-business',
    rule: 'Retain as live business or recovery state until the owning bounded context approves a replacement contract.',
  },
  columns: {
    sourceTable: c.text('source_table'),
    originalId: c.id('original_id'),
    sourceContract: c.text('source_contract'),
    archiveId: c.id('archive_id'),
    originalKeyJson: c.jsonText('original_key_json'),
    recordOrdinal: c.int('record_ordinal'),
  },
  primaryKey: ['source_table', 'original_id', 'source_contract'],
  migrationKey: ['source_table', 'original_id', 'source_contract'],
})

export const codeHistoryIdIndex = materializeDrizzle(codeHistoryIdIndexDefinition).table

export const codeHistorySchemaContribution = {
  owner: 'code-capability/history',
  version: 1,
  tables: [
    codeHistoryArchivesDefinition,
    codeHistoryIdIndexDefinition,
    ...historyQuerySchemaContribution.tables,
  ],
} as const
