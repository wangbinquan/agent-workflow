// RFC-635 C1: Pure LPT weighted shard assignment and deterministic seeded shuffle logic
// for Vitest 4's WeightedShardSequencer (zero third-party imports for direct testability).
import { existsSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'

export interface WeightedShardItem<T> {
  readonly item: T
  readonly key: string
  readonly weight: number
}

export const DOM_ISOLATED_ENV_OVERHEAD_MS = 2_500

const PROJECT_BASE_WEIGHT_MS: Readonly<Record<string, number>> = {
  'dom-isolated': 1_200,
  'dom-shared': 350,
  'node-isolated': 400,
  'source-guards': 40,
}

let cachedTimingsRoot: string | null = null
let cachedTimings: Readonly<Record<string, number>> = {}

export function loadFrontendTimings(root: string): Readonly<Record<string, number>> {
  if (cachedTimingsRoot === root) return cachedTimings
  cachedTimingsRoot = root
  const candidates = [
    resolve(root, '../../.github/frontend-test-timings.json'),
    resolve(root, '.github/frontend-test-timings.json'),
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as {
        version?: unknown
        files?: Record<string, unknown>
      } | null
      if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') {
        const clean: Record<string, number> = {}
        for (const [key, value] of Object.entries(parsed.files)) {
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            clean[key] = value
          }
        }
        cachedTimings = clean
        return cachedTimings
      }
    } catch {
      // Ignore corrupt/missing optional timing hints and fall back to static estimates.
    }
  }
  cachedTimings = {}
  return cachedTimings
}

export function estimateFrontendTestWeight(
  projectName: string | undefined,
  relPath: string,
  fileSizeBytes: number,
  timings: Readonly<Record<string, number>> = {},
): number {
  const normalized = relPath.replaceAll('\\', '/')
  const prefixed = normalized.startsWith('packages/frontend/')
    ? normalized
    : `packages/frontend/${normalized}`
  const envOverhead = projectName === 'dom-isolated' ? DOM_ISOLATED_ENV_OVERHEAD_MS : 0
  const recorded = timings[prefixed] ?? timings[normalized]
  if (typeof recorded === 'number' && Number.isFinite(recorded) && recorded > 0) {
    return recorded + envOverhead
  }
  const base = PROJECT_BASE_WEIGHT_MS[projectName ?? ''] ?? 250
  const sizeBonus = Math.min(1_500, Math.round(Math.max(0, fileSizeBytes) / 32))
  return base + envOverhead + sizeBonus
}

/**
 * Pure LPT greedy bin-packing across `count` shards (1-based `index`).
 * Sorts descending by `(weight, key)` so every shard computes the exact same
 * pairwise-disjoint complete partition.
 */
export function assignWeightedShards<T>(
  items: readonly WeightedShardItem<T>[],
  index: number,
  count: number,
): T[] {
  if (count <= 1) return items.map((entry) => entry.item)
  if (!Number.isInteger(index) || index < 1 || index > count) {
    throw new Error(`Invalid shard index ${index}/${count}`)
  }
  const sorted = [...items].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key))
  const buckets = Array.from({ length: count }, () => ({ items: [] as T[], totalWeight: 0 }))
  for (const entry of sorted) {
    let best = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i]!.totalWeight < buckets[best]!.totalWeight) best = i
    }
    buckets[best]!.items.push(entry.item)
    buckets[best]!.totalWeight += entry.weight
  }
  return buckets[index - 1]!.items
}

/** Deterministic seeded Fisher-Yates shuffle (Mulberry32 PRNG). */
export function deterministicShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items]
  let state = Math.trunc(seed) >>> 0 || 1
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    const tmp = out[i]!
    out[i] = out[j]!
    out[j] = tmp
  }
  return out
}

export interface SpecLike {
  readonly moduleId: string
  readonly project: { readonly name?: string }
}

export function shardWeightedSpecs<T extends SpecLike>(
  files: readonly T[],
  root: string,
  shard: { readonly index: number; readonly count: number } | undefined,
): T[] {
  if (!shard || shard.count <= 1) return [...files]
  const timings = loadFrontendTimings(root)
  const weighted: WeightedShardItem<T>[] = files.map((spec) => {
    const rel = relative(root, spec.moduleId).replaceAll('\\', '/')
    let size = 0
    try {
      size = statSync(spec.moduleId).size
    } catch {
      size = 0
    }
    return {
      item: spec,
      key: `${spec.project.name ?? ''}:${rel}`,
      weight: estimateFrontendTestWeight(spec.project.name, rel, size, timings),
    }
  })
  return assignWeightedShards(weighted, shard.index, shard.count)
}

export function sortWeightedSpecs<T>(
  files: readonly T[],
  sequence:
    | { readonly shuffle?: boolean | { readonly files?: boolean }; readonly seed: number }
    | undefined,
): T[] | null {
  const shuffleOpt = sequence?.shuffle
  const shouldShuffle =
    shuffleOpt === true ||
    (typeof shuffleOpt === 'object' && shuffleOpt !== null && shuffleOpt.files === true)
  if (shouldShuffle && sequence) {
    return deterministicShuffle(files, sequence.seed)
  }
  return null
}
