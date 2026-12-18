// RFC-715 — the real-process kill matrix of the restore operation (design §3). Every case runs the shipped CLI from
// source in a private home: a restore (cold `restore <tarball> --yes`) or a boot (`start`, for a staged restore) is
// stopped at an RFC-398 test checkpoint (`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` barrier) and killed with SIGKILL; then the
// same command is run again (cold) or the daemon is started again (staged) and the outcome is checked: the operation is
// `verified`, the data, config and skills are the backup's, the pointer names the new generation with `previous` set.
// RFC-717: the fixture also holds a running task whose worktree the backup captured (`backup --include-worktrees`);
// every case loses that worktree before the restore and checks that verification rebuilt it completely — including a
// kill inside the worktree step (`restore-worktree-added`, after `git worktree add`, before the captured overlay).
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBackendCliCommand } from './releaseUpgrade/cliCommand'
import { git, mirrorRepository, taskWorktree, worktreeList } from './archiveMemberFixtures'

export interface CliResult {
  readonly code: number | null
  readonly output: string
}

export interface KillMatrixHome {
  readonly root: string
  readonly home: string
  readonly hooks: string
  readonly env: Record<string, string>
}

const ADMIN = { username: 'alice', password: 'Alice-pass-123456' } // gitleaks:allow — the kill matrix's fixture login

export function killMatrixHome(base: Record<string, string>, template?: string): KillMatrixHome {
  const root = mkdtempSync(join(tmpdir(), 'rfc715-kill-'))
  const home = join(root, 'home')
  const hooks = join(root, 'hooks')
  mkdirSync(hooks, { recursive: true })
  if (template !== undefined) cpSync(template, home, { recursive: true })
  else mkdirSync(home, { recursive: true })
  const env: Record<string, string> = {
    ...base,
    AGENT_WORKFLOW_HOME: home,
    AGENT_WORKFLOW_TEST_EPOCH_UPGRADE: hooks,
    LOG_LEVEL: 'info',
  }
  return { root, home, hooks, env }
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) out += decoder.decode(chunk, { stream: true })
  return out
}

export async function cli(
  home: KillMatrixHome,
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<CliResult> {
  const child = Bun.spawn({
    cmd: [...resolveBackendCliCommand({ env: home.env, forceSource: true }), ...args],
    env: home.env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  const output = Promise.all([drain(child.stdout), drain(child.stderr)]).then(([a, b]) => a + b)
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(timeoutMs).then(() => false),
  ])
  if (!exited) {
    child.kill('SIGKILL')
    await child.exited
  }
  return { code: child.exitCode, output: await output }
}

/** Run `args` until it reaches `point`, then SIGKILL it (the barrier never releases). */
export async function killAt(
  home: KillMatrixHome,
  point: string,
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<{ readonly reached: boolean; readonly output: string }> {
  writeFileSync(join(home.hooks, 'barriers.json'), JSON.stringify([point]))
  const child = Bun.spawn({
    cmd: [...resolveBackendCliCommand({ env: home.env, forceSource: true }), ...args],
    env: home.env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  const output = Promise.all([drain(child.stdout), drain(child.stderr)]).then(([a, b]) => a + b)
  const deadline = Date.now() + timeoutMs
  let reached = false
  try {
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(join(home.hooks, `${point}.${child.pid}.reached`))) {
        reached = true
        break
      }
      await Bun.sleep(20)
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
    rmSync(join(home.hooks, 'barriers.json'), { force: true })
  }
  return { reached, output: await output }
}

/** `start --port 0` until it is listening, then `stop` it; returns the daemon's output. */
export async function boot(home: KillMatrixHome, timeoutMs = 120_000): Promise<CliResult> {
  const child = Bun.spawn({
    cmd: [
      ...resolveBackendCliCommand({ env: home.env, forceSource: true }),
      'start',
      '--port',
      '0',
    ],
    env: home.env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  let text = ''
  const decoder = new TextDecoder()
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true })
  }
  const draining = Promise.all([collect(child.stdout), collect(child.stderr)]).catch(
    () => undefined,
  )
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && child.exitCode === null && !/ listening url=/.test(text))
    await Bun.sleep(25)
  if (child.exitCode === null) {
    await cli(home, ['stop'])
    const stopped = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(45_000).then(() => false),
    ])
    if (!stopped) child.kill('SIGKILL')
    await child.exited
  }
  await draining
  return { code: child.exitCode, output: text }
}

export function pointerPayload(home: KillMatrixHome): Record<string, unknown> & {
  generationId: string
  operationId: string | null
  role: string
  previous: { generationId: string } | null
  database: { kind: string; relativePath?: string; profileRef?: string }
} {
  return JSON.parse(readFileSync(join(home.home, 'database-generation.json'), 'utf8')).payload
}

export function restoreOperations(home: KillMatrixHome): Record<string, unknown>[] {
  const root = join(home.home, 'restore-operations')
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => name.startsWith('dbm_restore_'))
    .map((name) => JSON.parse(readFileSync(join(root, name, 'operation.json'), 'utf8')).payload)
}

/**
 * RFC-717 AC-3: what the verified operation's journal says about the worktrees — the cases lose the captured worktree
 * first, so it is rebuilt and nothing is skipped (`worktreesSkipped` is written only when there is a skip).
 */
export function verifiedWorktrees(home: KillMatrixHome) {
  const result = restoreOperations(home).find((operation) => operation.status === 'verified')
    ?.result as { worktreesReconstructed?: number; worktreesSkipped?: unknown } | null | undefined
  return { reconstructed: result?.worktreesReconstructed, skipped: result?.worktreesSkipped }
}

export const retentionOf = (home: KillMatrixHome) =>
  (
    JSON.parse(readFileSync(join(home.home, 'config.json'), 'utf8')) as {
      backupRetentionCount: number
    }
  ).backupRetentionCount

export const skillsOf = (home: KillMatrixHome) =>
  existsSync(join(home.home, 'skills')) ? readdirSync(join(home.home, 'skills')).sort() : []

export function setRetention(home: KillMatrixHome, value: number): void {
  const path = join(home.home, 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  writeFileSync(path, JSON.stringify({ ...config, backupRetentionCount: value }, null, 2))
}

/** RFC-717: the fixture's running task, its mirror and its worktree (outside the home: a restore rebuilds it). */
export const KILL_MATRIX_TASK = '01J717000000000000000000K1'
export interface KillMatrixWorktree {
  readonly taskId: string
  readonly repoPath: string
  readonly branch: string
  readonly path: string
}

/** Seeds the running task's rows into the (stopped) fixture installation; engine-specific (the caller's). */
export type KillMatrixTaskSeed = (
  template: KillMatrixHome,
  worktree: KillMatrixWorktree,
) => Promise<void>

/** The mirror and the task worktree with in-flight work, under the fixture root. */
async function killMatrixWorktree(root: string): Promise<KillMatrixWorktree> {
  const base = join(root, 'fixture-repositories')
  const repoPath = await mirrorRepository(base)
  const worktree = await taskWorktree(base, repoPath, KILL_MATRIX_TASK, 'IN FLIGHT\n')
  return { taskId: KILL_MATRIX_TASK, repoPath, branch: worktree.branch, path: worktree.path }
}

/** The worktree is lost before a restore (removed and unregistered), so verification has to rebuild it. */
export async function loseWorktree(worktree: KillMatrixWorktree): Promise<void> {
  rmSync(worktree.path, { recursive: true, force: true })
  await git(worktree.repoPath, ['worktree', 'prune'])
}

/** The rebuilt worktree is complete — the captured overlay, not a bare checkout — and registered once. */
export async function worktreeRestored(worktree: KillMatrixWorktree): Promise<{
  readonly file: string | null
  readonly untracked: boolean
  readonly dataFiles: number
  readonly registered: number
}> {
  const at = (name: string) => join(worktree.path, name)
  return {
    file: existsSync(at('file.txt')) ? readFileSync(at('file.txt'), 'utf8') : null,
    untracked: existsSync(at('untracked.txt')),
    dataFiles: existsSync(at('data')) ? readdirSync(at('data')).length : 0,
    registered: (await worktreeList(worktree.repoPath)).filter((path) =>
      path.endsWith(`/${worktree.taskId}`),
    ).length,
  }
}
export const WORKTREE_RESTORED = {
  file: 'IN FLIGHT\n',
  untracked: true,
  dataFiles: 8,
  registered: 1,
}

/**
 * The fixture every case copies: an installed home with alice, retention 7 and skill A, its backup, then bob,
 * retention 9 and skill B. RFC-717: with `seedTask`, also a running task whose worktree the backup captures.
 */
export async function buildFixture(
  base: Record<string, string>,
  seedTask?: KillMatrixTaskSeed,
): Promise<{
  readonly template: KillMatrixHome
  readonly backup: string
  readonly worktree: KillMatrixWorktree | null
}> {
  return await buildFixtureIn(killMatrixHome(base), seedTask)
}

/** `buildFixture` in a prepared home (e.g. one whose config selects PostgreSQL before its first start). */
export async function buildFixtureIn(
  template: KillMatrixHome,
  seedTask?: KillMatrixTaskSeed,
): Promise<{
  readonly template: KillMatrixHome
  readonly backup: string
  readonly worktree: KillMatrixWorktree | null
}> {
  const started = await boot(template)
  if (!/ listening url=/.test(started.output))
    throw new Error(`fixture start failed:\n${started.output}`)
  const admin = await cli(template, [
    'user',
    'create',
    '--admin',
    '--username',
    ADMIN.username,
    '--password',
    ADMIN.password,
  ])
  if (admin.code !== 0) throw new Error(`fixture user failed:\n${admin.output}`)
  setRetention(template, 7)
  mkdirSync(join(template.home, 'skills', 'skillA'), { recursive: true })
  writeFileSync(join(template.home, 'skills', 'skillA', 'SKILL.md'), 'a')
  let worktree: KillMatrixWorktree | null = null
  if (seedTask !== undefined) {
    worktree = await killMatrixWorktree(template.root)
    await seedTask(template, worktree)
  }
  const backup = await cli(
    template,
    worktree === null ? ['backup'] : ['backup', '--include-worktrees'],
  )
  if (backup.code !== 0) throw new Error(`fixture backup failed:\n${backup.output}`)
  const path = /backup written: (\S+)/.exec(backup.output)?.[1]
  if (path === undefined) throw new Error(`fixture backup path missing:\n${backup.output}`)
  const archive = join(template.root, 'A.tar.gz')
  cpSync(path, archive)
  rmSync(path)
  const bob = await cli(template, [
    'user',
    'create',
    '--username',
    'bob',
    '--password',
    'Bob-pass-1234567',
  ])
  if (bob.code !== 0) throw new Error(`fixture bob failed:\n${bob.output}`)
  setRetention(template, 9)
  rmSync(join(template.home, 'skills', 'skillA'), { recursive: true })
  mkdirSync(join(template.home, 'skills', 'skillB'), { recursive: true })
  return { template, backup: archive, worktree }
}

/** The kill points of design §3, in protocol order (the provider decides which replacement steps exist). */
export const COLD_KILL_POINTS = [
  'restore-accept-temporary',
  'restore-accepted',
  'restore-stage-copied',
  'restore-staged',
  'restore-after-config-swapped',
  'restore-after-skills-swapped',
  'restore-after-pointer-written',
  'restore-verify-normalized-task-execution',
  // RFC-717: inside the worktree step (after `git worktree add`, before the captured overlay).
  'restore-worktree-added',
  'restore-verified',
] as const
