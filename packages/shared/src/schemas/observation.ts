import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'

// RFC-371 v2 (design/RFC-371-run-observability/redesign-v2-20261014.md) — what one
// runtime call is on the wire, and the price lines. Every number here is an exact
// integer (tokens, CNY nano-yuan).
//
// RFC-630: the statistics built from these rows — scopes, measures, breakdowns, the unit
// view — are in `./observability`. The request and response types of the five tabs this
// file used to carry went with the page they served.

export const OBSERVATION_CALL_STATUSES = [
  'running',
  'done',
  'failed',
  'canceled',
  'interrupted',
] as const
export type ObservationCallStatus = (typeof OBSERVATION_CALL_STATUSES)[number]
/** pending: running with no usage yet; partial: a lower bound; none: ended unreported. */
export const OBSERVATION_USAGE_STATES = ['pending', 'partial', 'complete', 'none'] as const
export type ObservationUsageState = (typeof OBSERVATION_USAGE_STATES)[number]
export const OBSERVATION_COST_STATES = ['none', 'priced', 'partial', 'unpriced'] as const
export type ObservationCostState = (typeof OBSERVATION_COST_STATES)[number]

/** The longest window one request may aggregate. */
export const OBSERVATION_MAX_WINDOW_MS = 366 * 86_400_000

/** Additive totals of a set of calls. */
export interface ObservationUsage {
  readonly calls: number
  /** Calls whose usage is pending, partial or unreported: totals are a lower bound. */
  readonly incompleteCalls: number
  readonly failedCalls: number
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  /** Includes reasoning; reasoning is its known subset, never added twice. */
  readonly output: number
  readonly reasoning: number
  /** CNY in nano-yuan (10⁻⁹) of the priced part. */
  readonly costNano: number
  /** Calls with tokens but no (or partial) price. */
  readonly unpricedCalls: number
}

export interface ObservationModelUsage {
  readonly model: string
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
  /** null: unpriced. */
  readonly costNano: number | null
}

export interface ObservationCall {
  readonly id: string
  readonly purpose: 'task' | 'system'
  readonly taskId: string | null
  readonly systemKind: string | null
  readonly systemLabel: string | null
  readonly nodeRunId: string | null
  readonly nodeId: string | null
  readonly attempt: number | null
  readonly agentId: string | null
  readonly agentName: string
  /** Price-line key: a runtime registration id, or a built-in runtime key. */
  readonly runtimeId: string | null
  readonly runtimeName: string | null
  readonly protocol: string
  readonly status: ObservationCallStatus
  readonly startedAt: number
  readonly endedAt: number | null
  readonly usageState: ObservationUsageState
  readonly costState: ObservationCostState
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
  readonly costNano: number
  readonly models: readonly ObservationModelUsage[]
}

// -- Pricing -----------------------------------------------------------------

/** CNY per million tokens, at most 6 decimals (and below ¥1e9, so the integer
 * micro-yuan form stays a safe integer); null is unknown, never free. */
export const ObservationRateSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,8})(\.\d{1,6})?$/)
  .nullable()
export const ObservationRatesSchema = z
  .object({
    input: ObservationRateSchema,
    cacheRead: ObservationRateSchema,
    cacheWrite: ObservationRateSchema,
    output: ObservationRateSchema,
  })
  .strict()
export type ObservationRates = z.infer<typeof ObservationRatesSchema>

export const SaveObservationPriceSchema = z
  .object({
    model: z.string().trim().min(1).check(utf16MaxLength(300)),
    rates: ObservationRatesSchema,
    effectiveFrom: z.number().int().min(0),
    note: z.string().trim().check(utf16MaxLength(2000)).default(''),
    /** Compare-and-set against the newest version of this price line. */
    expectedLatestId: z.string().min(1).check(utf16MaxLength(64)).nullable(),
  })
  .strict()
export type SaveObservationPrice = z.infer<typeof SaveObservationPriceSchema>

export interface ObservationPrice {
  readonly id: string
  readonly runtimeId: string
  readonly model: string
  readonly rates: ObservationRates
  readonly effectiveFrom: number
  readonly createdAt: number
  readonly createdBy: string
  readonly note: string
}

export interface ObservationPriceLine {
  readonly model: string
  /** Calls of this runtime that reported this model. */
  readonly calls: number
  readonly current: ObservationPrice | null
}

export interface ObservationPricingRuntime {
  readonly runtimeId: string
  readonly name: string
  readonly protocol: string
  /** A protocol's built-in default runtime rather than a registration. */
  readonly builtin: boolean
  readonly configuredModel: string | null
  readonly models: readonly ObservationPriceLine[]
}

export interface ObservationPricingDirectory {
  readonly runtimes: readonly ObservationPricingRuntime[]
}

export interface ObservationPriceHistory {
  readonly items: readonly ObservationPrice[]
}

/**
 * A call that ran without a runtime registration (a system agent configured
 * through a legacy `*Model` setting, or a protocol fallback) used the
 * protocol's built-in default runtime. It keeps a price line of its own,
 * keyed `builtin:<protocol>`, so it can be priced like any registration.
 */
export const OBSERVATION_BUILTIN_PROTOCOLS = ['opencode', 'claude-code'] as const
const BUILTIN_RUNTIME_PREFIX = 'builtin:'

export function observationBuiltinRuntimeId(protocol: string): string {
  return `${BUILTIN_RUNTIME_PREFIX}${protocol}`
}

/** The protocol of a built-in runtime key, or null for a registration id. */
export function observationBuiltinProtocol(runtimeId: string | null): string | null {
  return runtimeId !== null && runtimeId.startsWith(BUILTIN_RUNTIME_PREFIX)
    ? runtimeId.slice(BUILTIN_RUNTIME_PREFIX.length)
    : null
}

const RATE_PATTERN = /^(0|[1-9]\d{0,8})(?:\.(\d{1,6}))?$/

/** `"2.5"` → 2_500_000 micro-yuan per million tokens. */
export function observationRateToMicro(rate: string): number {
  const match = RATE_PATTERN.exec(rate)
  if (!match) throw new RangeError('invalid-rate')
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0') || '0')
}

/** 2_500_000 → `"2.5"`. */
export function observationMicroToRate(micro: number): string {
  const whole = Math.floor(micro / 1_000_000)
  const fraction = String(micro % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : String(whole)
}

/** Nano-yuan → `¥` amount with at most 6 decimals; tiny non-zero amounts are marked. */
export function formatObservationCny(nano: number): string {
  if (nano > 0 && nano < 1000) return '< ¥0.000001'
  const micro = Math.round(nano / 1000)
  const whole = Math.floor(micro / 1_000_000)
  const fraction = String(micro % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0')
  return `¥${whole.toLocaleString('en-US')}.${fraction}`
}

const NANO_PER_YUAN = 1_000_000_000
const NANO_PER_FEN = 10_000_000

/**
 * RFC-630 — an amount added up over calls, as the observation page writes it in tiles, tables
 * and charts: to the fen from one yuan up (`¥6,814.23`), and exact below one yuan
 * (`¥0.004213`), where the decimals are the number. The cost of one call keeps its exact
 * value (`formatObservationCny`).
 */
export function formatObservationAmount(nano: number): string {
  return formatObservationCny(
    nano >= NANO_PER_YUAN ? Math.round(nano / NANO_PER_FEN) * NANO_PER_FEN : nano,
  )
}
