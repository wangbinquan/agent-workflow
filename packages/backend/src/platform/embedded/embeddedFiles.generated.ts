// P-5-05 single-binary embed table.
//
// In dev this file is a stub — the backend reads frontend dist and migrations
// from the filesystem (paths.migrationsDir + the vite dev server). During a
// binary build `scripts/build-binary.ts` replaces it in memory with `import …
// with { type: 'file' }` statements for every embedded asset, so the compiled
// binary ships all of them inside its executable. Keep the stub committed so
// dev/typecheck/lint never fail because the file is missing.
//
// RFC-734: those statements name files of several owners (the web page, the
// migrations, runtime-management's OpenCode plugin scripts, the grammars). They
// take a path, not code: the one exception to "platform names no module".

export const IS_EMBEDDED = false

/**
 * Bundled, self-contained launcher source used by the Windows standalone
 * executable. The binary build replaces this stub in memory; source execution
 * keeps using managedProcessLauncher.ts directly.
 */
export const MANAGED_PROCESS_LAUNCHER_SOURCE = ''

/**
 * Bundled, self-contained Git credential helper source for compiled Windows.
 * The binary build replaces this stub in memory; source execution continues to
 * invoke main.ts's hidden subcommand directly.
 */
export const GIT_CREDENTIAL_HELPER_SOURCE = ''

/** url-path -> embedded file path (resolves to a /$bunfs/... path at runtime). */
export const FRONTEND_FILES: Record<string, string> = {}

/** migrations-rel-path -> embedded file path. */
export const MIGRATION_FILES: Record<string, string> = {}

/** Content digest of the complete embedded SQLite migration history. */
export const SQLITE_MIGRATION_BUNDLE_DIGEST = ''

/** Epoch-2 schema-history artifact name -> embedded file path. */
export const SCHEMA_HISTORY_FILES: Record<string, string> = {}

/** PostgreSQL migrations-rel-path -> embedded file path. */
export const POSTGRESQL_MIGRATION_FILES: Record<string, string> = {}

/** Content digest of the complete embedded PostgreSQL migration history. */
export const POSTGRESQL_MIGRATION_BUNDLE_DIGEST = ''

/**
 * RFC-029: opencode plugin asset table. Each entry maps a filename (no
 * path) to the embedded `/$bunfs/...` path at runtime. The runner copies
 * these into per-run dirs so opencode child processes can load them via
 * inline OPENCODE_CONFIG_CONTENT.plugin file:// URLs. In dev this stays
 * empty (the runner reads the source tree directly).
 */
export const PLUGIN_FILES: Record<string, string> = {}

/**
 * RFC-083: tree-sitter grammar + runtime wasm table for the structural-diff
 * engine. Keyed by basename (e.g. `tree-sitter-python.wasm`,
 * `tree-sitter.wasm`) → embedded `/$bunfs/...` path. In dev this stays empty
 * and `modules/workspace-insight/engine/lang/grammars.ts` resolves the wasms from
 * node_modules instead.
 */
export const GRAMMAR_FILES: Record<string, string> = {}
