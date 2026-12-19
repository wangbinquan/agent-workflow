// RFC-716 AC-5 / AC-7 (real processes; migration tier; needs an older checkout) — the documented downgrade rollback
// still works on the archives this release writes (research P9): an older binary installs a home; this binary upgrades
// it and writes the pre-migration copy through the new publication (staging, read-back, receipt beside it, an attempt
// directory); the older binary restores that copy with `--yes --no-migrate` (ignoring the sidecar receipt and the hidden
// directories) and starts again. The older binary is an operator-provided checkout:
// `AW_TEST_OLDER_BACKEND_MAIN=<checkout>/packages/backend/src/main.ts` (with its dependencies installed); without it the
// case is skipped (it cannot be built from this tree).
// RFC-723 H5: this release's restore journals record the accepting request (`request`). A release older than RFC-715 does
// not read `restore-operations/` at all, so the same documented downgrade works with an open restore operation of this
// release on disk (a binary built between RFC-715 and RFC-723 — never released — refuses every journal carrying the
// field, open or ended: docs/release-upgrade-rollback.md §3e).
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'

setDefaultTimeout(600_000)

const olderMain = process.env.AW_TEST_OLDER_BACKEND_MAIN
const realTest = olderMain !== undefined && existsSync(olderMain) ? test : test.skip
const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) out += decoder.decode(chunk, { stream: true })
  return out
}

function env(home: string): Record<string, string> {
  const base: Record<string, string> = { ...(process.env as Record<string, string>) }
  delete base.AGENT_WORKFLOW_TEST_EPOCH_UPGRADE
  return { ...base, AGENT_WORKFLOW_HOME: home, LOG_LEVEL: 'info' }
}

async function run(
  cmd: readonly string[],
  home: string,
): Promise<{ readonly code: number | null; readonly output: string }> {
  const child = Bun.spawn({ cmd: [...cmd], env: env(home), stdout: 'pipe', stderr: 'pipe' })
  const output = Promise.all([drain(child.stdout), drain(child.stderr)]).then(([a, b]) => a + b)
  await child.exited
  return { code: child.exitCode, output: await output }
}

/** `start --port 0` until it listens, then `stop` it. */
async function boot(main: readonly string[], home: string): Promise<string> {
  const child = Bun.spawn({
    cmd: [...main, 'start', '--port', '0'],
    env: env(home),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let text = ''
  const decoder = new TextDecoder()
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true })
  }
  const draining = Promise.all([collect(child.stdout), collect(child.stderr)]).catch(
    () => undefined,
  )
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline && child.exitCode === null && !/ listening url=/.test(text))
    await Bun.sleep(50)
  if (child.exitCode === null) {
    await run([...main, 'stop'], home)
    await Promise.race([child.exited, Bun.sleep(45_000)])
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
  }
  await draining
  return text
}

realTest(
  "an older binary restores this release's pre-migration copy with --no-migrate and starts",
  async () => {
    const older = [process.execPath, 'run', olderMain!] as const
    const current = resolveBackendCliCommand({ forceSource: true })
    const root = mkdtempSync(join(tmpdir(), 'rfc716-downgrade-'))
    roots.push(root)
    const home = join(root, 'home')
    // 1. The older binary installs the home (its epoch-2 history head).
    expect(await boot(older, home)).toMatch(/ listening url=/)
    const user = await run(
      [
        ...older,
        'user',
        'create',
        '--admin',
        '--username',
        'alice',
        '--password',
        'Alice-pass-123456',
      ], // gitleaks:allow
      home,
    )
    expect(user.code).toBe(0)
    // 2. This binary upgrades it: the pre-migration copy is published with a receipt.
    expect(await boot(current, home)).toMatch(/ listening url=/)
    const backups = join(home, 'backups')
    const copy = readdirSync(backups).find(
      (name) => name.startsWith('pre-migration-') && name.endsWith('.tar.gz'),
    )
    expect(copy).toBeDefined()
    expect(existsSync(join(backups, `${copy}.receipt.json`))).toBe(true)
    // 3. The older binary restores it as-is (the sidecar receipt and hidden directories are ignored) and starts.
    const restored = await run(
      [...older, 'restore', join(backups, copy!), '--yes', '--no-migrate'],
      home,
    )
    expect(restored.code).toBe(0)
    expect(restored.output).toContain('restore complete')
    expect(await boot(older, home)).toMatch(/ listening url=/)
  },
)

realTest(
  "RFC-723: an older release ignores this release's restore journal and its request; the documented downgrade still works",
  async () => {
    const older = [process.execPath, 'run', olderMain!] as const
    const current = resolveBackendCliCommand({ forceSource: true })
    const root = mkdtempSync(join(tmpdir(), 'rfc723-downgrade-'))
    roots.push(root)
    const home = join(root, 'home')
    expect(await boot(older, home)).toMatch(/ listening url=/)
    expect(await boot(current, home)).toMatch(/ listening url=/)
    const backups = join(home, 'backups')
    const copy = readdirSync(backups).find(
      (name) => name.startsWith('pre-migration-') && name.endsWith('.tar.gz'),
    )
    expect(copy).toBeDefined()
    // This binary stages a restore from the CLI: an open operation whose journal records the request.
    const backup = await run([...current, 'backup'], home)
    expect(backup.code).toBe(0)
    const archive = /backup written: (\S+)/.exec(backup.output)?.[1]
    expect(archive).toBeDefined()
    const staged = await run([...current, 'restore', archive!, '--stage'], home)
    expect(staged.code).toBe(0)
    const operationId = /STAGED as restore operation (dbm_restore_[a-f0-9]{32})/.exec(
      staged.output,
    )?.[1]
    expect(operationId).toBeDefined()
    const journal = join(home, 'restore-operations', operationId!, 'operation.json')
    expect(
      (JSON.parse(readFileSync(journal, 'utf8')) as { payload: { request?: unknown } }).payload
        .request,
    ).toEqual({ origin: 'cli', requestId: null })
    // The documented downgrade: the older binary restores the pre-migration copy and starts; the journal is untouched.
    const restored = await run(
      [...older, 'restore', join(backups, copy!), '--yes', '--no-migrate'],
      home,
    )
    expect(restored.code).toBe(0)
    expect(await boot(older, home)).toMatch(/ listening url=/)
    expect(existsSync(journal)).toBe(true)
  },
)
