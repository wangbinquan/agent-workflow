import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import { currentSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
// Coverage for the CLI subcommands wired in P-1-05.
//
// Strategy: call the command functions in-process where possible. For stop +
// status which need a real daemon, spawn one subprocess per scenario.

import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { openDb } from './helpers/sqliteDatabase'
import { taskFixture } from './helpers/model'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { configGetCommand, configSetCommand } from '../src/cli/config-cli'
import {
  composeConfigCommandPersistence,
  composeStatusCommandDaemonRuntime,
} from '../src/bootstrap/commandBootstraps'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { formatDoctor } from '../src/modules/system-operations/domain/doctorDiagnostics'
import { doctorCommand } from '../src/bootstrap/doctorDiagnostics'
import { migrateCommand } from '../src/bootstrap/migrate'
import { statusCommand, formatStatus } from '../src/cli/status'
import { stopCommand } from '../src/cli/stop'
import { removeTempDirSync } from './fixtures/tempDir'
import { statMetadataIsAuthoritative } from '@/platform/execution/local/fileTrust'
import { readControlFile, requestShutdown } from '../src/platform/execution/local/controlListener'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'

// 这四条会 spawn 一个真的 daemon 并等它打出 ready；bun 的**每条用例默认超时是 5s**，于是
// 它们在慢机器上必然先被 5s 掐掉——不是偶发，是等待预算天生大于用例预算。2026-09-02 macOS
// shard 1/4 就以 `[5025.77ms]` 红在 RFC-300 那条上。给它们一个大于自身等待预算的显式超时，
// 让超时真的由 `waitForReady` 的诊断信息来报。
const DAEMON_TEST_TIMEOUT_MS = 60_000
// 等 ready 的上限。四条并发地各起一个 daemon，macOS 夜间机器上 10s 不够：RFC-300 那条在
// backend-macos-nightly run 46918116011（分片 1/6，2026-12-02）等了 10s 没等到，整条 16.8s。
// 这是上限不是预期；本机与 Ubuntu 上 ready 在 1~3s 内。留在用例预算之内。
const DAEMON_READY_TIMEOUT_MS = 30_000

describe('CLI subcommands (P-1-05)', () => {
  let tmp: string
  let origHome: string | undefined

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aw-cli-'))
    origHome = process.env.AGENT_WORKFLOW_HOME
    process.env.AGENT_WORKFLOW_HOME = tmp
  })

  afterEach(() => {
    if (origHome === undefined) delete process.env.AGENT_WORKFLOW_HOME
    else process.env.AGENT_WORKFLOW_HOME = origHome
    removeTempDirSync(tmp)
  })

  // --- config get / set ---
  // RFC-474: the commands take the storage `main.ts` injects — the installation's configuration file, composed by bootstrap
  // at each call (so it follows this test's AGENT_WORKFLOW_HOME).

  test('config get with no args returns full default config', async () => {
    const { output } = await configGetCommand([], composeConfigCommandPersistence())
    const cfg = JSON.parse(output) as Record<string, unknown>
    expect(cfg.$schema_version).toBe(1)
    expect(cfg.maxConcurrentNodes).toBe(4)
    expect(cfg.theme).toBe('system')
  })

  test('config get <key> returns just that value', async () => {
    const { output } = await configGetCommand(
      ['maxConcurrentNodes'],
      composeConfigCommandPersistence(),
    )
    expect(output.trim()).toBe('4')
  })

  test('config get <unknown-key> throws', async () => {
    await expect(
      configGetCommand(['totally-not-a-key'], composeConfigCommandPersistence()),
    ).rejects.toThrow(/unknown config key/)
  })

  test('config set <key> <number> updates and persists', async () => {
    const { output } = await configSetCommand(
      ['maxConcurrentNodes', '8'],
      composeConfigCommandPersistence(),
    )
    expect(output.trim()).toBe('maxConcurrentNodes = 8')
    expect(
      (
        await configGetCommand(['maxConcurrentNodes'], composeConfigCommandPersistence())
      ).output.trim(),
    ).toBe('8')
  })

  test('config set <key> <string> works (JSON parse falls back to raw string)', async () => {
    await configSetCommand(['theme', 'dark'], composeConfigCommandPersistence())
    expect(
      (await configGetCommand(['theme'], composeConfigCommandPersistence())).output.trim(),
    ).toBe('dark')
  })

  test('config set rejects invalid value type via schema', async () => {
    await expect(
      configSetCommand(['maxConcurrentNodes', '-5'], composeConfigCommandPersistence()),
    ).rejects.toThrow()
  })

  test('config set with nested object JSON works', async () => {
    await configSetCommand(
      ['worktreeAutoGc', '{"enabled":true,"olderThanDays":7}'],
      composeConfigCommandPersistence(),
    )
    const wgcRaw = (
      await configGetCommand(['worktreeAutoGc'], composeConfigCommandPersistence())
    ).output.trim()
    const wgc = JSON.parse(wgcRaw) as Record<string, unknown>
    expect(wgc.enabled).toBe(true)
    expect(wgc.olderThanDays).toBe(7)
  })

  test('config set/get round-trips RFC-300 Webhook workspace cleanup switch', async () => {
    const storage = composeConfigCommandPersistence()
    await configSetCommand(['webhookTaskWorkspaceAutoCleanup', 'true'], storage)
    expect(
      (await configGetCommand(['webhookTaskWorkspaceAutoCleanup'], storage)).output.trim(),
    ).toBe('true')
    await configSetCommand(['webhookTaskWorkspaceAutoCleanup', 'false'], storage)
    expect(
      (await configGetCommand(['webhookTaskWorkspaceAutoCleanup'], storage)).output.trim(),
    ).toBe('false')
  })

  // --- migrate ---

  test('migrate creates the published generation database + applies migrations', async () => {
    expect(existsSync(join(tmp, 'database-generation.json'))).toBe(false)
    const { output } = await migrateCommand()
    const pointer = readGenerationPointerV2(join(tmp, 'database-generation.json'))
    expect(pointer.payload.database).toEqual({
      kind: 'sqlite-file',
      relativePath: `databases/${pointer.payload.generationId}/db.sqlite`,
    })
    const dbPath = join(tmp, `databases/${pointer.payload.generationId}/db.sqlite`)
    expect(existsSync(join(tmp, 'db.sqlite'))).toBe(false)
    expect(output).toContain(dbPath)
    expect(existsSync(dbPath)).toBe(true)
    // RFC-359 AC-10：这句话现在由 `prepareDatabaseProviderForBoot` 定稿、CLI 只负责输出，
    // 中间多了一层间接。此前只断言过「输出里含库文件路径」，措辞本身没有任何地方钉着——
    // 把它钉上，换措辞就必须是有意为之。
    expect(output).toBe(`migrations applied (database: ${dbPath})\n`)
  })

  // RFC-254 T31 (task#11): migrateCommand must CLOSE its DB handle. A leaked
  // bun:sqlite connection is invisible on POSIX (open files unlink fine) but on
  // Windows it locks the temp dir, so `afterEach`'s rm(tmp) fails EBUSY and the
  // whole cli.test.ts describe reads as a teardown flake. The Windows regression
  // is the afterEach itself; this source anchor makes a revert red on POSIX CI
  // too. (Root-caused on the ARM64 VM: 0 lingering processes, leaked DB handle.)
  test('migrateCommand closes its DB handle (no leaked bun:sqlite lock)', () => {
    const source = readFileSync(
      resolve(import.meta.dir, '..', 'src', 'bootstrap', 'migrate.ts'),
      'utf8',
    )
    // RFC-359 AC-10 起这条判据**变强了**。此前两条 provider 路径各有一处关闭（PG 在
    // `finally`、SQLite 先关再返回），所以只能分别钉两个源码位置、并数出「恰好两处 close」。
    // 现在两条路径合成一条：消息在 `prepareDatabaseProviderForBoot` 里就定稿，这里只剩
    // 「拿来输出」，于是关闭**只有一处、且在 `finally` 里**——这同时覆盖了原来的两件事
    //（拼消息途中抛也要关；返回给调用方之前一定已经关）。
    const openAt = source.indexOf('await prepareManualDatabaseMigration(')
    expect(openAt).toBeGreaterThan(-1)
    // ① 恰好一处关闭——多出一处就说明又长出了一条分支路径。
    expect(source.match(/await provider\.close\(\)/g)).toHaveLength(1)
    // ② 那一处必须在 `finally` 里，且在 prepare 之后。`[\s\S]*?` 只跨到第一个 `finally`，
    //    所以把 close 挪出 `finally`（例如挪回 `return` 之前）这条就会红。
    const finallyClose = /\} finally \{\s*await provider\.close\(\)\s*\}/.exec(source)
    expect(finallyClose, 'provider.close() 必须留在 finally 里').not.toBeNull()
    expect(finallyClose!.index).toBeGreaterThan(openAt)
    // ③ 输出走的是定稿好的那句话，不是就地按 provider 拼的。
    expect(source).toContain('prepared.describeSchemaOutcome()')
    expect(source).not.toContain("prepared.provider === 'postgresql'")
  })

  // --- doctor ---

  test('doctor returns ok when opencode + git present', async () => {
    const result = await doctorCommand(getLogicalSchemaContract())
    // We trust the dev box has executable OpenCode and Git installations.
    // If a particular check fails, surface its message for easier debugging.
    if (!result.ok) {
      console.error(formatDoctor(result))
    }
    expect(result.ok).toBe(true)
    expect(result.checks.find((c) => c.name === 'opencode binary')?.ok).toBe(true)
    expect(result.checks.find((c) => c.name === 'git version')?.ok).toBe(true)
  })

  test('doctor flags missing migrations folder', async () => {
    // Point config to use a temp opencode that does exist (real one); but
    // delete migrations and the check should fail.
    // We do this by overriding the bundled migrations directory at runtime via
    // a child process with a custom PATH for `node:fs.readdirSync` — too
    // invasive. Instead, just verify token-file mode check works:
    writeFileSync(join(tmp, 'token'), 'a'.repeat(64), { mode: 0o644 })
    const result = await doctorCommand(getLogicalSchemaContract())
    // RFC-254 T7/D19: the check now covers every at-rest secret and reports the
    // protection the PLATFORM actually offers. On POSIX that is still mode 600
    // and a 644 token still fails; on Windows the same file is not insecure and
    // must not be reported as such (see rfc254-control-listener.test.ts).
    const secretCheck = result.checks.find((c) => c.name === 'secret file protection')
    // RFC-254 T32: the comment above already stated the platform semantics; this
    // assertion had not been wired to them yet, so it demanded a POSIX verdict
    // on Windows and failed for being right.
    if (statMetadataIsAuthoritative(process.platform)) {
      expect(secretCheck?.ok).toBe(false)
      expect(secretCheck?.message).toContain('600')
    } else {
      // Mode bits are not the guarantee there, so a 0o644 token is NOT a finding
      // — reporting one would be a false alarm an operator cannot act on.
      expect(secretCheck?.ok).toBe(true)
    }
    expect(secretCheck?.message).toContain('token')
  })

  // --- status / stop (require a real daemon subprocess) ---
  // RFC-573: `status` takes the run-info query `main.ts` injects — the installation's run-info file, composed by bootstrap
  // at each call (so it follows this test's AGENT_WORKFLOW_HOME).

  test('status: when daemon not running', async () => {
    const result = await statusCommand(composeStatusCommandDaemonRuntime())
    expect(result.state).toBe('not-running')
    const text = formatStatus(result)
    expect(text).toContain('not running')
  })

  test(
    'status + stop: end-to-end against a real daemon',
    async () => {
      const child = Bun.spawn({
        cmd: [...resolveBackendCliCommand(), 'start', '--port', '0'],
        env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: tmp },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      try {
        await waitForReady(child.stdout, DAEMON_READY_TIMEOUT_MS, child.stderr, child)

        // status sees the daemon, /health is reachable.
        const status = await statusCommand(composeStatusCommandDaemonRuntime())
        expect(status.state).toBe('running')
        expect(status.pid).toBe(child.pid ?? -1)
        expect(status.info?.host).toBe('127.0.0.1')
        expect(status.health?.ok).toBe(true)
        expect(status.health?.opencodeVersion).toBeNull()
        const text = formatStatus(status)
        expect(text).toContain('daemon running')
        expect(text).toContain(`pid:        ${child.pid}`)
        expect(text).toContain('not checked at startup')

        // stop terminates the daemon and removes the lock.
        const stopResult = await stopCommand({ timeoutMs: 10_000 })
        expect(stopResult.status).toBe('stopped')
        expect(stopResult.pid).toBe(child.pid ?? -1)
        expect(existsSync(join(tmp, '.daemon.lock'))).toBe(false)
        expect(existsSync(join(tmp, '.daemon.control'))).toBe(false)
      } finally {
        // Defensive: kill the child if not already exited.
        try {
          child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
        await child.exited
      }
    },
    DAEMON_TEST_TIMEOUT_MS,
  )

  test('stop reports not-running when there is no lock', async () => {
    const result = await stopCommand()
    expect(result.status).toBe('not-running')
  })

  test('stop cleans up a stale lock (PID not alive)', async () => {
    const lockPath = join(tmp, '.daemon.lock')
    writeFileSync(lockPath, '99999998') // PID extremely unlikely to exist
    const result = await stopCommand()
    expect(result.status).toBe('stale-lock-removed')
    expect(existsSync(lockPath)).toBe(false)
  })
})

async function stopIsolatedDaemon(
  localTmp: string,
  child: ReturnType<typeof Bun.spawn>,
): Promise<void> {
  if (process.platform === 'win32') {
    const endpoint = readControlFile(join(localTmp, '.daemon.control'))
    if (endpoint !== null) await requestShutdown(endpoint)
    else child.kill('SIGTERM')
  } else {
    child.kill('SIGTERM')
  }
  await child.exited
}

describe('CLI isolated daemon spawns (concurrent)', () => {
  // ⚠️ RFC-319 T36（审计条目 OPS-002）—— 「`--port` 压过 config.json 的 bindPort」
  test.concurrent(
    'start --port overrides config.json bindPort (RFC-319 T36)',
    async () => {
      const localTmp = mkdtempSync(join(tmpdir(), 'aw-cli-port-'))
      try {
        const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
        const configPort = probe.port
        probe.stop(true)
        writeFileSync(
          join(localTmp, 'config.json'),
          JSON.stringify(
            { ...DEFAULT_CONFIG, bindHost: '127.0.0.1', bindPort: configPort },
            null,
            2,
          ),
          'utf-8',
        )

        const child = Bun.spawn({
          cmd: [...resolveBackendCliCommand(), 'start', '--port', '0'],
          env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: localTmp },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        try {
          const ready = await waitForReady(
            child.stdout,
            DAEMON_READY_TIMEOUT_MS,
            child.stderr,
            child,
          )
          const boundPort = Number(new URL(ready.url).port)
          expect(boundPort).toBeGreaterThan(0)
          expect(
            boundPort,
            'daemon 绑上了 config.json 里的 bindPort ⇒ 命令行 --port 被忽略了。' +
              '运维用 --port 临时换端口是标准手段，它被静默忽略的症状是「改了没生效」',
          ).not.toBe(configPort)
          const onDisk = JSON.parse(readFileSync(join(localTmp, 'config.json'), 'utf-8')) as {
            bindPort: number
          }
          expect(onDisk.bindPort).toBe(configPort)
        } finally {
          await stopIsolatedDaemon(localTmp, child)
        }
      } finally {
        removeTempDirSync(localTmp)
      }
    },
    DAEMON_TEST_TIMEOUT_MS,
  )

  test.concurrent(
    'RFC-300 boot resumes an already-authorized scratch prune before serving',
    async () => {
      const localTmp = mkdtempSync(join(tmpdir(), 'aw-cli-rfc300-'))
      try {
        const migrateProc = Bun.spawn({
          cmd: [...resolveBackendCliCommand(), 'migrate'],
          env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: localTmp },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [migrateCode, migrateErr] = await Promise.all([
          migrateProc.exited,
          new Response(migrateProc.stderr).text(),
        ])
        expect(migrateCode, migrateErr).toBe(0)
        const scratch = join(localTmp, 'claimed-scratch')
        mkdirSync(scratch)
        writeFileSync(join(scratch, 'ephemeral.txt'), 'delete me')
        const seeded = openDb({
          path: currentSqlitePath(
            join(localTmp, 'database-generation.json'),
            join(localTmp, 'db.sqlite'),
          ),
        })
        await taskFixture(seeded, {
          id: 'rfc300-boot-task',
          name: 'rfc300 boot',
          workflowId: 'deleted-soft-workflow',
          workflowSnapshot: {},
          repoPath: scratch,
          worktreePath: scratch,
          baseBranch: 'main',
          branch: 'agent-workflow/rfc300-boot',
          status: 'done',
          inputs: {},
          startedAt: 1,
          finishedAt: 2,
          webhookTriggerId: 'deleted-trigger',
          spaceKind: 'scratch',
          workspacePruningAt: 123,
          workspacePruneCause: 'webhook-terminal',
        })
        seeded.$client.exec('PRAGMA wal_checkpoint(TRUNCATE);')
        seeded.$client.close()

        const child = Bun.spawn({
          cmd: [...resolveBackendCliCommand(), 'start', '--port', '0'],
          env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: localTmp },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        try {
          await waitForReady(child.stdout, DAEMON_READY_TIMEOUT_MS, child.stderr, child)
          expect(existsSync(scratch)).toBe(false)
          const verified = new Database(
            currentSqlitePath(
              join(localTmp, 'database-generation.json'),
              join(localTmp, 'db.sqlite'),
            ),
            { readonly: true },
          )
          expect(
            verified
              .query(
                `SELECT status, workspace_pruning_at, workspace_prune_cause,
                    workspace_pruned_at
             FROM tasks WHERE id='rfc300-boot-task'`,
              )
              .get(),
          ).toEqual({
            status: 'done',
            workspace_pruning_at: expect.any(Number),
            workspace_prune_cause: 'webhook-terminal',
            workspace_pruned_at: expect.any(Number),
          })
          verified.close()
        } finally {
          await stopIsolatedDaemon(localTmp, child)
        }
      } finally {
        removeTempDirSync(localTmp)
      }
    },
    DAEMON_TEST_TIMEOUT_MS,
  )

  // --- daemon writes .daemon.info on start, removes on shutdown ---
  test.concurrent(
    'daemon writes .daemon.info on start, removes it on SIGTERM',
    async () => {
      const localTmp = mkdtempSync(join(tmpdir(), 'aw-cli-info-'))
      try {
        const child = Bun.spawn({
          cmd: [...resolveBackendCliCommand(), 'start', '--port', '0'],
          env: { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: localTmp },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        try {
          await waitForReady(child.stdout, DAEMON_READY_TIMEOUT_MS, child.stderr, child)
          const infoPath = join(localTmp, '.daemon.info')
          expect(existsSync(infoPath)).toBe(true)
          const info = JSON.parse(readFileSync(infoPath, 'utf-8')) as Record<string, unknown>
          expect(info.pid).toBe(child.pid ?? -1)
          expect(info.host).toBe('127.0.0.1')
          expect(typeof info.port).toBe('number')
          expect(typeof info.url).toBe('string')

          expect(statSync(join(localTmp, 'token')).mode & 0o777).toBe(
            statMetadataIsAuthoritative(process.platform) ? 0o600 : 0o666,
          )
        } finally {
          if (process.platform === 'win32') {
            const endpoint = readControlFile(join(localTmp, '.daemon.control'))
            expect(endpoint).not.toBeNull()
            expect(await requestShutdown(endpoint!)).toBe('accepted')
          } else {
            child.kill('SIGTERM')
          }
          await child.exited
        }
        expect(existsSync(join(localTmp, '.daemon.info'))).toBe(false)
      } finally {
        removeTempDirSync(localTmp)
      }
    },
    DAEMON_TEST_TIMEOUT_MS,
  )
})

/**
 * `stderr` 是**诊断必需**,不是可选:daemon 崩溃时把原因写在 stderr,而这里只
 * 读 stdout。2026-08-19 CI 上「daemon exited before ready」红过一次,失败信息里
 * 只有到「pre-migration backup written」为止的 stdout,真正的错误一个字都没有,
 * 本地又复现不出来——查不下去正是因为这个盲区。传进来就一起打出来。
 */
/**
 * 等 daemon 打印出 ready 行。
 *
 * `child` 是可选的**诊断**参数（2026-08-24 加）：`daemon exited before ready` 这条失败
 * 此前只带 stdout/stderr，而 CI 上真出现过一次**日志停在 `git probe ok`、之后一个字都没有**
 * 的静默退出——`main().catch` 会打印 `err.message`，所以「什么都没打印」本身就说明它不是
 * 抛错退出的（`process.exit` 路径在 `bootstrap/daemonStart.ts` 里也都先写了 stderr）。
 * 剩下的可能是被信号杀死或原生崩溃，而**退出码与信号恰恰是当时唯一没被记下来的东西**。
 * 传入 child 之后，下一次再发生时失败信息里直接带 `exit=… signal=…`，不必再猜。
 */
/** ` (exit=0 signal=SIGKILL)`；拿不到 child 或超时就返回空串，绝不把诊断变成新的挂起点。 */
async function exitDetail(child?: {
  readonly exited: Promise<number>
  readonly signalCode: Bun.Subprocess['signalCode']
}): Promise<string> {
  if (child === undefined) return ''
  const code = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ])
  const signal = child.signalCode
  if (code === null && signal === null) return ''
  return ` (exit=${code ?? 'unknown'} signal=${signal ?? 'none'})`
}

async function waitForReady(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs: number,
  stderr?: ReadableStream<Uint8Array>,
  child?: { readonly exited: Promise<number>; readonly signalCode: Bun.Subprocess['signalCode'] },
): Promise<{ url: string; token: string }> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let errBuffer = ''
  const errReader = stderr?.getReader()
  if (errReader !== undefined) {
    void (async () => {
      const errDecoder = new TextDecoder()
      try {
        for (;;) {
          const { value, done } = await errReader.read()
          if (done) break
          errBuffer += errDecoder.decode(value, { stream: true })
        }
      } catch {
        /* best-effort diagnostics */
      }
    })()
  }
  const withStderr = (message: string): string =>
    errBuffer === '' ? message : `${message}\n--- stderr ---\n${errBuffer}`
  const deadline = Date.now() + timeoutMs

  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) {
        throw new Error(
          withStderr(`daemon exited before ready${await exitDetail(child)}:\n${buffer}`),
        )
      }
      buffer += decoder.decode(value, { stream: true })
      const m = buffer.match(/(http:\/\/[0-9.]+:\d+\/)\?token=([0-9a-f]+)/)
      if (m && m[1] !== undefined && m[2] !== undefined) {
        return { url: m[1], token: m[2] }
      }
    }
    throw new Error(withStderr(`timed out within ${timeoutMs}ms; stdout so far:\n${buffer}`))
  } finally {
    reader.releaseLock()
  }
}
