// RFC-691 T1c / T1a: Pure CLI & mock-opencode binary path resolution without child_process / Bun.spawn.
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from '../../../../../scripts/release-upgrade/lib/io'

const main = join(REPO_ROOT, 'packages/backend/src/main.ts')
export const BACKEND_CLI_BINARY_ENV = 'AW_BACKEND_CLI_BINARY'
export const RELEASE_MOCK_OPENCODE_BINARY_ENV = 'AW_RELEASE_MOCK_OPENCODE_BINARY'

/**
 * RFC-690 P1-8 / P1-10: Use a pre-compiled `IS_EMBEDDED=true` backend CLI binary when
 * `AW_BACKEND_CLI_BINARY` points to an existing file, eliminating cold Bun TS transpilation on
 * every matrix daemon / doctor / resume child process.
 *
 * Fail-closed guard: whenever `forceSource` is true OR `AW_RELEASE_UPGRADE_START_INPUT` is set
 * (the `AW_RELEASE_UPGRADE_MODE=start` preload harness in `startMode.ts`), ALWAYS run from
 * source (`bun run packages/backend/src/main.ts`) so `bunfig.toml` `startPreload.ts` executes.
 */
export function resolveBackendCliCommand(
  options: {
    readonly forceSource?: boolean
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
): readonly [string, ...string[]] {
  const sourceEnv = options.env ?? globalThis.process.env
  if (
    options.forceSource === true ||
    sourceEnv.AW_RELEASE_UPGRADE_START_INPUT !== undefined ||
    globalThis.process.env.AW_RELEASE_UPGRADE_START_INPUT !== undefined
  ) {
    return [globalThis.process.execPath, 'run', main]
  }
  const configured = sourceEnv[BACKEND_CLI_BINARY_ENV]?.trim() ?? ''
  if (configured.length > 0 && existsSync(configured)) {
    return [configured]
  }
  return [globalThis.process.execPath, 'run', main]
}

/**
 * RFC-691 T1a: Resolve a pre-compiled read-only `matrix-opencode` binary path when
 * `AW_RELEASE_MOCK_OPENCODE_BINARY` points to an existing regular executable file.
 * Returns `null` (falling back to local compilation) if unset, missing, non-file, or non-executable.
 */
export function resolveReleaseMockOpencodeBinary(
  env: Readonly<Record<string, string | undefined>> = globalThis.process.env,
): string | null {
  const configured = env[RELEASE_MOCK_OPENCODE_BINARY_ENV]?.trim() ?? ''
  if (configured.length === 0) return null
  try {
    const stat = statSync(configured)
    if (!stat.isFile() || stat.size <= 0) return null
    if (process.platform !== 'win32') {
      accessSync(configured, constants.X_OK)
    }
    return configured
  } catch {
    return null
  }
}
