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

export const FRONTEND_PROJECT_ORDER: readonly string[] = Object.freeze([
  'dom-isolated',
  'node-isolated',
  'dom-shared',
  'source-guards',
])

const PROJECT_BASE_WEIGHT_MS: Readonly<Record<string, number>> = {
  'dom-isolated': 1_200,
  'dom-shared': 350,
  'node-isolated': 400,
  'source-guards': 40,
}

function projectOrderRank(name: string): number {
  const idx = FRONTEND_PROJECT_ORDER.indexOf(name)
  return idx >= 0 ? idx : FRONTEND_PROJECT_ORDER.length
}

function isSpecLikeItem(item: unknown): item is SpecLike {
  return (
    typeof item === 'object' &&
    item !== null &&
    'project' in item &&
    typeof (item as { project?: unknown }).project === 'object' &&
    (item as { project?: unknown }).project !== null
  )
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
  if (!Number.isInteger(shard.index) || shard.index < 1 || shard.index > shard.count) {
    throw new Error(`Invalid shard index ${shard.index}/${shard.count}`)
  }
  const timings = loadFrontendTimings(root)
  const byProject = new Map<string, WeightedShardItem<T>[]>()
  for (const spec of files) {
    const projectName = spec.project.name ?? ''
    const rel = relative(root, spec.moduleId).replaceAll('\\', '/')
    let size = 0
    try {
      size = statSync(spec.moduleId).size
    } catch {
      size = 0
    }
    const bucket = byProject.get(projectName) ?? []
    bucket.push({
      item: spec,
      key: `${projectName}:${rel}`,
      weight: estimateFrontendTestWeight(spec.project.name, rel, size, timings),
    })
    byProject.set(projectName, bucket)
  }
  // RFC-705 T1c: Stratified per-project LPT into shared global buckets ensures each shard
  // receives balanced `dom-isolated`, `dom-shared`, and `source-guards` load independently
  // of synthetic overhead constants while keeping total shard weights equalized.
  const projectNames = [...byProject.keys()].sort(
    (a, b) => projectOrderRank(a) - projectOrderRank(b) || a.localeCompare(b),
  )
  const buckets = Array.from({ length: shard.count }, () => ({
    items: [] as T[],
    totalWeight: 0,
  }))
  for (const projectName of projectNames) {
    const entries = byProject
      .get(projectName)!
      .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key))
    for (const entry of entries) {
      let best = 0
      for (let i = 1; i < buckets.length; i += 1) {
        if (buckets[i]!.totalWeight < buckets[best]!.totalWeight) best = i
      }
      buckets[best]!.items.push(entry.item)
      buckets[best]!.totalWeight += entry.weight
    }
  }
  return buckets[shard.index - 1]!.items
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
  if (!shouldShuffle || !sequence) return null
  if (files.length === 0 || !isSpecLikeItem(files[0])) {
    return deterministicShuffle(files, sequence.seed)
  }
  // RFC-705 T1c: Group specs by Vitest project before applying deterministic seeded shuffle
  // within each project so Vitest 4's `isEqualRunner` keeps `isolate: false` workers warm
  // across `dom-shared` and `source-guards` instead of killing ~46% of workers mid-shard.
  const groups = new Map<string, T[]>()
  for (const spec of files) {
    const projectName = isSpecLikeItem(spec) ? (spec.project.name ?? '') : ''
    const group = groups.get(projectName) ?? []
    group.push(spec)
    groups.set(projectName, group)
  }
  const projectNames = [...groups.keys()].sort(
    (a, b) => projectOrderRank(a) - projectOrderRank(b) || a.localeCompare(b),
  )
  const out: T[] = []
  for (let idx = 0; idx < projectNames.length; idx++) {
    const projectName = projectNames[idx]!
    const shuffledGroup = deterministicShuffle(groups.get(projectName)!, sequence.seed + idx * 31)
    out.push(...shuffledGroup)
  }
  return out
}
