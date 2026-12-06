// RFC-661 (RFC-294 S19; review-2026-12-06 F30, R21): what an S17 batch guard asserts about the crossings it closed,
// without a corpus scan of its own.
//
// The rfc317 table-ownership gate scans the backend corpus once: the live crossings equal the module ledger, and the
// opening snapshot equals the ledger. A batch key that is absent from the ledger is therefore not a live crossing
// anywhere. A batch guard checks that absence, reads only the files it changed (each consumer references none of the
// tables, each owner crosses nothing) and runs its negative control on those files alone — the crossing scanner works
// file by file, so the probes are reported exactly as a corpus scan would report them.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import moduleDebt from '../fixtures/rfc395-module-table-ownership-debt.json'
import { sourceUnit, tableOwnershipCrossings, type SourceUnit } from '../architecture/census'
import { referencedPersistenceTables } from '../architecture/tableOwnership'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
export const MODULES = 'packages/backend/src/modules/'

export const crossingKey = (entry: { readonly table: string; readonly file: string }): string =>
  `${entry.table}|${entry.file}`

/** The module ledger's keys (the rfc317 gate equates them with the live crossings). */
export const MODULE_LEDGER_KEYS: ReadonlySet<string> = new Set(moduleDebt.entries.map(crossingKey))

/** One module file, parsed alone (`file` is relative to `src/modules/`). */
export function moduleUnit(file: string): SourceUnit {
  return sourceUnit(MODULES + file, readFileSync(resolve(REPO_ROOT, MODULES, file), 'utf8'))
}

/** The live registry's tables a unit references. */
export function referencedTables(unit: SourceUnit): readonly string[] {
  return referencedPersistenceTables(unit, persistenceSchema.tables)
}

/** The crossings among the given units only, as `table|file` keys. */
export function crossingsIn(units: readonly SourceUnit[]): string[] {
  return tableOwnershipCrossings({
    units,
    tables: persistenceSchema.tables.map((table) => table.schemaSymbol),
    owners: Object.fromEntries(
      persistenceSchema.tables.map((table) => [table.schemaSymbol, table.owner]),
    ),
    tableIds: Object.fromEntries(
      persistenceSchema.tables.map((table) => [table.schemaSymbol, table.id]),
    ),
  }).map(crossingKey)
}
