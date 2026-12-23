// RFC-395 U-5: runtime-only code-history@1 decoding, independent of the source reader.
import { z } from 'zod'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  CODE_HISTORY_TABLES,
  CodeHistoryReadError,
  type CodeHistoryArchiveIdentity,
  type CodeHistoryRecord,
  type CodeHistorySource,
  type CodeHistoryTable,
  type CodeHistoryValue,
} from '../../domain/code-history/codeHistoryPackage'

const cellSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('null') }),
  z.strictObject({ type: z.literal('boolean'), value: z.boolean() }),
  z.strictObject({ type: z.literal('integer'), value: z.string().regex(/^-?(?:0|[1-9][0-9]*)$/) }),
  z.strictObject({
    type: z.literal('real'),
    value: z.string().refine((v) => v.length > 0 && Number.isFinite(Number(v))),
  }),
  z.strictObject({ type: z.literal('text'), value: z.string() }),
  z.strictObject({
    type: z.literal('bytes'),
    value: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  }),
])
const keySchema = z.array(cellSchema).min(1)
const packageSchema = z.strictObject({
  format: z.literal('code-history@1'),
  sourceGeneration: z.string(),
  sourceContract: z.string(),
  table: z.enum(CODE_HISTORY_TABLES),
  records: z.array(
    z.strictObject({
      key: keySchema,
      canonical: z.strictObject({ key: keySchema, values: z.array(cellSchema) }),
      raw: z.json(),
    }),
  ),
})
type Cell = z.infer<typeof cellSchema>

function decodeCell(cell: Cell): CodeHistoryValue {
  switch (cell.type) {
    case 'null':
      return null
    case 'text':
    case 'boolean':
      return cell.value
    case 'real':
      return Number(cell.value)
    case 'integer': {
      const value = BigInt(cell.value)
      return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value)
        : value
    }
    case 'bytes':
      return Uint8Array.from(Buffer.from(cell.value, 'base64'))
  }
}

const storedRecordSchema = z.strictObject({
  version: z.literal(1),
  key: keySchema,
  values: z.array(z.tuple([z.string(), cellSchema])),
  raw: z.json(),
})

/** A single derived record preserves canonical value types without reopening its source package. */
export function encodeStoredCodeHistoryRecord(record: CodeHistoryRecord): string {
  const cell = (value: CodeHistoryValue): Cell => {
    if (value === null) return { type: 'null' }
    if (typeof value === 'string') return { type: 'text', value }
    if (typeof value === 'boolean') return { type: 'boolean', value }
    if (typeof value === 'bigint') return { type: 'integer', value: value.toString() }
    if (typeof value === 'number')
      return {
        type: Number.isSafeInteger(value) && !Object.is(value, -0) ? 'integer' : 'real',
        value: Object.is(value, -0) ? '-0' : String(value),
      }
    return { type: 'bytes', value: Buffer.from(value).toString('base64') }
  }
  return JSON.stringify({
    version: 1,
    key: record.key,
    values: Object.entries(record.row).map(([name, value]) => [name, cell(value)]),
    raw: record.raw,
  })
}

export function decodeStoredCodeHistoryRecord(
  payload: string,
  table: CodeHistoryTable,
  source: CodeHistorySource,
): CodeHistoryRecord {
  try {
    const record = storedRecordSchema.parse(JSON.parse(payload))
    const definitions = source.contract.tables.filter((definition) => definition.id === table)
    if (definitions.length !== 1) throw new Error('source table definition is unavailable')
    const definition = definitions[0]!
    const columns = definition.columns.map((column) => column.name)
    if (
      new Set(columns).size !== columns.length ||
      definition.migrationKey.length === 0 ||
      definition.migrationKey.some((name) => !columns.includes(name))
    )
      throw new Error('source table definition is invalid')
    const byName = new Map(record.values)
    if (
      byName.size !== record.values.length ||
      record.values.length !== columns.length ||
      columns.some((name) => !byName.has(name))
    )
      throw new Error('canonical columns do not match the source table')
    const actualKey = definition.migrationKey.map((name) => byName.get(name)!)
    if (canonicalSchemaJson(actualKey) !== canonicalSchemaJson(record.key))
      throw new Error('canonical values do not match the record key')
    return {
      key: record.key,
      row: Object.fromEntries(record.values.map(([name, value]) => [name, decodeCell(value)])),
      raw: record.raw,
    }
  } catch (error) {
    throw new CodeHistoryReadError('code-history-query-index-invalid', String(error))
  }
}

export function codeHistoryOriginalId(table: string, key: CodeHistoryRecord['key']): string {
  return key.length === 1 && key[0]!.type === 'text'
    ? key[0]!.value
    : `mk1:${canonicalSchemaJson([table, key])}`
}

export function decodeCodeHistoryPackage(
  bytes: Uint8Array,
  archive: CodeHistoryArchiveIdentity,
  source: CodeHistorySource,
): readonly CodeHistoryRecord[] {
  const fail = (code: string): never => {
    throw new CodeHistoryReadError(code, archive.sourceTable)
  }
  if (archive.formatVersion !== 1) fail('code-history-format-unsupported')
  if (archive.rootDigest !== `sha256:${sha256Hex(bytes)}`) fail('code-history-digest-mismatch')
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return fail('code-history-package-invalid')
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'format' in value &&
    value.format !== 'code-history@1'
  )
    fail('code-history-format-unsupported')
  const parsed = packageSchema.safeParse(value)
  if (!parsed.success) return fail('code-history-package-invalid')
  const pkg = parsed.data
  if (
    archive.sourceGeneration !== source.sourceGeneration ||
    archive.sourceContract !== source.contract.digest ||
    pkg.sourceGeneration !== archive.sourceGeneration ||
    pkg.sourceContract !== archive.sourceContract ||
    pkg.table !== archive.sourceTable
  )
    fail('code-history-source-mismatch')
  if (
    !Number.isSafeInteger(archive.rowCount) ||
    archive.rowCount < 0 ||
    pkg.records.length !== archive.rowCount
  )
    fail('code-history-row-count-mismatch')
  const definitions = source.contract.tables.filter((table) => table.id === pkg.table)
  // PostgreSQL's originally absent tables have an explicit zero-row artifact.
  if (definitions.length === 0 && pkg.records.length === 0) return []
  if (definitions.length !== 1) return fail('code-history-contract-unsupported')
  const definition = definitions[0]!
  const columns = definition.columns.map((column) => column.name)
  if (
    new Set(columns).size !== columns.length ||
    definition.migrationKey.length === 0 ||
    definition.migrationKey.some((column) => !columns.includes(column))
  )
    fail('code-history-contract-unsupported')
  const keys = new Set<string>()
  return pkg.records.map((record) => {
    const encodedKey = canonicalSchemaJson(record.key)
    if (
      record.canonical.values.length !== columns.length ||
      canonicalSchemaJson(record.canonical.key) !== encodedKey ||
      keys.has(encodedKey)
    )
      fail('code-history-record-invalid')
    const actualKey = definition.migrationKey.map(
      (name) => record.canonical.values[columns.indexOf(name)]!,
    )
    if (canonicalSchemaJson(actualKey) !== encodedKey) fail('code-history-key-mismatch')
    keys.add(encodedKey)
    return {
      key: record.key,
      row: Object.fromEntries(
        columns.map((name, index) => [name, decodeCell(record.canonical.values[index]!)]),
      ),
      raw: record.raw,
    }
  })
}
