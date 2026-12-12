// RFC-653 (RFC-294 S16) — transaction callbacks reach no external effect before commit.
//
// Why this guard exists: RFC-294 design §3 rule 6 and §14 require "事务内外发事件 = 0" — no WebSocket
// broadcast, committed-event publish, fact signal, process, network access, file write or git inside
// a transaction callback; they belong after commit. The only measure before RFC-653 was the
// architecture report's `transactionExternalEffects`, a word list run over the call text: it matched
// array `push` and comments, and missed `taskBroadcaster.broadcast`.
//
// The judgement lives in `transactionEffects.ts`; the live scan over the whole backend runs on the
// shared program in `rfc629-shared-program-guards.test.ts`. This file proves on an in-memory program
// that the judgement bites (positive controls) and does not over-report (negative controls), that a
// port is followed through concrete helpers but never through a second port, and that the exception
// ledger is exact in both directions.
//
// Replay (2026-12-11): RFC-693's design gate found the terminal gate sweep counting its rounds into
// variables declared outside its transaction callback. SQLite replays the whole callback on writer
// contention, so a replayed sweep counted twice and committed a node-status event listing every canceled
// run twice. The `r0*` controls prove the `outerAccumulations` judgement that now forbids the shape.
import { describe, expect, test } from 'bun:test'
import ts from 'typescript'
import { exactAllowlist } from './rfc294Gates'
import {
  EFFECT_CATEGORIES,
  EFFECT_TARGET_ROWS,
  TRANSACTION_EFFECT_ALLOWANCES,
  TRANSACTION_EFFECT_EXCEPTIONS,
  TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS,
  scanTransactionEffects,
  transactionEffectKey,
  transactionOuterAccumulationKey,
  type TransactionEffectScan,
} from './transactionEffects'

const ROOT = '/repo/packages/backend/src'

/** In-memory backend: just enough of each target module, then one file per control. */
const FIXTURE: Readonly<Record<string, string>> = {
  '/repo/lib.d.ts': `
    interface Array<T> { length: number; push(...items: T[]): number; map<U>(f: (value: T) => U): U[]; forEach(f: (value: T) => void): void; join(separator: string): string; [n: number]: T }
    interface ReadonlyArray<T> { length: number; join(separator: string): string; [n: number]: T }
    interface TemplateStringsArray extends ReadonlyArray<string> { readonly raw: readonly string[] }
    interface Boolean {}
    interface CallableFunction {}
    interface Function {}
    interface IArguments {}
    interface NewableFunction {}
    interface Number {}
    interface Object {}
    interface RegExp {}
    interface String { length: number }
    interface Promise<T> { then<R>(onfulfilled: (value: T) => R): Promise<R> }
    interface PromiseLike<T> { then<R>(onfulfilled: (value: T) => R): PromiseLike<R> }
  `,
  '/repo/node_modules/@types/node/fs.d.ts': `
    declare module 'node:fs' {
      export function writeFileSync(path: string, data: string): void
      export function appendFileSync(path: string, data: string): void
      export function readFileSync(path: string): string
    }
  `,
  '/repo/node_modules/@types/node/child_process.d.ts': `
    declare module 'node:child_process' {
      export function spawnSync(command: string): { readonly status: number }
    }
  `,
  '/repo/node_modules/bun-types/globals.d.ts': `
    declare function fetch(url: string): Promise<{ readonly ok: boolean }>
  `,
  '/repo/node_modules/bun-types/shell.d.ts': `
    declare module 'bun' {
      function $(strings: TemplateStringsArray, ...expressions: unknown[]): Promise<unknown>
    }
  `,
  [`${ROOT}/platform/websocket/broadcaster.ts`]: `
    export class TypedBroadcaster<M> {
      broadcast(channel: string, message: M): void {
        void channel
        void message
      }
    }
    export const taskBroadcaster = new TypedBroadcaster<{ readonly type: string }>()
    // RFC-668: a topic wraps a private broadcaster; publishers reach the row through its concrete publish().
    export class RealtimeTopic<M> {
      readonly #broadcaster = new TypedBroadcaster<M>()
      constructor(readonly key: string) {}
      publish(message: M): void {
        this.#broadcaster.broadcast(this.key, message)
      }
    }
    // RFC-669: the per-member family (the task channel's) reaches the same row through its concrete publish().
    export class RealtimeTopicFamily<M> {
      readonly #broadcaster = new TypedBroadcaster<M>()
      constructor(readonly keyOf: (member: string) => string) {}
      publish(member: string, message: M): void {
        this.#broadcaster.broadcast(this.keyOf(member), message)
      }
    }
  `,
  [`${ROOT}/platform/events/committed/runtime.ts`]: `
    export async function publishCommittedEventsAfterCommit(handle: object, refs: readonly string[]): Promise<boolean> {
      return refs.length > 0 && handle !== null
    }
  `,
  [`${ROOT}/platform/events/committed/append.ts`]: `
    export async function appendCommittedEvent(tx: object, type: string): Promise<string> {
      void tx
      return type
    }
  `,
  [`${ROOT}/platform/contracts/processFactChanges.ts`]: `
    export interface ProcessFactChangeSink {
      changed(change: { readonly taskIds?: readonly string[] }): void
    }
  `,
  [`${ROOT}/platform/persistence/databaseTransaction.ts`]: `
    export interface PersistenceTx { readonly id: string }
    export interface DatabaseSession {
      transaction<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
      serializable<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
      snapshotRead<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
    }
    export declare function databaseSessionFor(db: object): DatabaseSession
    export function queueAfterCommit(handle: object, run: () => void): void {
      void handle
      run()
    }
  `,
  [`${ROOT}/platform/execution/local/gitProcess.ts`]: `
    export async function runGit(args: readonly string[]): Promise<string> {
      return args.join(' ')
    }
  `,
  [`${ROOT}/platform/logging/logger.ts`]: `
    import { appendFileSync } from 'node:fs'
    export function createLogger(name: string) {
      return {
        info(message: string): void {
          appendFileSync('/tmp/' + name, message)
        },
      }
    }
  `,
  [`${ROOT}/modules/system-operations/infrastructure/local/autoUpgradeTestHooks.ts`]: `
    import { writeFileSync } from 'node:fs'
    export async function autoUpgradeTestCheckpoint(point: string): Promise<void> {
      writeFileSync('/tmp/' + point, point)
    }
  `,
  [`${ROOT}/fixture/common.ts`]: `
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export function notifyChanged(id: string): void {
      taskBroadcaster.broadcast('task:' + id, { type: 'changed' })
    }
  `,
  // ---------- positive controls ----------
  [`${ROOT}/fixture/p01-direct-broadcast.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export async function directBroadcast(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        taskBroadcaster.broadcast('task:1', { type: 'changed' })
      })
    }
  `,
  [`${ROOT}/fixture/p02-aliased-publish.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { publishCommittedEventsAfterCommit as announce } from '../platform/events/committed/runtime'
    export async function aliasedPublish(db: object): Promise<void> {
      await databaseSessionFor(db).serializable(async (tx) => {
        await announce(tx, ['event-1'])
      })
    }
  `,
  [`${ROOT}/fixture/p03-namespace-fs.ts`]: `
    import * as fs from 'node:fs'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function namespaceWrite(db: object): Promise<void> {
      await databaseSessionFor(db).snapshotRead(async () => {
        fs.writeFileSync('/tmp/out', 'bytes')
      })
    }
  `,
  [`${ROOT}/fixture/p04-spawn.ts`]: `
    import { spawnSync } from 'node:child_process'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function spawnInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        spawnSync('git')
      })
    }
  `,
  [`${ROOT}/fixture/p05-helper.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    function notifyChanged(id: string): void {
      taskBroadcaster.broadcast('task:' + id, { type: 'changed' })
    }
    const announceChanged = (id: string): void => notifyChanged(id)
    export async function viaHelper(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        announceChanged('1')
      })
    }
  `,
  [`${ROOT}/fixture/p06-fetch.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function fetchInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        await fetch('https://example.invalid/hook')
      })
    }
  `,
  [`${ROOT}/fixture/p07-sink.ts`]: `
    import type { ProcessFactChangeSink } from '../platform/contracts/processFactChanges'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function signalInside(db: object, sink: ProcessFactChangeSink): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        sink.changed({ taskIds: ['1'] })
      })
    }
  `,
  [`${ROOT}/fixture/p08-port.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export interface TaskNotifier {
      notify(id: string): void
    }
    export const broadcastingNotifier: TaskNotifier = {
      notify: (id) => taskBroadcaster.broadcast('task:' + id, { type: 'changed' }),
    }
    export async function viaPort(db: object, notifier: TaskNotifier): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        notifier.notify('1')
      })
    }
  `,
  [`${ROOT}/fixture/p09-forwarder.ts`]: `
    import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    function withWrite<T>(db: object, body: (tx: PersistenceTx) => Promise<T>): Promise<T> {
      return databaseSessionFor(db).transaction(body)
    }
    export async function viaForwarder(db: object): Promise<void> {
      await withWrite(db, async () => {
        taskBroadcaster.broadcast('task:1', { type: 'changed' })
      })
    }
  `,
  [`${ROOT}/fixture/p10-port-entry.ts`]: `
    import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
    import { runGit } from '../platform/execution/local/gitProcess'
    export interface WriteStore {
      write<T>(body: (tx: PersistenceTx) => Promise<T>): Promise<T>
    }
    export function createWriteStore(db: object): WriteStore {
      return { write: (body) => databaseSessionFor(db).transaction(body) }
    }
    export async function viaPortEntry(store: WriteStore): Promise<void> {
      await store.write(async () => {
        await runGit(['status'])
      })
    }
  `,
  [`${ROOT}/fixture/p11-named-callback.ts`]: `
    import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    async function applyAndAnnounce(tx: PersistenceTx): Promise<void> {
      taskBroadcaster.broadcast('task:' + tx.id, { type: 'changed' })
    }
    export async function namedCallback(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(applyAndAnnounce)
    }
  `,
  [`${ROOT}/fixture/p12-nested-literal.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export async function nestedLiteral(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        ['1', '2'].map((id) => taskBroadcaster.broadcast('task:' + id, { type: 'changed' }))
      })
    }
  `,
  [`${ROOT}/fixture/p13-bun-shell.ts`]: `
    import { $ } from 'bun'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function shellInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        await $\`git status\`
      })
    }
  `,
  [`${ROOT}/fixture/p14-port-adapter.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    export interface ChangeHub {
      emit(id: string): void
    }
    export const hub: ChangeHub = { emit: (id) => notifyChanged(id) }
    export async function viaAdapter(db: object, changes: ChangeHub): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        changes.emit('1')
      })
    }
  `,
  [`${ROOT}/fixture/p15-port-reference.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    export interface ChangeNotifier {
      notify(id: string): void
    }
    export const notifier: ChangeNotifier = { notify: notifyChanged }
    export async function viaReference(db: object, changes: ChangeNotifier): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        changes.notify('1')
      })
    }
  `,
  [`${ROOT}/fixture/p16-port-shorthand.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    export interface ChangeEvents {
      notifyChanged(id: string): void
    }
    export const events: ChangeEvents = { notifyChanged }
    export async function viaShorthand(db: object, changes: ChangeEvents): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        changes.notifyChanged('1')
      })
    }
  `,
  [`${ROOT}/fixture/p17-constructor.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    class Announcement {
      constructor(id: string) {
        notifyChanged(id)
      }
    }
    export async function viaConstructor(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        new Announcement('1')
      })
    }
  `,
  [`${ROOT}/fixture/p18-destructured.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    export interface Announcer {
      notify(id: string): void
    }
    export const announcer: Announcer = { notify: notifyChanged }
    export async function destructuredOutside(db: object, deps: Announcer): Promise<void> {
      const { notify } = deps
      await databaseSessionFor(db).transaction(async () => {
        notify('1')
      })
    }
    export async function destructuredInside(db: object, deps: Announcer): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        const { notify } = deps
        notify('2')
      })
    }
  `,
  [`${ROOT}/fixture/p19-raw-begin.ts`]: `
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    interface Connection {
      exec(sql: string): void
    }
    function inRawTransaction<T>(connection: Connection, body: () => T): T {
      connection.exec('BEGIN IMMEDIATE')
      try {
        const result = body()
        connection.exec('COMMIT')
        return result
      } catch (error) {
        connection.exec('ROLLBACK')
        throw error
      }
    }
    export function viaRawBegin(connection: Connection): void {
      inRawTransaction(connection, () => taskBroadcaster.broadcast('task:1', { type: 'changed' }))
    }
  `,
  [`${ROOT}/fixture/p20-helper-callback.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    function notifyAll(ids: string[]): void {
      ids.map((id) => notifyChanged(id))
    }
    export async function viaHelperCallback(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        notifyAll(['1', '2'])
      })
    }
  `,
  [`${ROOT}/fixture/p21-alias.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    const run = notifyChanged
    export async function viaAlias(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        run('1')
      })
    }
  `,
  [`${ROOT}/fixture/p22-reference-argument.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { notifyChanged } from './common'
    function notifyEach(ids: string[]): void {
      ids.forEach(notifyChanged)
    }
    export async function referenceInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        ['1'].forEach(notifyChanged)
      })
    }
    export async function referenceViaHelper(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        notifyEach(['2'])
      })
    }
  `,
  // RFC-668: owner publishers hold an injected topic — directly, behind a port, or in a composition-local closure.
  [`${ROOT}/fixture/p23-topic-publish.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import type { RealtimeTopic } from '../platform/websocket/broadcaster'
    export async function topicInside(db: object, topic: RealtimeTopic<{ readonly type: string }>): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        topic.publish({ type: 'changed' })
      })
    }
  `,
  [`${ROOT}/fixture/p24-topic-port.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import type { RealtimeTopic } from '../platform/websocket/broadcaster'
    export interface CatalogEvents {
      changed(id: string): void
    }
    export function createCatalogEvents(topic: RealtimeTopic<{ readonly type: string }>): CatalogEvents {
      return { changed: (id: string) => topic.publish({ type: 'changed:' + id }) }
    }
    export async function portInside(db: object, events: CatalogEvents): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        events.changed('1')
      })
    }
  `,
  [`${ROOT}/fixture/p25-topic-closure.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import type { RealtimeTopic } from '../platform/websocket/broadcaster'
    export function composeCatalog(input: { readonly realtime: RealtimeTopic<{ readonly type: string }> }) {
      const publish = (message: { readonly type: string }): void => input.realtime.publish(message)
      return {
        async write(db: object): Promise<void> {
          await databaseSessionFor(db).transaction(async () => {
            publish({ type: 'changed' })
          })
        },
      }
    }
  `,
  // RFC-669: the task channel's family — published directly, and through the node status port the drives carry (a
  // method bound to the port that calls the concrete publish helper with the topic).
  [`${ROOT}/fixture/p26-family-publish.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import type { RealtimeTopicFamily } from '../platform/websocket/broadcaster'
    export async function familyInside(db: object, task: RealtimeTopicFamily<{ readonly type: string }>): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        task.publish('t1', { type: 'changed' })
      })
    }
  `,
  [`${ROOT}/fixture/p27-family-port.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import type { RealtimeTopicFamily } from '../platform/websocket/broadcaster'
    type TaskTopic = RealtimeTopicFamily<{ readonly type: string }>
    export interface NodeStatusEvents {
      broadcastNodeStatus(taskId: string, status: string): void
    }
    export function publishNodeStatus(task: TaskTopic, taskId: string, status: string): void {
      task.publish(taskId, { type: status })
    }
    export function createNodeStatusEvents(task: TaskTopic): NodeStatusEvents {
      return {
        broadcastNodeStatus(taskId, status) {
          publishNodeStatus(task, taskId, status)
        },
      } satisfies NodeStatusEvents
    }
    export async function statusInside(db: object, ports: { readonly status: NodeStatusEvents }): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        ports.status.broadcastNodeStatus('t1', 'running')
      })
    }
  `,
  // ---------- negative controls ----------
  [`${ROOT}/fixture/n01-after-await.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export async function afterAwait(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => 1)
      taskBroadcaster.broadcast('task:1', { type: 'changed' })
    }
  `,
  [`${ROOT}/fixture/n02-append.ts`]: `
    import { appendCommittedEvent } from '../platform/events/committed/append'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function appendInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async (tx) => {
        await appendCommittedEvent(tx, 'task.changed')
      })
    }
  `,
  [`${ROOT}/fixture/n03-logging.ts`]: `
    import { createLogger } from '../platform/logging/logger'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    const log = createLogger('n03')
    export async function logInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        log.info('changed')
      })
    }
  `,
  [`${ROOT}/fixture/n04-text.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function textInside(db: object): Promise<string> {
      return await databaseSessionFor(db).transaction(async () => {
        // taskBroadcaster.broadcast('task:1', message); publishCommittedEventsAfterCommit(tx, refs)
        /* runGit(['push']); spawnSync('git') */
        return 'publish broadcast send spawn fetch writeFile push'
      })
    }
  `,
  [`${ROOT}/fixture/n05-after-commit.ts`]: `
    import { databaseSessionFor, queueAfterCommit } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    function notifyLater(): void {
      taskBroadcaster.broadcast('task:2', { type: 'changed' })
    }
    export async function afterCommit(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async (tx) => {
        queueAfterCommit(tx, () => taskBroadcaster.broadcast('task:1', { type: 'changed' }))
        queueAfterCommit(tx, notifyLater)
      })
    }
  `,
  [`${ROOT}/fixture/n06-local-object.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function localObject(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        const fake = { broadcast: (channel: string) => channel.length, send: () => 0 }
        fake.broadcast('task:1')
        fake.send()
      })
    }
  `,
  [`${ROOT}/fixture/n07-array-push.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function arrayPush(db: object): Promise<number> {
      return await databaseSessionFor(db).transaction(async () => {
        const published: string[] = []
        return published.push('1')
      })
    }
  `,
  [`${ROOT}/fixture/n08-read-file.ts`]: `
    import { readFileSync } from 'node:fs'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function readInside(db: object): Promise<string> {
      return await databaseSessionFor(db).transaction(async () => readFileSync('/tmp/in'))
    }
  `,
  [`${ROOT}/fixture/n09-second-port.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    import { taskBroadcaster } from '../platform/websocket/broadcaster'
    export interface Sink {
      push(id: string): void
    }
    export interface Relay {
      forward(id: string): void
    }
    export const sink: Sink = { push: (id) => taskBroadcaster.broadcast('task:' + id, { type: 'changed' }) }
    export function relayTo(target: Sink): Relay {
      return { forward: (id) => target.push(id) }
    }
    export async function viaSecondPort(db: object, relay: Relay): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        relay.forward('1')
      })
    }
  `,
  [`${ROOT}/fixture/n10-allowance.ts`]: `
    import { autoUpgradeTestCheckpoint } from '../modules/system-operations/infrastructure/local/autoUpgradeTestHooks'
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function checkpointInside(db: object): Promise<void> {
      await databaseSessionFor(db).transaction(async () => {
        await autoUpgradeTestCheckpoint('probe')
      })
    }
  `,
}

// Replay controls: a callback accumulating into state that outlives one attempt.
const REPLAY_FIXTURE: Readonly<Record<string, string>> = {
  [`${ROOT}/fixture/r01-accumulates.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export async function accumulates(db: object): Promise<number> {
      let total = 0
      const tally = { rows: 0 }
      const seen: string[] = []
      await databaseSessionFor(db).transaction(async (tx) => {
        total += 1
        tally.rows++
        seen.push(tx.id)
        return 0
      })
      return total + tally.rows + seen.length
    }
  `,
  [`${ROOT}/fixture/r02-per-attempt.ts`]: `
    import { databaseSessionFor, queueAfterCommit } from '../platform/persistence/databaseTransaction'
    class Bag {
      push(id: string): number {
        return id.length
      }
    }
    export async function perAttempt(db: object, bag: Bag): Promise<number> {
      let last = 0
      let first: number | undefined
      const total = await databaseSessionFor(db).transaction(async (tx) => {
        let inner = 0
        const rows: string[] = []
        inner += 1
        rows.push(tx.id)
        last = inner
        first ??= inner
        bag.push(tx.id)
        queueAfterCommit(tx, () => {
          last += 1
        })
        await databaseSessionFor(db).transaction(async () => {
          inner += 1
          rows.push('nested')
        })
        return inner + rows.length
      })
      return total + last + (first ?? 0)
    }
  `,
  [`${ROOT}/fixture/r03-named-callback.ts`]: `
    import { databaseSessionFor, type PersistenceTx } from '../platform/persistence/databaseTransaction'
    let counter = 0
    async function body(tx: PersistenceTx): Promise<number> {
      counter++
      return tx.id.length
    }
    export async function named(db: object): Promise<number> {
      return (await databaseSessionFor(db).transaction(body)) + counter
    }
  `,
  [`${ROOT}/fixture/r04-this-member.ts`]: `
    import { databaseSessionFor } from '../platform/persistence/databaseTransaction'
    export class Counter {
      count = 0
      async run(db: object): Promise<number> {
        await databaseSessionFor(db).transaction(async () => {
          this.count++
        })
        return this.count
      }
    }
  `,
}
const REPLAY_FINDINGS: readonly string[] = [
  'fixture/r01-accumulates.ts#accumulates append seen',
  'fixture/r01-accumulates.ts#accumulates compound total',
  'fixture/r01-accumulates.ts#accumulates increment tally',
  'fixture/r03-named-callback.ts#body increment counter',
  'fixture/r04-this-member.ts#Counter increment this',
]

const POSITIVE: readonly (readonly [string, string])[] = [
  ['p01-direct-broadcast', 'ws-broadcast'],
  ['p02-aliased-publish', 'committed-publish'],
  ['p03-namespace-fs', 'fs-write'],
  ['p04-spawn', 'process'],
  ['p05-helper', 'ws-broadcast'],
  ['p06-fetch', 'network'],
  ['p07-sink', 'fact-signal'],
  ['p08-port', 'ws-broadcast'],
  ['p09-forwarder', 'ws-broadcast'],
  ['p10-port-entry', 'git'],
  ['p11-named-callback', 'ws-broadcast'],
  ['p12-nested-literal', 'ws-broadcast'],
  ['p13-bun-shell', 'process'],
  ['p14-port-adapter', 'ws-broadcast'],
  ['p15-port-reference', 'ws-broadcast'],
  ['p16-port-shorthand', 'ws-broadcast'],
  ['p17-constructor', 'ws-broadcast'],
  ['p18-destructured', 'ws-broadcast'],
  ['p19-raw-begin', 'ws-broadcast'],
  ['p20-helper-callback', 'ws-broadcast'],
  ['p21-alias', 'ws-broadcast'],
  ['p22-reference-argument', 'ws-broadcast'],
  ['p23-topic-publish', 'ws-broadcast'],
  ['p24-topic-port', 'ws-broadcast'],
  ['p25-topic-closure', 'ws-broadcast'],
  ['p26-family-publish', 'ws-broadcast'],
  ['p27-family-port', 'ws-broadcast'],
]
const NEGATIVE: readonly string[] = [
  'n01-after-await',
  'n02-append',
  'n03-logging',
  'n04-text',
  'n05-after-commit',
  'n06-local-object',
  'n07-array-push',
  'n08-read-file',
  'n09-second-port',
  'n10-allowance',
]

let fixtureScan: TransactionEffectScan | undefined
/** One in-memory program for all controls (no lib, no disk: only `FIXTURE`). */
function scanFixture(files: Readonly<Record<string, string>>): TransactionEffectScan {
  if (fixtureScan !== undefined && files === FIXTURE) return fixtureScan
  const options: ts.CompilerOptions = {
    noLib: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  }
  const host = ts.createCompilerHost(options)
  host.fileExists = (file) => file in files
  host.readFile = (file) => files[file]
  host.directoryExists = () => true
  host.getCurrentDirectory = () => '/repo'
  host.getSourceFile = (file, languageVersion) =>
    files[file] === undefined
      ? undefined
      : ts.createSourceFile(file, files[file], languageVersion, true)
  host.writeFile = () => undefined
  const program = ts.createProgram(Object.keys(files), options, host)
  const scan = scanTransactionEffects(program, program.getTypeChecker(), { sourceRoot: ROOT })
  if (files === FIXTURE) fixtureScan = scan
  return scan
}

const categoriesIn = (files: Readonly<Record<string, string>>, control: string): string[] =>
  [
    ...new Set(
      scanFixture(files)
        .findings.filter((finding) => finding.file === `fixture/${control}.ts`)
        .map((finding) => finding.category),
    ),
  ].sort()

describe('RFC-653 transaction effects: the judgement bites', () => {
  test.each(POSITIVE)('positive control %s is reported as %s', (control, category) => {
    expect(categoriesIn(FIXTURE, control)).toEqual([category])
  })

  test('helpers are followed transitively and the chain names every hop', () => {
    const [finding] = scanFixture(FIXTURE).findings.filter(
      (item) => item.file === 'fixture/p05-helper.ts',
    )
    expect(finding?.site).toBe('fixture/p05-helper.ts#viaHelper')
    expect(finding?.chain).toEqual([
      'fixture/p05-helper.ts#announceChanged',
      'fixture/p05-helper.ts#notifyChanged',
      'platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
    ])
  })

  test('a port carries what its implementation reaches through concrete helpers', () => {
    const chains = scanFixture(FIXTURE)
      .findings.filter((item) => /^fixture\/p1[4-6]-/.test(item.file))
      .map((item) => item.chain.join(' -> '))
    expect(chains).toEqual([
      'fixture/p14-port-adapter.ts#ChangeHub.emit -> fixture/common.ts#notifyChanged -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
      'fixture/p15-port-reference.ts#ChangeNotifier.notify -> fixture/common.ts#notifyChanged -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
      'fixture/p16-port-shorthand.ts#ChangeEvents.notifyChanged -> fixture/common.ts#notifyChanged -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
    ])
  })

  test('RFC-668: a topic publish reaches the broadcaster row through the topic’s concrete publish', () => {
    const chains = scanFixture(FIXTURE)
      .findings.filter((item) => /^fixture\/p2[3-5]-/.test(item.file))
      .map((item) => `${item.site} :: ${item.chain.join(' -> ')}`)
    expect(chains).toEqual([
      'fixture/p23-topic-publish.ts#topicInside :: platform/websocket/broadcaster.ts#RealtimeTopic.publish -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
      'fixture/p24-topic-port.ts#portInside :: fixture/p24-topic-port.ts#CatalogEvents.changed -> platform/websocket/broadcaster.ts#RealtimeTopic.publish -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
      'fixture/p25-topic-closure.ts#composeCatalog :: fixture/p25-topic-closure.ts#publish -> platform/websocket/broadcaster.ts#RealtimeTopic.publish -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
    ])
  })

  test('RFC-669: a family publish reaches the broadcaster row, directly and behind the node status port', () => {
    const chains = scanFixture(FIXTURE)
      .findings.filter((item) => /^fixture\/p2[6-7]-/.test(item.file))
      .map((item) => `${item.site} :: ${item.chain.join(' -> ')}`)
    expect(chains).toEqual([
      'fixture/p26-family-publish.ts#familyInside :: platform/websocket/broadcaster.ts#RealtimeTopicFamily.publish -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
      'fixture/p27-family-port.ts#statusInside :: fixture/p27-family-port.ts#NodeStatusEvents.broadcastNodeStatus -> fixture/p27-family-port.ts#publishNodeStatus -> platform/websocket/broadcaster.ts#RealtimeTopicFamily.publish -> platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
    ])
  })

  test('destructured members and references passed as arguments are followed at every site', () => {
    const sites = scanFixture(FIXTURE)
      .findings.filter((item) => /^fixture\/p(?:18|22)-/.test(item.file))
      .map((item) => item.site)
    expect(sites).toEqual([
      'fixture/p18-destructured.ts#destructuredInside',
      'fixture/p18-destructured.ts#destructuredOutside',
      'fixture/p22-reference-argument.ts#referenceInside',
      'fixture/p22-reference-argument.ts#referenceViaHelper',
    ])
  })

  test('target labels carry no install path', () => {
    const [finding] = scanFixture(FIXTURE).findings.filter(
      (item) => item.file === 'fixture/p03-namespace-fs.ts',
    )
    expect(finding?.target).toBe('@types/node/fs.d.ts#node:fs.writeFileSync')
    expect(finding?.chain).toEqual(['@types/node/fs.d.ts#node:fs.writeFileSync'])
  })

  test('forwarders and port members bound to forwarders are transaction entries', () => {
    const scan = scanFixture(FIXTURE)
    expect(scan.forwarders.map((row) => row.replace(/:\d+ /, ' '))).toEqual(
      expect.arrayContaining([
        'fixture/p09-forwarder.ts withWrite [1] → platform/persistence/databaseTransaction.ts#DatabaseSession.transaction',
        'fixture/p10-port-entry.ts write [0] → platform/persistence/databaseTransaction.ts#DatabaseSession.transaction',
      ]),
    )
    expect(scan.scopes.map((scope) => `${scope.site} ${scope.callback} ${scope.entry}`)).toEqual(
      expect.arrayContaining([
        'fixture/p09-forwarder.ts:8 inline fixture/p09-forwarder.ts#withWrite',
        'fixture/p10-port-entry.ts:11 inline fixture/p10-port-entry.ts#WriteStore.write',
        'fixture/p11-named-callback.ts:8 named platform/persistence/databaseTransaction.ts#DatabaseSession.transaction',
      ]),
    )
    expect(
      Object.fromEntries(Object.entries(scan.resolvedTargets).filter(([, count]) => count > 0)),
    ).toEqual({
      // RFC-668: + the call inside the fixture topic's publish(); RFC-669: + the one inside the family's.
      'TypedBroadcaster.broadcast': 14,
      publishCommittedEventsAfterCommit: 1,
      'ProcessFactChangeSink.changed': 1,
      'node:child_process': 1,
      'Bun.$': 1,
      fetch: 1,
      'node:fs': 3,
      runGit: 1,
    })
    expect(Object.keys(scan.resolvedTargets)).toEqual(EFFECT_TARGET_ROWS.map((row) => row.id))
  })
})

describe('RFC-653 transaction effects: the judgement does not over-report', () => {
  test.each(NEGATIVE)('negative control %s reports nothing', (control) => {
    expect(categoriesIn(FIXTURE, control)).toEqual([])
  })

  test('every finding comes from a positive control', () => {
    const reported = new Set(
      scanFixture(FIXTURE).findings.map((finding) => finding.file.replace(/^fixture\/|\.ts$/g, '')),
    )
    expect([...reported].sort()).toEqual(POSITIVE.map(([control]) => control).sort())
  })
})

describe('RFC-653 transaction effects: exact exception ledger', () => {
  test('the ledger is empty and every finding of the fixture is unregistered against it', () => {
    expect(TRANSACTION_EFFECT_EXCEPTIONS).toEqual([])
    const observed = scanFixture(FIXTURE).findings.map(transactionEffectKey)
    expect(observed.length).toBeGreaterThanOrEqual(POSITIVE.length)
    expect(exactAllowlist(observed, []).unregistered).toEqual([...new Set(observed)])
  })

  test('both directions hold on a fabricated entry while the ledger is empty', () => {
    const ledger =
      TRANSACTION_EFFECT_EXCEPTIONS.length > 0
        ? TRANSACTION_EFFECT_EXCEPTIONS.map(transactionEffectKey)
        : [
            transactionEffectKey({
              site: 'fixture/fabricated.ts#write',
              category: 'ws-broadcast',
              target: 'platform/websocket/broadcaster.ts#TypedBroadcaster.broadcast',
            }),
          ]
    expect(exactAllowlist(ledger, ledger.slice(1)).unregistered).toEqual([ledger[0]!])
    expect(exactAllowlist(ledger, [...ledger, 'fabricated stale']).stale).toEqual([
      'fabricated stale',
    ])
  })

  test('every entry names its site, category, target, successor and reason', () => {
    for (const entry of TRANSACTION_EFFECT_EXCEPTIONS) {
      expect(entry.site).toMatch(/^[\w./-]+\.ts#[\w$]+(?:#\d+)?$/)
      expect(EFFECT_CATEGORIES).toContain(entry.category)
      expect(entry.target.length).toBeGreaterThan(0)
      expect(entry.successor).toMatch(/RFC-\d+|S\d+/)
      expect(entry.reason.length).toBeGreaterThan(20)
    }
  })

  test('allowances are a closed list of permanent, reasoned source paths', () => {
    expect(TRANSACTION_EFFECT_ALLOWANCES.map((allowance) => allowance.path)).toEqual([
      'platform/logging/',
      'modules/system-operations/infrastructure/local/autoUpgradeTestHooks.ts',
    ])
    for (const allowance of TRANSACTION_EFFECT_ALLOWANCES) {
      expect(allowance.path).toMatch(/^[\w./-]+(?:\.ts|\/)$/)
      expect(allowance.reason.length).toBeGreaterThan(20)
      expect(Object.keys(allowance).sort()).toEqual(['path', 'reason'])
    }
    expect(scanFixture(FIXTURE).allowanceHits).toEqual({
      'platform/logging/': 2,
      'modules/system-operations/infrastructure/local/autoUpgradeTestHooks.ts': 1,
    })
  })
})

describe('Replay: a transaction callback accumulates into nothing that outlives an attempt (2026-12-11)', () => {
  const files = { ...FIXTURE, ...REPLAY_FIXTURE }
  let replayScan: TransactionEffectScan | undefined
  const scanReplay = (): TransactionEffectScan => (replayScan ??= scanFixture(files))
  test('outer compound assignments, increments and array appends are reported at their sites', () => {
    const scan = scanReplay()
    expect(scan.outerAccumulations.map(transactionOuterAccumulationKey).sort()).toEqual(
      [...REPLAY_FINDINGS].sort(),
    )
    expect(
      scan.outerAccumulations.map((finding) => `${finding.file}:${finding.line} ${finding.scope}`),
    ).toEqual(
      expect.arrayContaining([
        'fixture/r01-accumulates.ts:8 fixture/r01-accumulates.ts:7',
        'fixture/r03-named-callback.ts:5 fixture/r03-named-callback.ts:9',
      ]),
    )
  })
  test('inner bindings, plain and logical assignments, a non-array push, after-commit callbacks and nested scopes are not', () => {
    expect(
      scanReplay().outerAccumulations.filter(
        (finding) => finding.file === 'fixture/r02-per-attempt.ts',
      ),
    ).toEqual([])
    // The effect controls accumulate nothing either (n07 pushes into an array of its own callback).
    expect(scanFixture(FIXTURE).outerAccumulations).toEqual([])
  })
  test('the exception ledger is empty and exact in both directions', () => {
    expect(TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS).toEqual([])
    const observed = scanReplay().outerAccumulations.map(transactionOuterAccumulationKey)
    // `exactAllowlist` hands back sorted, unique keys.
    expect(exactAllowlist(observed, []).unregistered).toEqual([...new Set(observed)].sort())
    expect(exactAllowlist(observed, [...observed, 'fabricated stale']).stale).toEqual([
      'fabricated stale',
    ])
  })
})
