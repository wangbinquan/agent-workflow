// RFC-733 design §1.3 — where a backend file may offer the names of another file again. RFC-734 holds whole files to it, RFC-735
// single names.

/** Where a name of another file may be offered again: a contract, an assembly, or this module's name for a foreign contract. */
export const FORWARDING_PLACES: readonly RegExp[] = [
  /^modules\/[^/]+\/public\//,
  /^modules\/[^/]+\/application\/(?:ports|adapters)\//,
  /^(?:modules|platform)\/[^/]+\/composition(?:\.ts$|\/)/,
]
export const NAMED_FORWARDING_FILES: Readonly<Record<string, string>> = {
  'platform/persistence/persistenceDb.ts':
    'the one name of the two handle types (`PersistenceDb`, `PersistenceTx`) that every module reads; `querySurface.ts` beside it derives them from the drivers',
  'platform/persistence/migration/legacy/schemaContract.ts':
    'the frozen surface of the released migration chain: it changes with no refactoring',
}
