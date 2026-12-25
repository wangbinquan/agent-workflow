declare const AW_COMPILED_BUILD: boolean | undefined

/**
 * The path a Worker is opened by. In source execution an absolute file URL is reliable. In a standalone Bun executable the
 * Worker is a separately bundled entry and MUST be opened by its entry name, relative to the entries' common root `src/`:
 * `new URL(...).href` gives an absolute `/$bunfs/root` URL that Bun cannot map back to that entry, and every release binary
 * then degrades with ModuleNotFound although every source-level Worker test passes.
 *
 * The caller writes `new URL('./x.ts', import.meta.url)` itself: `scripts/build-binary.ts` `WORKER_ENTRIES` and the
 * architecture guards name the same files, and find them by that form.
 */
export function workerEntry(input: {
  readonly compiled: `./${string}.ts`
  readonly source: URL
}): string {
  return typeof AW_COMPILED_BUILD === 'boolean' && AW_COMPILED_BUILD
    ? input.compiled
    : input.source.href
}
