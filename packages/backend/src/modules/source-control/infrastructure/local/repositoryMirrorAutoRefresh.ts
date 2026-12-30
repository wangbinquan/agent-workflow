// RFC-210 G7 — periodic background refresh of cached repos and their submodules.
//
// Without it a cached mirror only ever advances when a task launches (the warm
// fetch on reuse) or a user clicks Refresh by hand. A repo nobody has launched
// against for a week is a week stale, and so are its submodules.
//
// Shape follows the established ticker pattern in this codebase (see
// eventsArchive / gc): a `{ stop }` handle, a re-entrancy flag so a slow tick
// never overlaps itself, `loadConfig()` per tick so settings changes apply
// without a daemon restart, and errors that are logged rather than thrown —
// a background refresh must never be able to take the daemon down.

import { isFileSchemeUrl, type Config } from '@agent-workflow/shared'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { RepositoryRefreshRounds } from '../../application/ports/repositoryMirrors'
import type { RepositoryWorkspaceStore } from '../../application/ports/repositoryWorkspaceStore'
import { refreshCachedRepo } from './repositoryMirrorCache'
import { createLogger } from '@/platform/logging/logger'
import { createManagedPeriodicJob } from '@/platform/background/managedPeriodicJob'

const log = createLogger('submodule-refresh')

const HOUR_MS = 60 * 60 * 1000
export const DEFAULT_REFRESH_INTERVAL_MS = 6 * HOUR_MS
export const DEFAULT_ONLY_RECENT_DAYS = 30

type RefreshConfig = Pick<Config, 'submoduleAutoRefresh'>

interface RefreshedRepo {
  readonly id: string
  readonly url: string
}

/**
 * Repos due for a background refresh, and those whose turn has not come.
 *
 * Two conditions for being due, both deliberate:
 *  - never auto-refreshed, or last auto-refresh older than one interval;
 *  - fetched by a USER path (task-launch warm fetch or manual refresh) within
 *    `onlyRecentDays`.
 *
 * The second is what keeps this from being a network storm: a machine can
 * accumulate dozens of mirrors from one-off experiments, and re-fetching those
 * forever serves nobody. Critically, the background loop itself does NOT advance
 * `last_fetched_at` (`refreshCachedRepo(..., { touchRecency: false })`) — if it
 * did, every tick would renew this very recency gate and an abandoned mirror
 * would never age out. The loop's cadence lives in `last_auto_refresh_at`, which
 * is tracked separately precisely so it can be reasoned about independently of
 * user traffic.
 *
 * RFC-747: `waiting` are the others the loop keeps fresh and nobody has fetched since it last tried: what their last
 * automatic refresh failed at still holds.
 */
export async function selectDueRepos(
  store: RepositoryWorkspaceStore,
  opts: { now: number; intervalMs: number; onlyRecentDays: number },
): Promise<{ readonly due: readonly RefreshedRepo[]; readonly waiting: readonly RefreshedRepo[] }> {
  const dueBefore = opts.now - opts.intervalMs
  const freshAfter = opts.now - opts.onlyRecentDays * 24 * HOUR_MS
  const due: RefreshedRepo[] = []
  const waiting: RefreshedRepo[] = []
  // RFC-287 G5：`file://` 存量镜像**不再自动保鲜**。
  //
  // 启动面已按非法参数拒了它（schemas/task.ts 的 refineRepoSourceFields），但后台
  // 保鲜是**另一条独立通道**：它按 last_fetched_at 自己选行、不经任何启动校验。
  // 漏掉这里，一个再也不能被启动的 file:// 镜像仍会被 daemon 定时 fetch——既白烧
  // 磁盘与句柄，又会在源目录被删后每小时刷一条无人能处理的失败告警。
  // 判据用 `url_redacted`：明文 URL 只以密文列存在（`url_enc`），而脱敏只动
  // userinfo、**scheme 原样保留**（git-url.ts 的 redactGitUrl 两趟都只吃 `user:pass@`），
  // 所以它是这里唯一既够用又不必解密的信号。
  //
  // 判据**必须 fail-closed**：`url_redacted` 为 NULL 时我们根本不知道 scheme，就
  // 不能自动去 fetch 它。NULL 不是理论情形——`repairCachedRepoRedaction` 在密钥
  // 丢失/轮换导致解封失败时会 `continue`，把该行的 url_redacted 原样留在 NULL
  // （repoCredentials.ts 的 'wrong or lost secret.key?' 分支）。原先只排除「非空
  // 字符串且匹配 file」，于是这类存量行照旧进保鲜、照旧 fetch 本机源目录——G5 对
  // 它完全失效。（T14 实现门。）
  //
  // 排掉 NULL 行也不会误伤：它们的 URL 已经解不出来，本来就不能被启动，唯一正确
  // 的处置是等人补回密钥、由 repair 把 url_redacted 填好再谈保鲜。
  for (const row of await store.listCachedReposInUse({ freshAfter })) {
    const url = row.urlRedacted
    if (url === null || url.trim().length === 0 || isFileSchemeUrl(url)) continue
    if (row.lastAutoRefreshAt === null || row.lastAutoRefreshAt < dueBefore)
      due.push({ id: row.id, url })
    else if (row.lastFetchedAt <= row.lastAutoRefreshAt) waiting.push({ id: row.id, url })
  }
  return { due, waiting }
}

/**
 * One tick: refresh every due repo, serially.
 *
 * Serial on purpose. `refreshCachedRepo` takes the per-URL lock, so parallel
 * ticks would mostly queue behind each other anyway, and a background job has no
 * business competing with task launches for network and disk.
 *
 * A failing repo is logged, reported and skipped — one unreachable remote must
 * not stop the rest of the sweep.
 */
export async function refreshDueRepos(
  store: RepositoryWorkspaceStore,
  cfg: RefreshConfig,
  rounds: Pick<RepositoryRefreshRounds, 'ended' | 'pieceFailed'>,
  opts?: { now?: () => number; appHome?: string; secretBox?: SecretBox },
): Promise<{ refreshed: number; failed: number }> {
  const enabled = cfg.submoduleAutoRefresh?.enabled ?? true
  if (!enabled) {
    rounds.ended([])
    return { refreshed: 0, failed: 0 }
  }
  const now = opts?.now ?? Date.now
  const intervalMs = cfg.submoduleAutoRefresh?.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
  const onlyRecentDays = cfg.submoduleAutoRefresh?.onlyRecentDays ?? DEFAULT_ONLY_RECENT_DAYS

  const { due, waiting } = await selectDueRepos(store, { now: now(), intervalMs, onlyRecentDays })
  const open = waiting.map((repo) => repo.url)
  if (due.length === 0) {
    rounds.ended(open)
    return { refreshed: 0, failed: 0 }
  }

  let refreshed = 0
  let failed = 0
  for (const repo of due) {
    try {
      const res = await refreshCachedRepo(
        // Thread the tick's clock through so every timestamp in one sweep — the
        // selection cut-off, last_auto_refresh_at, and refreshCachedRepo's own
        // internal `now` — shares a single source. In production `now` is
        // Date.now, so behaviour is unchanged; tests can drive time deterministically.
        {
          store,
          now,
          ...(opts?.appHome !== undefined ? { appHome: opts.appHome } : {}),
          ...(opts?.secretBox !== undefined ? { secretBox: opts.secretBox } : {}),
        },
        repo.id,
        // RFC-210 G7 self-renewal fix: advance the mirror WITHOUT touching
        // last_fetched_at, else this loop keeps its own selection alive forever
        // (selectDueRepos gates on last_fetched_at) and abandoned mirrors never
        // age out. The loop's own cadence lives in last_auto_refresh_at.
        { touchRecency: false },
      )
      refreshed += 1
      if (!res.submoduleSyncOk) {
        // Not a failure of the refresh itself — the parent fetch succeeded (the
        // submodule telemetry columns advance regardless; only last_fetched_at
        // is held back). Surfaced through the repo row's existing submodule
        // telemetry columns, which /repos already renders.
        log.warn('submodule sync failed during auto-refresh', {
          repoId: repo.id,
          url: repo.url,
          error: res.submoduleSyncError ?? '',
        })
      }
    } catch (err) {
      failed += 1
      log.warn('auto-refresh failed', {
        repoId: repo.id,
        url: repo.url,
        error: err instanceof Error ? err.message : String(err),
      })
      rounds.pieceFailed(repo.url, err)
    }
    // Each one after its own turn: a crash mid-sweep leaves the untouched repos due, and a refresh by hand while the
    // others are still being done is the later one.
    await store.stampAutoRefreshed([repo.id], now())
  }
  log.info('submodule auto-refresh tick', { due: due.length, refreshed, failed })
  rounds.ended(open)
  return { refreshed, failed }
}

/** Select a live asynchronous source before arming the default cadence. */
export async function startConfiguredSubmoduleRefreshLoop(
  store: RepositoryWorkspaceStore,
  configuration: { readonly read: () => RefreshConfig | Promise<RefreshConfig> },
  rounds: RepositoryRefreshRounds,
  intervalMs: number = HOUR_MS,
  appHome?: string,
  secretBox?: SecretBox,
): Promise<{
  stop: () => void
  reconfigure: () => Promise<boolean>
  awaitIdle: () => Promise<void>
}> {
  const initial = intervalMs === HOUR_MS ? await configuration.read() : undefined
  const loop = createSubmoduleRefreshLoop(
    store,
    () => configuration.read(),
    rounds,
    intervalMs,
    appHome,
    secretBox,
    initial,
  )
  return { ...loop, reconfigure: async () => await loop.reconfigure() }
}

function createSubmoduleRefreshLoop(
  store: RepositoryWorkspaceStore,
  loadConfig: () => RefreshConfig | Promise<RefreshConfig>,
  rounds: RepositoryRefreshRounds,
  intervalMs: number,
  appHome?: string,
  secretBox?: SecretBox,
  initial?: RefreshConfig,
): {
  stop: () => void
  reconfigure: () => boolean | Promise<boolean>
  awaitIdle: () => Promise<void>
} {
  let stopped = false
  let revision = 0
  const pending = new Set<Promise<unknown>>()
  const job = createManagedPeriodicJob({
    run: async () => {
      const current = await loadConfig()
      if (stopped) return
      await refreshDueRepos(store, current, rounds, {
        ...(appHome !== undefined ? { appHome } : {}),
        ...(secretBox !== undefined ? { secretBox } : {}),
      })
    },
    minPositiveMs: intervalMs < 60_000 ? 1 : 60_000,
    onInvalid: (value) => log.error('submodule refresh interval invalid; loop disabled', { value }),
    onError: (err) => {
      log.error('submodule auto-refresh tick failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      rounds.failed(err)
    },
  })
  const apply = (current: RefreshConfig, ownerRevision: number): boolean => {
    if (stopped || ownerRevision !== revision) return false
    const refresh = current.submoduleAutoRefresh
    if (refresh?.enabled === false) {
      // Switched off, nothing runs any more that could be failing; a tick under way still reports what it did.
      const told: Promise<unknown> = job.awaitIdle().then(() => {
        pending.delete(told)
        if (ownerRevision === revision) rounds.ended([])
      })
      pending.add(told)
      return job.reconfigure(0)
    }
    const configured = refresh?.intervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    return job.reconfigure(Math.min(configured, HOUR_MS))
  }
  const reconfigure = (): boolean | Promise<boolean> => {
    if (stopped) return false
    const ownerRevision = ++revision
    const current = loadConfig()
    if (!(current instanceof Promise)) return apply(current, ownerRevision)
    const change = current
      .then((config) => apply(config, ownerRevision))
      .finally(() => pending.delete(change))
    pending.add(change)
    return change
  }
  if (intervalMs === HOUR_MS) {
    // The legacy entry point reads synchronously; the async entry point already awaited its initial snapshot.
    if (initial === undefined) {
      const configured = reconfigure()
      if (configured instanceof Promise) {
        void configured.catch((err: unknown) => {
          log.error('submodule refresh initial configuration failed', {
            error: err instanceof Error ? err.message : String(err),
          })
        })
      }
    } else apply(initial, ++revision)
  } else job.reconfigure(intervalMs)
  return {
    stop() {
      stopped = true
      revision += 1
      job.stop()
    },
    reconfigure,
    async awaitIdle() {
      // Each reconfigure caller owns its read error. Drain every read before
      // awaiting the tick, including when one of those reads has rejected.
      while (pending.size > 0) await Promise.allSettled(pending)
      await job.awaitIdle()
    },
  }
}
