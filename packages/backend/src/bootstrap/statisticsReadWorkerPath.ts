// RFC-633 D6 — the path of the statistics read Worker's entry; side-effect-free, safe to import from the main thread.
declare const AW_COMPILED_BUILD: boolean | undefined

/**
 * `new Worker(...)` is not followed by the bundler, so the entry is an extra entry of the single binary, registered in
 * four places that must name the same file (docs/dev-gotchas.md "四处同改"): `scripts/build-binary.ts` `WORKER_ENTRIES`,
 * the compiled path here (relative to the entries' common root `src/`), the source URL here (relative to this file), and
 * `tests/architecture/rfc294Gates.ts` `BINARY_ENTRIES`.
 */
export const STATISTICS_READ_WORKER_ENTRY =
  typeof AW_COMPILED_BUILD === 'boolean' && AW_COMPILED_BUILD
    ? './bootstrap/statisticsReadWorker.ts'
    : new URL('./statisticsReadWorker.ts', import.meta.url).href
