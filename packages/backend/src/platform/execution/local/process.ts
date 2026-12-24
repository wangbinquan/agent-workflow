import { platformSpawnOptionsForHost } from '@/platform/execution/local/platformExec'
import { createLogger } from '@/platform/logging/logger'
import {
  adoptProcessTree,
  processTreeOwnershipDiagnosis,
  type ProcessTreeOwnership,
} from '@/platform/execution/local/windowsJobObject'

const log = createLogger('process-tree')

// RFC-098 WP-8 (scheduler audit S-15) — process-tree governance primitives.
//
// `isProcessAlive` moved here from the daemon lock (daemonLock.ts beside this file; still re-exported there for
// the daemon single-instance lock callers) so service-level pid governance —
// orphan reaping (modules/task-execution/infrastructure/local/orphanRunReap.ts), resume/retry pre-rollback kills
// (services/task.ts) and the runner's kill escalation (task-execution's application task agent run) —
// shares one liveness / kill vocabulary without importing the lock module.

export type KillTreeSignal = 'SIGTERM' | 'SIGKILL'

export interface ProcessLivenessOptions {
  /** POSIX process-state reader override for deterministic zombie tests. */
  readProcessStat?: (pid: number) => string
}

function pidProcessStat(pid: number): string {
  if (process.platform === 'win32') return ''
  try {
    const res = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'stat='])
    return res.exitCode === 0 ? res.stdout.toString().trim() : ''
  } catch {
    return ''
  }
}

/**
 * True iff `pid` is a live process this user can signal (or at least exists).
 *
 * POSIX `kill(pid, 0)` also succeeds for a zombie waiting to be reaped. A
 * zombie cannot execute or write into a worktree, and SIGKILL cannot make it
 * disappear; treating it as live makes TERM→KILL recovery falsely conclude
 * that an agent survived and abort daemon boot. Use `ps stat` to distinguish
 * that terminal kernel row while retaining the conservative `true` fallback
 * when the state probe is unavailable.
 */
export function isProcessAlive(pid: number, opts: ProcessLivenessOptions = {}): boolean {
  let exists = false
  try {
    process.kill(pid, 0)
    exists = true
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    // EPERM means the process exists but we don't have permission to signal it.
    exists = e.code === 'EPERM'
  }
  if (!exists || process.platform === 'win32') return exists
  const stat = (opts.readProcessStat ?? pidProcessStat)(pid).trim()
  return stat === '' || !stat.startsWith('Z')
}

/**
 * Whether a spawn that owns its descendants becomes a detached process-group
 * leader. POSIX: yes, so `killProcessTree` / `reapDetachedGroup` reach every
 * descendant through `-pid`. Windows: no. It has no POSIX process groups, its
 * tree kill is owned by the Job Object / taskkill branch of `killProcessTree`,
 * and Bun's detached Windows spawn loses the output of `.cmd` wrappers and
 * compiled callers (RFC-254 version probe; RFC-396 verification profile, where
 * Bun 1.4.3 kept 0 of 198 stdout bytes with `detached: true`).
 */
export function detachedProcessGroup(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

/**
 * Best-effort kill of `pid`'s WHOLE process tree. POSIX managed processes use
 * `detached: true` (`setsid()` → the child is its own group leader), so
 * `process.kill(-pid, sig)` reaches grandchildren too — the docker-MCP /
 * shell-tool descendants that a single-pid SIGKILL would orphan. Windows
 * deliberately stays non-detached and uses the Job Object / taskkill branch
 * below. POSIX falls back to a single-pid kill when the group signal fails
 * (ESRCH after exit, EPERM, or a pre-RFC-098 pid that is not a group leader).
 * Returns false when no signal could be delivered at all.
 */
export function killProcessTree(pid: number, signal: KillTreeSignal): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  // Windows has no POSIX process groups, so use the Job Object / taskkill path.
  if (process.platform === 'win32') return killProcessTreeWin32(pid)
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    try {
      process.kill(pid, signal)
      return true
    } catch {
      return false
    }
  }
}

/**
 * RFC-254 T4 (design gate P0-D) — the Windows tree-kill path.
 *
 * Preference order, and why:
 *   1. The run's Job Object, when one was adopted at spawn. Termination is
 *      atomic over the whole job, so nothing forked mid-call escapes.
 *   2. `taskkill /T /F` otherwise. That walks a SNAPSHOT of the tree, so a
 *      process spawned during the walk survives, so it remains best-effort.
 *
 * The signal is deliberately not forwarded: Windows draws no SIGTERM/SIGKILL
 * distinction for a non-console child, and the caller's grace window has
 * already elapsed by the time this runs. Upstream OpenCode simplifies the same
 * way (`core/src/shell.ts:35-45`).
 */
function killProcessTreeWin32(pid: number): boolean {
  const owned = ownedTrees.get(pid)
  if (owned !== undefined) {
    // RFC-356 T8 —— 两处修正。
    //
    // ① **尊重 `terminate()` 的返回值**。这里以前丢弃它、无条件 `return true`，
    //    在 Job Object 尚未接线的年代无害；接线之后它变活：`managedProcess.killTree`
    //    会据此跳过 `child.kill()` 兜底，把一次失败的 syscall 当成「肯定死了」
    //    ——正是 `windowsJobObject.ts` 顶部注释点名要杜绝的那种断言。
    // ② **不再在 terminate 之后删 map 项**。归属要活到运行收尾（由
    //    `releaseProcessTreeOwnership` 出表），否则杀树那一刻就没人能回答
    //    「树死透了没有」，而 issue #13 里挡住 `git worktree remove` 的正是
    //    杀不干净的后代。带外杀树（`killStaleRunProcessTree`）也因此仍能拿到
    //    原子 job terminate 而不是退回 taskkill 枚举。
    return owned.terminate()
  }
  try {
    const res = Bun.spawnSync({
      ...platformSpawnOptionsForHost(),
      cmd: ['taskkill', '/pid', String(pid), '/T', '/F'],
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return res.exitCode === 0
  } catch {
    return false
  }
}

/**
 * Job Objects adopted at spawn, keyed by the pid the caller already knows.
 *
 * Keyed by pid rather than threaded through every spawn site because the kill
 * and liveness paths are pid-keyed already: both `killProcessTree` and the
 * orphan reaper start from a pid read back out of the database.
 */
const ownedTrees = new Map<number, ProcessTreeOwnership>()

/**
 * Adopt a freshly spawned pid into a kill-on-close Job Object (win32 only).
 *
 * Returns true when Job Object ownership is active. False means the caller
 * falls back to enumerative cleanup.
 */
export function adoptSpawnedProcessTree(pid: number): boolean {
  if (process.platform !== 'win32') return false
  const owned = adoptProcessTree(pid)
  if (owned === null) {
    warnOwnershipDegradedOnce()
    return false
  }
  ownedTrees.set(pid, owned)
  return true
}

/**
 * RFC-356 T11 —— 归属不可用时，把降级这件事说出来，且只说一次。
 *
 * `bun:ffi` 的 `dlopen()` 不在每个 Bun 构建里（Windows ARM64 构建禁用了 TinyCC，
 * RFC-254 真机实测），那里 Job Object 整体不可用，杀树退回 `taskkill /T /F` 的
 * 快照枚举——走的时候新 fork 的后代会逃逸，而逃逸的后代占着 iso 工作树的句柄正是
 * issue #13 的成因。降级本身是既定处置（用户裁决 D2：不为 ARM64 新增平台专属杀树
 * 路径），但它必须**可见**。
 *
 * 挂在首次 adopt 而不是 daemon 启动：这样它恰好在「真的要拉起 runtime 子进程」时
 * 才出现，且不必去动 3000 行的 `cli/start.ts`（共享工作树上并发改动风险更高）。
 */
let ownershipDegradationWarned = false
function warnOwnershipDegradedOnce(): void {
  if (ownershipDegradationWarned) return
  ownershipDegradationWarned = true
  const diagnosis = processTreeOwnershipDiagnosis()
  log.warn('windows process-tree ownership unavailable; tree kills degrade to taskkill', {
    reason: diagnosis.reason,
    consequence:
      'descendants spawned during the taskkill snapshot walk can escape and keep holding ' +
      'handles inside the run workspace (see RFC-356 / issue #13)',
  })
}

/** RFC-356 —— 供诊断消息复用：本机进程树归属可不可用、为什么。 */
export function processTreeOwnershipStatus(): { available: boolean; reason: string } {
  const d = processTreeOwnershipDiagnosis()
  return { available: d.available, reason: d.reason }
}

export function releaseProcessTreeOwnership(pid: number): void {
  const owned = ownedTrees.get(pid)
  if (owned === undefined) return
  ownedTrees.delete(pid)
  // Dropping the map entry is not enough: `bun:ffi` hands back a bare number,
  // so nothing finalizes the Win32 handle and it would leak for the daemon's
  // whole lifetime — and a KILL_ON_JOB_CLOSE job whose last handle is never
  // closed also never fires. `dispose()` closes it, which for this job kind
  // means "stop tracking AND stop the tree" (see its doc); callers reach here
  // only after the tree is finished.
  owned.dispose()
}

/**
 * Authoritative "is this tree still alive" answer.
 *
 * POSIX: the process group IS the tree, so signalling it with 0 is exact.
 * Windows: the answer is the Job Object's active-process count; WITHOUT a job
 * there is no authoritative answer at all, which is why `null` is a distinct
 * outcome from `false`.
 */
export function isProcessTreeAlive(pid: number): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    const owned = ownedTrees.get(pid)
    if (owned === undefined) return null
    const count = owned.liveCount()
    return count === null ? null : count > 0
  }
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    return e.code === 'EPERM'
  }
}

/** RFC-356 L3 —— 「树到底死透了没有」的三态回答。 */
export type TreeQuiesceOutcome = 'dead' | 'alive' | 'unknown'

/**
 * RFC-356 —— 杀树之后、动它的工作树之前，等整棵树静默的预算。
 *
 * 2s：被杀的运行本来就在异常路径上，多等这点换「iso 目录删得掉」是划算的；
 * 干净退出的运行不走这条路（门在 `managedProcess.killTree` 上）。
 */
export const TREE_QUIESCE_BUDGET_MS = 2_000

/**
 * 带外杀树（`killStaleRunProcessTree`）收尾时的静默预算——刻意比上面小。
 *
 * 它的消费方之一（resume 前回滚）可能在请求路径上，而它自己已经等过 1s + 0.5s
 * 两段宽限。这里只覆盖「树正在退出、只差最后一跳」的常态；顽固后代交给回收阶梯。
 */
export const STALE_RUN_QUIESCE_BUDGET_MS = 500

/**
 * 等 `pid` 的整棵树静默。
 *
 * 为什么需要它（issue #13）：杀树的 syscall 返回不等于后代已经退出，而后代
 * 只要还活着就还占着 iso 工作树里的句柄，紧随其后的 `git worktree remove`
 * 就会失败——那正是 #13 那条死链的第一步。
 *
 * - POSIX：进程组**就是**树，`kill(-pid, 0)` 是精确判据。
 * - win32 + Job Object：查 job 的活动进程数（依赖 RFC-356 T7 让 `terminate()`
 *   不再关句柄，否则这里永远看不到真实计数）。
 * - win32 无 job：`isProcessTreeAlive` 返回 null ⇒ **立刻回 `'unknown'`**，
 *   绝不空等预算。测不出就说测不出，不拿墙钟冒充证据。
 */
export async function awaitProcessTreeQuiesced(
  pid: number,
  opts?: { budgetMs?: number; pollMs?: number; log?: TreeQuiesceLog },
): Promise<TreeQuiesceOutcome> {
  const budgetMs = opts?.budgetMs ?? TREE_QUIESCE_BUDGET_MS
  const pollMs = opts?.pollMs ?? 25
  const deadline = Date.now() + budgetMs
  for (;;) {
    const alive = isProcessTreeAlive(pid)
    if (alive === null) return 'unknown'
    if (!alive) return 'dead'
    if (Date.now() >= deadline) {
      opts?.log?.warn('process tree still alive past the quiesce budget', { pid, budgetMs })
      return 'alive'
    }
    await Bun.sleep(pollMs)
  }
}

/** 只用到 warn 的最小日志面——避免本文件依赖 platform/logging/logger 的完整接口。 */
export interface TreeQuiesceLog {
  warn(msg: string, fields?: Record<string, unknown>): void
}

/**
 * PID-reuse noise gate 1: node_runs rows whose `startedAt` is older than this
 * window are never killed — after 48h the OS has very likely recycled the pid
 * onto an unrelated process.
 */
export const STALE_RUN_PID_MAX_AGE_MS = 48 * 3_600_000

/**
 * RFC-254: a process's command line, cross-platform. POSIX uses `ps`; Windows
 * has no `ps` and WMIC is deprecated/removed on newer builds, so it reads the
 * CommandLine via PowerShell CIM. Empty string on any failure (caller decides).
 */
function pidCommandLine(pid: number): string {
  if (process.platform === 'win32') {
    const res = Bun.spawnSync([
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ])
    return res.exitCode === 0 ? res.stdout.toString() : ''
  }
  const res = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='])
  return res.exitCode === 0 ? res.stdout.toString() : ''
}

/**
 * PID-reuse noise gate 2: the pid's command line must look like one of our
 * children (the real `opencode` binary, or `bun` running a test fixture /
 * source checkout). Anything else ⟹ the pid was recycled; leave it alone.
 */
export function pidCommandLooksLikeAgentChild(pid: number): boolean {
  try {
    return /opencode|bun/i.test(pidCommandLine(pid))
  } catch {
    return false
  }
}

/**
 * RFC-108 T9 (AR-14): the SPECIFIC variant — does the live pid's `ps` command
 * contain the EXACT binary path we spawned for this run? This distinguishes
 * "our child is still alive" from "the pid was recycled onto an unrelated
 * process" far more reliably than the fuzzy `/opencode|bun/` regex (which a
 * recycled pid running any `bun`/`opencode` would also match). Substring match
 * keeps it portable across macOS/Linux `ps`.
 */
export function pidCommandContainsBinary(pid: number, binaryPath: string): boolean {
  try {
    // RFC-254: cross-platform command-line read (POSIX `ps` / win32 CIM). Without
    // the win32 path this identity gate was a no-op on Windows (always false), so
    // a recycled PID could be killed as if it were our stale run.
    return pidCommandLine(pid).includes(binaryPath)
  } catch {
    return false
  }
}

/** RFC-328: exact launcher identity = target binary plus unpredictable nonce. */
export function pidCommandContainsLaunchIdentity(
  pid: number,
  binaryPath: string,
  launchNonce: string,
): boolean {
  if (binaryPath.length === 0 || launchNonce.length === 0) return false
  try {
    const command = pidCommandLine(pid)
    return command.includes(binaryPath) && command.includes(launchNonce)
  } catch {
    return false
  }
}

export type StaleRunKillOutcome =
  | 'no-pid'
  | 'not-alive'
  | 'window-expired'
  | 'command-mismatch'
  | 'killed'
  | 'kill-failed'

export interface StaleRunKillOpts {
  /** Override Date.now() for the startedAt window check (tests). */
  now?: number
  /** Bounded SIGTERM grace before the SIGKILL escalation. Default 1s. */
  termWaitMs?: number
  /** RFC-356: optional sink for the tree-quiesce warning. */
  quiesceLog?: TreeQuiesceLog
}

/**
 * Kill-then-proceed governance for a stale node_runs row (RFC-098 WP-8):
 * when the row's recorded child process is still alive, group-kill it
 * (SIGTERM → bounded wait → SIGKILL) so a survivor from a previous daemon
 * cannot keep writing into a worktree we are about to roll back / hand to a
 * fresh attempt. Both PID-reuse noise gates (startedAt window + `ps` command
 * shape) must pass before any signal is sent. Best-effort by contract — the
 * caller proceeds with its rollback / status flip regardless of the outcome.
 */
export async function killStaleRunProcessTree(
  run: {
    pid: number | null
    startedAt: number | null
    spawnBinaryPath?: string | null
    spawnLaunchNonce?: string | null
  },
  opts: StaleRunKillOpts = {},
): Promise<StaleRunKillOutcome> {
  const pid = run.pid
  if (typeof pid !== 'number' || pid <= 0) return 'no-pid'
  if (!isProcessAlive(pid)) return 'not-alive'
  const now = opts.now ?? Date.now()
  // The startedAt window is the TIME-based PID-reuse guard and ALWAYS applies
  // (Codex T9 review P1): after the window, the OS has likely recycled the pid,
  // so we never signal — `spawn_binary_path` is NOT a unique identity (cmd[0] may
  // be a bare `opencode` PATH lookup, or an absolute binary SHARED by concurrent
  // tasks), and skipping the window here could SIGKILL an unrelated recycled pid.
  if (typeof run.startedAt !== 'number' || now - run.startedAt >= STALE_RUN_PID_MAX_AGE_MS) {
    return 'window-expired'
  }
  // RFC-108 T9 (AR-14): command-shape gate. When we recorded the spawn binary,
  // match the live pid's command against THAT exact path (more specific than the
  // fuzzy `/opencode|bun/` regex — fewer false "our child" verdicts on an
  // in-window pid running some other bun/opencode). Mismatch ⟹ recycled pid
  // (safe → 'command-mismatch'); match ⟹ ours → kill. A 'kill-failed' from here
  // is the DANGER signal callers act on (refuse the resume rather than git-reset
  // under a live writer).
  const matchesShape =
    typeof run.spawnBinaryPath === 'string' &&
    run.spawnBinaryPath.length > 0 &&
    typeof run.spawnLaunchNonce === 'string' &&
    run.spawnLaunchNonce.length > 0
      ? pidCommandContainsLaunchIdentity(pid, run.spawnBinaryPath, run.spawnLaunchNonce)
      : typeof run.spawnBinaryPath === 'string' && run.spawnBinaryPath.length > 0
        ? pidCommandContainsBinary(pid, run.spawnBinaryPath)
        : pidCommandLooksLikeAgentChild(pid)
  if (!matchesShape) return 'command-mismatch'

  // RFC-356 T10：直接子进程没了**不等于**树没了。本函数的四个消费方里，
  // `task-execution/application/taskResume.ts` 的 resume 前回滚在返回后**紧接着往那棵树里写 git**，
  // 逃逸的后代还占着句柄时就会复现 issue #13。所以判定「killed」之前多等一跳
  // 树静默——判据本身不变（仍由 `isProcessAlive` 决定），只是不急着返回。
  const settled = async (): Promise<StaleRunKillOutcome> => {
    await awaitProcessTreeQuiesced(pid, {
      // **带外杀树用更小的预算**（不是 TREE_QUIESCE_BUDGET_MS 的 2s）。
      // 本函数的四个消费方里，`task-execution/application/taskResume.ts`
      // 的 resume 前回滚可能一路 await 到 HTTP 响应；而它自身已经等过
      // 1s（SIGTERM 宽限）+ 0.5s（SIGKILL 宽限），再叠 2s 就是 2.3 倍。
      // 500ms 足以覆盖「树已经在退出、只差最后一跳」的常态；真有顽固后代时
      // 剩下的由回收阶梯的退避接着扛——那一层本来就是为这种情况准备的。
      budgetMs: STALE_RUN_QUIESCE_BUDGET_MS,
      ...(opts.quiesceLog ? { log: opts.quiesceLog } : {}),
    })
    return 'killed'
  }
  killProcessTree(pid, 'SIGTERM')
  const termWaitMs = opts.termWaitMs ?? 1_000
  const termDeadline = Date.now() + termWaitMs
  while (Date.now() < termDeadline) {
    if (!isProcessAlive(pid)) return await settled()
    await Bun.sleep(50)
  }
  killProcessTree(pid, 'SIGKILL')
  const killDeadline = Date.now() + 500
  while (Date.now() < killDeadline) {
    if (!isProcessAlive(pid)) return await settled()
    await Bun.sleep(50)
  }
  return 'kill-failed'
}

// ─────────────────────────────────────────────────────────────────────────
// RFC-284 T7（2026-08-12 审计 N20）——「promise vs 定时 fallback」竞速的唯一
// 拼写。此前 util/git.ts 与 gitRepoCache.ts 各持一份逐字相同的 250ms drained
// race（管道排水兜底）。语义与原实现逐字节一致：定时器不 clear、不 unref
// （竞速已决后空转触发无害——保持原语义，勿"顺手优化"）。
export function raceWithFallback<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))])
}

// ─────────────────────────────────────────────────────────────────────────
// RFC-284 T8（2026-08-12 审计 N20/N21）——版本/枚举探针的唯一 spawn 骨架。
//
// 此前三胞胎（runtime/opencode/util probeOpencode、runtime/claudeCode/probe、
// util/opencode-models〔T19 已迁 runtime/opencode/models〕）各持同形骨架且杀链
// 已现分叉。统一语义（设计门修订版）：
//   - POSIX 用 detached 进程组承接整树清理；Windows 不开 detached，因为 Bun
//     通过 `.cmd` wrapper 启动时会丢 pipe 输出，且树杀本来就走 Job Object/taskkill；
//   - 超时杀 = killProcessTree（posix 与原「kill(-pid) 回退 proc.kill」字节
//     等价，win32 额外获得 taskkill 树杀）；
//   - finally 收尾 reap = **仅负 PGID、无正 PID 回退**（direct child 已被
//     await exited 收割，正 PID 可能已被复用——杀回退会误杀无关进程，
//     opencode-models 注释里的既有安全裁决，升格为统一语义）；
//   - 读策略两形态：缺省 = exit 先行、仅 exit-0 且有界读 stdout（探针形态，
//     防孙进程持管道让 text() 永不 EOF）；给了 maxBytes = 双流并发 capped 读
//     + 无条件 await（models 形态，失败路径需要 stderr 文本）+ stdin ignore。
//   - Bun.spawn 本身抛错（binary 缺失/不可执行）**原样上抛**，由调用方按各自
//     语义处置（twins warn-not-executable，models 冒泡给上层）。
// 三胞胎的告警文案/registry 记录/semver 判定等策略全部留在各调用方。

export interface VersionProbeOpts {
  /**
   * RFC-317 T36（EK-02 / 能力影响 C4）—— **必填**。
   *
   * 改造前它可省略，而省略时这个函数会同时失去四样东西：进程树治理、树杀
   * （没有 timer 就没有 killProcessTree）、超时本身、以及 stdout 的读取上限
   * （`outPromise` 不再与超时赛跑）。也就是说「忘了写一个字段」= 一次可以永久挂起、
   * 且挂起时连子孙进程都收不掉的 spawn——而 daemon 启动路径与 doctor 正是这么调的。
   *
   * 无 timeout 模式已**删除**（delete > deprecate）：没有默认值可继承，调用方要么给
   * 自己的值，要么显式写 `DEFAULT_VERSION_PROBE_TIMEOUT_MS`。
   */
  timeoutMs: number
  env?: Record<string, string | undefined>
  cwd?: string
  /** 设置即切换 models 形态（见头注）。 */
  maxBytes?: number
  /** finally 组 reap 后有界等待组死的窗口（models 形态用；缺省 0 = 即杀即返）。 */
  awaitReapMs?: number
}

/**
 * 没有自己的时长判断时该用的探测超时。
 *
 * 是一个**具名常量**而不是签名上的默认值：默认值会让「忘了写」与「决定用默认」在
 * 代码里长得一模一样，而这两件事在一次可能永久挂起的 spawn 上不是一回事。
 */
export const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 10_000

export interface VersionProbeResult {
  timedOut: boolean
  exitCode: number
  stdout: string
  /** 仅 maxBytes 形态填充；探针形态恒 ''。 */
  stderr: string
}

// 语义照抄 opencode-models 原实现：**整 chunk 累计**（total<cap 才收、不裁
// 边界 chunk——捕获可略超 cap），且读到 EOF 不提前停（保持排水、防子进程管道
// 楔死）。勿"顺手"改成精确裁剪——那是行为变更。
/**
 * RFC-317 T35（EK-01）—— 导出给平台外的 spawn 站点复用。
 *
 * 「读完再判断长度」不是限制：字节已经在 daemon 的堆里了。一个话痨的外部适配器会在
 * 那条 `if (stdout.length > LIMIT)` 跑到之前就把进程撑爆。
 */
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | undefined,
  cap: number,
): Promise<string> {
  if (stream === undefined) return ''
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined && total < cap) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } catch {
    /* stream closed under us (kill) */
  }
  return Buffer.concat(chunks).toString('utf-8')
}

/** 组是否仍有成员（kill 0 探测；EPERM=存在但无权，也算活）。 */
function processGroupAlive(groupLeaderPid: number): boolean {
  try {
    process.kill(-groupLeaderPid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * finally 收尾 reap：仅负 PGID、无正 PID 回退（direct child 已被 exited 收割，
 * 正 PID 可能已被复用——回退会误杀无关进程；opencode-models 的既有安全裁决）。
 * `awaitMs` > 0 时在杀后给内核一个有界窗口确认组死（models 形态）。
 */
/**
 * RFC-317 T35（EK-01）—— 导出给平台外的 spawn 站点复用。
 *
 * 「杀完之后有界地等整组死透」和「杀」本身是一对：只杀不等，调用方紧接着删目录
 * 就会和幸存孙进程的写入赛跑。
 */
export async function reapDetachedGroup(pid: number | undefined, awaitMs: number): Promise<void> {
  if (typeof pid !== 'number' || pid <= 0) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    return /* group already gone */
  }
  const deadline = Date.now() + awaitMs
  while (Date.now() < deadline && processGroupAlive(pid)) {
    await Bun.sleep(10)
  }
}

export async function spawnVersionProbe(
  argv: readonly string[],
  opts: VersionProbeOpts,
): Promise<VersionProbeResult> {
  const proc = Bun.spawn({
    ...platformSpawnOptionsForHost(),
    cmd: [...argv],
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    stdout: 'pipe',
    stderr: 'pipe',
    ...(opts.maxBytes !== undefined ? { stdin: 'ignore' } : {}),
    detached: detachedProcessGroup(),
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killProcessTree(proc.pid, 'SIGKILL')
  }, opts.timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  try {
    if (opts.maxBytes !== undefined) {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamCapped(proc.stdout as ReadableStream<Uint8Array> | undefined, opts.maxBytes),
        readStreamCapped(proc.stderr as ReadableStream<Uint8Array> | undefined, opts.maxBytes),
        proc.exited,
      ])
      return { timedOut, exitCode, stdout, stderr }
    }
    const outPromise = new Response(proc.stdout).text().catch(() => '')
    const exitCode = await proc.exited
    let stdout = ''
    if (!timedOut && exitCode === 0) {
      stdout = await Promise.race([
        outPromise,
        new Promise<string>((res) => setTimeout(() => res(''), opts.timeoutMs)),
      ])
    }
    return { timedOut, exitCode, stdout, stderr: '' }
  } finally {
    clearTimeout(timer)
    if (detachedProcessGroup()) await reapDetachedGroup(proc.pid, opts.awaitReapMs ?? 0)
  }
}
