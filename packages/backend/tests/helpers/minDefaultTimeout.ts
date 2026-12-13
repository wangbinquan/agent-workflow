// RFC-696 T2a (B3): Monotonic default-timeout floor for migration shared PG batches.
// Never lowers an already-higher CLI `--timeout=...` or `AW_TEST_BATCH_MIN_TIMEOUT_MS` floor,
// so a 20s file cannot clobber a 120s sibling inside `shared-pg-migration-v2v3-*`.
// Audited strictly for `MIGRATION_PG_V2_V3_BATCH_POOL_FILES` (never Core pools).
import { setDefaultTimeout } from 'bun:test'

let currentDefaultTimeoutFloorMs = 0

function parseEnvBatchMinTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env.AW_TEST_BATCH_MIN_TIMEOUT_MS?.trim()
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

export function computeMinDefaultTimeoutTarget(
  requestedMs: number,
  env: Record<string, string | undefined> = process.env,
  currentFloorMs = currentDefaultTimeoutFloorMs,
): number {
  const safeRequested =
    Number.isFinite(requestedMs) && requestedMs > 0 ? Math.trunc(requestedMs) : 0
  const envFloor = parseEnvBatchMinTimeoutMs(env)
  return Math.max(currentFloorMs, envFloor, safeRequested)
}

export function ensureMinDefaultTimeout(
  requestedMs: number,
  env: Record<string, string | undefined> = process.env,
): number {
  const target = computeMinDefaultTimeoutTarget(requestedMs, env, currentDefaultTimeoutFloorMs)
  if (target > 0) {
    // Always re-apply `setDefaultTimeout(target)` for the active file: Bun resets per-file
    // default timeout to 5000ms between files inside one batched `bun test` process, so skipping
    // the call when `target === currentDefaultTimeoutFloorMs` would drop later files back to 5s.
    currentDefaultTimeoutFloorMs = target
    setDefaultTimeout(target)
  }
  return currentDefaultTimeoutFloorMs
}

export function getCurrentMinDefaultTimeoutFloorForTests(): number {
  return currentDefaultTimeoutFloorMs
}

export function resetMinDefaultTimeoutFloorForTests(): void {
  currentDefaultTimeoutFloorMs = 0
}
