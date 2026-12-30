// RFC-738 — the skill catalog's goldens: what every skill operation answers, sends to the database, does to the content
// and leaves behind, on both engines and over the three places a skill's content can be in.
// `rfc738-skill-files-goldens.test.ts` and `rfc738-skill-rows-goldens.test.ts` replay them through `skillGoldenSuite.ts`.
//
// They were recorded on the code before the use cases left `infrastructure/legacy/` for `application/skills/`, and again
// after it. All 852 calls of the two recordings were compared step by step on each engine, and they differ only in what
// the RFC lists (design/RFC-738-skill-use-cases/design.md, sections 4.3 and 9):
// - the row of the skill and its versions are read less often, what an operation needs of the row in one statement; a save
//   reads SKILL.md once, not twice; `liveFiles.has` stands where `versionContent.liveHas` did, `liveFiles.isMain` before a
//   file is written or deleted;
// - a SKILL.md kept in rows that begins with a byte order mark and is saved unchanged makes no new version;
// - a skill deleted by somebody else right after the commit no longer turns a save, a file or an import into an error;
// - the export command finds what a standalone installation keeps in rows, as the daemon does;
// - and one difference of the recording alone: the local store that deletes a skill used to call a second one of its own
//   making for `plan` and `rollback`, and since every such store is watched, those steps stood there twice.
//
// Recorded once more on 2026-12-26 for the claim of the recovery (`platform/atomic-apply/lease.ts` and `claimStore.ts`): it takes the
// lease over without touching the tail and gets the tail back, then reads the journal row again in the same transaction. The full
// records of the code before and after were compared call by call on both engines: of 852 calls, the 14 in which maintenance or a
// start recovers something differ, and only in those statements — the two that take over, and the read after them. Answers,
// errors, rows, files and log lines are the same.
//
// The four worlds: `files` is the standalone deployment (content under the app home), `rows` the hosted one (content in
// `skill_content_entries`), `moved` a standalone installation converted from a hosted one (what it was given lies in rows,
// what it writes goes to the disk), `upgraded` one that came from a release without version snapshots (the live files on
// the disk, the first snapshot in rows).
//
// Every scenario starts from an empty database and an empty app home and goes through the composed catalog, the composed
// boot steps, the maintenance job's recovery scene or the fusion participant — never through an inner function, so moving
// code leaves the scenarios alone. A call keeps its answer (or the error's class, code, status, message and details), one
// list of steps in the order they happened — statements with their bound values and the connection they ran on, calls of
// the content stores (whoever made the store) with what they were given and what they answered, id and clock draws, marks
// on the boot availability —, the log lines, the rows it changed and the files it changed. Drawn ids are named by the
// order they were drawn in, the clock counts from the scenario's start, tokens are spelled out.
//
// Races, faults and crashes are one-shot hooks on a content store's call, before it or after it: the points where
// something else can happen in between.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKFLOW_SCHEMA_VERSION } from '@agent-workflow/shared'
import { and, eq, sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'

import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { ATOMIC_APPLY_RENEW_EVERY_MS } from '@/platform/atomic-apply/lease'
import { encodeZip } from '@/platform/content/zip'
import {
  configureLogger,
  createLogger,
  setLoggerStdoutWriterForTest,
} from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { SkillContentBinding } from '@/modules/resource-catalog/application/ports/skillContentBinding'
import type { SkillCatalogModule } from '@/modules/resource-catalog/application/catalogModules'
import { composeSkillApplyRecoveryScene } from '@/modules/resource-catalog/composition/skillApplyMaintenance'
import { composeSkillCatalogBoot } from '@/modules/resource-catalog/composition/skillCatalogBoot'
import { createFileSkillContentBinding } from '@/modules/resource-catalog/composition/skillContentBinding'
import { composeResourcePackageReads } from '@/modules/resource-catalog/composition/resourcePackageReads'
import { composeSkillCatalog } from '@/modules/resource-catalog/composition/skillOperations'
import { composeSkillVersionCommitParticipantFactory } from '@/modules/resource-catalog/composition/skillVersionCommit'
import * as databaseContentModule from '@/modules/resource-catalog/infrastructure/skills/databaseSkillContent'
import { attachSkillBootAvailability } from '@/modules/resource-catalog/infrastructure/skills/skillBootAvailability'
import {
  createSkillBootAvailability,
  type SkillBootAvailability,
} from '@/modules/resource-catalog/domain/skills/skillBootAvailability'
import { advancePhase } from '@/modules/resource-catalog/infrastructure/skills/skillOperationLog'
import * as fileContentReader from '@/modules/resource-catalog/infrastructure/local/fileSkillContentReader'
import * as fileCreation from '@/modules/resource-catalog/infrastructure/local/fileSkillCreationContentStore'
import * as fileDeletion from '@/modules/resource-catalog/infrastructure/local/fileSkillDeletionContentStore'
import * as fileIdentity from '@/modules/resource-catalog/infrastructure/local/fileSkillIdentityInspector'
import * as fileLifecycle from '@/modules/resource-catalog/infrastructure/local/fileSkillLifecycleContentStore'
import * as fileLive from '@/modules/resource-catalog/infrastructure/local/fileSkillLiveFiles'
import * as filePackage from '@/modules/resource-catalog/infrastructure/local/fileSkillPackageContentReader'
import * as fileSnapshot from '@/modules/resource-catalog/infrastructure/local/fileSkillSnapshotInspector'
import * as fileTree from '@/modules/resource-catalog/infrastructure/local/fileSkillTreeContentStore'
import * as fileVersionReader from '@/modules/resource-catalog/infrastructure/local/fileSkillVersionContentReader'
import * as fileVersion from '@/modules/resource-catalog/infrastructure/local/fileSkillVersionContentStore'
import * as fileRecovery from '@/modules/resource-catalog/infrastructure/local/fileSkillVersionRecoveryContentStore'
import {
  LIVE_TREE,
  skillTreeColumns,
  versionTree,
  writeTree,
} from '@/modules/resource-catalog/infrastructure/skills/databaseSkillTrees'
import { callEdgeKey } from '@/modules/resource-catalog/domain/callClosure'
import { composeBuiltinWorkflowCatalog } from '@/modules/resource-catalog/composition'
import {
  assertWorkflowSnapshotLaunchable,
  composeAgentLaunchResourceOperations,
} from '@/modules/resource-catalog/composition/agentLaunchResources'
import { composeWorkgroupLaunchResourceOperations } from '@/modules/resource-catalog/composition/workgroupLaunchResources'
import type { SkillOperationContext } from '@/modules/resource-catalog/public/participants'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { createAccountDirectoryReads } from './accountDirectoryReads'
import { buildActor } from './auth/actor'
import type { ProviderHarness } from './eachProvider'
import { diffGoldenDb, dumpGoldenDb } from './goldenDbSnapshot'
import { agentFixture, workflowFixture } from './model'
import { plantSkillOperation } from './skillOperation'
import { TEST_SKILL_RESTORE_MEMBERSHIP } from './skillRestoreMembership'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { QUIET_ACL_CHANGE_NOTICE } from './webSocketRevalidation'
import { workflowAuthorityFor, workflowCatalogFor } from './workflowCatalog'

// ---------------------------------------------------------------- what is watched
export const SKILL_GOLDEN_WORLDS = ['files', 'rows', 'moved', 'upgraded'] as const
export type SkillGoldenWorld = (typeof SKILL_GOLDEN_WORLDS)[number]

/** The scenario's clock: far from any real time, one millisecond per draw. */
const CLOCK_ORIGIN = 1_900_000_000_000

type Step = { at: number; event: string; detail?: unknown }
interface Hook {
  readonly call: string
  readonly when: 'before' | 'after'
  readonly run: () => Promise<void> | void
}
const state = {
  /** A scenario is running: ids are named and the clock is the scenario's. */
  running: false,
  /** A call is being recorded. */
  active: false,
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  steps: [] as Step[],
  logs: [] as string[],
  hooks: [] as Hook[],
  ids: new Map<string, string>(),
  drawn: 0,
  clock: 0,
  home: '',
}
const at = () => state.recording?.dispatched.length ?? -1

function bytesText(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('utf8')
  return Buffer.from(text, 'utf8').equals(Buffer.from(bytes))
    ? `text:${text}`
    : `bytes:${Buffer.from(bytes).toString('hex')}`
}
/** A value as JSON: bytes as text where they are text, maps and errors spelled out, functions by their name only. */
function cloneJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const text = JSON.stringify(value, function replace(this: unknown, _key, inner: unknown) {
    if (typeof inner === 'bigint') return Number(inner)
    if (typeof inner === 'function') return '<function>'
    if (inner instanceof Uint8Array) return bytesText(inner)
    if (inner instanceof Map) return { map: [...inner.entries()] }
    if (inner instanceof Error) return describeError(inner)
    if (inner !== null && typeof inner === 'object') {
      const buffer = inner as { type?: unknown; data?: unknown }
      if (buffer.type === 'Buffer' && Array.isArray(buffer.data))
        return bytesText(Uint8Array.from(buffer.data as number[]))
      if (seen.has(inner)) return inner
      seen.add(inner)
    }
    return inner
  })
  return text === undefined ? 'null' : text
}
const clone = (value: unknown): unknown => JSON.parse(cloneJson(value)) as unknown

function describeError(error: unknown) {
  const e = error as { code?: unknown; status?: unknown; message?: string; details?: unknown }
  return {
    class: (error as object | null)?.constructor?.name ?? typeof error,
    code: e?.code ?? null,
    status: e?.status ?? null,
    message: e?.message ?? String(error),
    details: e?.details === undefined ? null : clone(e.details),
  }
}

function note(event: string, detail?: unknown): void {
  if (!state.active) return
  state.steps.push(
    detail === undefined ? { at: at(), event } : { at: at(), event, detail: clone(detail) },
  )
}

/** Whoever drew an id or read the clock: production code, and not the persistence runtime's own bookkeeping. */
function drawnByProduction(): boolean {
  const caller = ((new Error().stack ?? '').split('\n')[3] ?? '').replaceAll('\\', '/')
  return (
    caller.includes('/packages/backend/src/') &&
    !caller.includes('/packages/backend/src/platform/persistence/')
  )
}

const drawUlid = ulidModule.monotonicFactory()
const realNow = Date.now
mock.module('ulid', () => ({
  ...ulidModule,
  ulid: (seedTime?: number) => {
    const id = drawUlid(seedTime ?? realNow.call(Date))
    if (state.running) state.ids.set(id, `<id${++state.drawn}>`)
    if (state.active && drawnByProduction()) note('id')
    return id
  },
}))
Date.now = function now(): number {
  if (!state.running || !drawnByProduction()) return realNow.call(Date)
  note('clock')
  return CLOCK_ORIGIN + state.clock++
}
// A write renews its claim by a timer in real time, and so does one that a scenario left hanging as "the process is gone".
// On a machine so slow that a scenario lasted longer than one period, the renewals stood in the recording as further steps
// (2026-12-25, PostgreSQL at a load of 40 and more). A process that is gone renews nothing. A claim still runs out, but only
// where a scenario moves its own clock on (`later`).
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = Object.assign(
  (run: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(
      state.running && delay === ATOMIC_APPLY_RENEW_EVERY_MS ? () => {} : run,
      delay,
      ...args,
    ),
  realSetTimeout,
)

function takeHook(call: string, when: Hook['when']): Hook | null {
  const index = state.hooks.findIndex((hook) => hook.call === call && hook.when === when)
  return index < 0 ? null : state.hooks.splice(index, 1)[0]!
}
/** What a hook does is not part of the call: it belongs to somebody else. */
async function runHook(hook: Hook): Promise<void> {
  note(`-- ${hook.when} ${hook.call}: something else happens`)
  const active = state.active
  state.active = false
  try {
    await hook.run()
  } finally {
    state.active = active
  }
}

/** A content store whose calls are written down; `where` says which kind of store it is. */
function watched<T extends object>(where: 'files' | 'rows', store: string, target: T): T {
  const out: Record<string, unknown> = {}
  for (const [member, value] of Object.entries(target)) {
    if (typeof value !== 'function') {
      out[member] = value
      continue
    }
    const call = `${store}.${member}`
    const label = `${where} ${call}`
    out[member] = (...args: unknown[]): unknown => {
      const failed = (error: unknown): never => {
        note(`${label} threw`, describeError(error))
        throw error
      }
      const answered = (result: unknown): unknown => {
        note(`${label} answered`, result)
        const after = takeHook(call, 'after')
        return after === null ? result : runHook(after).then(() => result)
      }
      const invoke = (): unknown => {
        note(label, args)
        try {
          const result = (value as (...inner: unknown[]) => unknown)(...args)
          return result instanceof Promise ? result.then(answered, failed) : answered(result)
        } catch (error) {
          return failed(error)
        }
      }
      const before = takeHook(call, 'before')
      return before === null ? invoke() : runHook(before).then(invoke)
    }
  }
  return Object.freeze(out) as T
}
/** Every member of a binding that is a store of its own. */
function watchedBinding<T extends object>(where: 'files' | 'rows', binding: T): T {
  const out: Record<string, unknown> = {}
  for (const [member, value] of Object.entries(binding))
    out[member] =
      value !== null && typeof value === 'object' ? watched(where, member, value as object) : value
  return Object.freeze(out) as T
}

const original = {
  database: databaseContentModule.createDatabaseSkillContent,
  content: fileContentReader.createFileSkillContentReader,
  creationContent: fileCreation.createFileSkillCreationContentStore,
  deletionContent: fileDeletion.createFileSkillDeletionContentStore,
  identityInspector: fileIdentity.createFileSkillIdentityInspector,
  lifecycleContent: fileLifecycle.createFileSkillLifecycleContentStore,
  liveFiles: fileLive.createFileSkillLiveFiles,
  packageContent: filePackage.createFileSkillPackageContentReader,
  snapshotInspector: fileSnapshot.createFileSkillSnapshotInspector,
  treeContent: fileTree.createFileSkillTreeContentStore,
  versionReader: fileVersionReader.createFileSkillVersionContentReader,
  versionContent: fileVersion.createFileSkillVersionContentStore,
  versionRecovery: fileRecovery.createFileSkillVersionRecoveryContentStore,
}
const LOCAL = '@/modules/resource-catalog/infrastructure/local'
mock.module('@/modules/resource-catalog/infrastructure/skills/databaseSkillContent', () => ({
  ...databaseContentModule,
  createDatabaseSkillContent: (...args: Parameters<typeof original.database>) =>
    watchedBinding('rows', original.database(...args)),
}))
mock.module(`${LOCAL}/fileSkillContentReader`, () => ({
  ...fileContentReader,
  createFileSkillContentReader: (...args: Parameters<typeof original.content>) =>
    watched('files', 'content', original.content(...args)),
}))
mock.module(`${LOCAL}/fileSkillCreationContentStore`, () => ({
  ...fileCreation,
  createFileSkillCreationContentStore: (...args: Parameters<typeof original.creationContent>) =>
    watched('files', 'creationContent', original.creationContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillDeletionContentStore`, () => ({
  ...fileDeletion,
  createFileSkillDeletionContentStore: (...args: Parameters<typeof original.deletionContent>) =>
    watched('files', 'deletionContent', original.deletionContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillIdentityInspector`, () => ({
  ...fileIdentity,
  createFileSkillIdentityInspector: (...args: Parameters<typeof original.identityInspector>) =>
    watched('files', 'identityInspector', original.identityInspector(...args)),
}))
mock.module(`${LOCAL}/fileSkillLifecycleContentStore`, () => ({
  ...fileLifecycle,
  createFileSkillLifecycleContentStore: (...args: Parameters<typeof original.lifecycleContent>) =>
    watched('files', 'lifecycleContent', original.lifecycleContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillLiveFiles`, () => ({
  ...fileLive,
  createFileSkillLiveFiles: (...args: Parameters<typeof original.liveFiles>) =>
    watched('files', 'liveFiles', original.liveFiles(...args)),
}))
mock.module(`${LOCAL}/fileSkillPackageContentReader`, () => ({
  ...filePackage,
  createFileSkillPackageContentReader: (...args: Parameters<typeof original.packageContent>) =>
    watched('files', 'packageContent', original.packageContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillSnapshotInspector`, () => ({
  ...fileSnapshot,
  createFileSkillSnapshotInspector: (...args: Parameters<typeof original.snapshotInspector>) =>
    watched('files', 'snapshotInspector', original.snapshotInspector(...args)),
}))
mock.module(`${LOCAL}/fileSkillTreeContentStore`, () => ({
  ...fileTree,
  createFileSkillTreeContentStore: (...args: Parameters<typeof original.treeContent>) =>
    watched('files', 'treeContent', original.treeContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillVersionContentReader`, () => ({
  ...fileVersionReader,
  createFileSkillVersionContentReader: (...args: Parameters<typeof original.versionReader>) =>
    watched('files', 'versionReader', original.versionReader(...args)),
}))
mock.module(`${LOCAL}/fileSkillVersionContentStore`, () => ({
  ...fileVersion,
  createFileSkillVersionContentStore: (...args: Parameters<typeof original.versionContent>) =>
    watched('files', 'versionContent', original.versionContent(...args)),
}))
mock.module(`${LOCAL}/fileSkillVersionRecoveryContentStore`, () => ({
  ...fileRecovery,
  createFileSkillVersionRecoveryContentStore: (
    ...args: Parameters<typeof original.versionRecovery>
  ) => watched('files', 'versionRecovery', original.versionRecovery(...args)),
}))

/** The session's boot availability, its marks written down (the instance keeps its own symbol member). */
function watchedAvailability(): SkillBootAvailability {
  const real = createSkillBootAvailability()
  const out: Record<PropertyKey, unknown> = {}
  for (const key of Reflect.ownKeys(real)) out[key] = real[key as keyof SkillBootAvailability]
  out['activate'] = () => {
    note('availability.activate')
    real.activate()
  }
  for (const member of ['markVerified', 'unmarkVerified'] as const)
    out[member] = (skillId: string) => {
      note(`availability.${member}`, skillId)
      real[member](skillId)
    }
  return Object.freeze(out) as unknown as SkillBootAvailability
}

/** A shared batch resets the logger after each test, so the capture is installed at the start of every recording. */
function installLogCapture(): void {
  setLoggerStdoutWriterForTest((line: string) => {
    if (!state.active || line.includes('[db-slow]')) return
    state.logs.push(line.replace(/^\S+\s+/, '').trim())
  })
  configureLogger({ level: 'info' })
}

// ---------------------------------------------------------------- one record
const TOKEN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{44,}(?![A-Za-z0-9_-])/g
const ULID = /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g
function idName(id: string): string {
  const known = state.ids.get(id)
  if (known !== undefined) return known
  const name = `<ulid${state.ids.size}>`
  state.ids.set(id, name)
  return name
}
function tidyText(value: string): string {
  return value
    .split(state.home)
    .join('<home>')
    .replace(TOKEN, (found) => {
      try {
        const parts: unknown = JSON.parse(Buffer.from(found, 'base64url').toString('utf8'))
        if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string')
          return `<token ${idName(parts[0])} v${String(parts[1])} m${String(parts[2])}>`
      } catch {
        // Not a token: leave the text alone.
      }
      return found
    })
    .replace(ULID, idName)
    .replace(/\b19\d{11}\b/g, (time) => `<t+${Number(time) - CLOCK_ORIGIN}>`)
    .replace(/\b1[78]\d{11}\b/g, '<wall>')
    .replace(/20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<wall>')
}
/** A directory lists its entries in the order the file system likes: files are named here in the order of their paths. */
function inPathOrder(list: readonly unknown[]): readonly unknown[] {
  const pathOf = (item: unknown) => (item as { path?: unknown } | null)?.path
  if (!list.every((item) => typeof pathOf(item) === 'string')) return list
  return [...list].sort((a, b) => ((pathOf(a) as string) < (pathOf(b) as string) ? -1 : 1))
}
function tidy(value: unknown): unknown {
  if (typeof value === 'string') return tidyText(value)
  if (typeof value === 'number') {
    if (value >= CLOCK_ORIGIN && value < CLOCK_ORIGIN + 1e11) return `<t+${value - CLOCK_ORIGIN}>`
    return value >= 1.7e12 && value < CLOCK_ORIGIN ? '<wall>' : value
  }
  if (Array.isArray(value)) return inPathOrder(value).map(tidy)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [tidyText(key), tidy(inner)]),
    )
  return value
}

/** An empty `memories.reference_memory_id` (RFC-746) is left out, so the recordings need not know the column. A filled one shows. */
const serializeRow = (row: unknown): string =>
  cloneJson(row).replace(/,"reference_memory_id":null}$/, '}')
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (path: string): void => {
    for (const name of readdirSync(join(root, path)).sort()) {
      const inner = path === '' ? name : `${path}/${name}`
      const absolute = join(root, inner)
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink()) out[inner] = `link:${readlinkSync(absolute)}`
      else if (stat.isDirectory()) {
        out[`${inner}/`] = ''
        walk(inner)
      } else out[inner] = bytesText(readFileSync(absolute))
    }
  }
  walk('')
  return out
}
function treeDiff(before: Record<string, string>, after: Record<string, string>) {
  const out: Record<string, string> = {}
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)]))
    if (before[path] !== after[path])
      out[path] =
        after[path] === undefined
          ? 'gone'
          : before[path] === undefined
            ? `new ${after[path]}`
            : `now ${after[path]}`
  return out
}

/** The full record of one call. Never committed: for reading a mismatch and for comparing two recordings. */
export interface SkillGoldenRecord {
  readonly label: string
  readonly outcome: unknown
  /** Statements and events in the order they happened. */
  readonly steps: readonly unknown[]
  readonly rows: Record<string, { removed: string[]; added: string[] }>
  readonly files: Record<string, string>
  readonly logs: readonly string[]
}
/** What the fixture keeps of a call; what is absent did not happen. */
export interface SkillGoldenCall {
  readonly call: string
  /** The error, or the digest of the answer (the answer itself when it is short). */
  readonly answer: string
  /** The events in their order — `i` an id, `c` the clock — with the number of statements between them. */
  readonly steps?: string
  /** Of the steps with every value and detail. */
  readonly digest?: string
  readonly rows?: string
  readonly files?: string
  readonly logs?: readonly string[]
}
const digestOf = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

let calls: SkillGoldenCall[] = []
let records: SkillGoldenRecord[] = []

function interleaved(statements: readonly unknown[], steps: readonly Step[]): unknown[] {
  const out: unknown[] = []
  let next = 0
  for (let index = 0; index <= statements.length; index++) {
    while (next < steps.length && steps[next]!.at <= index) {
      const { event, detail } = steps[next++]!
      out.push(detail === undefined ? { event } : { event, detail })
    }
    if (index < statements.length) out.push(statements[index])
  }
  return out
}
function outline(steps: readonly unknown[]): string {
  const out: string[] = []
  let statements = 0
  for (const step of steps) {
    const event = (step as { event?: string }).event
    if (event === undefined) {
      statements++
      continue
    }
    if (event.endsWith(' answered')) continue
    if (statements > 0) out.push(String(statements))
    statements = 0
    out.push(
      event === 'id' ? 'i' : event === 'clock' ? 'c' : `[${event.replace(/^files |^rows /, '')}]`,
    )
  }
  if (statements > 0) out.push(String(statements))
  return out.join(' ')
}
function answerOf(outcome: unknown): string {
  const { ok, error, crashed } = outcome as {
    ok?: unknown
    error?: ReturnType<typeof describeError>
    crashed?: string
  }
  if (crashed !== undefined) return `crashed ${crashed}`
  if (error !== undefined) {
    const details = error.details === null ? '' : ` ${JSON.stringify(error.details)}`
    return `${error.class} ${String(error.code)}: ${error.message}${details}`
  }
  const text = JSON.stringify(ok)
  return `ok ${text.length <= 100 ? text : digestOf(ok)}`
}

// ---------------------------------------------------------------- a world
const OWNER = 'u_owner'
const json = (body: unknown) => ({
  kind: 'json-body' as const,
  body: typeof body === 'string' ? body : JSON.stringify(body),
})
function actor(id: string, role: 'admin' | 'user' = 'user'): SkillOperationContext {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  } as never) as unknown as SkillOperationContext
}
const who = {
  owner: actor(OWNER),
  /** Granted write on the skills `seed` makes. */
  writer: actor('u_writer'),
  /** Granted read on them. */
  reader: actor('u_reader'),
  stranger: actor('u_stranger'),
  admin: actor('u_admin', 'admin'),
}

interface Row {
  readonly id: string
  readonly contentVersion: number
  readonly metaRevision: number
  readonly aclRevision: number
}

class World {
  readonly db: PersistenceDb
  /** Lets go of the calls a scenario left hanging in the middle. */
  readonly abandoned: { readonly letGo: () => void; readonly call: Promise<unknown> }[] = []

  constructor(
    readonly kind: SkillGoldenWorld,
    readonly harness: ProviderHarness,
    readonly home: string,
  ) {
    this.db = harness.db as unknown as PersistenceDb
    attachSkillBootAvailability(this.db, watchedAvailability())
    this.boot().activateAvailabilityGate()
  }

  private bindingOf(where: 'files' | 'rows'): SkillContentBinding {
    return where === 'files'
      ? createFileSkillContentBinding(this.db, this.home)
      : databaseContentModule.createDatabaseSkillContent({ db: this.db })
  }
  private catalogOver(binding: SkillContentBinding): SkillCatalogModule {
    return composeSkillCatalog({
      db: this.db,
      accounts: createAccountDirectoryReads,
      aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
      content: binding,
      restoreMembership: TEST_SKILL_RESTORE_MEMBERSHIP,
    })
  }
  /** The live files a scenario starts from are on the disk. */
  get onDisk(): boolean {
    return this.kind === 'files' || this.kind === 'upgraded'
  }
  /** The deployment's own binding. */
  get binding(): SkillContentBinding {
    return this.bindingOf(this.kind === 'rows' ? 'rows' : 'files')
  }
  /** The catalog under test. */
  get skills(): SkillCatalogModule {
    return this.catalogOver(this.binding)
  }
  /** The catalog that made what the scenario starts from. */
  get origin(): SkillCatalogModule {
    return this.catalogOver(this.bindingOf(this.onDisk ? 'files' : 'rows'))
  }
  boot() {
    return composeSkillCatalogBoot({ db: this.db, appHome: this.home, content: this.binding })
  }
  maintenance() {
    return createAtomicApplyRecovery([
      composeSkillApplyRecoveryScene({
        db: this.db,
        appHome: this.home,
        log: createLogger('skillApplyMaintenance'),
      }),
    ])
  }
  fusion() {
    return composeSkillVersionCommitParticipantFactory({ skillContent: this.binding }).bind({
      db: this.db,
    })
  }

  /**
   * PostgreSQL gives the rows of a read without `ORDER BY` in the order they lie in, which depends on when space was
   * reused; recovery reads its lists that way, so they are laid in the order of their keys first.
   */
  async layInKeyOrder(): Promise<void> {
    if (this.harness.applicationBinding.provider !== 'postgresql') return
    await this.harness.executeFixtureDdl(
      `DO $$ DECLARE t record; BEGIN FOR t IN SELECT c.oid::regclass AS name, k.relname AS key FROM pg_index i ` +
        `JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class k ON k.oid = i.indexrelid ` +
        `WHERE i.indisprimary AND c.relnamespace = current_schema()::regnamespace AND c.relname IN ` +
        `('atomic_apply_claims', 'skill_apply_journal', 'skill_operation_locks', 'skill_operations', 'skills', 'skill_versions') ` +
        `LOOP EXECUTE format('CLUSTER %s USING %I', t.name, t.key); END LOOP; END $$`,
    )
  }

  // ---- hooks
  before(call: string, run: Hook['run']): void {
    state.hooks.push({ call, when: 'before', run })
  }
  after(call: string, run: Hook['run']): void {
    state.hooks.push({ call, when: 'after', run })
  }
  /** The next call of this store member fails instead of running. */
  fail(call: string, message = `injected: ${call}`): void {
    this.before(call, () => {
      throw new Error(message)
    })
  }

  // ---- calls
  /** Runs `work` and writes down everything it does. */
  async call<T>(label: string, work: () => Promise<T> | T): Promise<T | undefined> {
    const rows = await dumpGoldenDb(this.harness, serializeRow)
    const files = treeOf(this.home)
    state.steps = []
    state.logs = []
    state.recording = this.harness.recordStatements()
    state.active = true
    let answer: T | undefined
    let outcome: unknown
    try {
      answer = await work()
      outcome = { ok: clone(answer) }
    } catch (error) {
      outcome = { error: describeError(error) }
    }
    // Work the call queued for after its answer belongs to it.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await this.finish(label, outcome, rows, files)
    return answer
  }
  /** The process goes away at this point of `work`: what is on disk and in the database then is all that is left. */
  async crash(
    label: string,
    when: Hook['when'],
    point: string,
    work: () => unknown,
  ): Promise<void> {
    const rows = await dumpGoldenDb(this.harness, serializeRow)
    const files = treeOf(this.home)
    state.steps = []
    state.logs = []
    state.recording = this.harness.recordStatements()
    state.active = true
    let letGo = (): void => {}
    const reached = new Promise<void>((resolve) => {
      state.hooks.push({
        call: point,
        when,
        run: () =>
          new Promise<void>((_continue, reject) => {
            letGo = () => reject(new Error('the process is gone'))
            resolve()
          }),
      })
    })
    const call = Promise.resolve()
      .then(work)
      .then(
        () => 'answered',
        () => 'failed',
      )
    const first = await Promise.race([reached.then(() => 'reached'), call])
    if (first !== 'reached') throw new Error(`'${label}' ${first} before it reached ${point}`)
    this.abandoned.push({ letGo, call })
    await this.finish(label, { crashed: `${when} ${point}` }, rows, files)
  }
  private async finish(
    label: string,
    outcome: unknown,
    rows: Record<string, string[]>,
    files: Record<string, string>,
  ): Promise<void> {
    state.active = false
    const statements = state.recording!.dispatched.map((statement) => ({
      sql: statement.sql,
      values: clone(statement.values),
      ...(statement.failedWith === undefined ? {} : { failed: statement.failedWith }),
      ...(dispatchedConnection(statement) === undefined
        ? {}
        : { on: dispatchedConnection(statement) }),
    }))
    state.recording!.stop()
    state.recording = null
    if (state.hooks.length > 0) {
      const left = state.hooks.map((hook) => `${hook.when} ${hook.call}`).join(', ')
      state.hooks = []
      throw new Error(`'${label}' never reached: ${left}`)
    }
    const record = tidy({
      outcome,
      steps: interleaved(statements, state.steps),
      rows: diffGoldenDb(rows, await dumpGoldenDb(this.harness, serializeRow)),
      files: treeDiff(files, treeOf(this.home)),
      logs: state.logs,
    }) as Omit<SkillGoldenRecord, 'label'>
    for (const table of Object.values(record.rows)) {
      table.removed.sort()
      table.added.sort()
    }
    if (records.some((earlier) => earlier.label === label))
      throw new Error(`two calls are named '${label}'`)
    records.push({ label, ...record })
    const some = (value: object): boolean => Object.keys(value).length > 0
    calls.push({
      call: label,
      answer: answerOf(record.outcome),
      ...(some(record.steps)
        ? { steps: outline(record.steps), digest: digestOf(record.steps) }
        : {}),
      ...(some(record.rows) ? { rows: digestOf(record.rows) } : {}),
      ...(some(record.files) ? { files: digestOf(record.files) } : {}),
      ...(some(record.logs) ? { logs: record.logs } : {}),
    })
  }

  // ---- what a scenario starts from (never recorded)
  /** A skill of the owner's, with one version and grants for the reader and the writer; its id reads as `<name>`. */
  async seed(
    name: string,
    body: Record<string, unknown> = {},
    files: Readonly<Record<string, string | Uint8Array>> = {},
  ): Promise<string> {
    let id: string
    if (Object.keys(files).length === 0) {
      const made = await this.origin.operations.create.invoke(who.owner, {
        submission: json({
          name,
          description: `about ${name}`,
          bodyMd: `# ${name}\n\nfirst\n`,
          ...body,
        }),
      })
      id = made.id
    } else {
      const outcome = await this.origin.zipImport.commit(who.owner, {
        archive: zip(
          Object.fromEntries(
            Object.entries({ 'SKILL.md': skillMd(name, `about ${name}`), ...files }).map(
              ([path, content]) => [`${name}/${path}`, content],
            ),
          ),
        ),
        decisions: { [name]: { action: 'import' } },
      })
      if (outcome.created.length !== 1) throw new Error(`seed ${name}: ${JSON.stringify(outcome)}`)
      id = outcome.created[0]!.id
    }
    state.ids.set(id, `<${name}>`)
    if (this.kind === 'upgraded') await this.moveFirstSnapshot(id)
    const { resourceGrants } = tablesOf(this.db)
    for (const [userId, level] of [
      ['u_writer', 'write'],
      ['u_reader', 'read'],
    ] as const)
      await insertOne(this.db, resourceGrants, {
        resourceType: 'skill',
        resourceId: id,
        userId,
        level,
        addedBy: OWNER,
        addedAt: 1,
      })
    return id
  }
  /** The next version has exactly these bytes as its SKILL.md: imports and saves write their own, a fusion does not. */
  async storeMain(id: string, text: string): Promise<void> {
    await this.fusion().applyVersion({
      skillId: id,
      source: {
        kind: 'tree',
        files: [{ path: 'SKILL.md', content: new TextEncoder().encode(text) }],
      },
      versionSource: 'fusion',
      summary: null,
      fusionId: null,
      authorUserId: OWNER,
      now: 1,
    })
  }
  /** What the upgrade of a release without version snapshots leaves: the first one is made in rows. */
  private async moveFirstSnapshot(id: string): Promise<void> {
    const directory = this.directory(id, 1)
    const files = Object.keys(treeOf(directory))
      .filter((path) => !path.endsWith('/'))
      .map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(directory, path))) }))
    await databaseSessionFor(this.db).transaction(async (tx) => {
      const { skillVersions } = tablesOf(tx)
      await writeTree(tx, id, versionTree(1), files, 1)
      await tx
        .update(skillVersions)
        .set(skillTreeColumns(id, versionTree(1), 'database-bytes'))
        .where(and(eq(skillVersions.skillId, id), eq(skillVersions.versionIndex, 1)))
    })
    rmSync(join(this.home, 'skills', id, 'versions'), { recursive: true })
  }
  async row(id: string): Promise<Row> {
    const { skills } = tablesOf(this.db)
    const rows = await this.db.select().from(skills).where(eq(skills.id, id))
    if (rows.length === 0) throw new Error(`no skill ${id}`)
    return rows[0]!
  }
  async token(id: string): Promise<string> {
    const row = await this.row(id)
    return tokenOf(row.id, row.contentVersion, row.metaRevision)
  }
  async change(id: string, values: Record<string, unknown>): Promise<void> {
    const { skills } = tablesOf(this.db)
    await this.db.update(skills).set(values).where(eq(skills.id, id))
  }
  /** Somebody else deletes the row, versions included. */
  async drop(id: string): Promise<void> {
    const { skills } = tablesOf(this.db)
    await this.db.delete(skills).where(eq(skills.id, id))
  }
  /** A bare skill row under this name: what a competing writer's transaction leaves. */
  async squat(name: string, ownerUserId: string, values: Record<string, unknown> = {}) {
    const { skills } = tablesOf(this.db)
    const id = ulidModule.ulid()
    state.ids.set(id, `<other ${name}>`)
    await insertOne(this.db, skills, { id, name, ownerUserId, visibility: 'private', ...values })
    return id
  }
  /** An agent that refers to the skill. */
  async refer(id: string, agent: string, ownerUserId: string): Promise<void> {
    await agentFixture(this.db, {
      id: agent,
      name: agent,
      ownerUserId,
      visibility: 'private',
      skills: JSON.stringify([{ kind: 'managed', skillId: id }]),
    } as never)
  }
  async save(id: string, body: Record<string, unknown>, as = who.owner): Promise<void> {
    await this.skills.operations.save.invoke(as, {
      id,
      submission: json({ expectedToken: await this.token(id), ...body }),
    })
  }
  /** Takes the skill's stored bytes of one tree away behind the catalog's back. */
  async loseTree(id: string, tree: 'live' | number): Promise<void> {
    if (this.onDisk) {
      rmSync(join(this.home, 'skills', id, tree === 'live' ? 'files' : `versions/v${tree}`), {
        recursive: true,
      })
      return
    }
    const { skillContentEntries } = tablesOf(this.db)
    const stored = and(
      eq(skillContentEntries.skillId, id),
      eq(skillContentEntries.tree, tree === 'live' ? LIVE_TREE : versionTree(tree)),
    )
    if ((await this.db.select().from(skillContentEntries).where(stored)).length === 0)
      throw new Error(`no rows of ${id} ${tree}`)
    await this.db.delete(skillContentEntries).where(stored)
  }
  /** The directory of one tree on the disk. */
  directory(id: string, tree: 'live' | number): string {
    return join(this.home, 'skills', id, tree === 'live' ? 'files' : `versions/v${tree}/files`)
  }
  later(ms: number): void {
    state.clock += ms
  }
}

const tokenOf = (id: string, version: number, meta: number): string =>
  Buffer.from(JSON.stringify([id, version, meta]), 'utf8').toString('base64url')
const skillMd = (name: string, description: string, body = `# ${name}\n\nfirst\n`): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
function zip(files: Readonly<Record<string, string | Uint8Array>>) {
  return {
    encoding: 'base64' as const,
    content: Buffer.from(
      encodeZip(
        Object.entries(files).map(([path, content]) => ({
          path,
          bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content,
        })),
      ),
    ).toString('base64'),
  }
}

// ---------------------------------------------------------------- the operations, as a transport calls them
const create = (w: World, as: SkillOperationContext, body: unknown) =>
  w.skills.operations.create.invoke(as, { submission: json(body) })
const save = (w: World, as: SkillOperationContext, id: string, body: unknown) =>
  w.skills.operations.save.invoke(as, { id, submission: json(body) })
const remove = (w: World, as: SkillOperationContext, id: string, body: unknown) =>
  w.skills.operations.delete.invoke(as, { id, submission: json(body) })
const content = (w: World, as: SkillOperationContext, id: string) =>
  w.skills.operations.content.invoke(as, { id })
const listFiles = (w: World, as: SkillOperationContext, id: string) =>
  w.skills.operations.listFiles.invoke(as, { id })
const readFile = (w: World, as: SkillOperationContext, id: string, path: string) =>
  w.skills.operations.readFile.invoke(as, { id, path })
const writeFile = (w: World, as: SkillOperationContext, id: string, path: string, body: unknown) =>
  w.skills.operations.writeFile.invoke(as, { id, path, submission: json(body) })
const deleteFile = (
  w: World,
  as: SkillOperationContext,
  id: string,
  path: string,
  expectedToken?: string,
  body: unknown = '',
) =>
  w.skills.operations.deleteFile.invoke(as, {
    id,
    path,
    ...(expectedToken === undefined ? {} : { expectedToken }),
    submission: json(body),
  })
const listVersions = (w: World, as: SkillOperationContext, id: string) =>
  w.skills.operations.listVersions.invoke(as, { id })
const readVersion = (w: World, as: SkillOperationContext, id: string, version: string) =>
  w.skills.operations.getVersionContent.invoke(as, { id, version })
const compare = (w: World, as: SkillOperationContext, id: string, from: string, to: string) =>
  w.skills.operations.diffVersions.invoke(as, { id, from, to })
const restore = (
  w: World,
  as: SkillOperationContext,
  id: string,
  version: string,
  body: unknown = {},
) => w.skills.operations.restoreVersion.invoke(as, { id, version, submission: json(body) })
type Archive = ReturnType<typeof zip>
const preview = (w: World, as: SkillOperationContext, archive: Archive) =>
  w.skills.zipImport.parse(as, { archive })
const importZip = (
  w: World,
  as: SkillOperationContext,
  archive: Archive,
  decisions: Record<string, unknown>,
) => w.skills.zipImport.commit(as, { archive, decisions: decisions as never })
/** The overwrite decision a preview offers for this skill, with some of it changed. */
async function overwrite(w: World, id: string, changed: Record<string, unknown> = {}) {
  const { skills } = tablesOf(w.db)
  const row = (await w.db.select().from(skills).where(eq(skills.id, id)))[0]!
  return {
    action: 'overwrite',
    skillId: id,
    expectedOwnerUserId: row.ownerUserId,
    expectedVisibility: row.visibility,
    expectedAclRevision: row.aclRevision,
    expectedToken: tokenOf(id, row.contentVersion, row.metaRevision),
    ...changed,
  }
}
/** A new process: nothing verified yet, then the four boot steps in their order. */
async function restart(w: World, label: string): Promise<void> {
  attachSkillBootAvailability(w.db, watchedAvailability())
  await w.layInKeyOrder()
  const boot = w.boot()
  await w.call(`${label}: recover operations`, () => boot.recoverOperations())
  await w.call(`${label}: availability gate`, () => boot.activateAvailabilityGate())
  await w.call(`${label}: reconcile live files`, () => boot.reconcileLiveFiles())
  await w.call(`${label}: re-verify snapshots`, () => boot.reverifySnapshots())
}
async function converge(w: World, label: string): Promise<void> {
  await w.layInKeyOrder()
  await w.call(label, () => w.maintenance().converge({ skill: [] }))
}

// ---------------------------------------------------------------- scenarios
interface Scenario {
  readonly worlds: readonly SkillGoldenWorld[]
  readonly run: (w: World) => Promise<void>
}
const scenarios = new Map<string, Scenario>()
function scenario(
  name: string,
  worlds: readonly SkillGoldenWorld[],
  run: (w: World) => Promise<void>,
): void {
  if (scenarios.has(name)) throw new Error(`two scenarios are called '${name}'`)
  scenarios.set(name, { worlds, run })
}
const EVERYWHERE = SKILL_GOLDEN_WORLDS
const BOTH_STORES = ['files', 'rows'] as const

// ---- create
scenario('create: what is given comes back', BOTH_STORES, async (w) => {
  const full = await w.call('every field', () =>
    create(w, who.owner, {
      name: 'alpha',
      description: 'about alpha',
      bodyMd: '# Alpha\n\ntext\n',
      frontmatterExtra: { license: 'MIT', tags: ['a', 'b'] },
    }),
  )
  state.ids.set(full!.id, '<alpha>')
  const bare = await w.call('the name alone', () => create(w, who.owner, { name: 'bare' }))
  state.ids.set(bare!.id, '<bare>')
  await w.call('the same name under another owner', () =>
    create(w, who.stranger, { name: 'alpha', bodyMd: 'theirs' }),
  )
  await w.call('list as the owner', () => w.skills.operations.list.invoke(who.owner, {}))
  await w.call('list as an administrator', () => w.skills.operations.list.invoke(who.admin, {}))
  await w.call('one of them', () => w.skills.operations.get.invoke(who.owner, { id: full!.id }))
  await w.call('one of them, not visible', () =>
    w.skills.operations.get.invoke(who.reader, { id: full!.id }),
  )
  await w.call('no such skill', () => w.skills.operations.get.invoke(who.owner, { id: 'none' }))
  await w.call('content', () => content(w, who.owner, full!.id))
  await w.call('content of the bare one', () => content(w, who.owner, bare!.id))
  await w.call('its access list', () =>
    w.skills.operations.getAcl.invoke(who.owner, { id: full!.id } as never),
  )
})
scenario('create: refusals', BOTH_STORES, async (w) => {
  await w.seed('taken')
  await w.squat('reserved', OWNER, { reservationState: 'reserving' })
  await w.call('not JSON', () => create(w, who.owner, '{'))
  await w.call('no name', () => create(w, who.owner, { bodyMd: 'x' }))
  await w.call('not a skill name', () => create(w, who.owner, { name: 'no spaces allowed' }))
  await w.call('a name the owner uses', () => create(w, who.owner, { name: 'taken' }))
  await w.call('a name the owner has reserved', () => create(w, who.owner, { name: 'reserved' }))
  w.before('versionContent.stage', async () => void (await w.squat('late', OWNER)))
  await w.call('the name is taken while the files are laid down', () =>
    create(w, who.owner, { name: 'late' }),
  )
})
scenario('create: the content store fails', BOTH_STORES, async (w) => {
  for (const point of ['versionContent.stage', 'versionContent.captureVersion']) {
    w.fail(point)
    await w.call(`at ${point}`, () => create(w, who.owner, { name: 'alpha' }))
  }
  w.fail('versionContent.captureVersion')
  w.fail('versionContent.abort')
  await w.call('and the cleanup fails too', () => create(w, who.owner, { name: 'beta' }))
  await w.call('the name is free, the skill is not', () => create(w, who.owner, { name: 'beta' }))
  w.fail('versionContent.publish')
  await w.call('after the commit', () => create(w, who.owner, { name: 'gamma' }))
  await w.call('listed all the same?', () => w.skills.operations.list.invoke(who.owner, {}))
  await converge(w, 'maintenance picks up what is left')
  await w.call('listed after it', () => w.skills.operations.list.invoke(who.owner, {}))
  await restart(w, 'restart')
  await w.call('listed after the restart', () => w.skills.operations.list.invoke(who.owner, {}))
})

// ---- save
scenario('save: each part on its own', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha', { frontmatterExtra: { license: 'MIT' } })
  await w.call('nothing given', async () =>
    save(w, who.owner, id, { expectedToken: await w.token(id) }),
  )
  await w.call('the same values', async () =>
    save(w, who.owner, id, {
      expectedToken: await w.token(id),
      description: 'about alpha',
      bodyMd: '# alpha\n\nfirst\n',
      frontmatterExtra: { license: 'MIT' },
    }),
  )
  await w.call('the body', async () =>
    save(w, who.owner, id, { expectedToken: await w.token(id), bodyMd: '# alpha\n\nsecond\n' }),
  )
  await w.call('the description', async () =>
    save(w, who.writer, id, { expectedToken: await w.token(id), description: 'other words' }),
  )
  await w.call('the rest of the frontmatter', async () =>
    save(w, who.admin, id, {
      expectedToken: await w.token(id),
      frontmatterExtra: { tags: ['x'] },
    }),
  )
  await w.call('everything', async () =>
    save(w, who.owner, id, {
      expectedToken: await w.token(id),
      description: 'last',
      bodyMd: 'last\n',
      frontmatterExtra: {},
    }),
  )
  await w.call('content', () => content(w, who.reader, id))
  await w.call('versions', () => listVersions(w, who.reader, id))
})
scenario('save: refusals', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const token = await w.token(id)
  const body = { expectedToken: token, bodyMd: 'x\n' }
  await w.call('not JSON', () => save(w, who.owner, id, '{'))
  await w.call('no token', () => save(w, who.owner, id, { bodyMd: 'x\n' }))
  await w.call('no such skill', () => save(w, who.owner, 'none', body))
  await w.call('not visible', () => save(w, who.stranger, id, body))
  await w.call('visible, not editable', () => save(w, who.reader, id, body))
  await w.call('a malformed token', () =>
    save(w, who.owner, id, { ...body, expectedToken: 'nonsense' }),
  )
  await w.call('another version', () =>
    save(w, who.owner, id, { ...body, expectedToken: tokenOf(id, 99, 0) }),
  )
  await w.call('another revision', () =>
    save(w, who.owner, id, { ...body, expectedToken: tokenOf(id, 1, 99) }),
  )
  await w.call('another skill', () =>
    save(w, who.owner, id, { ...body, expectedToken: tokenOf('none', 1, 0) }),
  )
  w.before('versionContent.stage', () => w.change(id, { metaRevision: 5 }))
  await w.call('the description changes while the files are laid down', () =>
    save(w, who.owner, id, body),
  )
  await w.change(id, { metaRevision: 0 })
  w.before('versionContent.stage', () => w.change(id, { ownerUserId: 'u_stranger' }))
  await w.call('the owner changes while the files are laid down', () =>
    save(w, who.owner, id, body),
  )
})
scenario('save: the old text', EVERYWHERE, async (w) => {
  const id = await w.seed('hand')
  await w.storeMain(
    id,
    '---\ndescription: "about hand"\nname: hand\nlicense:   MIT\n---\n# hand\n\nfirst\n',
  )
  /** What a page does that changes nothing: it sends back what it was shown. */
  const unchanged = async (skill: string) => {
    const seen = await w.skills.operations.content.invoke(who.owner, { id: skill })
    return save(w, who.owner, skill, {
      expectedToken: seen.token,
      description: seen.description,
      bodyMd: seen.bodyMd,
    })
  }
  await w.call('says the same, spelled differently: its bytes stay', () => unchanged(id))
  const marked = `\uFEFF---\nname: marked\ndescription: about marked\nallowed-tools: Read\n---\n# marked\n\nfirst\n`
  const bom = await w.seed('marked')
  await w.storeMain(bom, marked)
  await w.call('begins with a byte order mark', () => content(w, who.owner, bom))
  await w.call('begins with one, and nothing is given', async () =>
    save(w, who.owner, bom, { expectedToken: await w.token(bom) }),
  )
  await w.storeMain(bom, marked)
  await w.call('begins with one, and nothing changes', () => unchanged(bom))
  await w.storeMain(bom, marked)
  await w.call('begins with one, and the body changes', async () =>
    save(w, who.owner, bom, { expectedToken: await w.token(bom), bodyMd: 'other\n' }),
  )
  await w.call('and what is left of it', () => content(w, who.owner, bom))
  await w.storeMain(bom, marked)
  await w.call('begins with one, and an archive is imported over it', async () =>
    importZip(w, who.owner, zip({ 'marked/SKILL.md': skillMd('marked', 'new words') }), {
      marked: await overwrite(w, bom),
    }),
  )
  await w.call('and what the import left', () => content(w, who.owner, bom))
  await w.storeMain(bom, marked)
  await w.call(
    'begins with one, and an archive with the same words is imported over it',
    async () =>
      importZip(w, who.owner, zip({ 'marked/SKILL.md': marked.slice(1) }), {
        marked: await overwrite(w, bom),
      }),
  )
  const crlf = await w.seed('crlf')
  await w.storeMain(crlf, '---\r\nname: crlf\r\ndescription: about crlf\r\n---\r\nline\r\n')
  await w.call('has Windows line ends, and nothing changes', () => unchanged(crlf))
  const token = await w.token(id)
  w.after('content.readMain', () => w.save(id, { bodyMd: 'theirs\n' }))
  await w.call('is replaced by somebody else while it is read', () =>
    save(w, who.owner, id, { expectedToken: token, bodyMd: 'mine\n' }),
  )
  w.fail('content.readMain')
  await w.call('cannot be read, and an archive is imported over it', async () =>
    importZip(w, who.owner, zip({ 'hand/SKILL.md': skillMd('hand', 'new words') }), {
      hand: await overwrite(w, id),
    }),
  )
  w.fail('content.readMain')
  await w.call('cannot be read', async () =>
    save(w, who.owner, id, { expectedToken: await w.token(id), bodyMd: 'x\n' }),
  )
})
scenario('save: the content store fails', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const edit = async (text: string) =>
    save(w, who.owner, id, { expectedToken: await w.token(id), bodyMd: text })
  for (const point of [
    'versionContent.stage',
    'versionContent.discardStage',
    'versionContent.captureVersion',
  ]) {
    w.fail(point)
    await w.call(`at ${point}`, () =>
      edit(point.endsWith('discardStage') ? '# alpha\n\nfirst\n' : `${point}\n`),
    )
  }
  w.fail('versionContent.publish')
  await w.call('after the commit', () => edit('second\n'))
  await w.call('what a reader sees then', () => content(w, who.reader, id))
  await w.call('who may write then', () => edit('third\n'))
  await converge(w, 'maintenance publishes it')
  await w.call('what a reader sees after that', () => content(w, who.reader, id))
  w.fail('versionContent.captureVersion')
  w.fail('versionContent.abort')
  await w.call('and the cleanup fails too', () => edit('fourth\n'))
  await w.call('who may write after that', () => edit('fifth\n'))
  await restart(w, 'restart')
  await w.call('and after the restart', () => edit('sixth\n'))
})
scenario('save: deleted by somebody else right after the commit', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const token = await w.token(id)
  w.after('versionContent.publish', () => w.drop(id))
  await w.call('a save', () => save(w, who.owner, id, { expectedToken: token, bodyMd: 'x\n' }))
  const other = await w.seed('beta')
  w.after('versionContent.publish', () => w.drop(other))
  await w.call('a file written', () => writeFile(w, who.owner, other, 'a.md', { content: 'a' }))
  const third = await w.seed('gamma', {}, { 'a.md': 'a' })
  w.after('versionContent.publish', () => w.drop(third))
  await w.call('a file deleted', () => deleteFile(w, who.owner, third, 'a.md'))
  const fourth = await w.seed('delta')
  w.after('versionContent.publish', () => w.drop(fourth))
  await w.call('a version restored', () => restore(w, who.owner, fourth, '1'))
  const fifth = await w.seed('epsilon')
  const decision = await overwrite(w, fifth)
  w.after('versionContent.publish', () => w.drop(fifth))
  await w.call('an import over it', () =>
    importZip(w, who.owner, zip({ 'epsilon/SKILL.md': skillMd('epsilon', 'new words') }), {
      epsilon: decision,
    }),
  )
})

// ---- files
scenario('files: written, read and deleted', EVERYWHERE, async (w) => {
  const id = await w.seed(
    'alpha',
    {},
    { 'docs/a.md': 'a\n', 'docs/b.md': 'b\n', 'bin/tool': new Uint8Array([0, 159, 146, 150]) },
  )
  await w.call('listed', () => listFiles(w, who.reader, id))
  await w.call('read', () => readFile(w, who.reader, id, 'docs/a.md'))
  await w.call('read, not text', () => readFile(w, who.reader, id, 'bin/tool'))
  await w.call('a new file', () => writeFile(w, who.writer, id, 'notes/new.md', { content: 'n\n' }))
  await w.call('over an old one, with the token', async () =>
    writeFile(w, who.owner, id, 'docs/a.md', {
      content: 'a2\n',
      expectedToken: await w.token(id),
    }),
  )
  await w.call('what is there already', () =>
    writeFile(w, who.owner, id, 'docs/a.md', { content: 'a2\n' }),
  )
  await w.call('one deleted', async () =>
    deleteFile(w, who.owner, id, 'docs/a.md', await w.token(id)),
  )
  await w.call('a directory deleted', () => deleteFile(w, who.writer, id, 'docs'))
  await w.call('listed again', () => listFiles(w, who.reader, id))
  await w.call('content', () => content(w, who.reader, id))
})
scenario('files: every kind of path', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const text = { content: 'x\n' }
  for (const path of [
    '',
    'none.md',
    'docs',
    './docs/a.md',
    'docs//a.md',
    '../a.md',
    '/a.md',
    'docs/a.md/b.md',
  ]) {
    await w.call(`read '${path}'`, () => readFile(w, who.reader, id, path))
    await w.call(`write '${path}'`, () => writeFile(w, who.owner, id, path, text))
    await w.call(`delete '${path}'`, () => deleteFile(w, who.owner, id, path))
  }
  for (const path of ['SKILL.md', 'skill.md', './SKILL.md', 'docs/../SKILL.md']) {
    await w.call(`write '${path}'`, () => writeFile(w, who.owner, id, path, text))
    await w.call(`delete '${path}'`, () => deleteFile(w, who.owner, id, path))
  }
})
scenario('files: refusals', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const text = { content: 'x\n' }
  await w.call('write, not JSON', () => writeFile(w, who.owner, id, 'a.md', '{'))
  await w.call('write, no content', () => writeFile(w, who.owner, id, 'a.md', {}))
  await w.call('write, no such skill', () => writeFile(w, who.owner, 'none', 'a.md', text))
  await w.call('write, not visible', () => writeFile(w, who.stranger, id, 'a.md', text))
  await w.call('write, not editable', () => writeFile(w, who.reader, id, 'a.md', text))
  await w.call('write, a malformed token', () =>
    writeFile(w, who.owner, id, 'a.md', { ...text, expectedToken: 'nonsense' }),
  )
  await w.call('write, another version', () =>
    writeFile(w, who.owner, id, 'a.md', { ...text, expectedToken: tokenOf(id, 99, 0) }),
  )
  await w.call('delete, not JSON', () => deleteFile(w, who.owner, id, 'docs/a.md', undefined, '{'))
  await w.call('delete, no such skill', () => deleteFile(w, who.owner, 'none', 'docs/a.md'))
  await w.call('delete, not visible', () => deleteFile(w, who.stranger, id, 'docs/a.md'))
  await w.call('delete, not editable', () => deleteFile(w, who.reader, id, 'docs/a.md'))
  await w.call('delete, a malformed token', () =>
    deleteFile(w, who.owner, id, 'docs/a.md', 'nonsense'),
  )
  await w.call('delete, another version', () =>
    deleteFile(w, who.owner, id, 'docs/a.md', tokenOf(id, 99, 0)),
  )
  await w.call('list, not visible', () => listFiles(w, who.stranger, id))
  await w.call('read, not visible', () => readFile(w, who.stranger, id, 'docs/a.md'))
  await w.call('content, not visible', () => content(w, who.stranger, id))
})
scenario('files: somebody else saves first', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n', 'docs/b.md': 'b\n' })
  const other = () => w.save(id, { bodyMd: `${state.drawn}\n` })
  w.after('liveFiles.has', other)
  await w.call('a file deleted without one', () => deleteFile(w, who.owner, id, 'docs/a.md'))
  const newer = await w.token(id)
  w.after('liveFiles.has', other)
  await w.call('a file deleted with one', () => deleteFile(w, who.owner, id, 'docs/b.md', newer))
  w.after('liveFiles.has', async () => void (await deleteFile(w, who.owner, id, 'docs/b.md')))
  await w.call('a file somebody else deletes first', () =>
    deleteFile(w, who.owner, id, 'docs/b.md'),
  )
})
scenario('files: SKILL.md under another name', ['files'], async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const live = w.directory(id, 'live')
  symlinkSync('SKILL.md', join(live, 'alias.md'))
  symlinkSync('docs', join(live, 'linked'))
  await w.call('write through the link', () =>
    writeFile(w, who.owner, id, 'alias.md', { content: 'x' }),
  )
  await w.call('delete the link', () => deleteFile(w, who.owner, id, 'alias.md'))
  await w.call('write below a linked directory', () =>
    writeFile(w, who.owner, id, 'linked/b.md', { content: 'x' }),
  )
  await w.call('list', () => listFiles(w, who.owner, id))
})

// ---- delete
scenario('delete: the skill and its content go', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  await w.save(id, { bodyMd: 'second\n' })
  await w.call('by its owner', async () =>
    remove(w, who.owner, id, {
      confirm: 'alpha',
      expectedToken: await w.token(id),
      expectedAclRevision: 0,
    }),
  )
  await w.call('its content then', () => content(w, who.owner, id))
  const other = await w.seed('beta')
  await w.call('by an administrator', async () =>
    remove(w, who.admin, other, {
      confirm: 'beta',
      expectedToken: await w.token(other),
      expectedAclRevision: 0,
    }),
  )
  await w.call('the name is free again', () => create(w, who.owner, { name: 'alpha' }))
})
scenario('delete: refusals', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const good = { confirm: 'alpha', expectedToken: await w.token(id), expectedAclRevision: 0 }
  await w.call('no such skill', () => remove(w, who.owner, 'none', good))
  await w.call('not visible', () => remove(w, who.stranger, id, good))
  await w.call('writable, not governed', () => remove(w, who.writer, id, good))
  await w.call('not JSON', () => remove(w, who.owner, id, '{'))
  await w.call('nothing typed', () => remove(w, who.owner, id, { ...good, confirm: undefined }))
  await w.call('another name typed', () => remove(w, who.owner, id, { ...good, confirm: 'Alpha' }))
  await w.call('no token', () => remove(w, who.owner, id, { confirm: 'alpha' }))
  await w.call('a malformed token', () =>
    remove(w, who.owner, id, { ...good, expectedToken: 'nonsense' }),
  )
  await w.call('another version', () =>
    remove(w, who.owner, id, { ...good, expectedToken: tokenOf(id, 99, 0) }),
  )
  await w.call('another access revision', () =>
    remove(w, who.owner, id, { ...good, expectedAclRevision: 7 }),
  )
  await w.refer(id, 'mine', OWNER)
  await w.call('an agent of the caller refers to it', () => remove(w, who.owner, id, good))
  await w.refer(id, 'theirs', 'u_stranger')
  await w.call('and one the caller cannot see', () => remove(w, who.owner, id, good))
  await w.call('an administrator sees both', () => remove(w, who.admin, id, good))
})
scenario('delete: in between', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const good = { confirm: 'alpha', expectedToken: await w.token(id), expectedAclRevision: 0 }
  w.after('deletionContent.stage', () => w.refer(id, 'late', OWNER))
  await w.call('an agent starts to refer to it', () => remove(w, who.owner, id, good))
  await w.call('its content is back', () => content(w, who.owner, id))
  const second = await w.seed('beta')
  const other = { confirm: 'beta', expectedToken: await w.token(second), expectedAclRevision: 0 }
  w.after('deletionContent.stage', () => w.change(second, { aclRevision: 3 }))
  await w.call('its access changes', () => remove(w, who.owner, second, other))
  w.fail('deletionContent.stage')
  await w.call('the files cannot be moved', async () =>
    remove(w, who.owner, second, { ...other, expectedAclRevision: 3 }),
  )
  w.after('deletionContent.stage', () => {
    throw new Error('injected: after deletionContent.stage')
  })
  w.fail('deletionContent.rollback')
  await w.call('nor moved back', () =>
    remove(w, who.owner, second, { ...other, expectedAclRevision: 3 }),
  )
  await w.call('it is busy then', () => save(w, who.owner, second, { ...other, bodyMd: 'x' }))
  await converge(w, 'maintenance moves them back')
  await w.call('its content then', () => content(w, who.owner, second))
  w.fail('deletionContent.discard')
  await w.call('the files stay behind after the commit', () =>
    remove(w, who.owner, second, { ...other, expectedAclRevision: 3 }),
  )
  await converge(w, 'maintenance takes them away')
})

// ---- versions
scenario('versions: listed, read, compared and restored', EVERYWHERE, async (w) => {
  const id = await w.seed(
    'alpha',
    {},
    { 'a.md': 'one\ntwo\n', 'gone.md': 'g\n', bin: new Uint8Array([0, 1, 255]) },
  )
  await writeFile(w, who.owner, id, 'a.md', { content: 'one\nthree\n' })
  await deleteFile(w, who.owner, id, 'gone.md')
  await writeFile(w, who.owner, id, 'new.md', { content: 'n\n' })
  await w.save(id, { description: 'other words', bodyMd: '# alpha\n\nlast\n' })
  await w.call('listed', () => listVersions(w, who.reader, id))
  await w.call('the first', () => readVersion(w, who.reader, id, '1'))
  await w.call('the last', () => readVersion(w, who.reader, id, '5'))
  await w.call('first against last', () => compare(w, who.reader, id, '1', '5'))
  await w.call('last against first', () => compare(w, who.reader, id, '5', '1'))
  await w.call('one against itself', () => compare(w, who.reader, id, '2', '2'))
  await w.call('back to the first', async () =>
    restore(w, who.owner, id, '1', { reason: 'better', expectedToken: await w.token(id) }),
  )
  await w.call('to the current one', () => restore(w, who.writer, id, '6'))
  await w.call('content', () => content(w, who.reader, id))
  await w.call('files', () => listFiles(w, who.reader, id))
  await w.call('listed again', () => listVersions(w, who.reader, id))
})
scenario('versions: refusals', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  for (const version of ['', '0', '1.5', 'one', '9']) {
    await w.call(`read '${version}'`, () => readVersion(w, who.reader, id, version))
    await w.call(`restore '${version}'`, () => restore(w, who.owner, id, version))
    await w.call(`compare '${version}' with 1`, () => compare(w, who.reader, id, version, '1'))
    await w.call(`compare 1 with '${version}'`, () => compare(w, who.reader, id, '1', version))
  }
  await w.call('list, not visible', () => listVersions(w, who.stranger, id))
  await w.call('read, not visible', () => readVersion(w, who.stranger, id, '1'))
  await w.call('compare, not visible', () => compare(w, who.stranger, id, '1', '1'))
  await w.call('restore, not visible', () => restore(w, who.stranger, id, '1'))
  await w.call('restore, not editable', () => restore(w, who.reader, id, '1'))
  await w.call('restore, a reason that is no text', () =>
    restore(w, who.owner, id, '1', { reason: 5 }),
  )
  await w.call('restore, a malformed token', () =>
    restore(w, who.owner, id, '1', { expectedToken: 'nonsense' }),
  )
  await w.call('restore, another version', () =>
    restore(w, who.owner, id, '1', { expectedToken: tokenOf(id, 99, 0) }),
  )
  await w.loseTree(id, 1)
  await w.call('read, its files are gone', () => readVersion(w, who.reader, id, '1'))
  await w.call('compare, its files are gone', () => compare(w, who.reader, id, '1', '1'))
  await w.call('restore, its files are gone', () => restore(w, who.owner, id, '1'))
  await w.call('content, its files are gone', () => content(w, who.reader, id))
})
scenario('versions: a restore takes fused memories back', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  await w.save(id, { bodyMd: 'second\n' })
  await w.save(id, { bodyMd: 'third\n' })
  const { memories } = tablesOf(w.db)
  for (const [memory, version] of [
    ['m_1', 1],
    ['m_2', 2],
    ['m_3', 3],
  ] as const)
    await insertOne(w.db, memories, {
      id: memory,
      scopeType: 'global',
      title: memory,
      bodyMd: memory,
      status: 'fused',
      sourceKind: 'manual',
      fusedIntoSkillId: id,
      fusedIntoSkill: 'alpha',
      fusedIntoSkillVersion: version,
      fusedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    } as never)
  await w.call('back to the first', () => restore(w, who.owner, id, '1'))
  await w.call('nothing left to take back', () => restore(w, who.owner, id, '1'))
})

// ---- archives
const ARCHIVE = {
  'alpha/SKILL.md': skillMd('alpha', 'new words', '# alpha\n\nfrom the archive\n'),
  'alpha/docs/a.md': 'a\n',
  'alpha/bin/tool': new Uint8Array([0, 159, 146, 150]),
  'beta/SKILL.md': skillMd('beta', 'about beta'),
  'gamma/SKILL.md': '---\nname: gamma\n---\nno description\n',
  'delta/SKILL.md': 'no frontmatter\n',
  'loose.md': 'belongs to no skill\n',
}
scenario('archive: what a preview says', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha')
  await w.call('one of them exists already', () => preview(w, who.owner, zip(ARCHIVE)))
  await w.call('to somebody who may write it', () => preview(w, who.writer, zip(ARCHIVE)))
  await w.call('to somebody who may read it', () => preview(w, who.reader, zip(ARCHIVE)))
  await w.call('to an administrator', () => preview(w, who.admin, zip(ARCHIVE)))
  await create(w, who.writer, { name: 'alpha' })
  await w.call('two owners use the name', () => preview(w, who.writer, zip(ARCHIVE)))
  await w.change(id, { versionState: 'quarantined' })
  await w.call('it is quarantined', () => preview(w, who.owner, zip(ARCHIVE)))
  await w.call('nothing in it', () => preview(w, who.owner, zip({ 'a.txt': 'a' })))
  await w.call('not an archive', () =>
    preview(w, who.owner, {
      encoding: 'base64',
      content: Buffer.from('plain text').toString('base64'),
    }),
  )
  await w.call('not base64', () =>
    preview(w, who.owner, { encoding: 'base64', content: '?not base64?' }),
  )
})
scenario('archive: each decision', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha')
  const decision = await overwrite(w, id)
  await w.call('one written over, one new, one renamed, one skipped, one left out', () =>
    importZip(w, who.owner, zip({ ...ARCHIVE, 'epsilon/SKILL.md': skillMd('epsilon', 'e') }), {
      alpha: decision,
      beta: { action: 'import' },
      gamma: { action: 'rename', newName: 'gamma-two' },
      delta: { action: 'skip' },
      'not-in-it': { action: 'import' },
    }),
  )
  await w.call('content of the one written over', () => content(w, who.reader, id))
  await w.call('the same archive again changes nothing', async () =>
    importZip(w, who.owner, zip({ 'alpha/SKILL.md': ARCHIVE['alpha/SKILL.md'] }), {
      alpha: await overwrite(w, id),
    }),
  )
  await w.call('and with the same files not at all', async () =>
    importZip(
      w,
      who.owner,
      zip({
        'alpha/SKILL.md': ARCHIVE['alpha/SKILL.md'],
      }),
      { alpha: await overwrite(w, id) },
    ),
  )
  await w.call('not an archive', () =>
    importZip(
      w,
      who.owner,
      { encoding: 'base64', content: Buffer.from('plain text').toString('base64') },
      {},
    ),
  )
})
scenario('archive: what is refused, one by one', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const archive = zip({
    'alpha/SKILL.md': skillMd('alpha', 'new words'),
    'beta/SKILL.md': skillMd('beta', 'about beta'),
    'gamma/SKILL.md': skillMd('gamma', 'about gamma'),
  })
  await w.call('a name that is none, a name used twice in one import', () =>
    importZip(w, who.owner, archive, {
      alpha: { action: 'rename', newName: 'not a name' },
      beta: { action: 'rename', newName: 'same' },
      gamma: { action: 'rename', newName: 'same' },
    }),
  )
  await w.squat('held', OWNER, { versionState: 'quarantined' })
  await w.call('names the owner uses', () =>
    importZip(w, who.owner, archive, {
      alpha: { action: 'import' },
      beta: { action: 'rename', newName: 'held' },
    }),
  )
  const over = async (label: string, as: SkillOperationContext, changed: Record<string, unknown>) =>
    w.call(label, async () => importZip(w, as, archive, { alpha: await overwrite(w, id, changed) }))
  await over('no such skill', who.owner, { skillId: 'none' })
  await over('not visible', who.stranger, {})
  await over('visible, not editable', who.reader, {})
  await over('another owner expected', who.owner, { expectedOwnerUserId: 'u_stranger' })
  await over('another visibility expected', who.owner, { expectedVisibility: 'public' })
  await over('another access revision expected', who.owner, { expectedAclRevision: 7 })
  await over('a malformed token', who.owner, { expectedToken: 'nonsense' })
  await over('another version', who.owner, { expectedToken: tokenOf(id, 99, 0) })
  await w.change(id, { name: 'renamed' })
  await over('it has another name now', who.owner, {})
  await w.change(id, { name: 'alpha', versionState: 'quarantined' })
  await over('it is quarantined', who.owner, {})
})
scenario('archive: one of them fails', BOTH_STORES, async (w) => {
  const id = await w.seed('beta')
  const archive = zip({
    'alpha/SKILL.md': skillMd('alpha', 'about alpha'),
    'beta/SKILL.md': skillMd('beta', 'new words'),
    'gamma/SKILL.md': skillMd('gamma', 'about gamma'),
  })
  w.fail('versionContent.stage')
  await w.call('the first cannot be laid down', async () =>
    importZip(w, who.owner, archive, {
      alpha: { action: 'import' },
      beta: await overwrite(w, id),
      gamma: { action: 'rename', newName: 'alpha' },
    }),
  )
  w.before('versionContent.stage', async () => void (await w.squat('delta', OWNER)))
  await w.call('the name is taken while the files are laid down', () =>
    importZip(w, who.owner, zip({ 'delta/SKILL.md': skillMd('delta', 'd') }), {
      delta: { action: 'import' },
    }),
  )
  const decision = await overwrite(w, id)
  w.before('versionContent.stage', () => w.change(id, { aclRevision: 4 }))
  await w.call('the target changes while the files are laid down', () =>
    importZip(w, who.owner, zip({ 'beta/SKILL.md': skillMd('beta', 'newer words') }), {
      beta: decision,
    }),
  )
  const second = await w.seed('epsilon')
  const both = { beta: await overwrite(w, id), epsilon: await overwrite(w, second) }
  w.before('versionContent.stage', () => w.save(second, { bodyMd: 'theirs\n' }))
  await w.call('the second target is saved while the first is laid down', () =>
    importZip(
      w,
      who.owner,
      zip({
        'beta/SKILL.md': skillMd('beta', 'both words'),
        'epsilon/SKILL.md': skillMd('epsilon', 'both words'),
      }),
      both,
    ),
  )
  w.fail('versionContent.publish')
  await w.call('after the commit', async () =>
    importZip(w, who.owner, zip({ 'beta/SKILL.md': skillMd('beta', 'newest words') }), {
      beta: await overwrite(w, id),
    }),
  )
  await w.call('listed then', () => w.skills.operations.list.invoke(who.owner, {}))
})

// ---- boot and maintenance
scenario('boot: nothing to do, and healthy skills', EVERYWHERE, async (w) => {
  await restart(w, 'empty')
  await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const beta = await w.seed('beta')
  await w.save(beta, { bodyMd: 'second\n' })
  await restart(w, 'two skills')
  await w.call('listed', () => w.skills.operations.list.invoke(who.owner, {}))
})
scenario('boot: a skill whose files are not what the rows say', BOTH_STORES, async (w) => {
  const live = await w.seed('live-gone')
  await w.loseTree(live, 'live')
  const version = await w.seed('version-gone')
  await w.loseTree(version, 1)
  const both = await w.seed('both-gone')
  await w.loseTree(both, 'live')
  await w.loseTree(both, 1)
  const unhashed = await w.seed('no-digest')
  const { skillVersions } = tablesOf(w.db)
  await w.db
    .update(skillVersions)
    .set({ contentHash: null })
    .where(eq(skillVersions.skillId, unhashed))
  const hole = await w.seed('a-version-missing')
  await w.save(hole, { bodyMd: 'second\n' })
  await w.db
    .delete(skillVersions)
    .where(and(eq(skillVersions.skillId, hole), eq(skillVersions.versionIndex, 1)))
  const ahead = await w.seed('ahead')
  await w.change(ahead, { contentVersion: 2 })
  const old = await w.seed('never-verified')
  await w.change(old, { versionState: 'legacy-unbackfilled' })
  const reserving = await w.seed('reserving')
  await w.change(reserving, { reservationState: 'reserving' })
  if (w.onDisk) {
    const changed = await w.seed('changed')
    writeFileSync(join(w.directory(changed, 1), 'SKILL.md'), 'other bytes\n')
    const extra = await w.seed('live-edited')
    writeFileSync(join(w.directory(extra, 'live'), 'SKILL.md'), 'edited by hand\n')
    const linked = await w.seed('linked')
    symlinkSync('SKILL.md', join(w.directory(linked, 1), 'link.md'))
  }
  await restart(w, 'first restart')
  await w.call('listed', () => w.skills.operations.list.invoke(who.owner, {}))
  await w.call('content of a quarantined one', () => content(w, who.owner, version))
  await w.call('a save on it', async () =>
    save(w, who.owner, version, { expectedToken: await w.token(version), bodyMd: 'x\n' }),
  )
  await restart(w, 'second restart')
  await w.call('listed again', () => w.skills.operations.list.invoke(who.owner, {}))
})
scenario('boot: someone writes while a snapshot is checked', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  const newProcess = () => {
    attachSkillBootAvailability(w.db, watchedAvailability())
    const boot = w.boot()
    boot.activateAvailabilityGate()
    return boot
  }
  const inBetween = (run: () => Promise<void>) => w.after('snapshotInspector.inspect', run)
  // The gate is closed to everybody who comes through the catalog; a fusion of the process before is still writing.
  const fused = (text: string) => () => w.storeMain(id, skillMd('alpha', text))
  let boot = newProcess()
  inBetween(fused('second'))
  await w.call('a new version is checked in its turn', () => boot.reverifySnapshots())
  boot = newProcess()
  for (let time = 1; time <= 8; time++) inBetween(fused(`again ${time}`))
  await w.call('and is left for later when they do not stop', () => boot.reverifySnapshots())
  if (w.onDisk) writeFileSync(join(w.directory(id, 1), 'SKILL.md'), 'other bytes\n')
  else await w.loseTree(id, 1)
  boot = newProcess()
  inBetween(fused('last'))
  await w.call('a new version does not mend a damaged old one', () => boot.reverifySnapshots())
  const gone = await w.seed('beta')
  boot = newProcess()
  await w.drop(id)
  inBetween(() => w.drop(gone))
  await w.call('it is deleted', () => boot.reverifySnapshots())
})
scenario('boot: what a crash leaves', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const token = await w.token(id)
  await w.crash('a save, before the files are laid down', 'before', 'versionContent.stage', () =>
    save(w, who.owner, id, { expectedToken: token, bodyMd: 'second\n' }),
  )
  await w.call('another save finds it busy', () =>
    save(w, who.owner, id, { expectedToken: token, bodyMd: 'third\n' }),
  )
  const beta = await w.seed('beta')
  const betaToken = await w.token(beta)
  await w.crash('a save, before its publication', 'before', 'versionContent.publish', () =>
    save(w, who.owner, beta, { expectedToken: betaToken, bodyMd: 'second\n' }),
  )
  const gamma = await w.seed('gamma')
  const gammaToken = await w.token(gamma)
  await w.crash('a deletion, after the files are moved', 'after', 'deletionContent.stage', () =>
    remove(w, who.owner, gamma, {
      confirm: 'gamma',
      expectedToken: gammaToken,
      expectedAclRevision: 0,
    }),
  )
  const delta = await w.seed('delta')
  const deltaToken = await w.token(delta)
  await w.crash('a deletion, after its commit', 'before', 'deletionContent.discard', () =>
    remove(w, who.owner, delta, {
      confirm: 'delta',
      expectedToken: deltaToken,
      expectedAclRevision: 0,
    }),
  )
  await w.crash(
    'a creation, before its version is kept',
    'before',
    'versionContent.captureVersion',
    () => create(w, who.owner, { name: 'epsilon' }),
  )
  await restart(w, 'restart within the lease')
  w.later(120_000)
  await converge(w, 'maintenance after the lease')
  await converge(w, 'maintenance again')
  await restart(w, 'restart after it')
  await w.call('listed', () => w.skills.operations.list.invoke(who.owner, {}))
  await w.call('content of the first', () => content(w, who.owner, id))
  await w.call('content of the second', () => content(w, who.owner, beta))
})
scenario('boot: operations of an older release', BOTH_STORES, async (w) => {
  const plant = async (
    skillId: string,
    kind: 'reserve' | 'delete' | 'version-write' | 'migrate',
    phase: string,
    row: Record<string, unknown> = {},
  ): Promise<string> => {
    const { skillOperations } = tablesOf(w.db)
    return databaseSessionFor(w.db).transaction(async (tx) => {
      const opId = await plantSkillOperation(tx, {
        skillId,
        kind,
        preconditionJson: JSON.stringify({ skillId }),
      })
      if (phase !== 'intent') await advancePhase(tx, opId, phase as never)
      if (Object.keys(row).length > 0)
        await tx.update(skillOperations).set(row).where(eq(skillOperations.opId, opId))
      return opId
    })
  }
  const reserved = await w.seed('reserved')
  await w.change(reserved, { reservationState: 'reserving', contentVersion: 0 })
  const { skillVersions } = tablesOf(w.db)
  await w.db.delete(skillVersions).where(eq(skillVersions.skillId, reserved))
  await plant(reserved, 'reserve', 'intent')
  await restart(w, 'a reservation that never got its files')
  const published = await w.seed('published')
  await plant(published, 'reserve', 'db-committed')
  await restart(w, 'a reservation that was committed')
  const kept = await w.seed('kept')
  await plant(kept, 'delete', 'intent')
  await restart(w, 'a deletion that never began')
  const odd = await w.seed('odd')
  await plant(odd, 'delete', 'fs-versioned')
  await restart(w, 'a phase its kind does not have')
  const wrong = await w.seed('wrong')
  await plant(wrong, 'version-write', 'fs-staged', { targetVersion: 9 })
  await w.call('a version write that does not fit its skill', () => w.boot().recoverOperations())
  await w.drop(wrong)
  await w.call('a version write whose skill is gone', () => w.boot().recoverOperations())
})
scenario('boot: an old record that only a conversion settles', BOTH_STORES, async (w) => {
  const id = await w.seed('alpha')
  await databaseSessionFor(w.db).transaction((tx) =>
    plantSkillOperation(tx, {
      skillId: id,
      kind: 'migrate',
      preconditionJson: JSON.stringify({ skillId: id }),
    }),
  )
  await w.call('a migration', () => w.boot().recoverOperations())
  await w.call('the skill is busy', async () =>
    save(w, who.owner, id, { expectedToken: await w.token(id), bodyMd: 'x\n' }),
  )
})

// ---- the fusion participant
scenario('fusion: a whole tree becomes the next version', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n' })
  const bytes = (text: string) => new TextEncoder().encode(text)
  const fusion = w.fusion()
  const candidateId = '01J0CAND000000000000000000'
  state.ids.set(candidateId, '<candidate>')
  const files = [
    { path: 'SKILL.md', content: bytes(skillMd('alpha', 'fused words')) },
    { path: 'docs/b.md', content: bytes('b\n') },
  ]
  const request = {
    skillId: id,
    versionSource: 'fusion' as const,
    summary: 'fused',
    fusionId: 'f_1',
    authorUserId: OWNER,
    now: 1,
  }
  await w.call('the tree of a version', () => fusion.readVersionTree({ skillId: id, version: 1 }))
  await w.call('of one that is not there', () =>
    fusion.readVersionTree({ skillId: id, version: 9 }),
  )
  await w.call('a candidate is kept', () =>
    fusion.captureCandidate({ skillId: id, candidateId, files }),
  )
  await w.call('and read', () => fusion.readCandidate({ skillId: id, candidateId }))
  await w.call('and becomes a version', () =>
    fusion.applyVersion({
      ...request,
      source: { kind: 'candidate', candidateId },
      expectedVersion: 1,
      cleanupCandidateId: candidateId,
    }),
  )
  await w.call('it is gone then', () => fusion.readCandidate({ skillId: id, candidateId }))
  await w.call('a candidate that is not there', () =>
    fusion.applyVersion({ ...request, source: { kind: 'candidate', candidateId } }),
  )
  await w.call('files given directly, with checks around the write', () =>
    fusion.applyVersion({ ...request, source: { kind: 'tree', files } }, () => ({
      before: () => note('the caller checks first'),
      after: (version) => note('the caller notes the version', version),
    })),
  )
  await w.call('the version has moved on', () =>
    fusion.applyVersion({ ...request, source: { kind: 'tree', files }, expectedVersion: 1 }),
  )
  await w.call('no SKILL.md', () =>
    fusion.applyVersion({ ...request, source: { kind: 'tree', files: [files[1]!] } }),
  )
  await w.call('SKILL.md is not text', () =>
    fusion.applyVersion({
      ...request,
      source: {
        kind: 'tree',
        files: [{ path: 'SKILL.md', content: new Uint8Array([255, 254, 0]) }],
      },
    }),
  )
  await w.call('a candidate kept and given up', async () => {
    await fusion.captureCandidate({ skillId: id, candidateId, files })
    await fusion.discardCandidate({ skillId: id, candidateId })
  })
})

// ---- the packages
scenario('package: the files of a skill', EVERYWHERE, async (w) => {
  const id = await w.seed('alpha', {}, { 'docs/a.md': 'a\n', 'bin/tool': new Uint8Array([0, 255]) })
  const readers =
    w.kind === 'rows'
      ? { daemon: databaseContentModule.createDatabaseSkillContent({ db: w.db }).packageContent }
      : {
          daemon: filePackage.createFileSkillPackageContentReader(w.home, w.db),
          command: filePackage.createFileSkillPackageContentReader(w.home, w.db),
        }
  const read = async (when: string) => {
    for (const [by, skillPackageContent] of Object.entries(readers))
      await w.call(`${when}, read by the ${by}`, () =>
        composeResourcePackageReads({
          db: w.db,
          accounts: createAccountDirectoryReads,
          skillPackageContent,
          capabilityTemplates: {} as never,
        }).readSkillTree(id),
      )
  }
  await read('as it was made')
  if (w.onDisk) {
    writeFileSync(join(w.directory(id, 'live'), 'SKILL.md'), 'edited by hand\n')
    await read('edited by hand on the disk')
  }
  await w.save(id, { bodyMd: 'second\n' })
  await read('after a save')
})

// ---- the reads beside the skills that lay in the same directory
const node = (fields: Record<string, unknown>) => fields as unknown as Definition['nodes'][number]
type Definition = Parameters<typeof assertWorkflowSnapshotLaunchable>[1]['definition']
const definition = (nodes: Definition['nodes'], input = 'topic'): Definition =>
  ({
    $schema_version: WORKFLOW_SCHEMA_VERSION,
    inputs: [{ kind: 'text', key: input, label: input }],
    nodes: [node({ id: 'in', kind: 'input', inputKey: input }), ...nodes],
    edges: [],
  }) as unknown as Definition
const callNode = (id: string, workflowName: string, workflowId?: string) =>
  node({
    id,
    kind: 'call-workflow',
    workflowName,
    ...(workflowId === undefined ? {} : { workflowId }),
  })
scenario('beside the skills: what a launch and a workflow check read', ['files'], async (w) => {
  await w.seed('alpha')
  const { workgroupMembers, workgroups } = tablesOf(w.db)
  const seen = { ownerUserId: OWNER, visibility: 'private' as const }
  const hidden = { ownerUserId: 'u_stranger', visibility: 'private' as const }
  await agentFixture(w.db, { id: 'a_mine', name: 'mine', outputs: '["out"]', ...seen } as never)
  await agentFixture(w.db, { id: 'a_theirs', name: 'theirs', ...hidden } as never)
  const call = (id: string, name: string, defined: Definition, access: object = seen) =>
    workflowFixture(w.db, { id, name, definition: JSON.stringify(defined), ...access } as never)
  await call('w_1', 'leaf', definition([], 'topic'))
  await call('w_2', 'leaf', definition([], 'subject'), hidden)
  await call('w_3', 'middle', definition([callNode('c', 'leaf', 'w_2'), callNode('d', 'middle')]))
  for (const [id, name, access] of [
    ['g_1', 'crew', seen],
    ['g_2', 'their crew', hidden],
  ] as const) {
    await insertOne(w.db, workgroups, { id, name, mode: 'free_collab', ...access } as never)
    await insertOne(w.db, workgroupMembers, {
      id: `${id}_member`,
      workgroupId: id,
      memberType: 'agent',
      agentId: 'a_mine',
      agentName: 'mine',
      displayName: 'Mine',
    } as never)
  }
  const root = definition([
    callNode('one', 'middle'),
    callNode('two', 'leaf', 'w_2'),
    callNode('three', 'nobody'),
    node({ id: 'group', kind: 'call-workgroup', workgroupName: 'crew', goalTemplate: 'go' }),
    node({ id: 'agent', kind: 'agent-single', agentId: 'a_mine', agentName: 'mine' }),
  ])
  const launches = composeAgentLaunchResourceOperations({ db: w.db })
  const as = who.owner as unknown as Parameters<typeof launches.loadVisibleAgent>[0]
  await w.call('an agent of the caller', () => launches.loadVisibleAgent(as, 'a_mine'))
  await w.call('an agent the caller cannot see', () => launches.loadVisibleAgent(as, 'a_theirs'))
  await w.call('an agent that is not there', () => launches.loadVisibleAgent(as, 'none'))
  await w.call('a workflow', () => launches.readWorkflow('w_3'))
  await w.call('a workflow that is not there', () => launches.readWorkflow('none'))
  await w.call('a definition checked on its own', () => launches.validateHostWorkflow(root))
  const currentWorkflow = { id: 'w_root', name: 'root' }
  const candidate = { definition: root, currentWorkflow }
  await w.call('and with what it calls', () => launches.validateHostWorkflow(root, candidate))
  const leaf = { id: 'w_2', version: 1, definition: definition([], 'subject') }
  for (const [label, frozen] of [
    [
      'and with what was frozen, edge by edge',
      { closureVersion: 2, workflows: { [callEdgeKey('w_root', 'two')]: leaf }, workgroups: {} },
    ],
    ['and with what was frozen by name', { workflows: { leaf }, workgroups: {} }],
    ['and with a frozen record nobody can read', 'nonsense'],
  ] as const)
    await w.call(label, () =>
      launches.validateHostWorkflow(root, {
        ...candidate,
        frozenClosureJson: typeof frozen === 'string' ? frozen : JSON.stringify(frozen),
      }),
    )
  const snapshot = (defined: Definition) =>
    ({ ...currentWorkflow, definition: defined }) as unknown as Parameters<
      typeof assertWorkflowSnapshotLaunchable
    >[1]
  await w.call('a snapshot that may be launched', () =>
    assertWorkflowSnapshotLaunchable(w.db, snapshot(definition([]))),
  )
  await w.call('one that may not', () => assertWorkflowSnapshotLaunchable(w.db, snapshot(root)))
  const groups = composeWorkgroupLaunchResourceOperations({ db: w.db, integrity: {} as never })
  await w.call('a workgroup of the caller', () => groups.loadVisible(as, 'g_1'))
  await w.call('a workgroup the caller cannot see', () => groups.loadVisible(as, 'g_2'))
  await w.call('a workgroup that is not there', () => groups.loadVisible(as, 'none'))
  const catalog = workflowCatalogFor(w.db).operations.update
  const update = (defined: Definition) =>
    catalog.invoke(workflowAuthorityFor(OWNER, 'user'), {
      id: 'w_1',
      submission: json({
        expectedVersion: 1,
        clientMutationId: '01J0000000000000000000000A',
        snapshot: { name: 'leaf', description: '', definition: defined },
      }),
    })
  await w.call('a workflow begins to call what its author cannot see', () =>
    update(definition([callNode('c', 'nobody'), callNode('d', 'middle')])),
  )
  await w.call('a workflow begins to call what its author can', () =>
    update(definition([callNode('d', 'middle'), callNode('e', 'middle')])),
  )
  const builtin = composeBuiltinWorkflowCatalog(w.db, {
    publish: (message: unknown) => note('told to everybody', message),
  } as never)
  const own = { name: 'built in', description: '', definition: definition([]) }
  await w.call('a built-in workflow is made', () => builtin.ensure('w_built', own))
  await w.call('it is there already', () => builtin.ensure('w_built', own))
  await w.call('it is there and says something else', () =>
    builtin.ensure('w_built', { ...own, name: 'other' }),
  )
  await patchAgentRow(w, 'a_mine', { outputs: 'not json' })
  await w.call('an agent whose row is damaged', () => launches.loadVisibleAgent(as, 'a_mine'))
  await w.call('a check while its row is damaged', () => launches.validateHostWorkflow(root))
})
async function patchAgentRow(w: World, id: string, values: Record<string, unknown>) {
  const { agents } = tablesOf(w.db)
  await w.db.update(agents).set(values).where(eq(agents.id, id))
}

// ---------------------------------------------------------------- recording
/** The scenarios of one world. */
export function skillGoldenScenarios(world: SkillGoldenWorld): readonly string[] {
  return [...scenarios].filter(([, { worlds }]) => worlds.includes(world)).map(([name]) => name)
}

/** PostgreSQL only: several reads have no `ORDER BY`; keep their plans where the recording found them. */
async function freezePlannerStatistics(harness: ProviderHarness): Promise<void> {
  if (harness.applicationBinding.provider !== 'postgresql') return
  const found = (await (
    harness.applicationBinding.db as unknown as { execute(q: unknown): Promise<unknown[]> }
  ).execute(sql.raw('SELECT current_schema() AS name'))) as { name: string }[]
  const schema = [...found][0]!.name
  await harness.executeFixtureDdl(
    `DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' LOOP ` +
      `EXECUTE format('ALTER TABLE %I.%I SET (autovacuum_enabled = false)', '${schema}', t.tablename); END LOOP; END $$`,
  )
}

/** Records one scenario in one world, on the harness's engine, from an empty database and an empty app home. */
export async function recordSkillGolden(
  harness: ProviderHarness,
  world: SkillGoldenWorld,
  name: string,
): Promise<readonly SkillGoldenCall[]> {
  calls = []
  records = []
  state.home = realpathSync(mkdtempSync(join(tmpdir(), 'aw-rfc738-')))
  state.hooks = []
  state.ids = new Map()
  state.drawn = 0
  state.clock = 0
  state.running = true
  installLogCapture()
  try {
    await freezePlannerStatistics(harness)
    const { users } = tablesOf(harness.db as unknown as PersistenceDb)
    for (const { user } of Object.values(who) as unknown as {
      user: { id: string; role: string }
    }[])
      await insertOne(harness.db as unknown as PersistenceDb, users, {
        id: user.id,
        username: user.id,
        displayName: user.id,
        role: user.role,
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      } as never)
    const w = new World(world, harness, state.home)
    try {
      await scenarios.get(name)!.run(w)
    } finally {
      for (const { letGo } of w.abandoned) letGo()
      await Promise.all(w.abandoned.map(({ call }) => call))
    }
  } finally {
    state.running = false
    state.active = false
    state.hooks = []
    rmSync(state.home, { recursive: true, force: true })
  }
  return calls
}

/** The full records of the scenario recorded last. */
export function lastSkillGoldenRecords(): readonly SkillGoldenRecord[] {
  return records
}
