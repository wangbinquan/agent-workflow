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
  // declarations implement the contextual member. Collected in one unified AST pass alongside
  // `functions`, `allCallsWithArgs`, and `allCallLikes`.
  const referenceBindings = new Map<ts.Node, ts.Node[]>()
  for (const file of sourceFiles) {
    const visit = (node: ts.Node): void => {
      if (isFnLike(node)) functions.push(node)
      if (isCallLike(node)) {
        allCallLikes.push(node)
        if (ts.isCallExpression(node) && node.arguments.length > 0) allCallsWithArgs.push(node)
      }
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        let from: ts.Node[] = []
        if (ts.isShorthandPropertyAssignment(node)) {
          let symbol = checker.getShorthandAssignmentValueSymbol(node)
          if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol)
          from = (symbol?.declarations ?? []).filter(isFunctionValue)
        } else from = referencedFunctions(skipOuter(node.initializer))
        if (from.length > 0) {
          const to = membersOf(node.parent, declName(node)).filter((item) => !from.includes(item))
          for (const declaration of from) {
            const ports = referenceBindings.get(declaration)
            if (ports === undefined) referenceBindings.set(declaration, [...to])
            else ports.push(...to)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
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
      const type = checker.getNonNullableType(checker.getTypeAtLocation(parameter))
      callable = (type.isUnion() ? type.types : [type]).some(
        (member) => member.getCallSignatures().length > 0,
      )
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
  const sitesByDeclaration = new Map<ts.Node, ForwardSite[]>()
  for (const fn of functions) {
    if (fn.body === undefined) continue
    // RFC-696 T1c: index identifier parameters purely by AST first and check `isCallableParameter`
    // lazily only when a parameter name actually appears in an argument of a call inside `fn.body`.
    const candidateParameters = new Map<string, { index: number; node: ts.ParameterDeclaration }>()
    fn.parameters.forEach((parameter, index) => {
      if (ts.isIdentifier(parameter.name)) {
        candidateParameters.set(parameter.name.text, { index, node: parameter })
      }
    })
    if (candidateParameters.size === 0) continue
    const callableChecked = new Map<string, boolean>()
    const isCandidateCallable = (name: string): { index: number } | undefined => {
      const candidate = candidateParameters.get(name)
      if (candidate === undefined) return undefined
      let callable = callableChecked.get(name)
      if (callable === undefined) {
        callable = isCallableParameter(candidate.node)
        callableChecked.set(name, callable)
      }
      return callable ? candidate : undefined
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        node.arguments.forEach((argument, position) => {
          for (const name of namesIn(skipOuter(argument))) {
            const candidate = isCandidateCallable(name)
            if (candidate === undefined) continue
            const site: ForwardSite = { fn, index: candidate.index, call: node, position }
            for (const declaration of targetsOf(node))
              for (const key of new Set([declaration, signatureOf(declaration)])) {
                const sites = sitesByDeclaration.get(key)
                if (sites === undefined) sitesByDeclaration.set(key, [site])
                else sites.push(site)
              }
          }
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(fn.body)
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
    for (const port of referenceBindings.get(entry) ?? [])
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
  for (const node of allCallsWithArgs) {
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
    let fnBindings: ReturnType<typeof bindings> | undefined
    for (const call of ownCalls(fn)) {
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
        ...argumentReferences(call).flatMap((reference) => reference.declarations),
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
        for (const port of referenceBindings.get(declaration) ?? [])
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
        for (const reference of argumentReferences(node)) {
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
  const resolvedTargets: Record<string, number> = Object.fromEntries(
    EFFECT_TARGET_ROWS.map((row) => [row.id, 0]),
  )
  for (const node of allCallLikes) {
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
