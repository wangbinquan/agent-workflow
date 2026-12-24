import { delimiter, join } from 'node:path'

/** The programs the runtime drivers start when no path is configured. */
const PROGRAMS = ['opencode', 'claude'] as const

export const REFUSED_MODEL_RUNTIMES = join(
  import.meta.dir,
  '..',
  'fixtures',
  'refused-model-runtimes',
)

/**
 * The search path for a test process: where a model runtime is installed, a stand-in goes before it that answers `--version`
 * through the real one and refuses everything else. A test that composes the daemon and leaves the runtime at its default
 * would otherwise open sessions with the account of whoever runs the tests. A machine without such a program keeps its path
 * as it is, so a missing program is still missing there. Windows starts programs by extension and is left alone.
 */
export function withoutInstalledModelRuntimes(path: string): string {
  if (process.platform === 'win32' || path.split(delimiter)[0] === REFUSED_MODEL_RUNTIMES)
    return path
  return PROGRAMS.some((name) => Bun.which(name, { PATH: path }) !== null)
    ? `${REFUSED_MODEL_RUNTIMES}${delimiter}${path}`
    : path
}
