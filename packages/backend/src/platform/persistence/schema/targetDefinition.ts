// NULL-semantics metadata of the target schema; migration lookup stays explicit.
import type { TableDefinition } from './contribution'
import type { SchemaRegistry } from './registry'

/** Compile owner-declared NULL semantics; the contribution retains the original table identity. */
export function resolveColumnUniqueNulls<D extends TableDefinition>(
  registry: SchemaRegistry,
  table: D,
): D {
  const rules = registry.contributions
    .flatMap((contribution) =>
      contribution.owner === table.owner ? (contribution.columnUniqueNulls ?? []) : [],
    )
    .filter((rule) => rule.table === table.id)
  const indexRules = registry.contributions
    .flatMap((contribution) =>
      contribution.owner === table.owner ? (contribution.indexUniqueNulls ?? []) : [],
    )
    .filter((rule) => rule.table === table.id)
  if (!rules.length && !indexRules.length) return table
  return {
    ...table,
    indexes: table.indexes.map((index) => {
      const rule = indexRules.find((rule) => rule.index === index.name)
      return rule ? { ...index, nulls: rule.nulls } : index
    }),
    columns: Object.fromEntries(
      Object.entries(table.columns).map(([property, column]) => {
        const rule = rules.find((rule) => rule.column === column.name)
        return [property, rule ? { ...column, uniqueNulls: rule.nulls } : column]
      }),
    ),
  } as D
}
