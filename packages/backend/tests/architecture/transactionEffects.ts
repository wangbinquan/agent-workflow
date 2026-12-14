// RFC-653 (RFC-294 S16) — the transaction-callback effect gate.
//
// RFC-294 design §3 rule 6 and §14 ("事务内外发事件 = 0"): a transaction callback must not reach an
// external effect before commit — no WebSocket broadcast, no committed-event publish, no fact
// signal, no process, no network access, no file write, no git. Those run after commit
// (`queueAfterCommit`, or after the awaited transaction returns).
//
// Everything here is decided by the type checker, never by names or text:
//   1. Transaction entries: a primitive registry (`DatabaseSession.transaction / serializable /
//      snapshotRead`, the native and raw BEGIN / SAVEPOINT functions, the drivers) plus every
//      function that forwards a callback parameter into an entry's callback position. A worklist
//      revisits only the forwarding sites of newly found entries (cycle-safe fixpoint, per
//      callback-parameter index). A port member bound to a forwarding implementation is an entry
//      too.
//   2. Scopes: the arguments in an entry call's callback positions — function literals, or named
//      functions followed through their declaration. Nested function literals are inside the
//      scope; the `run` callback of `queueAfterCommit(handle, run)` is not (it runs after the
//      outermost commit and is dropped on rollback).
//   3. Effects: calls (also `new` and tagged templates) whose resolved declaration matches a row of
//      `EFFECT_TARGET_ROWS` (declaring module + symbol). A concrete function that reaches a target
//      is followed transitively (cycle-safe worklist, no depth cap). A port member — an interface
//      or type member, a contextual signature, a base-class member — carries whatever its bound
//      implementations reach through concrete functions, but never through a second port.
//      Implementations are bound as function literals and as references (`{ notify: fn }`,
//      shorthand `{ fn }`). A function passed by reference as a call argument
//      (`ids.forEach(notifyChanged)`, `p.then(fn)`) counts as reached by the caller, except the
//      `run` argument of `queueAfterCommit`. Functions in `TRANSACTION_EFFECT_ALLOWANCES` are not
//      followed.
//
// Reading files is not an effect here (RFC-653 non-goal), nor is appending a committed event
// inside the transaction (it writes the transaction's own outbox).
//
// Replay (2026-12-11, after RFC-693's design gate): a runner replays the whole callback — SQLite's
// `transaction` / `serializable` / `snapshotRead` on writer contention (`retrySqliteWrite`, at most three
// attempts), PostgreSQL's `serializable` on 40001 / 40P01 — and a rolled-back attempt must leave nothing
// behind. A callback that accumulates into state declared outside it counts the rolled-back attempt
// again: an arithmetic compound assignment (`+=`, `-=`, ...), `++` / `--`, or an array append
// (`push`, `unshift`, `splice` on an `Array`) whose target is a binding declared outside every
// transaction scope that contains the mutation, or a member of `this`, is an `outerAccumulations`
// finding. Plain and logical assignments are not (one attempt's value stands, and it is the
// committed one for `=`), nor are keyed writes (`Map.set`, `Set.add`). The mutation must be written
// in the scope (nested function literals included, the `queueAfterCommit` callback excluded): a
// function the callback calls is not followed.
//
// Known blind spots (not statically resolvable; RFC-653 non-goals):
//   - a callback argument that is not a function literal or a named function. Measured on the
//     live backend (`unresolvedCallbacks`, 25): 7 callbacks read from a parameter's property
//     (`input.onMeasure` ×6, `options.beforeObservationWrite`), 2 factory-built callbacks
//     (`guarded(body)` in `mcpRuntimeTestPersistence.ts`), 2 clock functions (`now`, invoked inside
//     a transaction and therefore treated as forwarded) and 14 data arguments of overloads that
//     take either rows or a reader function (`loadAgentPersistenceRows / Row`);
//   - a destructured callback parameter, `.bind(...)` callbacks, and a class instance assigned to a
//     port type without `implements` (no binding is visible to the checker);
//   - a forwarder that wraps the callback in a local function first
//     (`const run = () => body(tx); session.transaction(run)`): it is not recognised as an entry;
//   - function references other than a name or `this.method` (`p.then(deps.notify)`,
//     `{ notify: other.member }`), and references through an alias (`const f = g; { f }`);
//   - `open` / `openSync` with write flags: only the write-class file APIs are targets;
//   - an inline BEGIN … COMMIT with no callback (`platform/persistence/sqliteMigrator.ts:120`,
//     `platform/persistence/migration/postgresqlBridge.ts:112`): the statements between are no scope;
//   - effects inside the MCP SDK client (`@modelcontextprotocol/sdk` has no target row);
//   - effects in class field initializers (they run on `new`, outside the constructor body).
import ts from 'typescript'

export const EFFECT_CATEGORIES = [
  'ws-broadcast',
  'committed-publish',
  'fact-signal',
  'process',
  'network',
  'fs-write',
  'git',
] as const
export type EffectCategory = (typeof EFFECT_CATEGORIES)[number]

/** A resolved call target, described by where and how it is declared. */
export interface TargetDeclaration {
  /** Path relative to `sourceRoot`, or null for a declaration outside it. */
  readonly source: string | null
  /** Absolute file name with forward slashes. */
  readonly file: string
  readonly container: string
  readonly name: string
  /** Reached through `new`. */
  readonly construct: boolean
}

/** One family of effect targets. `live`: the backend corpus calls it (a floor in rfc629). */
export interface EffectTargetRow {
  readonly id: string
  readonly category: EffectCategory
  readonly live: boolean
  readonly matches: (target: TargetDeclaration) => boolean
}

export interface TransactionEffectAllowance {
  /** `sourceRoot`-relative file, or directory ending in `/`, whose functions are not followed. */
  readonly path: string
  readonly reason: string
}

/**
 * Closed list of code that is never followed. Permanent: these entries have no successor, unlike
 * the exception ledger. rfc629 fails when an entry no longer matches any function (stale).
 */
export const TRANSACTION_EFFECT_ALLOWANCES: readonly TransactionEffectAllowance[] = [
  {
    path: 'platform/logging/',
    reason:
      'Logging is telemetry, not an effect of the transaction; following it would turn every function that logs into a file-write chain.',
  },
  {
    path: 'modules/system-operations/infrastructure/local/autoUpgradeTestHooks.ts',
    reason:
      'Test-only checkpoint hook (RFC-398 §7.6): it writes and waits only when AGENT_WORKFLOW_TEST_EPOCH_UPGRADE is set, which production never does.',
  },
]

export interface TransactionEffectOptions {
  /** Absolute path of `packages/backend/src`; either path separator. */
  readonly sourceRoot: string
}

export interface TransactionScope {
  /** `<src path>:<line>` of the entry call. */
  readonly site: string
  /** Declaration label of the entry the callback is passed to. */
  readonly entry: string
  readonly callback: 'inline' | 'named'
}

export interface TransactionEffectFinding {
  /** `<src path>#<top-level symbol>`, with `#n` from the second finding of the same key on. */
  readonly site: string
  readonly file: string
  readonly line: number
  readonly category: EffectCategory
  /** Label of the effect target the chain ends in (`<module path>#<container>.<name>`). */
  readonly target: string
  /** Declaration labels from the called symbol to the target (one element for a direct call). */
  readonly chain: readonly string[]
  /** `<src path>:<line>` of the entry call whose callback contains the call. */
  readonly scope: string
}

export interface TransactionEffectScan {
  readonly scopes: readonly TransactionScope[]
  readonly entryDeclarations: number
  readonly forwarders: readonly string[]
  /** Callback-position arguments that are neither a function literal nor a resolvable function. */
  readonly unresolvedCallbacks: readonly string[]
  /** Source call sites resolving to each row of `EFFECT_TARGET_ROWS`, by row id. */
  readonly resolvedTargets: Readonly<Record<string, number>>
  /** Functions each allowance kept out of the following, by allowance path. */
  readonly allowanceHits: Readonly<Record<string, number>>
  readonly findings: readonly TransactionEffectFinding[]
  /** Accumulations into state that outlives one attempt of a replayed callback. */
  readonly outerAccumulations: readonly TransactionOuterAccumulation[]
}

export interface TransactionEffectException {
  readonly site: string
  readonly category: EffectCategory
  readonly target: string
  readonly successor: string
  readonly reason: string
}

/**
 * Exact exception ledger: rfc629 matches every entry with a live finding and every finding with an
 * entry. Empty since RFC-653 landed and pinned to `[]` by rfc653: it may only shrink.
 */
export const TRANSACTION_EFFECT_EXCEPTIONS: readonly TransactionEffectException[] = []

export const transactionEffectKey = (entry: {
  readonly site: string
  readonly category: EffectCategory
  readonly target: string
}): string => `${entry.site} ${entry.category} ${entry.target}`

/** A transaction callback accumulating into state that outlives one attempt (see "Replay" above). */
export interface TransactionOuterAccumulation {
  /** `<src path>#<top-level symbol>`, with `#n` from the second finding of the same key on. */
  readonly site: string
  readonly file: string
  readonly line: number
  /** The outer binding accumulated into (`this` for a member of the instance). */
  readonly binding: string
  readonly kind: 'compound' | 'increment' | 'append'
  /** `<src path>:<line>` of the entry call whose callback contains the mutation. */
  readonly scope: string
}

export interface TransactionOuterAccumulationException {
  readonly site: string
  readonly binding: string
  readonly kind: TransactionOuterAccumulation['kind']
  readonly reason: string
}

/**
 * Exact exception ledger of `outerAccumulations`: rfc629 matches every entry with a live finding and
 * every finding with an entry. Empty since the replay fix (2026-12-11) and pinned to `[]` by rfc653:
 * it may only shrink.
 */
export const TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS: readonly TransactionOuterAccumulationException[] =
  []

export const transactionOuterAccumulationKey = (entry: {
  readonly site: string
  readonly binding: string
  readonly kind: TransactionOuterAccumulation['kind']
}): string => `${entry.site} ${entry.kind} ${entry.binding}`

const slash = (path: string): string => path.replaceAll('\\', '/')

const FS_WRITE_NAMES: ReadonlySet<string> = new Set([
  'appendFile',
  'appendFileSync',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'createWriteStream',
  'fchmod',
  'fchmodSync',
  'fdatasync',
  'fdatasyncSync',
  'fsync',
  'fsyncSync',
  'ftruncate',
  'ftruncateSync',
  'futimes',
  'futimesSync',
  'lchown',
  'lchownSync',
  'link',
  'linkSync',
  'lutimes',
  'lutimesSync',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'rename',
  'renameSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'utimes',
  'utimesSync',
  'write',
  'writeFile',
  'writeFileSync',
  'writeSync',
  'writev',
  'writevSync',
])
const BUN_NAMESPACE: ReadonlySet<string> = new Set(['Bun', 'bun'])
const GLOBAL_CONTAINERS: ReadonlySet<string> = new Set([
  '',
  'global',
  'globalThis',
  ...BUN_NAMESPACE,
])
const bunTypes = (target: TargetDeclaration): boolean =>
  target.source === null && target.file.includes('/bun-types/')
const nodeTypes = (target: TargetDeclaration, module: RegExp): boolean =>
  target.source === null && module.test(target.file)

export const EFFECT_TARGET_ROWS: readonly EffectTargetRow[] = [
  {
    id: 'TypedBroadcaster.broadcast',
    category: 'ws-broadcast',
    live: true,
    matches: (t) =>
      t.source === 'platform/websocket/broadcaster.ts' &&
      t.container === 'TypedBroadcaster' &&
      t.name === 'broadcast',
  },
  {
    // RFC-671: collaboration announces a membership change through its own port (the frame's delivery context belongs
    // to the channel table's owner, which collaboration may not import); the root binds it to the tasks-list topic.
    // The scan follows one port, so an entry through `TaskMembershipOperationsPort.updateTaskMembers` would stop at
    // this second one; as a target row (like `ProcessFactChangeSink.changed`) its call keeps that chain visible.
    id: 'TaskMembershipRealtimeRevalidation.announceMembersChanged',
    category: 'ws-broadcast',
    live: true,
    matches: (t) =>
      t.source === 'modules/collaboration/application/ports/taskMembershipRealtime.ts' &&
      t.container === 'TaskMembershipRealtimeRevalidation' &&
      t.name === 'announceMembersChanged',
  },
  {
    id: 'ServerWebSocket.send',
    category: 'ws-broadcast',
    live: true,
    matches: (t) =>
      bunTypes(t) &&
      t.container === 'ServerWebSocket' &&
      /^(?:send|publish)(?:Text|Binary)?$/.test(t.name),
  },
  {
    id: 'publishCommittedEventsAfterCommit',
    category: 'committed-publish',
    live: true,
    matches: (t) =>
      t.source === 'platform/events/committed/runtime.ts' &&
      t.name === 'publishCommittedEventsAfterCommit',
  },
  {
    id: 'AfterCommitEventPump.publishNow',
    category: 'committed-publish',
    live: true,
    matches: (t) =>
      t.source === 'platform/events/committed/afterCommitEventPump.ts' &&
      t.container === 'AfterCommitEventPump' &&
      (t.name === 'publishNow' || t.name === 'nudge'),
  },
  {
    id: 'ProcessFactChangeSink.changed',
    category: 'fact-signal',
    live: true,
    matches: (t) =>
      t.source === 'platform/contracts/processFactChanges.ts' &&
      t.container === 'ProcessFactChangeSink' &&
      t.name === 'changed',
  },
  {
    id: 'node:child_process',
    category: 'process',
    live: true,
    matches: (t) => nodeTypes(t, /\/@types\/node\/child_process\.d\.ts$/),
  },
  {
    id: 'Bun.spawn',
    category: 'process',
    live: true,
    matches: (t) =>
      bunTypes(t) &&
      BUN_NAMESPACE.has(t.container) &&
      (t.name === 'spawn' || t.name === 'spawnSync'),
  },
  {
    id: 'Bun.$',
    category: 'process',
    live: false,
    matches: (t) => bunTypes(t) && BUN_NAMESPACE.has(t.container) && t.name === '$',
  },
  {
    id: 'fetch',
    category: 'network',
    live: true,
    matches: (t) =>
      t.source === null &&
      t.name === 'fetch' &&
      GLOBAL_CONTAINERS.has(t.container) &&
      (t.file.includes('/bun-types/') ||
        t.file.includes('/@types/node/') ||
        t.file.endsWith('/lib.dom.d.ts')),
  },
  {
    id: 'node:http',
    category: 'network',
    live: false,
    matches: (t) =>
      nodeTypes(t, /\/@types\/node\/(?:http|https|net|tls|http2|dgram)\.d\.ts$/) &&
      ['request', 'get', 'connect', 'createConnection'].includes(t.name),
  },
  {
    id: 'Bun.connect',
    category: 'network',
    live: false,
    matches: (t) => bunTypes(t) && BUN_NAMESPACE.has(t.container) && t.name === 'connect',
  },
  {
    id: 'new WebSocket',
    category: 'network',
    live: false,
    matches: (t) => t.source === null && t.construct && t.name === 'WebSocket',
  },
  {
    id: 'node:fs',
    category: 'fs-write',
    live: true,
    matches: (t) => nodeTypes(t, /\/@types\/node\/fs\.d\.ts$/) && FS_WRITE_NAMES.has(t.name),
  },
  {
    id: 'node:fs/promises',
    category: 'fs-write',
    live: true,
    matches: (t) =>
      nodeTypes(t, /\/@types\/node\/fs\/promises\.d\.ts$/) && FS_WRITE_NAMES.has(t.name),
  },
  {
    id: 'Bun.write',
    category: 'fs-write',
    live: true,
    matches: (t) => bunTypes(t) && BUN_NAMESPACE.has(t.container) && t.name === 'write',
  },
  {
    id: 'BunFile.write',
    category: 'fs-write',
    live: false,
    matches: (t) =>
      bunTypes(t) &&
      t.container === 'BunFile' &&
      ['delete', 'unlink', 'write', 'writer'].includes(t.name),
  },
  {
    id: 'runGit',
    category: 'git',
    live: true,
    matches: (t) =>
      t.source === 'platform/execution/local/gitProcess.ts' &&
      t.container === '' &&
      t.name === 'runGit',
  },
]

type FnLike =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration

type CallLike = ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression

function isFnLike(node: ts.Node): node is FnLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  )
}

function isCallLike(node: ts.Node): node is CallLike {
  return (
    ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)
  )
}

const calleeOf = (call: CallLike): ts.Expression =>
  ts.isTaggedTemplateExpression(call) ? call.tag : call.expression

function skipOuter(expression: ts.Expression): ts.Expression {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = current.expression
  return current
}

const isFunctionLiteral = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node)

/** Replay: the compound assignments that accumulate (logical assignments keep one attempt's value). */
const ARITHMETIC_COMPOUND_ASSIGNMENTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
])

/** Replay: `Array` methods that add elements. */
const ARRAY_APPENDS: ReadonlySet<string> = new Set(['push', 'unshift', 'splice'])

function declName(declaration: ts.Node): string {
  const name = (declaration as { readonly name?: ts.Node }).name
  if (
    name !== undefined &&
    (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))
  )
    return name.text
  if (
    (ts.isFunctionTypeNode(declaration) || isFunctionLiteral(declaration)) &&
    (declaration.parent as { readonly name?: ts.Node } | undefined)?.name !== undefined
  )
    return declName(declaration.parent)
  return '<anonymous>'
}

function containerName(declaration: ts.Node): string {
  for (let parent = declaration.parent; parent !== undefined; parent = parent.parent) {
    if (
      ts.isClassDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isModuleDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isClassExpression(parent)
    )
      // `declare module "bun"` and `declare module 'bun'` are the same container.
      return parent.name?.text ?? '<anonymous>'
    if (ts.isSourceFile(parent)) return ''
  }
  return ''
}

interface Located {
  readonly file: string
  /** Source-relative path, or null outside `sourceRoot`. */
  readonly source: string | null
}

/** Ordered registry of the transaction primitives; the rest is derived. */
function primitiveEntry(node: ts.Node, where: Located, name: string): string | null {
  const signature =
    ts.isMethodSignature(node) || ts.isPropertySignature(node) || ts.isMethodDeclaration(node)
  if (where.source !== null) {
    switch (where.source) {
      case 'platform/persistence/databaseTransaction.ts':
        return signature &&
          containerName(node) === 'DatabaseSession' &&
          ['transaction', 'serializable', 'snapshotRead'].includes(name)
          ? 'DatabaseSession'
          : null
      case 'db/txSync.ts':
        return ts.isFunctionDeclaration(node) &&
          ['dbTxSync', 'nativeTransactionSync'].includes(name)
          ? 'db/txSync'
          : null
      case 'platform/persistence/nativeTransaction.ts':
        if (ts.isFunctionDeclaration(node) && name === 'withNativeTransaction')
          return 'native BEGIN'
        return signature && name === 'savepoint' ? 'native SAVEPOINT' : null
      case 'platform/persistence/sqlite/atomicScratch.ts':
        return ts.isFunctionDeclaration(node) && name === 'atomicScratch'
          ? 'SAVEPOINT scratch'
          : null
      case 'platform/persistence/postgresqlDatabaseClient.ts':
      case 'platform/persistence/postgresqlRuntime.ts':
        return signature && ['transaction', 'savepoint', 'begin'].includes(name)
          ? 'PostgreSQL client'
          : null
      default:
        return null
    }
  }
  if (where.file.includes('/drizzle-orm/'))
    return (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) && name === 'transaction'
      ? 'drizzle'
      : null
  if (where.file.includes('/bun-types/')) {
    if (
      signature &&
      ['begin', 'transaction', 'savepoint'].includes(name) &&
      /SQL|Transaction|Reserved|Savepoint/.test(containerName(node))
    )
      return 'Bun.SQL'
    if (where.file.endsWith('/sqlite.d.ts') && signature && name === 'transaction')
      return 'bun:sqlite'
  }
  return null
}

const RAW_BEGIN = /^\s*(?:BEGIN|SAVEPOINT|START\s+TRANSACTION)\b/i

interface Runner {
  readonly indexes: Set<number>
  readonly reason: string
}

interface Tag {
  readonly category: EffectCategory
  /** The declaration this tag was learned from (null: the call is the target itself). */
  readonly next: ts.Node | null
  readonly target: ts.Node
  /** The chain already crossed a port member: it may not cross another one. */
  readonly throughPort: boolean
}

interface ForwardSite {
  readonly fn: FnLike
  readonly index: number
  readonly call: ts.CallExpression
  readonly position: number
}

/**
 * Scans `program` (a backend program; files under `options.sourceRoot` are the corpus) and returns
 * the transaction scopes, the derived entries and every effect reached inside a scope.
 */
export function scanTransactionEffects(
  program: ts.Program,
  checker: ts.TypeChecker,
  options: TransactionEffectOptions,
): TransactionEffectScan {
  const root = slash(options.sourceRoot).replace(/\/+$/, '') + '/'
  const repoRoot = root.replace(/packages\/backend\/src\/$/, '')
  const locatedFileCache = new Map<string, Located>()
  const locateFile = (fileName: string): Located => {
    const cached = locatedFileCache.get(fileName)
    if (cached !== undefined) return cached
    const file = slash(fileName)
    const entry: Located = { file, source: file.startsWith(root) ? file.slice(root.length) : null }
    locatedFileCache.set(fileName, entry)
    return entry
  }
  const locatedSourceFileCache = new Map<ts.SourceFile, Located>()
  const locate = (node: ts.Node): Located => {
    const sf = node.getSourceFile()
    let cached = locatedSourceFileCache.get(sf)
    if (cached === undefined) {
      cached = locateFile(sf.fileName)
      locatedSourceFileCache.set(sf, cached)
    }
    return cached
  }
  const sourceFiles = program
    .getSourceFiles()
    .filter((file) => locateFile(file.fileName).source !== null)
  const lineOf = (node: ts.Node): number =>
    node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1
  /** Stable across installs and machines: no node_modules prefix, no absolute path. */
  const label = (declaration: ts.Node): string => {
    const where = locate(declaration)
    const file =
      where.source ??
      (where.file.includes('/node_modules/')
        ? where.file.replace(/^.*\/node_modules\//, '')
        : where.file.startsWith(repoRoot)
          ? where.file.slice(repoRoot.length)
          : where.file)
    const container = containerName(declaration)
    return `${file}#${container === '' ? '' : `${container}.`}${declName(declaration)}`
  }
  const allowanceOf = (source: string): TransactionEffectAllowance | undefined =>
    TRANSACTION_EFFECT_ALLOWANCES.find((allowance) =>
      allowance.path.endsWith('/') ? source.startsWith(allowance.path) : source === allowance.path,
    )

  // ---------- callee resolution ----------
  const symbolDeclCache = new Map<ts.Symbol, ts.Node[]>()
  const symbolDeclarationsInner = (
    symbol: ts.Symbol | undefined,
    seen: Set<ts.Symbol>,
  ): ts.Node[] => {
    if (symbol === undefined || seen.has(symbol)) return []
    seen.add(symbol)
    if (symbol.flags & ts.SymbolFlags.Alias) {
      let aliased: ts.Symbol | undefined
      try {
        aliased = checker.getAliasedSymbol(symbol)
      } catch {
        aliased = undefined
      }
      return symbolDeclarationsInner(aliased, seen)
    }
    const out: ts.Node[] = []
    for (const declaration of symbol.declarations ?? []) {
      out.push(declaration)
      // `const run = imported` / `const run = holder.member` → the value it aliases.
      if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
        const initializer = skipOuter(declaration.initializer)
        const name = ts.isIdentifier(initializer)
          ? initializer
          : ts.isPropertyAccessExpression(initializer)
            ? initializer.name
            : undefined
        if (name !== undefined)
          out.push(...symbolDeclarationsInner(checker.getSymbolAtLocation(name), seen))
      }
      // `const { broadcast } = dependencies` → the member of the destructured value's type. The
      // pattern carries that type; its variable declaration does not (it types as `any`).
      if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
        const key = declaration.propertyName ?? declaration.name
        if (ts.isIdentifier(key))
          out.push(
            ...symbolDeclarationsInner(
              checker.getTypeAtLocation(declaration.parent).getProperty(key.text),
              seen,
            ),
          )
      }
    }
    return out
  }
  const symbolDeclarations = (symbol: ts.Symbol | undefined): ts.Node[] => {
    if (symbol === undefined) return []
    const cached = symbolDeclCache.get(symbol)
    if (cached !== undefined) return cached
    const result = symbolDeclarationsInner(symbol, new Set())
    symbolDeclCache.set(symbol, result)
    return result
  }
  const calleeName = (expression: ts.Expression): ts.Node | undefined => {
    const callee = skipOuter(expression)
    if (ts.isIdentifier(callee)) return callee
    if (ts.isPropertyAccessExpression(callee)) return callee.name
    if (ts.isElementAccessExpression(callee)) return callee.argumentExpression
    return undefined
  }
  const resolved = new Map<ts.Node, ts.Node[]>()
  const targetsOf = (call: CallLike): ts.Node[] => {
    const hit = resolved.get(call)
    if (hit !== undefined) return hit
    const name = calleeName(calleeOf(call))
    let declarations =
      name === undefined ? [] : symbolDeclarations(checker.getSymbolAtLocation(name))
    // `new X()` runs X's constructor; a call through a parameter or a property signature runs the
    // signature it resolves to.
    if (
      ts.isNewExpression(call) ||
      declarations.length === 0 ||
      declarations.every((item) => ts.isParameter(item) || ts.isPropertySignature(item))
    ) {
      try {
        // RFC-700 T3b: For non-`new` calls with a single unambiguous call signature whose
        // declaration is present, read that declaration directly from the callee's non-nullable
        // type without invoking `checker.getResolvedSignature(call)` (avoids generic overload
        // resolution & argument inference heap churn). Fall back to `getResolvedSignature` for
        // `new`, 0 signatures, overloaded (>1) signatures, or synthetic/missing declarations.
        let declaration: ts.Node | undefined
        if (!ts.isNewExpression(call)) {
          const calleeType = checker.getNonNullableType(checker.getTypeAtLocation(calleeOf(call)))
          const sigs = calleeType.getCallSignatures()
          if (sigs.length === 1 && sigs[0]!.declaration !== undefined) {
            declaration = sigs[0]!.declaration
          } else {
            declaration = checker.getResolvedSignature(call)?.declaration
          }
        } else {
          declaration = checker.getResolvedSignature(call)?.declaration
        }
        if (declaration !== undefined && !declarations.includes(declaration))
          declarations = [...declarations, declaration]
      } catch {
        // An unresolvable call has no target.
      }
    }
    resolved.set(call, declarations)
    return declarations
  }
  const symbolOf = (node: ts.Node): ts.Symbol | undefined =>
    ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : undefined

  // ---------- function values and the declarations they are bound to ----------
  const functions: FnLike[] = []
  const allCallsWithArgs: ts.CallExpression[] = []
  const allCallLikes: CallLike[] = []
  // RFC-704 T3b: Pure-AST index tables built in a single pass with ZERO TypeChecker calls so
  // init, forwarding discovery, scope discovery, reference bindings, and corpus target counting
  // only invoke the TypeChecker on candidate AST sites that can actually resolve to runners,
  // ports reached from scopes, or effect targets.
  const pushMap = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
    const list = map.get(key)
    if (list === undefined) map.set(key, [value])
    else list.push(value)
  }
  const addSetMap = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
    let set = map.get(key)
    if (set === undefined) {
      set = new Set<V>()
      map.set(key, set)
    }
    set.add(value)
  }
  // Directed alias graph `originalName -> aliasNames` from import/export renames,
  // `const alias = orig` / `const alias = obj.orig`, `const { orig: alias } = obj`,
  // and property/field aliases.
  const nameAliases = new Map<string, Set<string>>()
  const defaultImportNames = new Set<string>()
  const defaultExportedNames = new Set<string>()
  const expandAliases = (seeds: Iterable<string>, includeDefaultImports = false): Set<string> => {
    const out = new Set<string>(seeds)
    if (includeDefaultImports) {
      out.add('default')
      for (const name of defaultImportNames) out.add(name)
    }
    const queue = [...out]
    while (queue.length > 0) {
      const current = queue.pop()!
      for (const next of nameAliases.get(current) ?? []) {
        if (!out.has(next)) {
          out.add(next)
          queue.push(next)
        }
      }
    }
    return out
  }
  const isDefaultExportedDecl = (declaration: ts.Node, baseName: string): boolean => {
    if (baseName === '<anonymous>') return true
    if (
      ts.canHaveModifiers(declaration) &&
      ts.getModifiers(declaration)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) === true
    )
      return true
    if (defaultExportedNames.has(baseName)) return true
    for (const aliased of expandAliases([baseName], false)) {
      if (defaultExportedNames.has(aliased)) return true
    }
    return false
  }
  // Pure-AST type-reference reverse graph: `referencedTypeName -> dependentTypeNames` and
  // `referencedTypeName -> property/field/parameter-property names`.
  // Includes workspace files outside `sourceRoot` (e.g. `packages/shared/src/**`), generic
  // containers (`Box<T>`, `Holder<F>`), inferred generic calls/constructors, `Record<K, V>`,
  // `MappedTypeNode`, and `IndexSignatureDeclaration` with fail-open wildcard protection.
  const typeDependentsByRef = new Map<string, Set<string>>()
  const propSigNamesByRefType = new Map<string, Set<string>>()
  const wildcardMemberRefTypes = new Set<string>()
  const wildcardIndexedRefs: { readonly objType: string | undefined; readonly prop: string }[] = []
  const callableOwnerPropKeys = new Set<string>()
  const genericInlinePropNames = new Set<string>()
  // Built-in lib utility/collection wrappers never declare user runner/effect properties of their
  // own; recursing through their type arguments preserves inner references (`Readonly<Tx>`,
  // `NonNullable<Tx>`) without turning `Promise`/`Array`/`Partial` into graph hubs.
  const BUILTIN_WRAPPER_TYPES: ReadonlySet<string> = new Set([
    'Promise',
    'PromiseLike',
    'Awaited',
    'Array',
    'ReadonlyArray',
    'Map',
    'ReadonlyMap',
    'Set',
    'ReadonlySet',
    'WeakMap',
    'WeakSet',
    'Iterable',
    'IterableIterator',
    'AsyncIterable',
    'AsyncIterableIterator',
    'Generator',
    'AsyncGenerator',
    'Iterator',
    'Partial',
    'Required',
    'Readonly',
    'Pick',
    'Omit',
    'Record',
    'Exclude',
    'Extract',
    'NonNullable',
    'ReturnType',
    'Parameters',
    'ConstructorParameters',
    'InstanceType',
    'ThisParameterType',
    'OmitThisParameter',
    'NoInfer',
    'Uppercase',
    'Lowercase',
    'Capitalize',
    'Uncapitalize',
  ])
  const collectTypeRefs = (typeNode: ts.TypeNode | undefined, refs: Set<string>): void => {
    if (typeNode === undefined) return
    if (ts.isTypeReferenceNode(typeNode)) {
      const refName = ts.isIdentifier(typeNode.typeName)
        ? typeNode.typeName.text
        : typeNode.typeName.right.text
      if (!BUILTIN_WRAPPER_TYPES.has(refName)) refs.add(refName)
      for (const arg of typeNode.typeArguments ?? []) collectTypeRefs(arg, refs)
      return
    }
    if (ts.isTypeQueryNode(typeNode)) {
      const q = typeNode.exprName
      refs.add(ts.isIdentifier(q) ? q.text : q.right.text)
      return
    }
    if (ts.isIndexedAccessTypeNode(typeNode)) {
      collectTypeRefs(typeNode.objectType, refs)
      if (
        ts.isLiteralTypeNode(typeNode.indexType) &&
        ts.isStringLiteral(typeNode.indexType.literal)
      )
        refs.add(typeNode.indexType.literal.text)
      return
    }
    if (
      ts.isParenthesizedTypeNode(typeNode) ||
      ts.isTypeOperatorNode(typeNode) ||
      ts.isOptionalTypeNode(typeNode) ||
      ts.isRestTypeNode(typeNode)
    ) {
      collectTypeRefs(typeNode.type, refs)
      return
    }
    if (ts.isArrayTypeNode(typeNode)) {
      collectTypeRefs(typeNode.elementType, refs)
      return
    }
    if (ts.isTupleTypeNode(typeNode)) {
      for (const element of typeNode.elements) {
        if (ts.isNamedTupleMember(element)) collectTypeRefs(element.type, refs)
        else collectTypeRefs(element, refs)
      }
      return
    }
    if (ts.isImportTypeNode(typeNode)) {
      if (typeNode.qualifier !== undefined) {
        const q = typeNode.qualifier
        refs.add(ts.isIdentifier(q) ? q.text : q.right.text)
      }
      for (const arg of typeNode.typeArguments ?? []) collectTypeRefs(arg, refs)
      return
    }
    if (ts.isFunctionTypeNode(typeNode)) {
      collectTypeRefs(typeNode.type, refs)
      return
    }
    if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
      for (const sub of typeNode.types) collectTypeRefs(sub, refs)
      return
    }
    if (ts.isConditionalTypeNode(typeNode)) {
      collectTypeRefs(typeNode.trueType, refs)
      collectTypeRefs(typeNode.falseType, refs)
      return
    }
    if (ts.isMappedTypeNode(typeNode)) {
      collectTypeRefs(typeNode.type, refs)
      return
    }
  }
  const extractStringLiteralKeys = (typeNode: ts.TypeNode | undefined): string[] | null => {
    if (typeNode === undefined) return null
    if (ts.isParenthesizedTypeNode(typeNode)) return extractStringLiteralKeys(typeNode.type)
    if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
      return [typeNode.literal.text]
    }
    if (ts.isUnionTypeNode(typeNode)) {
      const keys: string[] = []
      for (const member of typeNode.types) {
        const sub = extractStringLiteralKeys(member)
        if (sub === null) return null
        keys.push(...sub)
      }
      return keys.length > 0 ? keys : null
    }
    return null
  }
  const NON_CALLABLE_BUILTIN_TYPES: ReadonlySet<string> = new Set([
    'Array',
    'ReadonlyArray',
    'Map',
    'ReadonlyMap',
    'Set',
    'ReadonlySet',
    'WeakMap',
    'WeakSet',
    'Promise',
    'PromiseLike',
    'Date',
    'RegExp',
    'Uint8Array',
    'Buffer',
    'Record',
    'Error',
    'URL',
    'URLSearchParams',
    'AbortSignal',
    'AbortController',
  ])
  /** True only when a syntactic type annotation is guaranteed to have zero call signatures. */
  const isSyntacticallyNonCallableType = (typeNode: ts.TypeNode): boolean => {
    switch (typeNode.kind) {
      case ts.SyntaxKind.StringKeyword:
      case ts.SyntaxKind.NumberKeyword:
      case ts.SyntaxKind.BooleanKeyword:
      case ts.SyntaxKind.BigIntKeyword:
      case ts.SyntaxKind.SymbolKeyword:
      case ts.SyntaxKind.VoidKeyword:
      case ts.SyntaxKind.UndefinedKeyword:
      case ts.SyntaxKind.NullKeyword:
      case ts.SyntaxKind.NeverKeyword:
        return true
      default:
        break
    }
    if (
      ts.isLiteralTypeNode(typeNode) ||
      ts.isTemplateLiteralTypeNode(typeNode) ||
      ts.isArrayTypeNode(typeNode) ||
      ts.isTupleTypeNode(typeNode)
    )
      return true
    if (
      ts.isParenthesizedTypeNode(typeNode) ||
      ts.isOptionalTypeNode(typeNode) ||
      ts.isRestTypeNode(typeNode) ||
      ts.isTypeOperatorNode(typeNode)
    )
      return isSyntacticallyNonCallableType(typeNode.type)
    if (ts.isUnionTypeNode(typeNode)) return typeNode.types.every(isSyntacticallyNonCallableType)
    if (ts.isTypeLiteralNode(typeNode))
      return !typeNode.members.some(
        (m) => ts.isCallSignatureDeclaration(m) || ts.isConstructSignatureDeclaration(m),
      )
    if (ts.isTypeReferenceNode(typeNode)) {
      const name = ts.isIdentifier(typeNode.typeName)
        ? typeNode.typeName.text
        : typeNode.typeName.right.text
      return NON_CALLABLE_BUILTIN_TYPES.has(name)
    }
    return false
  }
  const enclosingTypeScope = (
    node: ts.Node,
  ): {
    readonly ownerName: string | undefined
    readonly ownerTypeParams: ReadonlyMap<string, ts.TypeNode | undefined>
    readonly fnOwnerName: string | undefined
    readonly fnTypeParams: ReadonlyMap<string, ts.TypeNode | undefined>
  } => {
    let ownerName: string | undefined
    const ownerTypeParams = new Map<string, ts.TypeNode | undefined>()
    let fnOwnerName: string | undefined
    const fnTypeParams = new Map<string, ts.TypeNode | undefined>()
    for (let cur = node.parent; cur !== undefined; cur = cur.parent) {
      if (
        (ts.isInterfaceDeclaration(cur) ||
          ts.isClassDeclaration(cur) ||
          ts.isTypeAliasDeclaration(cur)) &&
        cur.name !== undefined
      ) {
        if (ownerName === undefined) ownerName = cur.name.text
        for (const tp of cur.typeParameters ?? []) {
          if (tp.constraint === undefined || !isSyntacticallyNonCallableType(tp.constraint)) {
            if (!ownerTypeParams.has(tp.name.text)) ownerTypeParams.set(tp.name.text, tp.constraint)
          }
        }
      } else if (
        ts.isFunctionDeclaration(cur) ||
        ts.isMethodDeclaration(cur) ||
        ts.isArrowFunction(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isMethodSignature(cur) ||
        ts.isCallSignatureDeclaration(cur) ||
        ts.isConstructSignatureDeclaration(cur) ||
        ts.isFunctionTypeNode(cur)
      ) {
        if (cur.typeParameters !== undefined && cur.typeParameters.length > 0) {
          if (fnOwnerName === undefined) {
            const name = declName(cur)
            if (name !== '<anonymous>') fnOwnerName = name
          }
          for (const tp of cur.typeParameters) {
            if (tp.constraint === undefined || !isSyntacticallyNonCallableType(tp.constraint)) {
              if (!fnTypeParams.has(tp.name.text)) fnTypeParams.set(tp.name.text, tp.constraint)
            }
          }
        }
      }
    }
    return { ownerName, ownerTypeParams, fnOwnerName, fnTypeParams }
  }
  const resolveScopedRefs = (
    refs: ReadonlySet<string>,
    scope: ReturnType<typeof enclosingTypeScope>,
  ): { readonly expanded: Set<string>; readonly hasFnTypeParam: boolean } => {
    const expanded = new Set<string>(refs)
    let hasFnTypeParam = false
    for (const ref of refs) {
      if (scope.ownerName !== undefined && scope.ownerTypeParams.has(ref)) {
        expanded.add(scope.ownerName)
      } else if (scope.fnTypeParams.has(ref)) {
        hasFnTypeParam = true
        if (scope.fnOwnerName !== undefined) expanded.add(scope.fnOwnerName)
      }
    }
    return { expanded, hasFnTypeParam }
  }
  /**
   * Returns all property/member names reachable from `seedTypeNames`, or `null` when a
   * dynamic-key `Record<string, V>`, index signature, or non-literal `MappedTypeNode` is
   * reachable (fail-open wildcard disabling `PropertyAccessExpression` name pre-filtering).
   */
  const propSigNamesReachableFromTypes = (seedTypeNames: Iterable<string>): Set<string> | null => {
    const types = new Set<string>(seedTypeNames)
    const out = new Set<string>(genericInlinePropNames)
    let addedDefaultImports = false
    const enqueueDefaultImports = (queue: string[]): void => {
      if (addedDefaultImports) return
      addedDefaultImports = true
      for (const name of defaultImportNames) {
        if (!types.has(name)) {
          types.add(name)
          queue.push(name)
        }
      }
    }
    const queue = [...types]
    while (queue.length > 0) {
      const current = queue.pop()!
      if (wildcardMemberRefTypes.has(current)) return null
      if (defaultExportedNames.has(current)) enqueueDefaultImports(queue)
      for (const dep of typeDependentsByRef.get(current) ?? []) {
        if (!types.has(dep)) {
          types.add(dep)
          queue.push(dep)
        }
      }
      for (const propName of propSigNamesByRefType.get(current) ?? []) {
        out.add(propName)
        if (!types.has(propName)) {
          types.add(propName)
          queue.push(propName)
        }
      }
    }
    for (const { objType, prop } of wildcardIndexedRefs) {
      if (!types.has(prop)) continue
      if (
        objType === undefined ||
        types.has(objType) ||
        callableOwnerPropKeys.has(`${objType}#${prop}`)
      ) {
        return null
      }
    }
    return out
  }
  const membersOf = (literal: ts.ObjectLiteralExpression, name: string): ts.Node[] => {
    try {
      const contextual = checker.getContextualType(literal)
      const types =
        contextual === undefined ? [] : contextual.isUnion() ? contextual.types : [contextual]
      return types.flatMap((type) => type.getProperty(name)?.declarations ?? [])
    } catch {
      return []
    }
  }
  const bound = new Map<FnLike, { readonly own: ts.Node[]; readonly ports: ts.Node[] }>()
  /** Own: the function and its variable / property holder. Ports: what it implements. */
  const bindings = (fn: FnLike): { readonly own: ts.Node[]; readonly ports: ts.Node[] } => {
    const cached = bound.get(fn)
    if (cached !== undefined) return cached
    const own: ts.Node[] = [fn]
    const ports: ts.Node[] = []
    const parent = fn.parent
    if (isFunctionLiteral(fn) && parent !== undefined) {
      if (
        ts.isVariableDeclaration(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertyAssignment(parent)
      )
        own.push(parent)
      // `const transaction = input.transaction ?? ((body) => …)` binds the variable too.
      let up: ts.Node = parent
      while (
        ts.isParenthesizedExpression(up) ||
        ts.isBinaryExpression(up) ||
        ts.isConditionalExpression(up)
      )
        up = up.parent
      if (up !== parent && ts.isVariableDeclaration(up)) own.push(up)
      if (
        ts.isVariableDeclaration(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertyAssignment(parent) ||
        ts.isReturnStatement(parent) ||
        ts.isArrowFunction(parent)
      ) {
        try {
          for (const signature of checker.getContextualType(fn)?.getCallSignatures() ?? [])
            if (signature.declaration !== undefined) ports.push(signature.declaration)
        } catch {
          // No contextual type: nothing implemented.
        }
      }
    }
    const member = ts.isMethodDeclaration(fn)
      ? fn
      : parent !== undefined && ts.isPropertyAssignment(parent)
        ? parent
        : undefined
    if (member !== undefined && ts.isObjectLiteralExpression(member.parent))
      ports.push(...membersOf(member.parent, declName(member)))
    if (
      ts.isMethodDeclaration(fn) &&
      (ts.isClassDeclaration(fn.parent) || ts.isClassExpression(fn.parent))
    ) {
      for (const clause of fn.parent.heritageClauses ?? [])
        for (const heritage of clause.types)
          ports.push(
            ...(checker.getTypeAtLocation(heritage).getProperty(declName(fn))?.declarations ?? []),
          )
    }
    const result = { own, ports: [...new Set(ports)].filter((port) => !own.includes(port)) }
    bound.set(fn, result)
    return result
  }
  const isFunctionValue = (declaration: ts.Node): boolean =>
    isFnLike(declaration) ||
    ((ts.isVariableDeclaration(declaration) ||
      ts.isPropertyDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration)) &&
      declaration.initializer !== undefined &&
      isFunctionLiteral(skipOuter(declaration.initializer)))
  /**
   * The functions a name or `this.method` refers to, looked up without typing anything:
   * `other.member` and aliases (`const f = other.member`, `const { f } = other`) are not followed —
   * typing the receivers of every object literal and argument doubles the scan's memory.
   */
  const referencedFunctions = (value: ts.Expression): ts.Node[] => {
    let symbol: ts.Symbol | undefined
    if (ts.isIdentifier(value)) symbol = checker.getSymbolAtLocation(value)
    else if (
      ts.isPropertyAccessExpression(value) &&
      value.expression.kind === ts.SyntaxKind.ThisKeyword
    )
      symbol = checker.getSymbolAtLocation(value.name)
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias)
      symbol = checker.getAliasedSymbol(symbol)
    return (symbol?.declarations ?? []).filter(isFunctionValue)
  }
  // `{ notify: notifyChanged }` and `{ notifyChanged }` bind a function by reference: its
  // declarations implement the contextual member. Indexed purely by AST in the single pass and
  // resolved lazily via the TypeChecker only for queried declarations / reached ports.
  type RefBindingProp = ts.PropertyAssignment | ts.ShorthandPropertyAssignment
  const refPropsByValueName = new Map<string, RefBindingProp[]>()
  const refPropsByMemberName = new Map<string, RefBindingProp[]>()
  const resolvedRefPropCache = new Map<
    RefBindingProp,
    { readonly from: ts.Node[]; readonly to: ts.Node[] }
  >()
  const resolveRefProp = (
    node: RefBindingProp,
  ): { readonly from: ts.Node[]; readonly to: ts.Node[] } => {
    const cached = resolvedRefPropCache.get(node)
    if (cached !== undefined) return cached
    let from: ts.Node[] = []
    if (ts.isShorthandPropertyAssignment(node)) {
      let symbol = checker.getShorthandAssignmentValueSymbol(node)
      if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias)
        symbol = checker.getAliasedSymbol(symbol)
      from = (symbol?.declarations ?? []).filter(isFunctionValue)
    } else {
      from = referencedFunctions(skipOuter(node.initializer))
    }
    const to =
      from.length > 0
        ? membersOf(node.parent as ts.ObjectLiteralExpression, declName(node)).filter(
            (item) => !from.includes(item),
          )
        : []
    const result = { from, to }
    resolvedRefPropCache.set(node, result)
    return result
  }
  const refPortsCache = new Map<ts.Node, ts.Node[]>()
  const getReferenceBindingsOf = (declaration: ts.Node): ts.Node[] => {
    const cached = refPortsCache.get(declaration)
    if (cached !== undefined) return cached
    const baseName = declName(declaration)
    const includeDefault = isDefaultExportedDecl(declaration, baseName)
    const candidateNames = expandAliases(
      baseName === '<anonymous>' ? [] : [baseName],
      includeDefault,
    )
    const ports: ts.Node[] = []
    for (const name of candidateNames) {
      for (const prop of refPropsByValueName.get(name) ?? []) {
        const entry = resolveRefProp(prop)
        if (entry.to.length > 0 && entry.from.includes(declaration)) ports.push(...entry.to)
      }
    }
    refPortsCache.set(declaration, ports)
    return ports
  }
  const refSourcesCache = new Map<ts.Node, ts.Node[]>()
  const getRefSourcesOfPort = (portDecl: ts.Node): ts.Node[] => {
    const cached = refSourcesCache.get(portDecl)
    if (cached !== undefined) return cached
    const memberName = declName(portDecl)
    const sources: ts.Node[] = []
    if (memberName !== '<anonymous>') {
      for (const prop of refPropsByMemberName.get(memberName) ?? []) {
        const entry = resolveRefProp(prop)
        if (entry.from.length > 0 && entry.to.includes(portDecl)) sources.push(...entry.from)
      }
    }
    refSourcesCache.set(portDecl, sources)
    return sources
  }

  const sourceFileSet = new Set<ts.SourceFile>(sourceFiles)
  const workspaceFiles = program.getSourceFiles().filter((file) => {
    if (sourceFileSet.has(file)) return true
    if (program.isSourceFileDefaultLibrary(file) || program.isSourceFileFromExternalLibrary(file))
      return false
    const normalized = slash(file.fileName)
    return !normalized.includes('/node_modules/') && !normalized.includes('/tests/')
  })
  // Classifies a `TypeAliasDeclaration`'s RHS for callable-type propagation:
  // - `direct`: syntax directly denotes a callable/lookup (`() => ...`, `T['k']`, `typeof x`,
  //   `import(...)`, `{ (): ... }`, or an unconstrained type parameter).
  // - `refs`: bare `TypeReferenceNode` names whose callability determines whether this alias can
  //   be callable (resolved by a post-walk fixpoint so string-union alias chains like
  //   `type Kind = 'a' | 'b'; type ResourceKind = Kind` are accurately excluded).
  const analyzeTypeAliasCallability = (
    typeNode: ts.TypeNode | undefined,
    ownCallableParams: ReadonlySet<string>,
  ): { readonly direct: boolean; readonly refs: Set<string> } => {
    const refs = new Set<string>()
    const visit = (node: ts.TypeNode | undefined): boolean => {
      if (node === undefined) return false
      if (
        ts.isFunctionTypeNode(node) ||
        ts.isIndexedAccessTypeNode(node) ||
        ts.isTypeQueryNode(node) ||
        ts.isImportTypeNode(node)
      )
        return true
      if (ts.isTypeReferenceNode(node)) {
        const refName = ts.isIdentifier(node.typeName)
          ? node.typeName.text
          : node.typeName.right.text
        if (BUILTIN_WRAPPER_TYPES.has(refName)) {
          if (refName === 'Record') return false
          let hit = false
          for (const arg of node.typeArguments ?? []) {
            if (visit(arg)) hit = true
          }
          return hit
        }
        if (ownCallableParams.has(refName)) return true
        refs.add(refName)
        return false
      }
      if (
        ts.isParenthesizedTypeNode(node) ||
        ts.isTypeOperatorNode(node) ||
        ts.isOptionalTypeNode(node) ||
        ts.isRestTypeNode(node)
      )
        return visit(node.type)
      if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
        let hit = false
        for (const sub of node.types) {
          if (visit(sub)) hit = true
        }
        return hit
      }
      if (ts.isConditionalTypeNode(node)) {
        const a = visit(node.trueType)
        const b = visit(node.falseType)
        return a || b
      }
      if (ts.isTypeLiteralNode(node))
        return node.members.some((m) => ts.isCallSignatureDeclaration(m))
      return false
    }
    return { direct: visit(typeNode), refs }
  }
  const canTypeNodeBeCallable = (typeNode: ts.TypeNode | undefined): boolean => {
    const { direct, refs } = analyzeTypeAliasCallability(typeNode, new Set())
    return direct || refs.size > 0
  }

  const genericTypeOwnerNames = new Set<string>()
  const genericClassNames = new Set<string>()
  const genericFactoryReturnTypes = new Map<string, Set<string>>()
  const workspaceDeclaredNonCallableTypes = new Set<string>()
  const directlyCallableTypes = new Set<string>()
  const aliasCallabilityDeps = new Map<string, Set<string>>()
  const queriedValueNames = new Set<string>()
  const hasMappedOrRecordOrIndex = (typeNode: ts.TypeNode | undefined): boolean => {
    if (typeNode === undefined) return false
    if (ts.isMappedTypeNode(typeNode) || ts.isIndexSignatureDeclaration(typeNode)) return true
    if (ts.isTypeReferenceNode(typeNode)) {
      const name = ts.isIdentifier(typeNode.typeName)
        ? typeNode.typeName.text
        : typeNode.typeName.right.text
      if (name === 'Record') return true
      return (typeNode.typeArguments ?? []).some(hasMappedOrRecordOrIndex)
    }
    if (
      ts.isParenthesizedTypeNode(typeNode) ||
      ts.isTypeOperatorNode(typeNode) ||
      ts.isOptionalTypeNode(typeNode) ||
      ts.isRestTypeNode(typeNode)
    )
      return hasMappedOrRecordOrIndex(typeNode.type)
    if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode))
      return typeNode.types.some(hasMappedOrRecordOrIndex)
    if (ts.isConditionalTypeNode(typeNode))
      return (
        hasMappedOrRecordOrIndex(typeNode.trueType) || hasMappedOrRecordOrIndex(typeNode.falseType)
      )
    if (ts.isTypeLiteralNode(typeNode))
      return typeNode.members.some((m) => ts.isIndexSignatureDeclaration(m))
    return false
  }
  const pendingAliasTypeEdges: {
    readonly ref: string
    readonly aliasName: string
    readonly alwaysKeep: boolean
  }[] = []
  const pendingNewArgEdges: { readonly argName: string; readonly calleeName: string }[] = []
  const pendingFactoryCallArgEdges: { readonly argName: string; readonly calleeName: string }[] = []
  const pendingGenericTypeEdges: {
    readonly ref: string
    readonly gName: string
    readonly direct: boolean
    readonly constraintRef?: string
  }[] = []
  const pendingPropTypeEdges: {
    readonly ref: string
    readonly propName: string
    readonly ownerName?: string
    readonly constraintRef?: string
  }[] = []
  const pendingReturnTypeEdges: {
    readonly ref: string
    readonly fnName: string
    readonly direct: boolean
  }[] = []
  const pendingInferredReturnEdges: { readonly ref: string; readonly fnName: string }[] = []
  const pendingWildcardTypeRefs = new Set<string>()

  const bareTypeRefConstraintName = (constraint: ts.TypeNode | undefined): string | undefined => {
    if (constraint === undefined) return undefined
    const unwrapped = ts.isParenthesizedTypeNode(constraint) ? constraint.type : constraint
    if (ts.isTypeReferenceNode(unwrapped)) {
      const name = ts.isIdentifier(unwrapped.typeName)
        ? unwrapped.typeName.text
        : unwrapped.typeName.right.text
      if (!BUILTIN_WRAPPER_TYPES.has(name)) return name
    }
    return undefined
  }

  // Extracts references from a callable-position type annotation (property/field/parameter-property,
  // generic container type argument, or dynamic-key `Record<string, V>` / index signature /
  // non-literal `MappedTypeNode`):
  // - `IndexedAccessTypeNode` (`DatabaseSession['transaction']`, `DatabaseSession[K]`): directly
  //   links the indexed member name (or object type when index is non-literal).
  // - `TypeQueryNode` (`typeof runGit`): directly links the queried value name.
  // - Type parameter of an enclosing generic container (`T` in `Box<T>`): directly links the
  //   container's name (`Box`); function-level type param flags `hasFnTypeParam`.
  // - Bare `TypeReferenceNode` (`TxRunner`, `SharedExec`, or non-callable `DatabaseSession`/`SQL`):
  //   queued in `pendingRefs` and admitted only for callable aliases, callable interfaces, or
  //   generic container types — preventing container fields like `session: DatabaseSession` or
  //   `Record<string, FactCell<...>>` from exploding property/wildcard sets.
  const collectCallableValueRefs = (
    typeNode: ts.TypeNode | undefined,
    scope: ReturnType<typeof enclosingTypeScope>,
    directRefs: Set<string>,
    pendingRefs: Set<string>,
    constrainedOwnerRefs?: Map<string, string>,
    indexedRefsOut?: { readonly objType: string | undefined; readonly prop: string }[],
  ): boolean => {
    if (typeNode === undefined) return false
    if (ts.isIndexedAccessTypeNode(typeNode)) {
      if (
        ts.isLiteralTypeNode(typeNode.indexType) &&
        ts.isStringLiteral(typeNode.indexType.literal)
      ) {
        const prop = typeNode.indexType.literal.text
        if (indexedRefsOut !== undefined) {
          const objNode = ts.isParenthesizedTypeNode(typeNode.objectType)
            ? typeNode.objectType.type
            : typeNode.objectType
          const objType = ts.isTypeReferenceNode(objNode)
            ? ts.isIdentifier(objNode.typeName)
              ? objNode.typeName.text
              : objNode.typeName.right.text
            : undefined
          indexedRefsOut.push({
            objType:
              objType !== undefined && !BUILTIN_WRAPPER_TYPES.has(objType) ? objType : undefined,
            prop,
          })
        } else {
          directRefs.add(prop)
        }
      } else {
        const objRefs = new Set<string>()
        collectTypeRefs(typeNode.objectType, objRefs)
        const { expanded, hasFnTypeParam } = resolveScopedRefs(objRefs, scope)
        for (const ref of expanded) directRefs.add(ref)
        return hasFnTypeParam
      }
      return false
    }
    if (ts.isTypeQueryNode(typeNode)) {
      const q = typeNode.exprName
      const name = ts.isIdentifier(q) ? q.text : q.right.text
      queriedValueNames.add(name)
      directRefs.add(name)
      return false
    }
    if (ts.isTypeReferenceNode(typeNode)) {
      const refName = ts.isIdentifier(typeNode.typeName)
        ? typeNode.typeName.text
        : typeNode.typeName.right.text
      if (BUILTIN_WRAPPER_TYPES.has(refName)) {
        let hasFn = false
        for (const arg of typeNode.typeArguments ?? []) {
          if (
            collectCallableValueRefs(
              arg,
              scope,
              directRefs,
              pendingRefs,
              constrainedOwnerRefs,
              indexedRefsOut,
            )
          )
            hasFn = true
        }
        return hasFn
      }
      if (scope.ownerName !== undefined && scope.ownerTypeParams.has(refName)) {
        const constraintRef = bareTypeRefConstraintName(scope.ownerTypeParams.get(refName))
        if (constraintRef !== undefined && constrainedOwnerRefs !== undefined) {
          constrainedOwnerRefs.set(scope.ownerName, constraintRef)
        } else {
          directRefs.add(scope.ownerName)
        }
        return false
      }
      if (scope.fnTypeParams.has(refName)) {
        const constraintRef = bareTypeRefConstraintName(scope.fnTypeParams.get(refName))
        if (constraintRef !== undefined && constrainedOwnerRefs !== undefined) {
          if (scope.fnOwnerName !== undefined)
            constrainedOwnerRefs.set(scope.fnOwnerName, constraintRef)
          return false
        }
        if (scope.fnOwnerName !== undefined) directRefs.add(scope.fnOwnerName)
        return true
      }
      pendingRefs.add(refName)
      return false
    }
    if (
      ts.isParenthesizedTypeNode(typeNode) ||
      ts.isTypeOperatorNode(typeNode) ||
      ts.isOptionalTypeNode(typeNode) ||
      ts.isRestTypeNode(typeNode)
    ) {
      return collectCallableValueRefs(
        typeNode.type,
        scope,
        directRefs,
        pendingRefs,
        constrainedOwnerRefs,
        indexedRefsOut,
      )
    }
    if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
      let hasFn = false
      for (const sub of typeNode.types) {
        if (
          collectCallableValueRefs(
            sub,
            scope,
            directRefs,
            pendingRefs,
            constrainedOwnerRefs,
            indexedRefsOut,
          )
        )
          hasFn = true
      }
      return hasFn
    }
    if (ts.isConditionalTypeNode(typeNode)) {
      const a = collectCallableValueRefs(
        typeNode.trueType,
        scope,
        directRefs,
        pendingRefs,
        constrainedOwnerRefs,
        indexedRefsOut,
      )
      const b = collectCallableValueRefs(
        typeNode.falseType,
        scope,
        directRefs,
        pendingRefs,
        constrainedOwnerRefs,
        indexedRefsOut,
      )
      return a || b
    }
    return false
  }
  const collectWildcardValueRefs = (
    typeNode: ts.TypeNode | undefined,
    scope: ReturnType<typeof enclosingTypeScope>,
  ): void => {
    collectCallableValueRefs(
      typeNode,
      scope,
      wildcardMemberRefTypes,
      pendingWildcardTypeRefs,
      undefined,
      wildcardIndexedRefs,
    )
  }

  const extractExprRefName = (expr: ts.Expression): string | undefined => {
    const unwrapped = skipOuter(expr)
    if (ts.isIdentifier(unwrapped)) return unwrapped.text
    if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text
    if (ts.isCallExpression(unwrapped) || ts.isNewExpression(unwrapped)) {
      const target = skipOuter(unwrapped.expression)
      if (ts.isIdentifier(target)) return target.text
      if (ts.isPropertyAccessExpression(target)) return target.name.text
    }
    return undefined
  }

  for (const file of workspaceFiles) {
    const inSourceRoot = sourceFileSet.has(file)
    const visit = (node: ts.Node): void => {
      if (inSourceRoot) {
        if (isFnLike(node)) functions.push(node)
        if (isCallLike(node)) {
          allCallLikes.push(node)
          if (ts.isCallExpression(node) && node.arguments.length > 0) allCallsWithArgs.push(node)
        }
      }
      if (
        (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
        node.arguments !== undefined &&
        node.arguments.length > 0
      ) {
        const target = skipOuter(node.expression)
        const callee = ts.isIdentifier(target)
          ? target.text
          : ts.isPropertyAccessExpression(target)
            ? target.name.text
            : undefined
        if (callee !== undefined) {
          const edgeList = ts.isNewExpression(node)
            ? pendingNewArgEdges
            : pendingFactoryCallArgEdges
          for (const arg of node.arguments) {
            const argName = extractExprRefName(arg)
            if (argName !== undefined && argName !== callee) {
              edgeList.push({ argName, calleeName: callee })
            }
          }
        }
      }
      if (ts.isTypeQueryNode(node)) {
        const q = node.exprName
        queriedValueNames.add(ts.isIdentifier(q) ? q.text : q.right.text)
      }
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)
      ) {
        const fnName = declName(node)
        if (fnName !== '<anonymous>') {
          if (
            ts.isFunctionDeclaration(node) &&
            ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) === true
          ) {
            defaultExportedNames.add(fnName)
          }
          if (node.type !== undefined) {
            if (
              node.typeParameters !== undefined &&
              node.typeParameters.length > 0 &&
              ts.isTypeReferenceNode(node.type) &&
              node.type.typeArguments !== undefined
            ) {
              const retTypeName = ts.isIdentifier(node.type.typeName)
                ? node.type.typeName.text
                : node.type.typeName.right.text
              if (!BUILTIN_WRAPPER_TYPES.has(retTypeName)) {
                const fnParams = new Set(node.typeParameters.map((tp) => tp.name.text))
                const retArgRefs = new Set<string>()
                for (const arg of node.type.typeArguments) collectTypeRefs(arg, retArgRefs)
                if ([...retArgRefs].some((r) => fnParams.has(r))) {
                  addSetMap(genericFactoryReturnTypes, fnName, retTypeName)
                }
              }
            }
            const directRefs = new Set<string>()
            const pendingRefs = new Set<string>()
            collectCallableValueRefs(node.type, enclosingTypeScope(node), directRefs, pendingRefs)
            for (const ref of directRefs) pendingReturnTypeEdges.push({ ref, fnName, direct: true })
            for (const ref of pendingRefs)
              pendingReturnTypeEdges.push({ ref, fnName, direct: false })
          } else if (isFnLike(node) && node.body !== undefined) {
            const collectInferredReturns = (bodyNode: ts.Node): void => {
              if (bodyNode !== node.body && isFnLike(bodyNode)) return
              if (ts.isReturnStatement(bodyNode) && bodyNode.expression !== undefined) {
                const ref = extractExprRefName(bodyNode.expression)
                if (ref !== undefined) pendingInferredReturnEdges.push({ ref, fnName })
                return
              }
              ts.forEachChild(bodyNode, collectInferredReturns)
            }
            if (ts.isBlock(node.body)) {
              collectInferredReturns(node.body)
            } else {
              const ref = extractExprRefName(node.body)
              if (ref !== undefined) pendingInferredReturnEdges.push({ ref, fnName })
            }
          }
        }
      }
      if (ts.isImportClause(node) && node.name !== undefined) {
        defaultImportNames.add(node.name.text)
      } else if (ts.isImportSpecifier(node) && node.propertyName !== undefined) {
        addSetMap(nameAliases, node.propertyName.text, node.name.text)
        addSetMap(typeDependentsByRef, node.propertyName.text, node.name.text)
        if (node.propertyName.text === 'default') defaultImportNames.add(node.name.text)
      } else if (ts.isExportSpecifier(node)) {
        if (node.name.text === 'default') {
          defaultExportedNames.add((node.propertyName ?? node.name).text)
        }
        if (node.propertyName !== undefined) {
          addSetMap(nameAliases, node.propertyName.text, node.name.text)
          addSetMap(typeDependentsByRef, node.propertyName.text, node.name.text)
        }
      } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
        const exported = skipOuter(node.expression)
        if (ts.isIdentifier(exported)) defaultExportedNames.add(exported.text)
        else if (ts.isPropertyAccessExpression(exported))
          defaultExportedNames.add(exported.name.text)
      } else if (
        ts.isBindingElement(node) &&
        node.propertyName !== undefined &&
        ts.isIdentifier(node.propertyName) &&
        ts.isIdentifier(node.name)
      ) {
        addSetMap(nameAliases, node.propertyName.text, node.name.text)
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        const init = skipOuter(node.initializer)
        if (ts.isIdentifier(init)) addSetMap(nameAliases, init.text, node.name.text)
        else if (ts.isPropertyAccessExpression(init))
          addSetMap(nameAliases, init.name.text, node.name.text)
      } else if (ts.isTypeAliasDeclaration(node)) {
        const ownParams = new Set<string>()
        const ownCallableParams = new Set<string>()
        if (node.typeParameters !== undefined && node.typeParameters.length > 0) {
          genericTypeOwnerNames.add(node.name.text)
          for (const tp of node.typeParameters) {
            ownParams.add(tp.name.text)
            if (tp.constraint === undefined || !isSyntacticallyNonCallableType(tp.constraint)) {
              ownCallableParams.add(tp.name.text)
            }
          }
        }
        const callability = analyzeTypeAliasCallability(node.type, ownCallableParams)
        if (callability.direct) {
          directlyCallableTypes.add(node.name.text)
        } else if (callability.refs.size > 0) {
          for (const ref of callability.refs) addSetMap(aliasCallabilityDeps, ref, node.name.text)
        } else {
          workspaceDeclaredNonCallableTypes.add(node.name.text)
        }
        const keepAliasDeps = hasMappedOrRecordOrIndex(node.type)
        const refs = new Set<string>()
        collectTypeRefs(node.type, refs)
        for (const ref of refs) {
          if (!ownParams.has(ref)) {
            pendingAliasTypeEdges.push({
              ref,
              aliasName: node.name.text,
              alwaysKeep: keepAliasDeps,
            })
          }
        }
      } else if (ts.isEnumDeclaration(node)) {
        workspaceDeclaredNonCallableTypes.add(node.name.text)
      } else if (
        (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) &&
        node.name !== undefined
      ) {
        if (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) === true) {
          defaultExportedNames.add(node.name.text)
        }
        if (
          ts.isInterfaceDeclaration(node) &&
          node.members.some((m) => ts.isCallSignatureDeclaration(m))
        ) {
          directlyCallableTypes.add(node.name.text)
        } else {
          workspaceDeclaredNonCallableTypes.add(node.name.text)
        }
        if (node.typeParameters !== undefined && node.typeParameters.length > 0) {
          genericTypeOwnerNames.add(node.name.text)
          if (ts.isClassDeclaration(node)) genericClassNames.add(node.name.text)
        }
        if (node.heritageClauses !== undefined) {
          for (const clause of node.heritageClauses) {
            for (const expr of clause.types) {
              const refName = ts.isIdentifier(expr.expression)
                ? expr.expression.text
                : ts.isPropertyAccessExpression(expr.expression)
                  ? expr.expression.name.text
                  : undefined
              if (refName !== undefined) {
                addSetMap(typeDependentsByRef, refName, node.name.text)
                if (expr.typeArguments !== undefined) {
                  const scope = enclosingTypeScope(expr)
                  for (const arg of expr.typeArguments) {
                    const directRefs = new Set<string>()
                    const pendingRefs = new Set<string>()
                    const constrainedOwnerRefs = new Map<string, string>()
                    collectCallableValueRefs(
                      arg,
                      scope,
                      directRefs,
                      pendingRefs,
                      constrainedOwnerRefs,
                    )
                    for (const ref of directRefs)
                      pendingGenericTypeEdges.push({ ref, gName: refName, direct: true })
                    for (const ref of pendingRefs)
                      pendingGenericTypeEdges.push({ ref, gName: refName, direct: false })
                    for (const [ownerRef, constraintRef] of constrainedOwnerRefs)
                      pendingGenericTypeEdges.push({
                        ref: ownerRef,
                        gName: refName,
                        direct: false,
                        constraintRef,
                      })
                  }
                }
              }
            }
          }
        }
      } else if (
        (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) &&
        ts.isIdentifier(node.name)
      ) {
        const propName = node.name.text
        if (node.type !== undefined) {
          const directRefs = new Set<string>()
          const pendingRefs = new Set<string>()
          const constrainedOwnerRefs = new Map<string, string>()
          const scope = enclosingTypeScope(node)
          const hasFnTypeParam = collectCallableValueRefs(
            node.type,
            scope,
            directRefs,
            pendingRefs,
            constrainedOwnerRefs,
          )
          for (const ref of directRefs) {
            addSetMap(propSigNamesByRefType, ref, propName)
            if (scope.ownerName !== undefined)
              callableOwnerPropKeys.add(`${scope.ownerName}#${propName}`)
          }
          for (const ref of pendingRefs)
            pendingPropTypeEdges.push({ ref, propName, ownerName: scope.ownerName })
          for (const [ownerRef, constraintRef] of constrainedOwnerRefs)
            pendingPropTypeEdges.push({
              ref: ownerRef,
              propName,
              ownerName: scope.ownerName,
              constraintRef,
            })
          if (hasFnTypeParam) genericInlinePropNames.add(propName)
        }
        if (ts.isPropertyDeclaration(node) && node.initializer !== undefined) {
          const init = skipOuter(node.initializer)
          if (ts.isIdentifier(init)) addSetMap(nameAliases, init.text, propName)
          else if (ts.isPropertyAccessExpression(init))
            addSetMap(nameAliases, init.name.text, propName)
        }
      } else if (
        ts.isParameter(node) &&
        ts.isIdentifier(node.name) &&
        ts.isConstructorDeclaration(node.parent) &&
        (node.modifiers?.length ?? 0) > 0
      ) {
        // Constructor parameter properties (`constructor(private readonly exec: ...)`) are
        // accessed via `this.exec(...)` (`PropertyAccessExpression`) and resolved through their
        // type's call signature in `targetsOf()`.
        const propName = node.name.text
        if (node.type !== undefined) {
          const directRefs = new Set<string>()
          const pendingRefs = new Set<string>()
          const constrainedOwnerRefs = new Map<string, string>()
          const scope = enclosingTypeScope(node)
          const hasFnTypeParam = collectCallableValueRefs(
            node.type,
            scope,
            directRefs,
            pendingRefs,
            constrainedOwnerRefs,
          )
          for (const ref of directRefs) {
            addSetMap(propSigNamesByRefType, ref, propName)
            if (scope.ownerName !== undefined)
              callableOwnerPropKeys.add(`${scope.ownerName}#${propName}`)
          }
          for (const ref of pendingRefs)
            pendingPropTypeEdges.push({ ref, propName, ownerName: scope.ownerName })
          for (const [ownerRef, constraintRef] of constrainedOwnerRefs)
            pendingPropTypeEdges.push({
              ref: ownerRef,
              propName,
              ownerName: scope.ownerName,
              constraintRef,
            })
          if (hasFnTypeParam) genericInlinePropNames.add(propName)
        }
        if (node.initializer !== undefined) {
          const init = skipOuter(node.initializer)
          if (ts.isIdentifier(init)) addSetMap(nameAliases, init.text, propName)
          else if (ts.isPropertyAccessExpression(init))
            addSetMap(nameAliases, init.name.text, propName)
        }
      } else if (ts.isTypeReferenceNode(node) && node.typeArguments !== undefined) {
        const gName = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text
        const scope = enclosingTypeScope(node)
        if (gName === 'Record' && node.typeArguments.length === 2) {
          const literalKeys = extractStringLiteralKeys(node.typeArguments[0])
          if (literalKeys !== null) {
            const directRefs = new Set<string>()
            const pendingRefs = new Set<string>()
            collectCallableValueRefs(node.typeArguments[1], scope, directRefs, pendingRefs)
            for (const ref of directRefs) {
              for (const key of literalKeys) addSetMap(propSigNamesByRefType, ref, key)
            }
            for (const ref of pendingRefs) {
              for (const key of literalKeys) pendingPropTypeEdges.push({ ref, propName: key })
            }
          } else {
            collectWildcardValueRefs(node.typeArguments[1], scope)
          }
        } else if (!BUILTIN_WRAPPER_TYPES.has(gName)) {
          for (const arg of node.typeArguments) {
            const directRefs = new Set<string>()
            const pendingRefs = new Set<string>()
            const constrainedOwnerRefs = new Map<string, string>()
            collectCallableValueRefs(arg, scope, directRefs, pendingRefs, constrainedOwnerRefs)
            for (const ref of directRefs) pendingGenericTypeEdges.push({ ref, gName, direct: true })
            for (const ref of pendingRefs)
              pendingGenericTypeEdges.push({ ref, gName, direct: false })
            for (const [ownerRef, constraintRef] of constrainedOwnerRefs)
              pendingGenericTypeEdges.push({
                ref: ownerRef,
                gName,
                direct: false,
                constraintRef,
              })
          }
        }
      } else if (ts.isMappedTypeNode(node)) {
        const scope = enclosingTypeScope(node)
        const recordMappedKeys = (keys: readonly string[]) => {
          const vRefs = new Set<string>()
          collectTypeRefs(node.type, vRefs)
          const { expanded } = resolveScopedRefs(vRefs, scope)
          for (const ref of expanded) {
            for (const key of keys) addSetMap(propSigNamesByRefType, ref, key)
          }
        }
        if (node.nameType !== undefined) {
          const literalKeys = extractStringLiteralKeys(node.nameType)
          if (literalKeys !== null) recordMappedKeys(literalKeys)
          else collectWildcardValueRefs(node.type, scope)
        } else {
          const constraint = node.typeParameter.constraint
          const preservesKeys =
            constraint !== undefined &&
            ts.isTypeOperatorNode(constraint) &&
            constraint.operator === ts.SyntaxKind.KeyOfKeyword
          if (!preservesKeys) {
            const literalKeys = extractStringLiteralKeys(constraint)
            if (literalKeys !== null) recordMappedKeys(literalKeys)
            else collectWildcardValueRefs(node.type, scope)
          }
        }
      } else if (ts.isIndexSignatureDeclaration(node)) {
        collectWildcardValueRefs(node.type, enclosingTypeScope(node))
      }
      if (
        inSourceRoot &&
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        const memberName = declName(node)
        if (memberName !== '<anonymous>') {
          let valueName: string | undefined
          if (ts.isShorthandPropertyAssignment(node)) {
            valueName = node.name.text
          } else {
            const init = skipOuter(node.initializer)
            if (ts.isIdentifier(init)) valueName = init.text
            else if (
              ts.isPropertyAccessExpression(init) &&
              init.expression.kind === ts.SyntaxKind.ThisKeyword
            )
              valueName = init.name.text
          }
          if (valueName !== undefined) {
            pushMap(refPropsByValueName, valueName, node)
            pushMap(refPropsByMemberName, memberName, node)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  const isDefaultExportedName = (name: string): boolean => {
    if (defaultExportedNames.has(name)) return true
    for (const aliased of expandAliases([name], false)) {
      if (defaultExportedNames.has(aliased)) return true
    }
    return false
  }
  const defaultGenericTypes = [...genericTypeOwnerNames].filter(isDefaultExportedName)
  const defaultGenericClasses = [...genericClassNames].filter(isDefaultExportedName)
  for (const g of defaultGenericTypes) {
    for (const imp of defaultImportNames) addSetMap(typeDependentsByRef, imp, g)
  }
  for (const g of defaultGenericClasses) {
    for (const imp of defaultImportNames) addSetMap(typeDependentsByRef, imp, g)
  }
  const expandedGenericTypes = expandAliases(genericTypeOwnerNames, defaultGenericTypes.length > 0)
  const expandedGenericClasses = expandAliases(genericClassNames, defaultGenericClasses.length > 0)
  // Fixpoint: compute all callable type aliases & callable interfaces transitively (including
  // aliases of external callable types, while excluding pure string/enum/object alias chains).
  const callableSeedTypes = new Set<string>(directlyCallableTypes)
  for (const ref of aliasCallabilityDeps.keys()) {
    if (!workspaceDeclaredNonCallableTypes.has(ref) && !aliasCallabilityDeps.has(ref)) {
      callableSeedTypes.add(ref)
    }
  }
  const expandedCallableOrAliasTypes = new Set<string>(expandAliases(callableSeedTypes, false))
  const callQueue = [...expandedCallableOrAliasTypes]
  while (callQueue.length > 0) {
    const cur = callQueue.pop()!
    for (const dep of aliasCallabilityDeps.get(cur) ?? []) {
      if (!expandedCallableOrAliasTypes.has(dep)) {
        expandedCallableOrAliasTypes.add(dep)
        callQueue.push(dep)
      }
    }
    for (const alias of nameAliases.get(cur) ?? []) {
      if (!expandedCallableOrAliasTypes.has(alias)) {
        expandedCallableOrAliasTypes.add(alias)
        callQueue.push(alias)
      }
    }
  }
  // Resolve reverse aliases for `ReturnType<typeof fn>` queries (including aliased/default imports).
  const reverseNameAliases = new Map<string, Set<string>>()
  for (const [orig, aliases] of nameAliases) {
    for (const alias of aliases) addSetMap(reverseNameAliases, alias, orig)
  }
  const queriedFnNames = new Set<string>(queriedValueNames)
  const queriedQueue = [...queriedFnNames]
  let queriedIncludesDefault = false
  while (queriedQueue.length > 0) {
    const cur = queriedQueue.pop()!
    if (defaultImportNames.has(cur)) queriedIncludesDefault = true
    for (const prev of reverseNameAliases.get(cur) ?? []) {
      if (!queriedFnNames.has(prev)) {
        queriedFnNames.add(prev)
        queriedQueue.push(prev)
      }
    }
  }
  if (queriedIncludesDefault) {
    for (const defName of defaultExportedNames) queriedFnNames.add(defName)
  }
  for (const { ref, aliasName, alwaysKeep } of pendingAliasTypeEdges) {
    if (alwaysKeep || expandedCallableOrAliasTypes.has(aliasName)) {
      addSetMap(typeDependentsByRef, ref, aliasName)
    }
  }
  for (const { ref, fnName, direct } of pendingReturnTypeEdges) {
    if (!queriedFnNames.has(fnName)) continue
    if (direct || expandedCallableOrAliasTypes.has(ref)) {
      addSetMap(typeDependentsByRef, ref, fnName)
    }
  }
  for (const { ref, fnName } of pendingInferredReturnEdges) {
    if (queriedFnNames.has(fnName)) addSetMap(typeDependentsByRef, ref, fnName)
  }
  for (const ref of pendingWildcardTypeRefs) {
    if (expandedCallableOrAliasTypes.has(ref)) wildcardMemberRefTypes.add(ref)
  }
  for (const { ref, propName, ownerName, constraintRef } of pendingPropTypeEdges) {
    const checkType = constraintRef ?? ref
    if (expandedCallableOrAliasTypes.has(checkType)) {
      addSetMap(propSigNamesByRefType, ref, propName)
      if (ownerName !== undefined) callableOwnerPropKeys.add(`${ownerName}#${propName}`)
    }
  }
  for (const { ref, gName, direct, constraintRef } of pendingGenericTypeEdges) {
    if (!expandedGenericTypes.has(gName)) continue
    if (direct || expandedCallableOrAliasTypes.has(constraintRef ?? ref)) {
      addSetMap(typeDependentsByRef, ref, gName)
    }
  }
  for (const { argName, calleeName } of pendingNewArgEdges) {
    if (expandedGenericClasses.has(calleeName)) {
      addSetMap(typeDependentsByRef, argName, calleeName)
    }
  }
  for (const { argName, calleeName } of pendingFactoryCallArgEdges) {
    const targetTypes = genericFactoryReturnTypes.get(calleeName)
    if (targetTypes !== undefined) {
      for (const retType of targetTypes) {
        if (expandedGenericTypes.has(retType)) addSetMap(typeDependentsByRef, argName, retType)
      }
    }
  }

  // ---------- 1. transaction entries ----------
  const runners = new Map<ts.Node, Runner>()
  const pending: ts.Node[] = []
  const signatureOf = (declaration: ts.Node): ts.Node =>
    (ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration)) &&
    declaration.type !== undefined &&
    ts.isFunctionTypeNode(declaration.type)
      ? declaration.type
      : declaration
  const callableParameters = new Map<ts.ParameterDeclaration, boolean>()
  const isCallableParameter = (parameter: ts.ParameterDeclaration): boolean => {
    let callable = callableParameters.get(parameter)
    if (callable === undefined) {
      if (parameter.type !== undefined && isSyntacticallyNonCallableType(parameter.type)) {
        callable = false
      } else {
        const type = checker.getNonNullableType(checker.getTypeAtLocation(parameter))
        callable = (type.isUnion() ? type.types : [type]).some(
          (member) => member.getCallSignatures().length > 0,
        )
      }
      callableParameters.set(parameter, callable)
    }
    return callable
  }
  const callbackIndexes = (declaration: ts.Node): number[] => {
    const parameters = (
      declaration as { readonly parameters?: ts.NodeArray<ts.ParameterDeclaration> }
    ).parameters
    if (parameters === undefined) return []
    const out: number[] = []
    parameters.forEach((parameter, index) => {
      if (isCallableParameter(parameter)) out.push(index)
    })
    return out
  }
  /** Registers `indexes` on `declaration` (and its signature); queues it when something is new. */
  const addRunner = (declaration: ts.Node, indexes: Iterable<number>, reason: string): void => {
    for (const node of new Set([declaration, signatureOf(declaration)])) {
      const current = runners.get(node)
      const set = current?.indexes ?? new Set<number>()
      const before = set.size
      for (const index of indexes) set.add(index)
      if (current === undefined) runners.set(node, { indexes: set, reason })
      if (set.size > before) pending.push(node)
    }
  }
  for (const file of program.getSourceFiles()) {
    const where = locateFile(file.fileName)
    if (
      where.source === null &&
      !where.file.includes('/drizzle-orm/') &&
      !where.file.includes('/bun-types/')
    )
      continue
    const visit = (node: ts.Node): void => {
      const name = (node as { readonly name?: ts.Node }).name
      if (name !== undefined && ts.isIdentifier(name)) {
        const reason = primitiveEntry(node, where, name.text)
        if (reason !== null)
          addRunner(node, callbackIndexes(signatureOf(node)), `primitive: ${reason}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  const afterCommitDeclarations = new Set<ts.Node>()
  for (const file of sourceFiles) {
    if (locateFile(file.fileName).source !== 'platform/persistence/databaseTransaction.ts') continue
    for (const statement of file.statements)
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'queueAfterCommit')
        afterCommitDeclarations.add(statement)
  }
  /** The `run` argument of `queueAfterCommit(handle, run)`: it runs after the outermost commit. */
  const isAfterCommitCallback = (fn: ts.Node): boolean => {
    const parent = fn.parent
    return (
      parent !== undefined &&
      ts.isCallExpression(parent) &&
      parent.arguments[1] === fn &&
      targetsOf(parent).some((declaration) => afterCommitDeclarations.has(declaration))
    )
  }
  const invokes = (body: ts.Node, symbol: ts.Symbol): boolean => {
    let found = false
    const visit = (node: ts.Node): void => {
      if (found) return
      if (isFnLike(node) && isAfterCommitCallback(node)) return
      if (ts.isCallExpression(node) && symbolOf(skipOuter(node.expression)) === symbol) {
        found = true
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(body)
    return found
  }
  // A function that issues BEGIN / SAVEPOINT itself and invokes a callback parameter is a primitive.
  for (const fn of functions) {
    if (fn.body === undefined) continue
    let raw = false
    const visit = (node: ts.Node): void => {
      if (raw || (node !== fn.body && isFnLike(node))) return
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node)) &&
        RAW_BEGIN.test(node.text)
      )
        raw = true
      ts.forEachChild(node, visit)
    }
    visit(fn.body)
    if (!raw) continue
    const indexes = callbackIndexes(fn).filter((index) => {
      const symbol = symbolOf(fn.parameters[index]!.name)
      return symbol !== undefined && invokes(fn.body!, symbol)
    })
    if (indexes.length === 0) continue
    const { own, ports } = bindings(fn)
    for (const declaration of [...own, ...ports])
      addRunner(declaration, indexes, 'primitive: raw BEGIN / SAVEPOINT')
  }

  // Forwarding sites: a call argument that is a parameter (bare or wrapped in a call), or a function
  // literal invoking it. Collected by name, confirmed by symbol when the call turns out to be an entry.
  const argumentNames = new Map<ts.Node, ReadonlySet<string>>()
  const namesIn = (value: ts.Expression): ReadonlySet<string> => {
    const cached = argumentNames.get(value)
    if (cached !== undefined) return cached
    const names = new Set<string>()
    if (ts.isIdentifier(value)) names.add(value.text)
    else if (ts.isCallExpression(value)) {
      for (const item of value.arguments) {
        const inner = skipOuter(item)
        if (ts.isIdentifier(inner)) names.add(inner.text)
      }
    } else if (isFunctionLiteral(value)) {
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = skipOuter(node.expression)
          if (ts.isIdentifier(callee)) names.add(callee.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(value.body)
    }
    argumentNames.set(value, names)
    return names
  }
  // RFC-704 T3b: Demand-driven forwarding site resolution. Index candidate AST sites purely by
  // callee name with ZERO TypeChecker calls, then resolve `isCallableParameter` + `targetsOf`
  // lazily only for buckets reachable from `pending` runner entries.
  const forwardSitesByCalleeName = new Map<string, ForwardSite[]>()
  const wildcardForwardSites: ForwardSite[] = []
  const collectEnclosingParamNames = (fn: FnLike): Set<string> => {
    const names = new Set<string>()
    let cur: ts.Node | undefined = fn
    while (cur !== undefined) {
      if (isFnLike(cur)) {
        for (const param of cur.parameters) {
          if (ts.isIdentifier(param.name)) names.add(param.name.text)
          else if (ts.isObjectBindingPattern(param.name)) {
            for (const el of param.name.elements) {
              if (ts.isIdentifier(el.name)) names.add(el.name.text)
            }
          }
        }
      }
      cur = cur.parent
    }
    return names
  }
  for (const fn of functions) {
    if (fn.body === undefined) continue
    const candidateParameters = new Map<string, number>()
    fn.parameters.forEach((parameter, index) => {
      if (
        ts.isIdentifier(parameter.name) &&
        (parameter.type === undefined || !isSyntacticallyNonCallableType(parameter.type))
      )
        candidateParameters.set(parameter.name.text, index)
    })
    if (candidateParameters.size === 0) continue
    let enclosingParams: Set<string> | undefined
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        node.arguments.forEach((argument, position) => {
          for (const name of namesIn(skipOuter(argument))) {
            const index = candidateParameters.get(name)
            if (index === undefined) continue
            const site: ForwardSite = { fn, index, call: node, position }
            const callee = skipOuter(node.expression)
            if (ts.isPropertyAccessExpression(callee)) {
              pushMap(forwardSitesByCalleeName, callee.name.text, site)
            } else if (ts.isIdentifier(callee)) {
              enclosingParams ??= collectEnclosingParamNames(fn)
              if (enclosingParams.has(callee.text)) wildcardForwardSites.push(site)
              else pushMap(forwardSitesByCalleeName, callee.text, site)
            } else {
              wildcardForwardSites.push(site)
            }
          }
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(fn.body)
  }
  const sitesByDeclaration = new Map<ts.Node, ForwardSite[]>()
  const resolvedForwardBuckets = new Set<string>()
  let wildcardResolved = false
  const indexForwardSite = (site: ForwardSite): void => {
    const parameterNode = site.fn.parameters[site.index]!
    if (!isCallableParameter(parameterNode)) return
    for (const declaration of targetsOf(site.call)) {
      for (const key of new Set([declaration, signatureOf(declaration)])) {
        pushMap(sitesByDeclaration, key, site)
      }
    }
  }
  const ensureForwardSitesFor = (entry: ts.Node): void => {
    if (!wildcardResolved) {
      wildcardResolved = true
      for (const site of wildcardForwardSites) indexForwardSite(site)
    }
    const baseName = declName(entry)
    const includeDefault = isDefaultExportedDecl(entry, baseName)
    const typeSeeds = new Set<string>()
    if (baseName !== '<anonymous>') typeSeeds.add(baseName)
    const container = containerName(entry)
    if (container !== '') typeSeeds.add(container)
    if (
      entry.parent !== undefined &&
      (ts.isTypeAliasDeclaration(entry.parent) || ts.isInterfaceDeclaration(entry.parent))
    ) {
      typeSeeds.add(entry.parent.name.text)
    }
    const propTypeAliases = propSigNamesReachableFromTypes(typeSeeds)
    if (propTypeAliases === null) {
      for (const [name, sites] of forwardSitesByCalleeName) {
        if (resolvedForwardBuckets.has(name)) continue
        resolvedForwardBuckets.add(name)
        for (const site of sites) indexForwardSite(site)
      }
      return
    }
    const candidateNames = expandAliases(
      [...(baseName === '<anonymous>' ? [] : [baseName]), ...propTypeAliases],
      includeDefault,
    )
    for (const name of candidateNames) {
      if (resolvedForwardBuckets.has(name)) continue
      resolvedForwardBuckets.add(name)
      for (const site of forwardSitesByCalleeName.get(name) ?? []) indexForwardSite(site)
    }
  }
  const forwards = (site: ForwardSite): boolean => {
    const parameterNode = site.fn.parameters[site.index]!
    const parameter = symbolOf(parameterNode.name)
    if (parameter === undefined || !isCallableParameter(parameterNode)) return false
    const value = skipOuter(site.call.arguments[site.position]!)
    return (
      symbolOf(value) === parameter ||
      (ts.isCallExpression(value) &&
        value.arguments.some((item) => symbolOf(skipOuter(item)) === parameter)) ||
      (isFunctionLiteral(value) && invokes(value.body, parameter))
    )
  }
  // Worklist: only the forwarding sites of a newly found (or newly widened) entry are revisited.
  const forwarders = new Map<FnLike, { readonly indexes: Set<number>; via: string }>()
  while (pending.length > 0) {
    const entry = pending.pop()!
    const runner = runners.get(entry)!
    ensureForwardSitesFor(entry)
    for (const site of sitesByDeclaration.get(entry) ?? []) {
      if (!runner.indexes.has(site.position) || !forwards(site)) continue
      const known = forwarders.get(site.fn)
      if (known?.indexes.has(site.index) === true) continue
      const via = label(entry)
      if (known === undefined) forwarders.set(site.fn, { indexes: new Set([site.index]), via })
      else known.indexes.add(site.index)
      const { own, ports } = bindings(site.fn)
      for (const declaration of [...own, ...ports])
        addRunner(declaration, [site.index], `forwards to ${via}`)
    }
    for (const port of getReferenceBindingsOf(entry))
      addRunner(port, runner.indexes, `bound to ${label(entry)}`)
  }
  const runnerOf = (
    call: ts.CallExpression,
  ): { readonly declaration: ts.Node; readonly runner: Runner } | undefined => {
    for (const declaration of targetsOf(call)) {
      const runner = runners.get(declaration) ?? runners.get(signatureOf(declaration))
      if (runner !== undefined && runner.indexes.size > 0) return { declaration, runner }
    }
    return undefined
  }

  // ---------- 2. transaction scopes ----------
  const runnerBaseNames = new Set<string>()
  const runnerTypeSeeds = new Set<string>()
  let hasDefaultRunner = false
  for (const declaration of runners.keys()) {
    const name = declName(declaration)
    if (name !== '<anonymous>') {
      runnerBaseNames.add(name)
      runnerTypeSeeds.add(name)
    } else {
      hasDefaultRunner = true
    }
    const container = containerName(declaration)
    if (container !== '') runnerTypeSeeds.add(container)
    if (
      declaration.parent !== undefined &&
      (ts.isTypeAliasDeclaration(declaration.parent) ||
        ts.isInterfaceDeclaration(declaration.parent))
    ) {
      runnerTypeSeeds.add(declaration.parent.name.text)
    }
    if (isDefaultExportedDecl(declaration, name)) {
      hasDefaultRunner = true
    }
  }
  const phase2ReachableProps = propSigNamesReachableFromTypes(runnerTypeSeeds)
  const phase2PropertyNames =
    phase2ReachableProps === null
      ? null
      : expandAliases([...runnerBaseNames, ...phase2ReachableProps], hasDefaultRunner)
  const scopes: { readonly root: FnLike; readonly scope: TransactionScope }[] = []
  const scopeRoots = new Set<ts.Node>()
  const unresolvedCallbacks: string[] = []
  const functionValue = (declaration: ts.Node): FnLike | undefined => {
    if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration))
      return declaration
    if (
      (ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)) &&
      declaration.initializer !== undefined
    ) {
      const initializer = skipOuter(declaration.initializer)
      if (isFunctionLiteral(initializer)) return initializer
    }
    return undefined
  }
  const isAliasVarDecl = (d: ts.Node): boolean => {
    if (!ts.isVariableDeclaration(d) || d.initializer === undefined) return false
    const init = skipOuter(d.initializer)
    return ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)
  }
  const resolveLexicalSymbol = (ident: ts.Identifier): ts.Symbol | undefined => {
    let sym = checker.getSymbolAtLocation(ident)
    const seen = new Set<ts.Symbol>()
    while (sym !== undefined && sym.flags & ts.SymbolFlags.Alias && !seen.has(sym)) {
      seen.add(sym)
      try {
        sym = checker.getAliasedSymbol(sym)
      } catch {
        return undefined
      }
    }
    return sym
  }
  for (const node of allCallsWithArgs) {
    // RFC-704 T3b: Skip PropertyAccessExpression calls whose member name cannot alias any runner;
    // for bare identifiers not in `phase2PropertyNames`, use fast lexical symbol lookup (unwrapping
    // import/export aliases) to skip concrete non-runner calls without triggering `getTypeAtLocation`.
    const callee = skipOuter(node.expression)
    if (ts.isPropertyAccessExpression(callee)) {
      if (phase2PropertyNames !== null && !phase2PropertyNames.has(callee.name.text)) continue
    } else if (
      ts.isIdentifier(callee) &&
      (phase2PropertyNames === null || !phase2PropertyNames.has(callee.text))
    ) {
      const sym = resolveLexicalSymbol(callee)
      if (sym !== undefined) {
        const decls = sym.declarations ?? []
        if (
          decls.length > 0 &&
          decls.every(
            (d) =>
              !runners.has(d) &&
              !runners.has(signatureOf(d)) &&
              !ts.isParameter(d) &&
              !ts.isBindingElement(d) &&
              !ts.isPropertySignature(d) &&
              !isAliasVarDecl(d),
          )
        )
          continue
      }
    }
    const entry = runnerOf(node)
    for (const position of [...(entry?.runner.indexes ?? [])].sort((a, b) => a - b)) {
      const argument = node.arguments[position]
      if (argument === undefined) continue
      const value = skipOuter(argument)
      let scopeRoot: FnLike | undefined
      let callback: 'inline' | 'named' = 'inline'
      if (isFunctionLiteral(value)) scopeRoot = value
      else {
        callback = 'named'
        const name = ts.isIdentifier(value)
          ? value
          : ts.isPropertyAccessExpression(value)
            ? value.name
            : undefined
        const declarations =
          name === undefined ? [] : symbolDeclarations(checker.getSymbolAtLocation(name))
        scopeRoot = declarations.map(functionValue).find((item) => item !== undefined)
        const parameter = declarations.some(
          (item) =>
            ts.isParameter(item) ||
            (ts.isBindingElement(item) && ts.isParameter(item.parent.parent)),
        )
        // A callback parameter is analysed at its forwarder's call sites.
        if (scopeRoot === undefined && !parameter)
          unresolvedCallbacks.push(
            `${locate(node).source}:${lineOf(node)} ${value.getText().replace(/\s+/g, ' ').slice(0, 60)}`,
          )
      }
      if (
        scopeRoot !== undefined &&
        locate(scopeRoot).source !== null &&
        !scopeRoots.has(scopeRoot)
      ) {
        scopeRoots.add(scopeRoot)
        scopes.push({
          root: scopeRoot,
          scope: {
            site: `${locate(node).source}:${lineOf(node)}`,
            entry: label(entry!.declaration),
            callback,
          },
        })
      }
    }
  }

  // ---------- 3. effect tags: concrete functions transitively, one port at most ----------
  const described = new Map<ts.Node, Omit<TargetDeclaration, 'construct'>>()
  const describe = (declaration: ts.Node): Omit<TargetDeclaration, 'construct'> => {
    let target = described.get(declaration)
    if (target === undefined) {
      const where = locate(declaration)
      target = {
        source: where.source,
        file: where.file,
        container: containerName(declaration),
        name: declName(declaration),
      }
      described.set(declaration, target)
    }
    return target
  }
  const directRowByDeclConstruct = new Map<ts.Node, EffectTargetRow | null>()
  const directRowByDeclCall = new Map<ts.Node, EffectTargetRow | null>()
  const matchEffectRow = (declaration: ts.Node, construct: boolean): EffectTargetRow | null => {
    const cache = construct ? directRowByDeclConstruct : directRowByDeclCall
    const cached = cache.get(declaration)
    if (cached !== undefined) return cached
    const target: TargetDeclaration = { ...describe(declaration), construct }
    const row = EFFECT_TARGET_ROWS.find((item) => item.matches(target)) ?? null
    cache.set(declaration, row)
    return row
  }
  const directTargetCache = new Map<
    CallLike,
    { readonly row: EffectTargetRow; readonly declaration: ts.Node } | null
  >()
  const directTarget = (
    call: CallLike,
  ): { readonly row: EffectTargetRow; readonly declaration: ts.Node } | null => {
    const cached = directTargetCache.get(call)
    if (cached !== undefined) return cached
    const construct = ts.isNewExpression(call)
    for (const declaration of targetsOf(call)) {
      const row = matchEffectRow(declaration, construct)
      if (row !== null) {
        const hit = { row, declaration }
        directTargetCache.set(call, hit)
        return hit
      }
    }
    directTargetCache.set(call, null)
    return null
  }
  const isCallbackArgument = (fn: ts.Node): boolean => {
    const parent = fn.parent
    if (parent === undefined || !(ts.isCallExpression(parent) || ts.isNewExpression(parent)))
      return false
    const args: readonly ts.Expression[] = parent.arguments ?? []
    return args.includes(fn as ts.Expression)
  }
  /** Calls a function makes itself: its body and the callbacks it passes, not after-commit ones. */
  const ownCalls = (fn: FnLike): CallLike[] => {
    const out: CallLike[] = []
    const visit = (node: ts.Node): void => {
      if (
        node !== fn.body &&
        isFnLike(node) &&
        (!isCallbackArgument(node) || isAfterCommitCallback(node))
      )
        return
      if (isCallLike(node)) out.push(node)
      ts.forEachChild(node, visit)
    }
    if (fn.body !== undefined) visit(fn.body)
    return out
  }
  /** Functions passed by reference as call arguments; not the `run` of `queueAfterCommit`. */
  const argumentReferences = (
    call: CallLike,
  ): {
    readonly argument: ts.Expression
    readonly position: number
    readonly declarations: readonly ts.Node[]
  }[] => {
    if (ts.isTaggedTemplateExpression(call)) return []
    const out: {
      readonly argument: ts.Expression
      readonly position: number
      readonly declarations: readonly ts.Node[]
    }[] = []
    ;(call.arguments ?? []).forEach((argument, position) => {
      const declarations = referencedFunctions(skipOuter(argument))
      if (declarations.length > 0 && !isAfterCommitCallback(argument))
        out.push({ argument, position, declarations })
    })
    return out
  }
  const ownCallsCache = new Map<FnLike, CallLike[]>()
  const cachedOwnCalls = (fn: FnLike): CallLike[] => {
    let cached = ownCallsCache.get(fn)
    if (cached === undefined) {
      cached = ownCalls(fn)
      ownCallsCache.set(fn, cached)
    }
    return cached
  }
  const argRefsCache = new Map<
    CallLike,
    {
      readonly argument: ts.Expression
      readonly position: number
      readonly declarations: readonly ts.Node[]
    }[]
  >()
  const cachedArgumentReferences = (call: CallLike) => {
    let cached = argRefsCache.get(call)
    if (cached === undefined) {
      cached = argumentReferences(call)
      argRefsCache.set(call, cached)
    }
    return cached
  }
  const allowanceHits: Record<string, number> = Object.fromEntries(
    TRANSACTION_EFFECT_ALLOWANCES.map((allowance) => [allowance.path, 0]),
  )
  const followed = functions.filter((fn) => {
    const source = locate(fn).source
    if (fn.body === undefined || source === null) return false
    const allowance = allowanceOf(source)
    if (allowance === undefined) return true
    allowanceHits[allowance.path] = (allowanceHits[allowance.path] ?? 0) + 1
    return false
  })
  // RFC-704 T3b: Top-down reachability from `scopes` to prune unreachable corpus functions before
  // running the exact bottom-up `setTag`/`callersOf` fixpoint over `reachableFollowed`.
  // Pure-AST indexes map own declarations, object-literal members, and class-heritage methods to
  // `followed` functions; a lazy contextual-signature index ensures anonymous arrows assigned to
  // function types (`const h: Notifier = () => ...`) have zero false negatives.
  const concreteFnsByOwnDecl = new Map<ts.Node, FnLike[]>()
  const objectMemberFnsByName = new Map<string, FnLike[]>()
  const classMethodFnsByName = new Map<string, FnLike[]>()
  const contextualCandidateFns: (ts.ArrowFunction | ts.FunctionExpression)[] = []
  for (const fn of followed) {
    pushMap(concreteFnsByOwnDecl, fn, fn)
    const parent = fn.parent
    if (isFunctionLiteral(fn) && parent !== undefined) {
      if (
        ts.isVariableDeclaration(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertyAssignment(parent)
      )
        pushMap(concreteFnsByOwnDecl, parent, fn)
      let up: ts.Node = parent
      while (
        ts.isParenthesizedExpression(up) ||
        ts.isBinaryExpression(up) ||
        ts.isConditionalExpression(up)
      )
        up = up.parent
      if (up !== parent && ts.isVariableDeclaration(up)) pushMap(concreteFnsByOwnDecl, up, fn)
      if (
        (ts.isVariableDeclaration(parent) && parent.type !== undefined) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isPropertyAssignment(parent) ||
        ts.isReturnStatement(parent) ||
        ts.isArrowFunction(parent)
      ) {
        contextualCandidateFns.push(fn)
      }
    }
    const member = ts.isMethodDeclaration(fn)
      ? fn
      : parent !== undefined && ts.isPropertyAssignment(parent)
        ? parent
        : undefined
    if (member !== undefined && ts.isObjectLiteralExpression(member.parent)) {
      const name = declName(member)
      if (name !== '<anonymous>') pushMap(objectMemberFnsByName, name, fn)
    }
    if (
      ts.isMethodDeclaration(fn) &&
      (ts.isClassDeclaration(fn.parent) || ts.isClassExpression(fn.parent)) &&
      (fn.parent.heritageClauses?.length ?? 0) > 0
    ) {
      const name = declName(fn)
      if (name !== '<anonymous>') pushMap(classMethodFnsByName, name, fn)
    }
  }
  let contextualFuncImplsByPortDecl: Map<ts.Node, FnLike[]> | undefined
  const getContextualFuncImplsByPortDecl = (): Map<ts.Node, FnLike[]> => {
    if (contextualFuncImplsByPortDecl !== undefined) return contextualFuncImplsByPortDecl
    contextualFuncImplsByPortDecl = new Map<ts.Node, FnLike[]>()
    const objLitContextual = new Map<ts.ObjectLiteralExpression, boolean>()
    const hasObjectLiteralContextualType = (lit: ts.ObjectLiteralExpression): boolean => {
      let cached = objLitContextual.get(lit)
      if (cached === undefined) {
        try {
          cached = checker.getContextualType(lit) !== undefined
        } catch {
          cached = false
        }
        objLitContextual.set(lit, cached)
      }
      return cached
    }
    for (const fn of contextualCandidateFns) {
      const parent = fn.parent
      if (
        parent !== undefined &&
        ts.isPropertyAssignment(parent) &&
        ts.isObjectLiteralExpression(parent.parent) &&
        !hasObjectLiteralContextualType(parent.parent)
      )
        continue
      try {
        for (const signature of checker.getContextualType(fn)?.getCallSignatures() ?? []) {
          if (signature.declaration !== undefined)
            pushMap(contextualFuncImplsByPortDecl, signature.declaration, fn)
        }
      } catch {
        // No contextual type.
      }
    }
    return contextualFuncImplsByPortDecl
  }
  const portImplsCache = new Map<ts.Node, FnLike[]>()
  const portImplementationsOf = (portDecl: ts.Node): FnLike[] => {
    const cached = portImplsCache.get(portDecl)
    if (cached !== undefined) return cached
    const impls = new Set<FnLike>()
    for (const refSource of getRefSourcesOfPort(portDecl)) {
      for (const fn of concreteFnsByOwnDecl.get(refSource) ?? []) impls.add(fn)
    }
    const name = declName(portDecl)
    if (name !== '<anonymous>') {
      for (const fn of objectMemberFnsByName.get(name) ?? []) {
        if (bindings(fn).ports.includes(portDecl)) impls.add(fn)
      }
      for (const fn of classMethodFnsByName.get(name) ?? []) {
        if (bindings(fn).ports.includes(portDecl)) impls.add(fn)
      }
    }
    if (
      ts.isFunctionTypeNode(portDecl) ||
      ts.isCallSignatureDeclaration(portDecl) ||
      ts.isMethodSignature(portDecl) ||
      ts.isPropertySignature(portDecl) ||
      isFnLike(portDecl)
    ) {
      for (const fn of getContextualFuncImplsByPortDecl().get(portDecl) ?? []) {
        if (bindings(fn).ports.includes(portDecl)) impls.add(fn)
      }
    }
    const list = [...impls]
    portImplsCache.set(portDecl, list)
    return list
  }
  const reachableFollowed = new Set<FnLike>()
  const visitedDeclConcrete = new Set<ts.Node>()
  const visitedDeclAfterPort = new Set<ts.Node>()
  const exploredFnConcrete = new Set<FnLike>()
  const exploredFnAfterPort = new Set<FnLike>()
  const reachQueue: { readonly decl: ts.Node; readonly afterPort: boolean }[] = []
  const enqueueDecl = (decl: ts.Node, afterPort: boolean): void => {
    if (afterPort) {
      if (visitedDeclAfterPort.has(decl) || visitedDeclConcrete.has(decl)) return
      visitedDeclAfterPort.add(decl)
    } else {
      if (visitedDeclConcrete.has(decl)) return
      visitedDeclConcrete.add(decl)
    }
    reachQueue.push({ decl, afterPort })
  }
  const exploreFn = (fn: FnLike, afterPort: boolean): void => {
    if (afterPort) {
      if (exploredFnAfterPort.has(fn) || exploredFnConcrete.has(fn)) return
      exploredFnAfterPort.add(fn)
    } else {
      if (exploredFnConcrete.has(fn)) return
      exploredFnConcrete.add(fn)
    }
    reachableFollowed.add(fn)
    for (const call of cachedOwnCalls(fn)) {
      for (const declaration of targetsOf(call)) enqueueDecl(declaration, afterPort)
      for (const reference of cachedArgumentReferences(call)) {
        for (const declaration of reference.declarations) enqueueDecl(declaration, afterPort)
      }
    }
  }
  for (const { root: scopeRoot } of scopes) {
    const visitScopeSeed = (node: ts.Node): void => {
      if (node !== scopeRoot && isFnLike(node) && isAfterCommitCallback(node)) return
      if (isCallLike(node)) {
        for (const declaration of targetsOf(node)) enqueueDecl(declaration, false)
        for (const reference of cachedArgumentReferences(node)) {
          for (const declaration of reference.declarations) enqueueDecl(declaration, false)
        }
      }
      ts.forEachChild(node, visitScopeSeed)
    }
    if (scopeRoot.body !== undefined) visitScopeSeed(scopeRoot.body)
  }
  while (reachQueue.length > 0) {
    const { decl, afterPort } = reachQueue.pop()!
    for (const fn of concreteFnsByOwnDecl.get(decl) ?? []) exploreFn(fn, afterPort)
    if (!afterPort) {
      for (const fn of portImplementationsOf(decl)) exploreFn(fn, true)
    }
  }

  const tags = new Map<ts.Node, Map<EffectCategory, Tag>>()
  const queue: ts.Node[] = []
  /** A tag that has not crossed a port is stronger: it replaces one that has. */
  const setTag = (declaration: ts.Node, tag: Tag): void => {
    const byCategory = tags.get(declaration) ?? new Map<EffectCategory, Tag>()
    const current = byCategory.get(tag.category)
    if (current !== undefined && (!current.throughPort || tag.throughPort)) return
    byCategory.set(tag.category, tag)
    tags.set(declaration, byCategory)
    queue.push(declaration)
  }
  const callersOf = new Map<ts.Node, Set<FnLike>>()
  for (const fn of followed) {
    if (!reachableFollowed.has(fn)) continue
    let fnBindings: ReturnType<typeof bindings> | undefined
    for (const call of cachedOwnCalls(fn)) {
      const direct = directTarget(call)
      if (direct !== null) {
        fnBindings ??= bindings(fn)
        const tag = { category: direct.row.category, next: null, target: direct.declaration }
        for (const declaration of fnBindings.own)
          setTag(declaration, { ...tag, throughPort: false })
        for (const declaration of fnBindings.ports)
          setTag(declaration, { ...tag, throughPort: true })
      }
      const reached = [
        ...targetsOf(call),
        ...cachedArgumentReferences(call).flatMap((reference) => reference.declarations),
      ]
      for (const declaration of reached) {
        const callers = callersOf.get(declaration) ?? new Set<FnLike>()
        callers.add(fn)
        callersOf.set(declaration, callers)
      }
    }
  }
  while (queue.length > 0) {
    const declaration = queue.pop()!
    for (const tag of tags.get(declaration)?.values() ?? []) {
      const learned = { category: tag.category, next: declaration, target: tag.target }
      for (const fn of callersOf.get(declaration) ?? []) {
        const { own, ports } = bindings(fn)
        for (const holder of own) setTag(holder, { ...learned, throughPort: tag.throughPort })
        if (!tag.throughPort)
          for (const port of ports) setTag(port, { ...learned, throughPort: true })
      }
      if (!tag.throughPort)
        for (const port of getReferenceBindingsOf(declaration))
          setTag(port, { ...learned, throughPort: true })
    }
  }
  const chainOf = (declaration: ts.Node, category: EffectCategory): string[] => {
    const chain = [label(declaration)]
    const seen = new Set<ts.Node>([declaration])
    let tag = tags.get(declaration)?.get(category)
    while (tag?.next !== null && tag?.next !== undefined && !seen.has(tag.next)) {
      seen.add(tag.next)
      chain.push(label(tag.next))
      tag = tags.get(tag.next)?.get(category)
    }
    if (tag !== undefined) chain.push(label(tag.target))
    return chain
  }

  // ---------- 4. findings inside scopes ----------
  const topLevelSymbol = (node: ts.Node): string => {
    let current: ts.Node = node
    while (current.parent !== undefined && !ts.isSourceFile(current.parent))
      current = current.parent
    if (ts.isVariableStatement(current)) {
      const [first] = current.declarationList.declarations
      return first !== undefined && ts.isIdentifier(first.name) ? first.name.text : '$file'
    }
    const name = (current as { readonly name?: ts.Node }).name
    return name !== undefined && ts.isIdentifier(name) ? name.text : '$file'
  }
  const raw: { readonly key: string; readonly finding: Omit<TransactionEffectFinding, 'site'> }[] =
    []
  const seenCalls = new Set<ts.Node>()
  // Replay: the outer binding a mutation accumulates into, or undefined. A binding declared inside any
  // scope that contains the mutation is re-created by that scope's replay (a nested transaction reuses
  // the outer frame, so the outermost scope is the unit of replay).
  const containsNode = (outer: ts.Node, inner: ts.Node): boolean =>
    outer.getSourceFile() === inner.getSourceFile() &&
    outer.getStart() <= inner.getStart() &&
    inner.getEnd() <= outer.getEnd()
  const accumulationOf = (
    node: ts.Node,
  ):
    | { readonly target: ts.Expression; readonly kind: TransactionOuterAccumulation['kind'] }
    | undefined => {
    if (ts.isBinaryExpression(node) && ARITHMETIC_COMPOUND_ASSIGNMENTS.has(node.operatorToken.kind))
      return { target: node.left, kind: 'compound' }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    )
      return { target: node.operand, kind: 'increment' }
    if (ts.isCallExpression(node)) {
      const callee = skipOuter(node.expression)
      if (
        ts.isPropertyAccessExpression(callee) &&
        ARRAY_APPENDS.has(callee.name.text) &&
        symbolDeclarations(checker.getSymbolAtLocation(callee.name)).some(
          (declaration) => containerName(declaration) === 'Array',
        )
      )
        return { target: callee.expression, kind: 'append' }
    }
    return undefined
  }
  const outerBindingOf = (target: ts.Expression, at: ts.Node): string | undefined => {
    let current = skipOuter(target)
    while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current))
      current = skipOuter(current.expression)
    if (current.kind === ts.SyntaxKind.ThisKeyword) return 'this'
    if (!ts.isIdentifier(current)) return undefined
    const declarations = checker.getSymbolAtLocation(current)?.declarations ?? []
    if (declarations.length === 0) return undefined
    const enclosing = scopes.filter(({ root: scopeRoot }) => containsNode(scopeRoot, at))
    const inside = declarations.some((declaration) =>
      enclosing.some(({ root: scopeRoot }) => containsNode(scopeRoot, declaration)),
    )
    return inside ? undefined : current.text
  }
  const rawAccumulations: {
    readonly key: string
    readonly finding: Omit<TransactionOuterAccumulation, 'site'>
  }[] = []
  const seenAccumulations = new Set<ts.Node>()
  for (const { root: scopeRoot, scope } of scopes) {
    const visit = (node: ts.Node): void => {
      if (node !== scopeRoot && isFnLike(node) && isAfterCommitCallback(node)) return
      const accumulation = seenAccumulations.has(node) ? undefined : accumulationOf(node)
      if (accumulation !== undefined) {
        seenAccumulations.add(node)
        const binding = outerBindingOf(accumulation.target, node)
        if (binding !== undefined) {
          const where = locate(node)
          rawAccumulations.push({
            key: `${where.source}#${topLevelSymbol(node)}`,
            finding: {
              file: where.source!,
              line: lineOf(node),
              binding,
              kind: accumulation.kind,
              scope: scope.site,
            },
          })
        }
      }
      if (isCallLike(node) && !seenCalls.has(node)) {
        const where = locate(node)
        const at = { file: where.source!, line: lineOf(node), scope: scope.site }
        const key = `${where.source}#${topLevelSymbol(node)}`
        const direct = directTarget(node)
        if (direct !== null) {
          seenCalls.add(node)
          raw.push({
            key,
            finding: {
              ...at,
              category: direct.row.category,
              target: label(direct.declaration),
              chain: [label(direct.declaration)],
            },
          })
        } else {
          for (const declaration of targetsOf(node)) {
            const found = tags.get(declaration)
            if (found === undefined) continue
            seenCalls.add(node)
            for (const tag of found.values())
              raw.push({
                key,
                finding: {
                  ...at,
                  category: tag.category,
                  target: label(tag.target),
                  chain: chainOf(declaration, tag.category),
                },
              })
            break
          }
        }
      }
      if (isCallLike(node)) {
        // A named callback in an entry's callback position is a scope of its own (see 2.).
        const entry = ts.isCallExpression(node) ? runnerOf(node) : undefined
        for (const reference of cachedArgumentReferences(node)) {
          if (entry?.runner.indexes.has(reference.position) === true) continue
          if (seenCalls.has(reference.argument)) continue
          for (const declaration of reference.declarations) {
            const found = tags.get(declaration)
            if (found === undefined) continue
            seenCalls.add(reference.argument)
            const where = locate(reference.argument)
            for (const tag of found.values())
              raw.push({
                key: `${where.source}#${topLevelSymbol(reference.argument)}`,
                finding: {
                  file: where.source!,
                  line: lineOf(reference.argument),
                  scope: scope.site,
                  category: tag.category,
                  target: label(tag.target),
                  chain: chainOf(declaration, tag.category),
                },
              })
            break
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    if (scopeRoot.body !== undefined) visit(scopeRoot.body)
  }
  raw.sort(
    (left, right) =>
      left.key.localeCompare(right.key) ||
      left.finding.line - right.finding.line ||
      left.finding.category.localeCompare(right.finding.category) ||
      left.finding.target.localeCompare(right.finding.target),
  )
  const ordinal = new Map<string, number>()
  const findings = raw.map(({ key, finding }) => {
    const identity = `${key} ${finding.category} ${finding.target}`
    const n = (ordinal.get(identity) ?? 0) + 1
    ordinal.set(identity, n)
    return { ...finding, site: n === 1 ? key : `${key}#${n}` }
  })

  rawAccumulations.sort(
    (left, right) =>
      left.key.localeCompare(right.key) ||
      left.finding.line - right.finding.line ||
      left.finding.kind.localeCompare(right.finding.kind) ||
      left.finding.binding.localeCompare(right.finding.binding),
  )
  const accumulationOrdinal = new Map<string, number>()
  const outerAccumulations = rawAccumulations.map(({ key, finding }) => {
    const identity = `${key} ${finding.kind} ${finding.binding}`
    const n = (accumulationOrdinal.get(identity) ?? 0) + 1
    accumulationOrdinal.set(identity, n)
    return { ...finding, site: n === 1 ? key : `${key}#${n}` }
  })

  // ---------- corpus: every live row still resolves somewhere ----------
  // Preserves exact corpus-wide coverage over ALL CallLike nodes in ALL sourceFiles.
  // RFC-704 T3b: Dynamically extract all declarations & member names from `@types/node/child_process.d.ts`
  // via the TypeScript Program, union with `EFFECT_TARGET_ROWS` method names + type-reachable property
  // signatures/fields/parameter-properties (`propSigNamesReachableFromTypes` + `expandAliases`) to
  // pre-filter PropertyAccessExpression calls while keeping all `new` expressions unfiltered and
  // bare identifiers checked via exact lexical-symbol resolution.
  const effectPropertyNames = new Set<string>([
    'broadcast',
    'announceMembersChanged',
    'send',
    'sendText',
    'sendBinary',
    'publish',
    'publishText',
    'publishBinary',
    'publishCommittedEventsAfterCommit',
    'publishNow',
    'nudge',
    'changed',
    'spawn',
    'spawnSync',
    '$',
    'fetch',
    'request',
    'get',
    'connect',
    'createConnection',
    'delete',
    'unlink',
    'write',
    'writer',
    'runGit',
    'WebSocket',
    ...FS_WRITE_NAMES,
  ])
  const childProcessTypeSeeds = new Set<string>()
  for (const file of program.getSourceFiles()) {
    if (!/\/@types\/node\/child_process\.d\.ts$/.test(slash(file.fileName))) continue
    const collectChildProcessNames = (node: ts.Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        (ts.isPropertySignature(node) && canTypeNodeBeCallable(node.type))
      ) {
        const name = node.name
        if (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
          effectPropertyNames.add(name.text)
        }
      } else if (
        ts.isInterfaceDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        if (node.name !== undefined) childProcessTypeSeeds.add(node.name.text)
      }
      ts.forEachChild(node, collectChildProcessNames)
    }
    collectChildProcessNames(file)
  }
  const effectTypeSeeds = new Set<string>([
    ...effectPropertyNames,
    ...childProcessTypeSeeds,
    'TypedBroadcaster',
    'TaskMembershipRealtimeRevalidation',
    'ServerWebSocket',
    'AfterCommitEventPump',
    'ProcessFactChangeSink',
    'BunFile',
    'WebSocket',
    'ClientRequest',
    'Socket',
    'ChildProcess',
    'Bun',
    'bun',
    'fs',
    'child_process',
    'http',
    'https',
    'http2',
    'net',
    'tls',
    'dgram',
  ])
  const phase5ReachableProps = propSigNamesReachableFromTypes(effectTypeSeeds)
  const phase5PropertyNames =
    phase5ReachableProps === null
      ? null
      : expandAliases([...effectPropertyNames, ...phase5ReachableProps], true)
  const resolvedTargets: Record<string, number> = Object.fromEntries(
    EFFECT_TARGET_ROWS.map((row) => [row.id, 0]),
  )
  for (const node of allCallLikes) {
    const construct = ts.isNewExpression(node)
    if (!construct) {
      const callee = skipOuter(calleeOf(node))
      if (ts.isPropertyAccessExpression(callee)) {
        if (phase5PropertyNames !== null && !phase5PropertyNames.has(callee.name.text)) continue
      } else if (
        ts.isIdentifier(callee) &&
        (phase5PropertyNames === null || !phase5PropertyNames.has(callee.text))
      ) {
        const sym = resolveLexicalSymbol(callee)
        if (sym !== undefined) {
          const decls = sym.declarations ?? []
          if (
            decls.length > 0 &&
            decls.every(
              (d) =>
                !ts.isParameter(d) &&
                !ts.isBindingElement(d) &&
                !ts.isPropertySignature(d) &&
                !isAliasVarDecl(d) &&
                matchEffectRow(d, false) === null,
            )
          )
            continue
        }
      }
    }
    const direct = directTarget(node)
    if (direct !== null) resolvedTargets[direct.row.id] = (resolvedTargets[direct.row.id] ?? 0) + 1
  }

  return {
    scopes: scopes.map((item) => item.scope),
    entryDeclarations: runners.size,
    forwarders: [...forwarders]
      .map(
        ([fn, item]) =>
          `${locate(fn).source}:${lineOf(fn)} ${declName(fn)} [${[...item.indexes].sort((a, b) => a - b).join(',')}] → ${item.via}`,
      )
      .sort(),
    unresolvedCallbacks: unresolvedCallbacks.sort(),
    resolvedTargets,
    allowanceHits,
    findings,
    outerAccumulations,
  }
}
