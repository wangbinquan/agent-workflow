// RFC-750 — an IndexedDB kept in memory (design §8.3), for the cases that need the drafts database.
//
// happy-dom has none. Without this every draft store reports "unavailable", and a case about closing
// the page and opening it again has nothing to come back to.
//
// It behaves like a browser where the draft stores rely on it:
//  - what a transaction wrote is seen by others once it has completed; a failed one leaves nothing;
//  - transactions that write wait for each other, and a read waits for the writes asked for before it;
//  - a transaction completes by itself once it has no request left;
//  - a request that fails is reported to `request.onerror`, then to `tx.onerror` (`tx.error` is still
//    null), and then aborts the transaction. A commit the disk refuses reaches only `tx.onabort`.
//
// Different on purpose: a read held by `holdNextRead()` does not keep later writes waiting. The case it
// is for is a read that never returns, and what is typed meanwhile must still be written.
//
// Left out: indexes, key ranges, version changes, `addEventListener`, `preventDefault` on an error.
//
// It moves on by promises alone, so it also works while the clock is faked.
import { onTestFinished, vi } from 'vitest'
import { resetDraftDbForTest, type DraftStoreName } from '@/lib/draftDb'

export interface HeldTransaction {
  /** Let it go on. */
  release(): void
  /** Let it fail. */
  fail(): void
}

export interface FinishedTransaction {
  mode: IDBTransactionMode
  outcome: 'complete' | 'abort'
}

export interface MemoryIndexedDb {
  /** What is stored, in the order of the keys. Transactions still under way are not in it. */
  entries(store?: DraftStoreName): [key: string, value: unknown][]
  get(key: string, store?: DraftStoreName): unknown
  /** Write or delete at once, the way another tab would have done it before. */
  put(key: string, value: unknown, store?: DraftStoreName): void
  delete(key: string, store?: DraftStoreName): void
  /** Reads of these keys fail until the returned function is called. */
  failReads(keys: string | ((key: string) => boolean)): () => void
  /** The next transaction that writes fails as a whole. */
  failNextWrite(): void
  /** Every transaction that writes fails until the returned function is called. */
  failWrites(): () => void
  /** The database cannot be opened until the returned function is called. */
  failOpening(): () => void
  /** The next transaction that only reads answers nothing before it is released. */
  holdNextRead(): HeldTransaction
  /** The next transaction that writes carries out its requests, but does not complete before it is released. */
  holdNextWrite(): HeldTransaction
  /** The transactions that are over, in the order in which they ended. */
  readonly finished: readonly FinishedTransaction[]
  /** Resolves once no transaction can go on: all are over, held, or waiting for a held one. */
  settled(): Promise<void>
}

type Decision = 'release' | 'fail'
type Handler = ((event: { type: string; target: unknown }) => void) | null

// Taken on import, before any case fakes the clock.
const nextMacrotask = setImmediate

const DELETED = Symbol('deleted')

class Hold implements HeldTransaction {
  private decide!: (decision: Decision) => void
  readonly decision = new Promise<Decision>((resolve) => {
    this.decide = resolve
  })
  release(): void {
    this.decide('release')
  }
  fail(): void {
    this.decide('fail')
  }
}

class MemoryRequest {
  result: unknown = undefined
  error: DOMException | null = null
  onsuccess: Handler = null
  onerror: Handler = null
  onupgradeneeded: Handler = null
}

/** One request waiting for its turn: `run` gives the result, or throws the error the request ends with. */
interface PendingRequest {
  request: MemoryRequest
  run: () => unknown
}

class MemoryTransaction {
  oncomplete: Handler = null
  onerror: Handler = null
  onabort: Handler = null
  error: DOMException | null = null
  finished = false
  held = false
  private broken = false
  private readonly pending: PendingRequest[] = []
  /** What this transaction changed; it reaches the store when the transaction completes. */
  private readonly changes = new Map<string, unknown>()

  constructor(
    private readonly database: MemoryDatabase,
    readonly storeName: string,
    readonly mode: IDBTransactionMode,
    private committed: Map<string, unknown>,
  ) {}

  objectStore(name: string): MemoryObjectStore {
    if (this.finished) throw new DOMException('the transaction is over', 'InvalidStateError')
    if (name !== this.storeName) throw new DOMException(`no store ${name}`, 'NotFoundError')
    return new MemoryObjectStore(this)
  }

  abort(): void {
    if (this.finished) throw new DOMException('the transaction is over', 'InvalidStateError')
    this.end('abort', null)
  }

  ask(run: () => unknown, request = new MemoryRequest()): MemoryRequest {
    if (this.finished) {
      throw new DOMException('the transaction is over', 'TransactionInactiveError')
    }
    this.pending.push({ request, run })
    return request
  }

  read(key: string): unknown {
    if (this.database.readFails(key)) throw new DOMException('reading failed', 'UnknownError')
    const value = this.changes.has(key) ? this.changes.get(key) : this.committed.get(key)
    return value === DELETED ? undefined : structuredClone(value)
  }

  change(key: string, value: unknown): void {
    this.changes.set(key, value)
  }

  keys(): string[] {
    return [...new Set([...this.committed.keys(), ...this.changes.keys()])]
      .filter((key) => this.changes.get(key) !== DELETED)
      .sort((a, b) => (a < b ? -1 : 1))
  }

  /** Called by the database once no earlier transaction is in the way. */
  async run(): Promise<void> {
    const hold = this.database.takeHold(this.mode)
    if (hold !== undefined && this.mode === 'readonly') {
      // It began before the writes it does not keep waiting, so it does not see them either.
      this.committed = new Map(this.committed)
      this.broken = (await this.wait(hold)) === 'fail'
    }
    for (let next = this.pending.shift(); next !== undefined; next = this.pending.shift()) {
      await null
      if (this.finished) return
      this.answer(next)
    }
    if (this.finished) return
    const refused = this.mode === 'readwrite' && this.database.writeFails()
    const decision =
      hold !== undefined && this.mode === 'readwrite' ? await this.wait(hold) : 'release'
    if (this.finished) return
    if (refused || decision === 'fail') {
      this.end('abort', new DOMException('the disk is full', 'QuotaExceededError'))
      return
    }
    for (const [key, value] of this.changes) {
      if (value === DELETED) this.committed.delete(key)
      else this.committed.set(key, value)
    }
    this.end('complete', null)
  }

  private async wait(hold: Hold): Promise<Decision> {
    this.held = true
    const decision = await hold.decision
    this.held = false
    return decision
  }

  private answer({ request, run }: PendingRequest): void {
    try {
      if (this.broken) throw new DOMException('reading failed', 'UnknownError')
      request.result = run()
    } catch (error) {
      this.refuse(request, error as DOMException)
      if (!this.finished) this.end('abort', error as DOMException)
      return
    }
    request.onsuccess?.({ type: 'success', target: request })
  }

  private refuse(request: MemoryRequest, error: DOMException): void {
    request.error = error
    request.onerror?.({ type: 'error', target: request })
    this.onerror?.({ type: 'error', target: request })
  }

  private end(outcome: FinishedTransaction['outcome'], error: DOMException | null): void {
    this.finished = true
    this.error = error
    this.database.over(this, outcome)
    if (outcome === 'complete') {
      this.oncomplete?.({ type: 'complete', target: this })
      return
    }
    for (const { request } of this.pending.splice(0)) {
      this.refuse(request, new DOMException('the transaction was aborted', 'AbortError'))
    }
    this.onabort?.({ type: 'abort', target: this })
  }
}

class MemoryCursor {
  key = ''
  value: unknown = undefined

  constructor(
    private readonly tx: MemoryTransaction,
    private readonly request: MemoryRequest,
  ) {}

  /** Step to the first key accepted; null at the end, as the request's result. */
  step(accepts: (key: string) => boolean): MemoryCursor | null {
    const key = this.tx.keys().find(accepts)
    if (key === undefined) return null
    this.value = this.tx.read(key)
    this.key = key
    return this
  }

  continue(target?: string): void {
    const from = this.key
    if (target !== undefined && target <= from) {
      throw new DOMException('the cursor only goes forward', 'DataError')
    }
    this.tx.ask(
      () => this.step((key) => (target === undefined ? key > from : key >= target)),
      this.request,
    )
  }
}

class MemoryObjectStore {
  constructor(private readonly tx: MemoryTransaction) {}

  get(key: string): MemoryRequest {
    return this.tx.ask(() => this.tx.read(key))
  }

  put(value: unknown, key: string): MemoryRequest {
    this.assertWritable()
    const stored = structuredClone(value)
    return this.tx.ask(() => {
      this.tx.change(key, stored)
      return key
    })
  }

  delete(key: string): MemoryRequest {
    this.assertWritable()
    return this.tx.ask(() => this.tx.change(key, DELETED))
  }

  clear(): MemoryRequest {
    this.assertWritable()
    return this.tx.ask(() => {
      for (const key of this.tx.keys()) this.tx.change(key, DELETED)
    })
  }

  openCursor(): MemoryRequest {
    const request = new MemoryRequest()
    const cursor = new MemoryCursor(this.tx, request)
    return this.tx.ask(() => cursor.step(() => true), request)
  }

  private assertWritable(): void {
    if (this.tx.mode === 'readonly') {
      throw new DOMException('the transaction only reads', 'ReadOnlyError')
    }
  }
}

class MemoryConnection {
  onclose: Handler = null
  onversionchange: Handler = null
  private closed = false

  constructor(private readonly database: MemoryDatabase) {}

  get objectStoreNames(): { contains(name: string): boolean } {
    return { contains: (name) => this.database.stores.has(name) }
  }

  createObjectStore(name: string): void {
    this.database.stores.set(name, new Map())
  }

  transaction(name: string, mode: IDBTransactionMode = 'readonly'): MemoryTransaction {
    if (this.closed) throw new DOMException('the connection is closed', 'InvalidStateError')
    const store = this.database.stores.get(name)
    if (store === undefined) throw new DOMException(`no store ${name}`, 'NotFoundError')
    const tx = new MemoryTransaction(this.database, name, mode, store)
    this.database.begin(tx)
    return tx
  }

  close(): void {
    this.closed = true
  }
}

/** What is stored, whose turn it is, and what the case wants to go wrong. */
class MemoryDatabase {
  readonly stores = new Map<string, Map<string, unknown>>()
  readonly finished: FinishedTransaction[] = []
  /** Grows with every transaction asked for and every opening. */
  begun = 0
  version = 0
  opensFail = false
  readonly unreadable = new Set<(key: string) => boolean>()
  private readonly holds: Record<IDBTransactionMode, Hold[]> = {
    readonly: [],
    readwrite: [],
    versionchange: [],
  }
  private readonly open: { tx: MemoryTransaction; running: boolean }[] = []
  private failuresToCome = 0
  private failing = 0

  hold(mode: IDBTransactionMode): Hold {
    const hold = new Hold()
    this.holds[mode].push(hold)
    return hold
  }

  takeHold(mode: IDBTransactionMode): Hold | undefined {
    return this.holds[mode].shift()
  }

  failOnce(): void {
    this.failuresToCome += 1
  }

  failUntilStopped(): () => void {
    this.failing += 1
    let stopped = false
    return () => {
      if (!stopped) this.failing -= 1
      stopped = true
    }
  }

  readFails(key: string): boolean {
    return [...this.unreadable].some((matches) => matches(key))
  }

  writeFails(): boolean {
    if (this.failuresToCome > 0) {
      this.failuresToCome -= 1
      return true
    }
    return this.failing > 0
  }

  begin(tx: MemoryTransaction): void {
    this.begun += 1
    this.open.push({ tx, running: false })
    // Its creator still has to ask for its requests.
    queueMicrotask(() => this.advance())
  }

  over(tx: MemoryTransaction, outcome: FinishedTransaction['outcome']): void {
    this.finished.push({ mode: tx.mode, outcome })
    this.open.splice(
      this.open.findIndex((entry) => entry.tx === tx),
      1,
    )
    queueMicrotask(() => this.advance())
  }

  /** Start every transaction nothing earlier is in the way of. */
  private advance(): void {
    for (const [index, entry] of this.open.entries()) {
      if (entry.running) continue
      const blocked = this.open
        .slice(0, index)
        .some(
          ({ tx }) =>
            tx.storeName === entry.tx.storeName &&
            (tx.mode === 'readwrite' || (entry.tx.mode === 'readwrite' && !tx.held)),
        )
      if (blocked) continue
      entry.running = true
      void entry.tx.run()
    }
  }

  /** Whether some transaction moves on without anybody's help. */
  busy(): boolean {
    return this.open.some(({ tx, running }) => running && !tx.held)
  }
}

/** Put an empty IndexedDB in place for the running case. Its contents outlive `resetDraftDbForTest()`. */
export function installMemoryIndexedDb(): MemoryIndexedDb {
  const database = new MemoryDatabase()

  const open = (_name: string, version: number): MemoryRequest => {
    const request = new MemoryRequest()
    database.begun += 1
    queueMicrotask(() => {
      if (database.opensFail || version < database.version) {
        request.error = database.opensFail
          ? new DOMException('the database cannot be opened', 'UnknownError')
          : new DOMException('a newer version is stored', 'VersionError')
        request.onerror?.({ type: 'error', target: request })
        return
      }
      request.result = new MemoryConnection(database)
      if (version > database.version) {
        database.version = version
        request.onupgradeneeded?.({ type: 'upgradeneeded', target: request })
      }
      request.onsuccess?.({ type: 'success', target: request })
    })
    return request
  }

  const factory = { open }
  vi.stubGlobal('indexedDB', factory)
  if ((globalThis as { indexedDB?: unknown }).indexedDB !== factory) {
    throw new Error('the in-memory IndexedDB could not be installed')
  }
  // The connection is remembered by the module: neither an earlier case's nor this one's may stay.
  resetDraftDbForTest()
  onTestFinished(() => resetDraftDbForTest())

  const contents = (store: DraftStoreName): Map<string, unknown> => {
    let found = database.stores.get(store)
    if (found === undefined) {
      found = new Map()
      database.stores.set(store, found)
    }
    return found
  }

  return {
    entries: (store = 'clarify-drafts') =>
      [...contents(store)].sort(([a], [b]) => (a < b ? -1 : 1)),
    get: (key, store = 'clarify-drafts') => contents(store).get(key),
    put: (key, value, store = 'clarify-drafts') => {
      contents(store).set(key, value)
    },
    delete: (key, store = 'clarify-drafts') => {
      contents(store).delete(key)
    },
    failReads: (keys) => {
      const matches = typeof keys === 'string' ? (key: string) => key === keys : keys
      // A wrapper of its own, so that two failures with the same function end separately.
      const failure = (key: string) => matches(key)
      database.unreadable.add(failure)
      return () => void database.unreadable.delete(failure)
    },
    failNextWrite: () => database.failOnce(),
    failWrites: () => database.failUntilStopped(),
    failOpening: () => {
      database.opensFail = true
      return () => {
        database.opensFail = false
      }
    },
    holdNextRead: () => database.hold('readonly'),
    holdNextWrite: () => database.hold('readwrite'),
    finished: database.finished,
    settled: async () => {
      for (;;) {
        const { begun } = database
        // Everything that can go on does so in microtasks, so one macrotask later it has.
        await new Promise((resolve) => nextMacrotask(resolve))
        if (database.begun === begun && !database.busy()) return
      }
    },
  }
}
