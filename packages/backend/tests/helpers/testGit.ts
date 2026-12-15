// RFC-705 T2d: Audited git-only asynchronous subprocess helper for backend shared batch pools.
//
// Strictly spawns the literal `'git'` binary (never arbitrary commands), enforces timeout +
// SIGKILL reaping so a wedged child cannot hang a shared batch, and rejects `--global` /
// `--system` flags at runtime so shared tests can never mutate host git config.
import { nonInteractiveGitEnv } from '../../src/platform/execution/local/gitProcess'

const DEFAULT_ERROR_OUTPUT_LIMIT = 4_096
const TIMED_OUT = Symbol('timed-out')

export interface TestGitOptions {
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
  /**
   * When true, inherits `process.env` instead of stripping config via `nonInteractiveGitEnv()`.
   * Only for tests that intentionally scope `GIT_CONFIG_GLOBAL` via `useScopedEnv()`.
   */
  readonly inheritEnv?: boolean
}

function assertSafeTestGitArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (
      arg === '--global' ||
      arg === '--system' ||
      arg.startsWith('--global=') ||
      arg.startsWith('--system=')
    ) {
      throw new Error(`testGit refuses host-mutating git flag: ${arg}`)
    }
  }
}

async function spawnTestGit(
  args: readonly string[],
  timeoutMs: number,
  options?: TestGitOptions,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  assertSafeTestGitArgs(args)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`git fixture timeout must be positive: ${timeoutMs}`)
  }

  const env = options?.env ?? (options?.inheritEnv ? process.env : nonInteractiveGitEnv())
  const proc = Bun.spawn({
    cmd: ['git', ...args],
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdoutPromise = new Response(proc.stdout).text()
  const stderrPromise = new Response(proc.stderr).text()
  const completed = Promise.all([stdoutPromise, stderrPromise, proc.exited])
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs)
  })

  try {
    const outcome = await Promise.race([completed, deadline])
    if (outcome === TIMED_OUT) {
      proc.kill('SIGKILL')
      await proc.exited
      await Promise.allSettled([stdoutPromise, stderrPromise])
      throw new Error(`git fixture command timed out after ${timeoutMs}ms`)
    }
    const [stdout, stderr, exitCode] = outcome
    return { stdout, stderr, exitCode }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function runTestGit(
  args: readonly string[],
  timeoutMs: number,
  options?: TestGitOptions,
): Promise<string> {
  const { stdout, stderr, exitCode } = await spawnTestGit(args, timeoutMs, options)
  if (exitCode !== 0) {
    const detail = stderr.trim().slice(0, DEFAULT_ERROR_OUTPUT_LIMIT)
    throw new Error(
      `git fixture command exited with code ${exitCode}${detail === '' ? '' : `: ${detail}`}`,
    )
  }
  return stdout
}

export async function runTestGitStatus(
  args: readonly string[],
  timeoutMs: number,
  options?: TestGitOptions,
): Promise<number> {
  const { exitCode } = await spawnTestGit(args, timeoutMs, options)
  return exitCode
}
