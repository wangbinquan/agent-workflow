// Pure RFC-626 fixture/oracle reading and token matching helpers without PG or daemon imports.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { FIXTURES, sha256 } from '../../../../../scripts/release-upgrade/lib/io'
import type { Json } from '../../../../../scripts/release-upgrade/lib/model'
import { encodedKey, equal, invariant, keyCell, normalized, UPGRADE_TIME, type Row } from './data'

export const RFC626_FIXTURES = join(FIXTURES, 'rfc626')
export type Provider = 'sqlite' | 'postgresql'

/** Database integer/bigint/bytes representations compare equal (data.ts `normalized`). */
export function canonicalOf(value: unknown): string {
  return canonicalSchemaJson(normalized(value))
}

export interface OverlayRow {
  readonly op: 'clone' | 'insert'
  readonly table: string
  readonly from?: Readonly<Record<string, Json>>
  readonly values: Readonly<Record<string, Json>>
  /** clone only: literal replacements applied, in order, to the copied text of a column. */
  readonly replace?: Readonly<Record<string, readonly (readonly [string, string])[]>>
  /** Providers whose old schema can hold this row; absent means every provider of the seed. */
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface OverlayContent {
  readonly path: string
  readonly utf8: string
  /** SHA-256 of the UTF-8 bytes when the old database registered them (checked on write). */
  readonly sha256?: string
}
export interface OverlayWorktree {
  /** Home-relative path of the worktree (the task's `worktree_path`). */
  readonly path: string
  /** Home-relative path of the repository (the task's `repo_path`); created when absent. */
  readonly repository: string
  /** The task's branch, created by the worktree. */
  readonly branch: string
  /** The repository's branch the task started from. */
  readonly baseBranch: string
}
export interface OverlaySeed {
  readonly formatVersion: 1
  readonly scenario: string
  readonly base: 'v0.19.2'
  readonly providers: readonly Provider[]
  readonly provenance: {
    readonly kind: 'curated'
    readonly sources: readonly string[]
    readonly note: string
  }
  readonly rows: readonly OverlayRow[]
  readonly content?: readonly OverlayContent[]
  /** Released-ledger files removed (the old database still names them). */
  readonly removeContent?: readonly string[]
  /**
   * Task worktrees the old daemon left behind, as git made them: a worktree of the task's
   * repository on the task's branch. A task that resumes after the upgrade prepares its
   * workspace in it, which needs a real git worktree, not an empty directory.
   */
  readonly worktrees?: readonly OverlayWorktree[]
  /** SQLite only: source tables whose rows already break the old database's own foreign keys. */
  readonly foreignKeyViolations?: readonly string[]
}

export function readOverlay(scenario: string): OverlaySeed {
  const seed = JSON.parse(
    readFileSync(join(RFC626_FIXTURES, `${scenario}.json`), 'utf8'),
  ) as OverlaySeed
  invariant(seed.formatVersion === 1, `${scenario}: overlay format`)
  invariant(seed.scenario === scenario, `${scenario}: overlay names another scenario`)
  invariant(seed.base === 'v0.19.2', `${scenario}: overlay base release`)
  invariant(seed.provenance.kind === 'curated', `${scenario}: overlay provenance`)
  return seed
}

export interface ExpectedSettlement {
  readonly taskId: string
  readonly cause: 'unprovable-records' | 'parent-cascade'
  readonly originalStatus: string
  readonly parentTaskId: string | null
  /** The causing block codes must include these (the converter may report further ones). */
  readonly blockCodesInclude: readonly string[]
}
export interface ExpectedRow {
  readonly table: string
  readonly key: Readonly<Record<string, Json>>
  readonly expect: 'present' | 'absent'
  readonly columns?: Readonly<Record<string, Json>>
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface ExpectedDisposition {
  readonly sourceTable: string
  readonly sourceKey: Json
  readonly class: 'converted' | 'preserved' | 'archived'
  readonly kind?: string
  readonly decisionCode?: Json
  /** Archived only: the set-aside archive keeps the old row's raw evidence (or has none). */
  readonly raw?: 'present' | 'absent'
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface ExpectedRecord {
  readonly code?: string
  readonly codePrefix?: string
  readonly payload: Json
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface ExpectedArtifact {
  readonly sourceTable: string
  readonly sourceKey: Json
  readonly sourceColumn: string
  readonly columns: Readonly<Record<string, Json>>
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface ExpectedFinalize {
  readonly targetTable: string
  readonly targetKey: Json
  readonly foreignKey: string
  readonly references: string
  readonly action: 'detached' | 'substituted' | 'set-aside'
  readonly providers?: readonly Provider[]
  readonly why: string
}
export interface ScenarioOracle {
  readonly seed: string
  readonly design: readonly string[]
  readonly settlements: readonly ExpectedSettlement[]
  readonly rows: readonly ExpectedRow[]
  readonly dispositions?: readonly ExpectedDisposition[]
  readonly records?: readonly ExpectedRecord[]
  readonly artifacts?: readonly ExpectedArtifact[]
  readonly finalize?: readonly ExpectedFinalize[]
  readonly historyPackages?: {
    readonly tables: readonly string[]
    readonly indexed: readonly { readonly table: string; readonly originalId: string }[]
    readonly setAside?: readonly { readonly table: string; readonly originalId: string }[]
  }
}
export interface ResolutionOracle {
  readonly formatVersion: 1
  readonly authority: 'independent-rfc626-specification'
  readonly authoring: Readonly<Record<string, Json>>
  readonly validation: { readonly checks: readonly string[]; readonly probes: readonly string[] }
  readonly constants: Readonly<Record<string, Json>>
  readonly scenarios: Readonly<Record<string, ScenarioOracle>>
}

export function readResolutionOracle(): ResolutionOracle {
  const oracle = JSON.parse(
    readFileSync(join(RFC626_FIXTURES, 'oracle.json'), 'utf8'),
  ) as ResolutionOracle
  invariant(oracle.formatVersion === 1, 'RFC-626 oracle format')
  equal(oracle.authority, 'independent-rfc626-specification', 'RFC-626 oracle authority')
  equal(oracle.authoring.converterExecuted, false, 'oracle authored without the converter')
  equal(oracle.authoring.conversionOutputUsed, false, 'oracle authored without conversion output')
  return oracle
}

export interface MatchContext {
  readonly scenario: string
  readonly seed: OverlaySeed
  readonly sourceRow?: Row
}

function isToken(value: Json): value is { readonly [key: string]: Json } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    Object.keys(value)[0]!.startsWith('$')
  )
}

function overlayBytes(ctx: MatchContext, path: Json): Buffer {
  invariant(typeof path === 'string', 'content token takes a path')
  const file = ctx.seed.content?.find((entry) => entry.path === path)
  invariant(file, `${ctx.scenario}: oracle names content the overlay does not write: ${path}`)
  return Buffer.from(file.utf8, 'utf8')
}

/** `{ "$key": [table, [cell, ...]] }`: the mk1 key of the listed cells in that order. */
export function oracleKey(value: Json): string {
  invariant(
    Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      Array.isArray(value[1]),
    `invalid $key ${JSON.stringify(value)}`,
  )
  return encodedKey(
    value[0],
    (value[1] as Json[]).map((cell) => keyCell(cell)),
  )
}

/** Concrete value of a token that names one (keys, the plan time, overlay content facts). */
export function concrete(expected: Json, ctx: MatchContext): unknown {
  if (!isToken(expected)) return expected
  const [token, argument] = Object.entries(expected)[0]!
  switch (token) {
    case '$upgradeTime':
      return UPGRADE_TIME
    case '$key':
      return oracleKey(argument)
    case '$sha256Of':
      return sha256(overlayBytes(ctx, argument))
    case '$sizeOf':
      return overlayBytes(ctx, argument).byteLength
    case '$source': {
      invariant(typeof argument === 'string', '$source takes a column')
      invariant(ctx.sourceRow, `${ctx.scenario}: $source without a source row`)
      invariant(argument in ctx.sourceRow, `${ctx.scenario}: source lacks ${argument}`)
      return ctx.sourceRow[argument]
    }
    default:
      return undefined
  }
}

/** Returns a failure description, or null when `actual` satisfies `expected`. */
export function mismatch(
  actual: unknown,
  expected: Json,
  ctx: MatchContext,
  path = '',
): string | null {
  if (isToken(expected)) {
    const [token, argument] = Object.entries(expected)[0]!
    switch (token) {
      case '$notNull':
        return actual === null || actual === undefined ? `${path}: expected a value` : null
      case '$startsWith':
        return typeof actual === 'string' && actual.startsWith(String(argument))
          ? null
          : `${path}: ${JSON.stringify(actual)} does not start with ${JSON.stringify(argument)}`
      case '$includes':
        return typeof actual === 'string' && actual.includes(String(argument))
          ? null
          : `${path}: ${JSON.stringify(actual)} does not include ${JSON.stringify(argument)}`
      case '$oneOf': {
        invariant(Array.isArray(argument), '$oneOf takes a list')
        return argument.some((candidate) => mismatch(actual, candidate, ctx, path) === null)
          ? null
          : `${path}: ${JSON.stringify(actual)} is none of ${JSON.stringify(argument)}`
      }
      case '$json': {
        if (typeof actual !== 'string') return `${path}: expected JSON text`
        let parsed: unknown
        try {
          parsed = JSON.parse(actual)
        } catch {
          return `${path}: not JSON text`
        }
        return mismatch(parsed, argument, ctx, `${path}(json)`)
      }
      case '$includesAll': {
        invariant(Array.isArray(argument), '$includesAll takes a list')
        if (!Array.isArray(actual)) return `${path}: expected a list`
        const missing = argument.filter(
          (wanted) => !actual.some((entry) => mismatch(entry, wanted, ctx) === null),
        )
        return missing.length ? `${path}: missing ${JSON.stringify(missing)}` : null
      }
      default: {
        const value = concrete(expected, ctx)
        invariant(value !== undefined, `unknown oracle token ${token}`)
        return canonicalOf(actual) === canonicalOf(value)
          ? null
          : `${path}: expected ${JSON.stringify(normalized(value))}, actual ${JSON.stringify(normalized(actual))}`
      }
    }
  }
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual))
      return `${path}: expected an object, actual ${JSON.stringify(normalized(actual))}`
    // `isToken`'s false branch narrows the object case away; the value is still a JSON object.
    for (const [key, wanted] of Object.entries(expected as { readonly [key: string]: Json })) {
      const failure = mismatch((actual as Row)[key], wanted, ctx, `${path}.${key}`)
      if (failure) return failure
    }
    return null
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length)
      return `${path}: expected ${expected.length} entries, actual ${JSON.stringify(normalized(actual))}`
    for (const [index, wanted] of expected.entries()) {
      const failure = mismatch(actual[index], wanted, ctx, `${path}[${index}]`)
      if (failure) return failure
    }
    return null
  }
  return canonicalOf(actual) === canonicalOf(expected)
    ? null
    : `${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(normalized(actual))}`
}
