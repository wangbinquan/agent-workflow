// The daemon as a program of its own, for tests that need all of it: started on a private home and a free port, waited for
// until it says that it is ready, and stopped the way an operator stops it. Moved out of `cli.test.ts` when a second file
// needed it (RFC-739).
import { join } from 'node:path'
import { readControlFile, requestShutdown } from '@/platform/execution/local/controlListener'

// 用它的用例会 spawn 一个真的 daemon 并等它打出 ready；bun 的**每条用例默认超时是 5s**，于是
// 它们在慢机器上必然先被 5s 掐掉——不是偶发，是等待预算天生大于用例预算。2026-09-02 macOS
// shard 1/4 就以 `[5025.77ms]` 红在 RFC-300 那条上。给它们一个大于自身等待预算的显式超时，
// 让超时真的由 `waitForReady` 的诊断信息来报。
export const DAEMON_TEST_TIMEOUT_MS = 60_000
// 等 ready 的上限。四条并发地各起一个 daemon，macOS 夜间机器上 10s 不够：RFC-300 那条在
// backend-macos-nightly run 46918116011（分片 1/6，2026-12-02）等了 10s 没等到，整条 16.8s。
// 这是上限不是预期；本机与 Ubuntu 上 ready 在 1~3s 内。留在用例预算之内。
export const DAEMON_READY_TIMEOUT_MS = 30_000

/** Asks the daemon of this home to end, the way each platform does it, and waits for its process. */
export async function stopIsolatedDaemon(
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

/** The token a new daemon prints only makes the first account (RFC-221); everything else is asked with that account's session. */
export async function firstAdministratorSession(url: string, token: string): Promise<string> {
  const account = { username: 'daemon-test-admin', password: 'correctPassword123' }
  const post = async (path: string, body: object, bearer: string | null, expected: number) => {
    const answer = await fetch(new URL(path, url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
      },
      body: JSON.stringify(body),
    })
    if (answer.status !== expected)
      throw new Error(`${path} answered ${answer.status}: ${await answer.text()}`)
    return await answer.json()
  }
  await post(
    '/api/auth/bootstrap/admin',
    { ...account, displayName: 'Daemon test administrator' },
    token,
    201,
  )
  const login = (await post('/api/auth/login', account, null, 200)) as { sessionToken: string }
  return login.sessionToken
}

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

/**
 * 等 daemon 打印出 ready 行。
 *
 * `stderr` 是**诊断必需**,不是可选:daemon 崩溃时把原因写在 stderr,而这里只
 * 读 stdout。2026-08-19 CI 上「daemon exited before ready」红过一次,失败信息里
 * 只有到「pre-migration backup written」为止的 stdout,真正的错误一个字都没有,
 * 本地又复现不出来——查不下去正是因为这个盲区。传进来就一起打出来。
 *
 * `child` 是可选的**诊断**参数（2026-08-24 加）：`daemon exited before ready` 这条失败
 * 此前只带 stdout/stderr，而 CI 上真出现过一次**日志停在 `git probe ok`、之后一个字都没有**
 * 的静默退出——`main().catch` 会打印 `err.message`，所以「什么都没打印」本身就说明它不是
 * 抛错退出的（`process.exit` 路径在 `bootstrap/daemonStart.ts` 里也都先写了 stderr）。
 * 剩下的可能是被信号杀死或原生崩溃，而**退出码与信号恰恰是当时唯一没被记下来的东西**。
 * 传入 child 之后，下一次再发生时失败信息里直接带 `exit=… signal=…`，不必再猜。
 */
export async function waitForReady(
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
