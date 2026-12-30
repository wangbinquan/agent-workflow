// RFC-723 (RFC-294 W9-C2, third step) — a restore operation records the request that accepted it. Why this file exists
// (design §0 1–4, exit rules H1, H2, H4):
//   · ONE derivation for backups and restores (`operationRequestContextOf`): every backup caller records exactly what
//     RFC-716 recorded — the literals below are the output of HEAD 227e4e0fd, taken before the change;
//   · the journal's optional `request` is written once, at acceptance (HTTP: the command's correlation id; the CLI:
//     none); a resume (the same request again, a cold request driving a staged operation), a duplicate and the
//     acceptance race never rewrite it; an ended identity accepted again records the new request — on both providers;
//   · a journal without it (written before RFC-723, or an adopted pre-RFC-715 marker) keeps its bytes and its digest;
//   · `restore status` gains one line and `GET /api/restore/pending` one optional field; every other line and field is
//     byte-identical to HEAD's (pinned literals).
// RFC-749: taking hold of an operation no longer says that its copy has begun; that is an event of its own now. The pinned
// records are from before, so the fixtures take hold of an operation as the programs of that time did.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'bun:sqlite'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { openDb } from './helpers/sqliteDatabase'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { digestSchemaContract } from '@/platform/persistence/schemaContract'
import { restoreOperationCommand } from '@/cli/restore'
import {
  AuthorityClaimRegistry,
  DirectAuthorityRuntime,
  DirectOperationContextFactory,
} from './helpers/operationContext'
import { operationRequestContextOf } from '@/modules/system-operations/application/operationRequest'
import { createRestoreOperationsApplication } from '@/modules/system-operations/application/restoreOperations'
import { createSystemOperationsApplication } from '@/modules/system-operations/application/systemOperations'
import type {
  RestoreGenerationAdapter,
  RestoreOperationJournal,
} from '@/modules/system-operations/application/ports/restoreOperations'
import { composeLocalRestoreOperationCommands } from '@/modules/system-operations/composition/restoreOperations'
import type { OperationRequestContext } from '@/modules/system-operations/domain/operationRequest'
import {
  newRestoreOperation,
  parseRestoreOperation,
  reviseRestoreOperation,
  restoreRollbackEligibility,
  serializeRestoreOperation,
  type RestoreOperation,
} from '@/modules/system-operations/domain/restoreOperation'
import { createRestoreOperationCoordinator } from '@/modules/system-operations/infrastructure/local/restoreOperationCoordinator'
import {
  createLocalBackupCoordinator,
  type BackupOperations,
} from '@/modules/system-operations/application/backupOperations'
import { SCHEDULED_BACKUP_REQUEST } from '@/modules/system-operations/domain/backup'
import { createBackup, syntheticArchive } from './helpers/backups'
import { admitTestDirectAuthority } from './helpers/identityAccessAuthority'
import {
  applyDueRestoreForTest,
  failAt,
  restoreOperationsForTest,
} from './helpers/restoreOperations'
import { publishLiveSqlitePointer } from './helpers/restoreLiveHome'

setDefaultTimeout(120_000)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const temp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

const HTTP: OperationRequestContext = { origin: 'http', requestId: 'req-rfc723-0001' }
const CLI: OperationRequestContext = { origin: 'cli', requestId: null }

/** A real HTTP command context (the factory mints its correlation id) and the CLI's local context. */
async function commandContexts(id = 'req-rfc723-0001') {
  const registry = new AuthorityClaimRegistry()
  const directAuthority = new DirectAuthorityRuntime(
    {
      resolveCurrentSubject: async (userId) => ({
        userId,
        username: userId,
        displayName: userId,
        role: 'admin',
        status: 'active',
        additionalPermissions: [],
        accessRevision: 1,
      }),
    },
    registry,
  )
  const identity = await admitTestDirectAuthority(directAuthority, {
    userId: 'u1',
    source: 'session',
  })
  const factory = new DirectOperationContextFactory({ id: () => id, now: () => 1 }, registry)
  return {
    http: factory.fromAuthority(
      directAuthority.authorityForLegacyProjection(identity!.actor),
      'http',
    ),
    // `composeLocalSystemOperations`: the CLI's context carries no request id.
    cli: Object.freeze({}),
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic operations in the states the projections distinguish (the same inputs HEAD's pins were taken from).
// ---------------------------------------------------------------------------------------------------------------------

const OWNER = { pid: 4242, host: 'rfc723-host', nonce: 'rfc723nonce', at: 1_700_000_000_000 }
const STAGED = {
  direction: 'same' as const,
  migrated: false,
  safetyBackupPath: '/home/backups/pre-restore-2023.tar.gz',
  filesystemSafetyBackupPath: null,
  restoredConfig: true,
  restoredSkills: true,
  includesWorktrees: true,
  sourceGenerationId: 'dbg_source_rfc723',
  tableRows: { tasks: 3, agents: 2 },
}

function accepted(
  mode: 'cold' | 'staged',
  provider: 'sqlite' | 'postgresql',
  request?: OperationRequestContext,
): RestoreOperation {
  return newRestoreOperation({
    mode,
    provider,
    artifactDigest: `sha256:${(provider === 'sqlite' ? 'a' : 'b').repeat(64)}`,
    artifactBytes: 4096,
    boundGenerationId: 'dbg_live_rfc723_01',
    boundPointerDigest: `sha256:${'c'.repeat(64)}`,
    options: { noSafetyBackup: false, noMigrate: mode === 'staged', skipIntegrityCheck: false },
    owner: OWNER,
    now: 1_700_000_000_000,
    ...(request === undefined ? {} : { request }),
  })
}

function claimedByAnOlderProgram(operation: RestoreOperation, now: number): RestoreOperation {
  const { payload } = reviseRestoreOperation(operation, { kind: 'claim', owner: OWNER }, now)
  const written = { ...payload, times: { ...payload.times, stagingStartedAt: now } }
  return { payload: written, digest: digestSchemaContract(written) }
}

function fixtures(request?: OperationRequestContext) {
  const f1 = accepted('staged', 'sqlite', request)
  let f2 = claimedByAnOlderProgram(accepted('cold', 'sqlite', request), 1_700_000_000_100)
  f2 = reviseRestoreOperation(f2, { kind: 'staged', staged: STAGED }, 1_700_000_000_101)
  f2 = reviseRestoreOperation(f2, { kind: 'step', step: 'generation-activated' }, 1_700_000_000_150)
  f2 = reviseRestoreOperation(
    f2,
    {
      kind: 'failed',
      failure: { step: 'replace:config-swapped', code: 'EACCES', message: 'permission denied' },
    },
    1_700_000_000_160,
  )
  let f5 = claimedByAnOlderProgram(accepted('cold', 'postgresql', request), 1_700_000_000_400)
  f5 = reviseRestoreOperation(f5, { kind: 'staged', staged: STAGED }, 1_700_000_000_401)
  f5 = reviseRestoreOperation(f5, { kind: 'step', step: 'pointer-written' }, 1_700_000_000_402)
  f5 = reviseRestoreOperation(f5, { kind: 'replaced' }, 1_700_000_000_403)
  f5 = reviseRestoreOperation(
    f5,
    {
      kind: 'verified',
      result: {
        normalized: {},
        worktreesReconstructed: 0,
        worktreesSkipped: [
          {
            taskId: '01J72300000000000000000002',
            reason: 'worktree already present (not overwritten)',
          },
        ],
      },
    },
    1_700_000_000_410,
  )
  f5 = reviseRestoreOperation(f5, { kind: 'cleaned' }, 1_700_000_000_420)
  return { f1, f2, f5 }
}

// HEAD 227e4e0fd's bytes for the fixtures above (taken before the change).
const HEAD_F1_JOURNAL = `{
  "digest": "sha256:3a7ff9eadace792ff41d5d513d7afa78bce910defd549e5995b8af1f4bcb0383",
  "payload": {
    "artifactBytes": 4096,
    "artifactDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "boundGenerationId": "dbg_live_rfc723_01",
    "boundPointerDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "endReason": null,
    "failure": null,
    "generationId": "dbg_restore_a4e4656845befc1135412bcdae82a65a",
    "mode": "staged",
    "operationId": "dbm_restore_a4e4656845befc1135412bcdae82a65a",
    "options": {
      "noMigrate": true,
      "noSafetyBackup": false,
      "skipIntegrityCheck": false
    },
    "owner": {
      "at": 1700000000000,
      "host": "rfc723-host",
      "nonce": "rfc723nonce",
      "pid": 4242
    },
    "phase": "accepted",
    "provider": "sqlite",
    "result": null,
    "revision": 0,
    "staged": null,
    "status": "open",
    "steps": [],
    "times": {
      "acceptedAt": 1700000000000,
      "endedAt": null,
      "replacedAt": null,
      "stagedAt": null,
      "stagingStartedAt": null,
      "verifiedAt": null
    },
    "version": 1
  }
}
`
const HEAD_F5_DIGEST = 'sha256:5bbde20869136bbae2d72515401312c3a11389e1005c91e35804b2a56a988462'
const F1 = 'dbm_restore_a4e4656845befc1135412bcdae82a65a'
const F5 = 'dbm_restore_23f160f70f4e77dc8bb97e320b00ef0f'
const HEAD_VIEWS = {
  f1: `{"pending":{"requestedAt":1700000000000,"stagedBytes":4096,"noMigrate":true,"skipIntegrityCheck":false},"failed":[],"operation":{"operationId":"${F1}","mode":"staged","provider":"sqlite","phase":"accepted","status":"open","previousGenerationId":"dbg_live_rfc723_01","generationId":"dbg_restore_a4e4656845befc1135412bcdae82a65a","acceptedAt":1700000000000,"stagedAt":null,"replacedAt":null,"verifiedAt":null,"endedAt":null,"endReason":null,"owner":{"pid":4242,"host":"rfc723-host","at":1700000000000},"failure":null,"cancelable":true,"rollbackEligible":false,"guidance":"restore operation ${F1} (staged, sqlite) is open at phase accepted\\n  status:   agent-workflow restore status\\n  resume:   agent-workflow restore resume ${F1}\\n  cancel:   agent-workflow restore cancel\\n  apply:    restart the daemon (agent-workflow stop && agent-workflow start)"}}`,
  f2: `{"pending":null,"failed":[],"operation":{"operationId":"${F1}","mode":"cold","provider":"sqlite","phase":"staged","status":"open","previousGenerationId":"dbg_live_rfc723_01","generationId":"dbg_restore_a4e4656845befc1135412bcdae82a65a","acceptedAt":1700000000000,"stagedAt":1700000000101,"replacedAt":null,"verifiedAt":null,"endedAt":null,"endReason":null,"owner":{"pid":4242,"host":"rfc723-host","at":1700000000000},"failure":{"phase":"staged","step":"replace:config-swapped","code":"EACCES","message":"permission denied","at":1700000000160},"cancelable":false,"rollbackEligible":true,"guidance":"restore operation ${F1} (cold, sqlite) is open at phase staged; it failed at replace:config-swapped: permission denied\\n  status:   agent-workflow restore status\\n  resume:   agent-workflow restore resume ${F1}\\n  rollback: agent-workflow restore rollback ${F1}"}}`,
  f5: `{"pending":null,"failed":[],"operation":{"operationId":"${F5}","mode":"cold","provider":"postgresql","phase":"verified","status":"verified","previousGenerationId":"dbg_live_rfc723_01","generationId":"dbg_restore_23f160f70f4e77dc8bb97e320b00ef0f","acceptedAt":1700000000000,"stagedAt":1700000000401,"replacedAt":1700000000403,"verifiedAt":1700000000410,"endedAt":1700000000410,"endReason":null,"owner":{"pid":4242,"host":"rfc723-host","at":1700000000000},"failure":null,"cancelable":false,"rollbackEligible":false,"guidance":null}}`,
}
const HEAD_STATUS = {
  f1: `restore operation ${F1}\n  mode:       staged (sqlite)\n  status:     open\n  phase:      accepted\n  generation: dbg_live_rfc723_01 -> dbg_restore_a4e4656845befc1135412bcdae82a65a\n  accepted:   2023-11-14T22:13:20.000Z  staged: -  replaced: -  verified: -\n  rollback:   not eligible (not-started)\n`,
  f2: `restore operation ${F1}\n  mode:       cold (sqlite)\n  status:     open\n  phase:      staged\n  generation: dbg_live_rfc723_01 -> dbg_restore_a4e4656845befc1135412bcdae82a65a\n  accepted:   2023-11-14T22:13:20.000Z  staged: 2023-11-14T22:13:20.101Z  replaced: -  verified: -\n  failure:    replace:config-swapped EACCES: permission denied\n  rollback:   eligible\n`,
  f5: `restore operation ${F5}\n  mode:       cold (postgresql)\n  status:     verified\n  phase:      verified\n  generation: dbg_live_rfc723_01 -> dbg_restore_23f160f70f4e77dc8bb97e320b00ef0f\n  accepted:   2023-11-14T22:13:20.000Z  staged: 2023-11-14T22:13:20.401Z  replaced: 2023-11-14T22:13:20.403Z  verified: 2023-11-14T22:13:20.410Z\n  worktrees:  1 not rebuilt: 01J72300000000000000000002 (worktree already present (not overwritten))\n  rollback:   not eligible (postgresql)\n`,
}

/** The recovery-status body (`GET /api/restore/pending`) over one operation, through the real coordinator. */
async function viewOf(operation: RestoreOperation): Promise<string> {
  const coordinator = createRestoreOperationCoordinator({
    operations: () =>
      ({
        status: async () => ({
          operation,
          rollback: restoreRollbackEligibility({ operation, firstLiveWriteAt: null }),
        }),
      }) as never,
    plan: async () => {
      throw new Error('unused')
    },
    artifacts: { pathOf: () => '/unused' } as never,
    appHome: '/nonexistent-rfc723-home',
    lockPath: '/nonexistent-rfc723-home/.daemon.lock',
  })
  const application = createSystemOperationsApplication({
    backup: {} as never,
    restore: coordinator,
  })
  return JSON.stringify(await application.queries.getRecoveryStatus.execute({} as never))
}

async function cliOutput(verb: 'status' | 'resume', operation: RestoreOperation) {
  return (
    await restoreOperationCommand(
      verb,
      verb === 'resume' ? [operation.payload.operationId] : [],
      {
        status: async () => ({
          operation,
          rollback: restoreRollbackEligibility({ operation, firstLiveWriteAt: null }),
        }),
        resume: async () => operation,
        rollback: async () => operation,
        cancel: async () => ({ cleared: false, operation }),
      },
      { dataDirectory: '/home/aw' },
    )
  ).output
}

const withRequestField = (view: string, request: OperationRequestContext) =>
  `${view.slice(0, -2)},"request":${JSON.stringify(request)}}}`
const withRequestLine = (status: string, line: string) =>
  status.replace(/( {2}rollback: {3}[^\n]*\n)$/, `${line}\n$1`)

describe('RFC-723 one request context for backups and restores (design §0 1)', () => {
  test('the derivation: an HTTP command names its correlation id (bounded); anything else is the fallback origin', async () => {
    const { http, cli } = await commandContexts()
    expect(operationRequestContextOf(http, 'cli')).toEqual(HTTP)
    expect(operationRequestContextOf(cli, 'cli')).toEqual(CLI)
    expect(operationRequestContextOf({ correlationId: 'x'.repeat(260) }, 'cli')).toEqual({
      origin: 'http',
      requestId: 'x'.repeat(200),
    })
    for (const other of [{ correlationId: '' }, { correlationId: 42 }, null, undefined])
      expect(operationRequestContextOf(other, 'cli')).toEqual(CLI)
    expect(operationRequestContextOf({}, 'scheduled')).toEqual({
      origin: 'scheduled',
      requestId: null,
    })
  })

  test('every backup request still records what RFC-716 recorded (HEAD 227e4e0fd values)', async () => {
    const { http } = await commandContexts()
    const long = (await commandContexts('x'.repeat(260))).http
    const seen: unknown[] = []
    const application = createSystemOperationsApplication({
      backup: {
        scheduledFailures: async () => null,
        async request(_input, context) {
          seen.push(context)
          return {
            path: '/p',
            sizeBytes: 1,
            contents: { workflows: 0, skills: 0, db: true, config: true },
            backupId: 'bkp_01KD0000000000000000000000',
            archiveDigest: `sha256:${'d'.repeat(64)}`,
          }
        },
      },
      restore: {} as never,
    })
    for (const context of [http, long, {}, { correlationId: '' }, { correlationId: 42 }, null])
      await application.commands.requestBackup.execute(context as never, {
        includeWorktrees: false,
      })
    expect(seen).toEqual([
      { origin: 'http', requestId: 'req-rfc723-0001' },
      { origin: 'http', requestId: 'x'.repeat(200) },
      { origin: 'cli', requestId: null },
      { origin: 'cli', requestId: null },
      { origin: 'cli', requestId: null },
      { origin: 'cli', requestId: null },
    ])
  })

  // Implementation gate S1: the scheduled backups pass a context of their own (not derived), so the derivation above does
  // not cover them. The SQLite deployment's scheduled backup records RFC-716's value; the PostgreSQL one is pinned beside
  // its composition (`rfc349-postgresql-system-operations-composition.test.ts`).
  test('the SQLite scheduled backup still records the scheduler without a request id (RFC-716 value)', async () => {
    const calls: unknown[] = []
    const recorded = new Error('rfc723-scheduled-request-recorded')
    const operations = {
      async request(input: unknown, context: unknown, options: unknown) {
        calls.push({ input, context, options })
        throw recorded
      },
    } as unknown as BackupOperations
    await expect(
      createLocalBackupCoordinator(operations, { scheduledPreparation: false }).scheduledBackup(),
    ).rejects.toBe(recorded)
    expect(calls).toEqual([
      {
        input: SCHEDULED_BACKUP_REQUEST,
        context: { origin: 'scheduled', requestId: null },
        options: { prepare: false },
      },
    ])
  })
})

describe('RFC-723 the journal records the accepting request once (design §0 2, H2)', () => {
  test('a journal written before RFC-723 keeps its bytes and digest, and no revision adds the field', () => {
    const parsed = parseRestoreOperation(HEAD_F1_JOURNAL)
    expect(serializeRestoreOperation(parsed)).toBe(HEAD_F1_JOURNAL)
    expect('request' in parsed.payload).toBeFalse()
    // The same inputs without a request still produce HEAD's bytes.
    expect(serializeRestoreOperation(accepted('staged', 'sqlite'))).toBe(HEAD_F1_JOURNAL)
    expect(fixtures().f5.digest).toBe(HEAD_F5_DIGEST)
    const claimed = reviseRestoreOperation(parsed, { kind: 'claim', owner: OWNER }, 5)
    expect('request' in claimed.payload).toBeFalse()
    expect(serializeRestoreOperation(claimed)).not.toContain('"request"')
  })

  test('with a request: written at acceptance, carried unchanged through every revision', () => {
    const withRequest = fixtures(HTTP)
    const plain = fixtures()
    for (const name of ['f1', 'f2', 'f5'] as const) {
      expect(withRequest[name].payload.request).toEqual(HTTP)
      const { request: _request, ...rest } = withRequest[name].payload
      expect(rest).toEqual(plain[name].payload)
      expect(parseRestoreOperation(serializeRestoreOperation(withRequest[name]))).toEqual(
        withRequest[name],
      )
    }
    // Canceled and rolled back keep it too.
    const canceled = reviseRestoreOperation(
      withRequest.f1,
      { kind: 'canceled', reason: 'requested' },
      9,
    )
    expect(canceled.payload.request).toEqual(HTTP)
    const rolledBack = reviseRestoreOperation(
      withRequest.f2,
      { kind: 'rolled-back', worktreesParked: ['01J72300000000000000000001'] },
      9,
    )
    expect(rolledBack.payload.request).toEqual(HTTP)
    // The journal is strict: an origin outside the shared set, an empty request id or an extra key is corrupt.
    for (const request of [
      { origin: 'browser', requestId: null },
      { origin: 'http', requestId: '' },
      { origin: 'cli', requestId: null, actor: 'u1' },
    ]) {
      const text = serializeRestoreOperation(withRequest.f1).replace(
        JSON.stringify(HTTP, null, 2).replaceAll('\n', '\n    '),
        JSON.stringify(request, null, 2).replaceAll('\n', '\n    '),
      )
      expect(() => parseRestoreOperation(text)).toThrow(/unreadable/)
    }
  })
})

describe('RFC-723 projections: one more field and one more line, nothing else (design §0 3, H4)', () => {
  test('GET /api/restore/pending: identical to HEAD without a request; the optional field with one', async () => {
    const plain = fixtures()
    const withRequest = fixtures(HTTP)
    for (const name of ['f1', 'f2', 'f5'] as const) {
      expect(await viewOf(plain[name])).toBe(HEAD_VIEWS[name])
      expect(await viewOf(withRequest[name])).toBe(withRequestField(HEAD_VIEWS[name], HTTP))
    }
    expect(await viewOf(fixtures(CLI).f1)).toBe(withRequestField(HEAD_VIEWS.f1, CLI))
  })

  test('restore status: identical to HEAD without a request; one line with one; resume output unchanged', async () => {
    const plain = fixtures()
    const withRequest = fixtures(HTTP)
    for (const name of ['f1', 'f2', 'f5'] as const) {
      expect(await cliOutput('status', plain[name])).toBe(HEAD_STATUS[name])
      expect(await cliOutput('status', withRequest[name])).toBe(
        withRequestLine(HEAD_STATUS[name], '  request:    http (request id req-rfc723-0001)'),
      )
      // Only `restore status` names it (design §0 3); `restore resume | rollback` print what they printed.
      expect(await cliOutput('resume', withRequest[name])).toBe(
        await cliOutput('resume', plain[name]),
      )
    }
    expect(await cliOutput('status', fixtures(CLI).f1)).toBe(
      withRequestLine(HEAD_STATUS.f1, '  request:    cli'),
    )
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Acceptance, resume, race and re-acceptance through the use case (both providers; an in-memory journal).
// ---------------------------------------------------------------------------------------------------------------------

function memoryJournal(): RestoreOperationJournal & { hideNextRead(): void } {
  const files = new Map<string, string>()
  let hide = false
  const read = (operationId: string) => {
    if (hide) {
      hide = false
      return null
    }
    const text = files.get(operationId)
    return text === undefined ? null : parseRestoreOperation(text)
  }
  return {
    hideNextRead: () => {
      hide = true
    },
    list: () =>
      [...files.values()]
        .map(parseRestoreOperation)
        .sort((a, b) => a.payload.times.acceptedAt - b.payload.times.acceptedAt),
    read,
    async accept(operation) {
      if (files.has(operation.payload.operationId)) return null
      files.set(operation.payload.operationId, serializeRestoreOperation(operation))
      return read(operation.payload.operationId)
    },
    revise(current, event, now) {
      const stored = parseRestoreOperation(files.get(current.payload.operationId)!)
      if (stored.digest !== current.digest) throw new Error('changed underneath')
      const next = reviseRestoreOperation(stored, event, now)
      files.set(next.payload.operationId, serializeRestoreOperation(next))
      return next
    },
    archive(operation) {
      files.delete(operation.payload.operationId)
    },
    artifactPath: () => '/artifact.tar.gz',
    workDirectory: () => '/work',
    removeWorkFiles() {},
    sweepTemporary: () => 0,
    hasAny: () => files.size > 0,
    adoptLegacyPending: async () => ({ adopted: [], setAside: [] }),
  }
}

function stubAdapter(provider: 'sqlite' | 'postgresql'): RestoreGenerationAdapter {
  return {
    provider,
    binding: () => ({
      generationId: 'dbg_live_rfc723_01',
      pointerDigest: `sha256:${'c'.repeat(64)}`,
      activatedAt: 1,
      provider,
    }),
    validate: async () => ({ direction: 'same' }),
    stage: async () => STAGED,
    replaceSteps:
      provider === 'sqlite' ? ['config-swapped', 'pointer-written'] : ['pointer-written'],
    replaceStep: async () => {},
    verify: async () => ({ normalized: {}, worktreesReconstructed: 0 }),
    cleanup: async () => {},
    firstLiveWriteAt: async () => null,
    rollback: async () => ({ worktreesParked: [] }),
  }
}

function useCase(provider: 'sqlite' | 'postgresql') {
  const journal = memoryJournal()
  let now = 1_700_000_000_000
  const operations = createRestoreOperationsApplication({
    journal,
    adapter: () => stubAdapter(provider),
    physical: { open: async () => [] },
    settleEpochSwitch: async () => {},
    digestOf: async () => ({ digest: `sha256:${'a'.repeat(64)}`, bytes: 4096 }),
    owner: () => OWNER,
    checkpoint: async () => {},
    now: () => ++now,
    log: { info() {}, warn() {}, error() {} },
  })
  return { journal, operations }
}

const OPTIONS = { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false }

describe('RFC-723 acceptance records the request; nothing else writes it (design §0 2, H1)', () => {
  for (const provider of ['sqlite', 'postgresql'] as const) {
    test(`${provider}: accepted once; a repeated stage, a cold drive and a duplicate keep it`, async () => {
      const { journal, operations } = useCase(provider)
      const first = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
        request: HTTP,
      })
      expect(first.kind).toBe('accepted')
      expect(first.operation.payload.request).toEqual(HTTP)
      const id = first.operation.payload.operationId
      const before = serializeRestoreOperation(journal.read(id)!)
      // The same backup again (a resume of the open operation): reported, the journal untouched.
      const again = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
        request: CLI,
      })
      expect(again.operation.payload.operationId).toBe(id)
      expect(serializeRestoreOperation(journal.read(id)!)).toBe(before)
      // A cold request drives it to verified: every revision keeps the accepting request.
      const driven = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'cold',
        options: OPTIONS,
        request: CLI,
      })
      expect(driven.kind).toBe('completed')
      expect(driven.operation.payload.status).toBe('verified')
      expect(driven.operation.payload.request).toEqual(HTTP)
      // Asked again after verification: its recorded result, unchanged.
      const duplicate = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'cold',
        options: OPTIONS,
        request: CLI,
      })
      expect(duplicate.kind).toBe('duplicate')
      expect(duplicate.operation.payload.request).toEqual(HTTP)
      // `restore resume` of a verified operation returns it as it is.
      expect((await operations.resume(id)).payload.request).toEqual(HTTP)
    })

    test(`${provider}: an ended identity accepted again records the new request; the race keeps the winner's`, async () => {
      const { journal, operations } = useCase(provider)
      const first = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
        request: HTTP,
      })
      expect((await operations.cancel()).operation?.payload.request).toEqual(HTTP)
      const second = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
        request: CLI,
      })
      expect(second.operation.payload.operationId).toBe(first.operation.payload.operationId)
      expect(second.operation.payload.request).toEqual(CLI)
      expect(second.operation.payload.revision).toBe(0)
      // The acceptance race: our read saw nothing, another request's acceptance won the rename.
      journal.hideNextRead()
      const raced = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
        request: HTTP,
      })
      expect(raced.kind).toBe('accepted')
      expect(raced.operation.payload.request).toEqual(CLI)
      expect(journal.read(second.operation.payload.operationId)?.payload.request).toEqual(CLI)
    })

    test(`${provider}: a request without a context records none (the journal keeps HEAD's shape)`, async () => {
      const { operations } = useCase(provider)
      const outcome = await operations.request({
        artifactPath: '/a.tar.gz',
        mode: 'staged',
        options: OPTIONS,
      })
      expect('request' in outcome.operation.payload).toBeFalse()
    })
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// End to end on real journals: the command context reaches the journal through System Operations and the coordinator.
// ---------------------------------------------------------------------------------------------------------------------

const POSTGRESQL = Object.freeze({
  provider: 'postgresql',
  urlEnv: 'RFC723_RESTORE_TARGET_URL',
  poolMax: 2,
  connectTimeoutMs: 5_000,
  statementTimeoutMs: 30_000,
  idleTimeoutMs: 30_000,
} satisfies Extract<DatabaseConfig, { provider: 'postgresql' }>)

/** A home of the provider with an archive that passes its restore door (PostgreSQL: server-less seams). */
async function providerHome(provider: 'sqlite' | 'postgresql') {
  const appHome = temp(`rfc723-${provider}-`)
  if (provider === 'sqlite') {
    const dbPath = join(appHome, 'db.sqlite')
    const db = openDb({ path: dbPath })
    const backup = await createBackup({
      contract: getLogicalSchemaContract(),
      db,
      appHome,
      now: 1,
    })
    ;(db as unknown as { $client: Database }).$client.close()
    publishLiveSqlitePointer(appHome, dbPath)
    return {
      appHome,
      artifact: backup.path,
      operations: () => restoreOperationsForTest({ appHome }),
    }
  }
  const head = persistenceSchemaBinding.history.head()
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId: 'dbg_postgresql_live_rfc723',
      provider: 'postgresql',
      role: 'installed',
      database: { kind: 'postgresql-target', profileRef: `env:${POSTGRESQL.urlEnv}` },
      contractDigest: head.contract.contract.digest,
      planDigest: head.postgresql.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  const artifact = join(appHome, 'backup.tar.gz')
  writeFileSync(artifact, syntheticArchive('rfc723-portable-archive'))
  return {
    appHome,
    artifact,
    operations: () =>
      restoreOperationsForTest({
        appHome,
        databaseConfig: POSTGRESQL,
        // Resolvable but never dialed: the seams answer before any connection is made.
        env: { [POSTGRESQL.urlEnv]: 'postgresql://unused:unused@127.0.0.1:9/unused' },
        inspectBackup: (async () => ({
          manifest: { database: { schemaDigest: getLogicalSchemaContract().digest } },
        })) as never,
        preflightTarget: (async () => ({})) as never,
      }),
  }
}

function systemOperationsOver(home: Awaited<ReturnType<typeof providerHome>>) {
  let operations: ReturnType<typeof home.operations> | undefined
  const resolve = () => (operations ??= home.operations())
  const coordinator = createRestoreOperationCoordinator({
    operations: resolve,
    plan: async () => {
      throw new Error('unused')
    },
    artifacts: { pathOf: () => home.artifact } as never,
    appHome: home.appHome,
    lockPath: join(home.appHome, '.daemon.lock'),
    mechanisms: {
      readPidFromLock: () => null,
      acquireLock: () => ({ release() {} }) as never,
    },
  })
  return {
    application: createSystemOperationsApplication({ backup: {} as never, restore: coordinator }),
    commands: composeLocalRestoreOperationCommands(resolve, join(home.appHome, '.daemon.lock')),
  }
}

const journalOf = (appHome: string, operationId: string) =>
  parseRestoreOperation(
    readFileSync(join(appHome, 'restore-operations', operationId, 'operation.json'), 'utf8'),
  )
const STAGE_INPUT = {
  artifactRef: 'rfc723-artifact' as never,
  noSafetyBackup: false,
  noMigrate: false,
  skipIntegrityCheck: false,
}

describe('RFC-723 end to end: the command context reaches the journal, the view and restore status (H1, H4)', () => {
  for (const provider of ['sqlite', 'postgresql'] as const) {
    test(`${provider}: HTTP staging records the request id; the CLI's repeat keeps it; re-accepted by the CLI after a cancel`, async () => {
      const home = await providerHome(provider)
      const { http, cli } = await commandContexts()
      const { application, commands } = systemOperationsOver(home)
      const staged = await application.commands.stageRestore.execute(http, STAGE_INPUT)
      expect(staged.outcome).toBe('accepted')
      const path = join(home.appHome, 'restore-operations', staged.operationId, 'operation.json')
      expect(journalOf(home.appHome, staged.operationId).payload.request).toEqual(HTTP)
      const bytes = readFileSync(path, 'utf8')
      // The CLI stages the same backup again: the same operation, the journal untouched.
      expect(
        (await application.commands.stageRestore.execute(cli as never, STAGE_INPUT)).operationId,
      ).toBe(staged.operationId)
      expect(readFileSync(path, 'utf8')).toBe(bytes)
      // The view and `restore status` name it.
      const view = await application.queries.getRecoveryStatus.execute({} as never)
      expect(view.operation?.request).toEqual(HTTP)
      expect(view.pending).not.toBeNull()
      const status = await restoreOperationCommand('status', [], commands)
      expect(status.output).toContain('\n  request:    http (request id req-rfc723-0001)\n')
      // Canceled over HTTP; the CLI stages it again: a new acceptance, recorded as the CLI's.
      expect(
        (await application.commands.cancelStagedRestore.execute({} as never)).cleared,
      ).toBeTrue()
      await application.commands.stageRestore.execute(cli as never, STAGE_INPUT)
      expect(journalOf(home.appHome, staged.operationId).payload.request).toEqual(CLI)
      const history = join(home.appHome, 'restore-operations', '.history')
      expect(readdirSync(history)).toHaveLength(1)
      const archived = parseRestoreOperation(
        readFileSync(join(history, readdirSync(history)[0]!, 'operation.json'), 'utf8'),
      )
      expect(archived.payload).toMatchObject({ status: 'canceled', request: HTTP })
    })
  }

  test('postgresql: an HTTP command id longer than the bound is recorded bounded (derivation and journal agree)', async () => {
    const home = await providerHome('postgresql')
    const { http } = await commandContexts('r'.repeat(260))
    const { application } = systemOperationsOver(home)
    const staged = await application.commands.stageRestore.execute(http, STAGE_INPUT)
    expect(journalOf(home.appHome, staged.operationId).payload.request).toEqual({
      origin: 'http',
      requestId: 'r'.repeat(200),
    })
  })

  test('sqlite: a cold CLI restore of an HTTP-staged backup drives it to verified; the request stays the HTTP one', async () => {
    const home = await providerHome('sqlite')
    const { http, cli } = await commandContexts()
    const { application, commands } = systemOperationsOver(home)
    const staged = await application.commands.stageRestore.execute(http, STAGE_INPUT)
    const cold = await application.commands.activateLocalRestore.execute(cli as never, STAGE_INPUT)
    expect(cold).toMatchObject({ status: 'completed', operationId: staged.operationId })
    const journal = journalOf(home.appHome, staged.operationId)
    expect(journal.payload).toMatchObject({ status: 'verified', request: HTTP })
    expect((await restoreOperationCommand('status', [], commands)).output).toContain(
      '  request:    http (request id req-rfc723-0001)\n',
    )
  })

  // RFC-294 AC-17 (plan §7.1, "physical recovery and diagnosis"): from the request id of the command that asked for the
  // restore to the step that failed, the process that drove it, both generations and the operation. The cases above pin
  // these fields on a constructed failure; here a real restore fails where a staged one does, at the next boot.
  test('sqlite: a restore accepted over HTTP fails at the next boot: the view and restore status lead from the request id to the failed step', async () => {
    const home = await providerHome('sqlite')
    const { http } = await commandContexts()
    const { application, commands } = systemOperationsOver(home)
    const { operationId } = await application.commands.stageRestore.execute(http, STAGE_INPUT)
    const accepted = journalOf(home.appHome, operationId).payload
    const failing = new Set(['restore-after-config-swapped'])
    const boot = { appHome: home.appHome, checkpoint: failAt(failing) }
    await expect(applyDueRestoreForTest(boot)).rejects.toMatchObject({
      code: 'restore-operation-incomplete',
      details: { operationId },
    })
    const { operation } = await application.queries.getRecoveryStatus.execute({} as never)
    expect(operation).toMatchObject({
      operationId,
      request: HTTP,
      status: 'open',
      phase: 'staged',
      failure: { phase: 'staged', step: 'replace:config-swapped' },
      owner: { pid: process.pid, host: hostname() },
      previousGenerationId: accepted.boundGenerationId,
      generationId: accepted.generationId,
    })
    const printed = (await restoreOperationCommand('status', [], commands)).output
    for (const line of [
      `restore operation ${operationId}\n`,
      `  generation: ${accepted.boundGenerationId} -> ${accepted.generationId}\n`,
      '  failure:    replace:config-swapped ',
      '  request:    http (request id req-rfc723-0001)\n',
    ])
      expect(printed).toContain(line)
    // The boot after that continues the same operation; it still names the request.
    failing.clear()
    await applyDueRestoreForTest(boot)
    expect(journalOf(home.appHome, operationId).payload).toMatchObject({
      status: 'verified',
      request: HTTP,
    })
  })

  test('sqlite: a cold CLI restore records the CLI; an operation directory without the field is read as it is', async () => {
    const home = await providerHome('sqlite')
    const { cli } = await commandContexts()
    const { application, commands } = systemOperationsOver(home)
    const cold = await application.commands.activateLocalRestore.execute(cli as never, STAGE_INPUT)
    expect(cold.status).toBe('completed')
    const operationId = (cold as { operationId: string }).operationId
    expect(journalOf(home.appHome, operationId).payload).toMatchObject({
      status: 'verified',
      request: CLI,
    })
    expect((await restoreOperationCommand('status', [], commands)).output).toContain(
      '  request:    cli\n',
    )
    // A journal written before RFC-723 (no field) beside it: listed with the others (the status still names the newest)
    // and never rewritten by reading it.
    const legacy = join(home.appHome, 'restore-operations', F1)
    expect(existsSync(legacy)).toBeFalse()
    const old = parseRestoreOperation(HEAD_F1_JOURNAL)
    const canceled = serializeRestoreOperation(
      reviseRestoreOperation(old, { kind: 'canceled', reason: 'requested' }, 1_600_000_000_000),
    )
    const dir = join(home.appHome, 'restore-operations', F1)
    await Bun.write(join(dir, 'operation.json'), canceled)
    const listed = (await commands.status()).operation
    expect(listed?.payload.operationId).toBe(operationId)
    const all = (await home.operations().status()).operation
    expect(all?.payload.operationId).toBe(operationId)
    expect(readFileSync(join(dir, 'operation.json'), 'utf8')).toBe(canceled)
    expect(parseRestoreOperation(canceled).payload.request).toBeUndefined()
  })
})
