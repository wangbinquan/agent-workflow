// Pure epoch-1 frozen physical defaults helper (zero PostgreSQL / harness dependencies).
import { frozenEpoch1Registry } from '@/platform/persistence/migration/epoch1/definitions'
import type { DecodedSourceRow } from '@/platform/persistence/migration/sourceTypes'

/** Frozen physical defaults only; inserts always pass through h.write's raw epoch-1 writer. */
export function frozenValues(table: string, overrides: DecodedSourceRow = {}): DecodedSourceRow {
  const definition = frozenEpoch1Registry.tables.find((value) => value.id === table)!
  const values = Object.fromEntries(
    Object.values(definition.columns).map((column) => {
      const value =
        column.default.kind === 'literal'
          ? column.default.value
          : column.nullable
            ? null
            : column.codec === 'bool'
              ? false
              : column.codec === 'enum'
                ? column.enumValues![0]!
                : ['int', 'identity', 'epochMs', 'durationMs', 'seq', 'real'].includes(column.codec)
                  ? 123
                  : column.codec === 'bigint'
                    ? 123n
                    : column.codec === 'bytes'
                      ? new Uint8Array([1])
                      : ['jsonText', 'jsonDoc', 'rawJson'].includes(column.codec)
                        ? '{}'
                        : `fixture-${column.name}`
      return [column.name, value]
    }),
  )
  return {
    ...values,
    ...(table === 'memories' ? { scope_type: 'global', scope_id: null } : {}),
    ...overrides,
  }
}
