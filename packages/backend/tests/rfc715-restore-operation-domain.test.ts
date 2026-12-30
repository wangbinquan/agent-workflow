// RFC-715 (RFC-294 W9-E, first batch) — the restore operation's pure decisions: identity, legal transitions (a failure
// never changes the phase), admission (resume / result / re-accept / conflict), the boot's decision and the rollback
// window. Locks design §0 2.1–2.2, §0 3 and §0 4 against regressions without any I/O.
// RFC-749 changed when a PostgreSQL operation can no longer be canceled: once it begins to write into the target, not once it
// is claimed. A backup that this release refuses was claimed as well, and could then be neither resumed nor canceled.
import { describe, expect, test } from 'bun:test'
import {
  canCancelRestore,
  decideBootRestoreAction,
  decideRestoreAdmission,
  latestVerifiedDuplicate,
  newRestoreOperation,
  openRestoreView,
  parseRestoreOperation,
  restoreBoundStateServable,
  restoreOperationIdentity,
  restoreReplacementStarted,
  restoreRollbackEligibility,
  reviseRestoreOperation,
  serializeRestoreOperation,
  RestoreOperationError,
  type RestoreOperation,
} from '@/modules/system-operations/domain/restoreOperation'

const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`
const owner = { pid: 1234, host: 'h', nonce: 'n', at: 1 }
const options = { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false }

function accepted(
  input: Partial<{
    mode: 'cold' | 'staged'
    provider: 'sqlite' | 'postgresql'
    digest: string
    bound: string | null
  }> = {},
): RestoreOperation {
  return newRestoreOperation({
    mode: input.mode ?? 'cold',
    provider: input.provider ?? 'sqlite',
    artifactDigest: input.digest ?? DIGEST_A,
    artifactBytes: 10,
    boundGenerationId: input.bound === undefined ? 'dbg_live_000001' : input.bound,
    boundPointerDigest: input.bound === null ? null : `sha256:${'c'.repeat(64)}`,
    options,
    owner,
    now: 100,
  })
}

const staged = {
  direction: 'same' as const,
  migrated: false,
  safetyBackupPath: null,
  filesystemSafetyBackupPath: null,
  restoredConfig: true,
  restoredSkills: true,
  includesWorktrees: false,
  sourceGenerationId: 'dbg_source_00001',
  tableRows: { users: 1 },
}

function verified(input: Parameters<typeof accepted>[0] = {}): RestoreOperation {
  let operation = reviseRestoreOperation(accepted(input), { kind: 'staged', staged }, 200)
  for (const step of [
    'config-swapped',
    'skills-swapped',
    'pointer-retained',
    'pointer-written',
  ] as const)
    operation = reviseRestoreOperation(operation, { kind: 'step', step }, 300)
  operation = reviseRestoreOperation(operation, { kind: 'replaced' }, 400)
  return reviseRestoreOperation(
    operation,
    { kind: 'verified', result: { normalized: {}, worktreesReconstructed: 0 } },
    500,
  )
}

describe('RFC-715 identity', () => {
  test('the same backup on the same generation is the same operation; a new generation is a new one', () => {
    const a = restoreOperationIdentity({
      artifactDigest: DIGEST_A,
      boundGenerationId: 'dbg_live_000001',
    })
    expect(a).toEqual(
      restoreOperationIdentity({ artifactDigest: DIGEST_A, boundGenerationId: 'dbg_live_000001' }),
    )
    expect(a.operationId).toMatch(/^dbm_restore_[a-f0-9]{32}$/)
    expect(a.generationId).toBe(`dbg_restore_${a.operationId.slice('dbm_restore_'.length)}`)
    expect(
      restoreOperationIdentity({ artifactDigest: DIGEST_A, boundGenerationId: 'dbg_live_000002' })
        .operationId,
    ).not.toBe(a.operationId)
    expect(
      restoreOperationIdentity({ artifactDigest: DIGEST_B, boundGenerationId: 'dbg_live_000001' })
        .operationId,
    ).not.toBe(a.operationId)
  })

  test('a home without a pointer binds the constant `none` (a retry after a kill resumes)', () => {
    const first = restoreOperationIdentity({ artifactDigest: DIGEST_A, boundGenerationId: null })
    expect(first).toEqual(
      restoreOperationIdentity({ artifactDigest: DIGEST_A, boundGenerationId: null }),
    )
    // RFC-715 implementation gate: the retry runs in ANOTHER process, so the binding must be the constant itself
    // (a per-process placeholder compared equal above and still split a pointer-less retry into a second operation).
    const h = new Bun.CryptoHasher('sha256').update(`${DIGEST_A}:none`).digest('hex').slice(0, 32)
    expect(first).toEqual({ operationId: `dbm_restore_${h}`, generationId: `dbg_restore_${h}` })
  })
})

describe('RFC-715 transitions', () => {
  test('accepted → staged → replaced → verified, journal round-trips with its digest', () => {
    const operation = verified()
    expect(operation.payload.phase).toBe('verified')
    expect(operation.payload.status).toBe('verified')
    expect(operation.payload.revision).toBe(7)
    expect(parseRestoreOperation(serializeRestoreOperation(operation))).toEqual(operation)
  })

  test('a failure is recorded beside the phase and does not change it', () => {
    const failed = reviseRestoreOperation(
      accepted(),
      { kind: 'failed', failure: { step: 'stage', code: 'x', message: 'disk full' } },
      150,
    )
    expect(failed.payload.phase).toBe('accepted')
    expect(failed.payload.status).toBe('open')
    expect(failed.payload.failure).toEqual({
      phase: 'accepted',
      step: 'stage',
      code: 'x',
      message: 'disk full',
      at: 150,
    })
    // The next successful step clears it.
    expect(
      reviseRestoreOperation(failed, { kind: 'staged', staged }, 160).payload.failure,
    ).toBeNull()
  })

  test('illegal transitions are refused', () => {
    expect(() => reviseRestoreOperation(accepted(), { kind: 'replaced' }, 1)).toThrow(
      RestoreOperationError,
    )
    expect(() =>
      reviseRestoreOperation(
        accepted(),
        { kind: 'verified', result: { normalized: {}, worktreesReconstructed: 0 } },
        1,
      ),
    ).toThrow(/not legal/)
    const stagedOperation = reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)
    // `replaced` only after the pointer is written.
    expect(() => reviseRestoreOperation(stagedOperation, { kind: 'replaced' }, 3)).toThrow(
      /pointer/,
    )
    // Cancel only before staging.
    expect(() =>
      reviseRestoreOperation(stagedOperation, { kind: 'canceled', reason: 'requested' }, 3),
    ).toThrow(/cancel/)
    // A PostgreSQL restore has no rollback.
    expect(() =>
      reviseRestoreOperation(
        reviseRestoreOperation(accepted({ provider: 'postgresql' }), { kind: 'staged', staged }, 2),
        { kind: 'rolled-back' },
        3,
      ),
    ).toThrow(/SQLite-only/)
    // Ended operations take no more failures.
    expect(() =>
      reviseRestoreOperation(
        verified(),
        { kind: 'failed', failure: { step: 's', code: 'c', message: 'm' } },
        9,
      ),
    ).toThrow(/ended/)
  })

  test('a tampered journal is refused by its digest', () => {
    const text = serializeRestoreOperation(accepted()).replace('"accepted"', '"staged"')
    expect(() => parseRestoreOperation(text)).toThrow(/digest mismatch/)
  })
})

describe('RFC-715 admission', () => {
  test('the same open operation resumes, a verified one returns its result, an ended one is re-accepted', () => {
    const open = accepted()
    expect(
      decideRestoreAdmission({
        operationId: open.payload.operationId,
        existing: open,
        open: [openRestoreView(open)],
      }).kind,
    ).toBe('resume')
    const done = verified()
    expect(
      decideRestoreAdmission({ operationId: done.payload.operationId, existing: done, open: [] })
        .kind,
    ).toBe('result')
    const canceled = reviseRestoreOperation(
      accepted(),
      { kind: 'canceled', reason: 'requested' },
      2,
    )
    expect(
      decideRestoreAdmission({
        operationId: canceled.payload.operationId,
        existing: canceled,
        open: [],
      }).kind,
    ).toBe('reaccept')
    expect(
      decideRestoreAdmission({ operationId: 'dbm_restore_x', existing: null, open: [] }).kind,
    ).toBe('accept')
  })

  test('another open physical operation — a restore of another backup, a provider move, an epoch switch — conflicts', () => {
    const other = accepted({ digest: DIGEST_B })
    for (const open of [
      openRestoreView(other),
      { kind: 'provider-move' as const, operationId: 'dbm_move', phase: 'copying', next: 'x' },
      { kind: 'epoch-switch' as const, operationId: 'dbm_e2_x', phase: 'frozen', next: 'y' },
    ]) {
      const decision = decideRestoreAdmission({
        operationId: accepted().payload.operationId,
        existing: null,
        open: [open],
      })
      expect(decision).toEqual({ kind: 'conflict', open })
      // RFC-715 implementation gate: the same open restore does not resume past another open operation either.
      const same = accepted()
      expect(
        decideRestoreAdmission({
          operationId: same.payload.operationId,
          existing: same,
          open: [openRestoreView(same), open],
        }),
      ).toEqual({ kind: 'conflict', open })
    }
  })
})

describe('RFC-715 boot decision', () => {
  test('nothing open → serve; an unclean verified operation → cleanup', () => {
    expect(
      decideBootRestoreAction({ open: [], unclean: [], liveGenerationId: null, retryFailed: true }),
    ).toEqual({
      kind: 'serve',
    })
    const done = verified()
    expect(
      decideBootRestoreAction({
        open: [],
        unclean: [done],
        liveGenerationId: null,
        retryFailed: true,
      }).kind,
    ).toBe('cleanup')
  })

  test('a staged operation bound to another generation is not applied (stale binding)', () => {
    const staged = accepted({ mode: 'staged' })
    expect(
      decideBootRestoreAction({
        open: [staged],
        unclean: [],
        liveGenerationId: 'dbg_moved_000001',
        retryFailed: true,
      }).kind,
    ).toBe('cancel-stale')
    expect(
      decideBootRestoreAction({
        open: [staged],
        unclean: [],
        liveGenerationId: 'dbg_live_000001',
        retryFailed: true,
      }).kind,
    ).toBe('drive')
  })

  test('a recorded failure is refused when the boot does not retry, driven when it does', () => {
    const failed = reviseRestoreOperation(
      reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2),
      {
        kind: 'failed',
        failure: { step: 'verify', code: 'restore-verification-failed', message: 'm' },
      },
      3,
    )
    const refused = decideBootRestoreAction({
      open: [failed],
      unclean: [],
      liveGenerationId: 'dbg_live_000001',
      retryFailed: false,
    })
    expect(refused.kind).toBe('refuse')
    if (refused.kind === 'refuse') {
      expect(refused.guidance).toContain(
        `agent-workflow restore resume ${failed.payload.operationId}`,
      )
      expect(refused.guidance).toContain(
        `agent-workflow restore rollback ${failed.payload.operationId}`,
      )
    }
    expect(
      decideBootRestoreAction({
        open: [failed],
        unclean: [],
        liveGenerationId: 'x',
        retryFailed: true,
      }).kind,
    ).toBe('drive')
  })

  test('the bound state is servable only before replacement (SQLite) / before staging (PostgreSQL)', () => {
    const sqliteStaged = reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)
    expect(restoreBoundStateServable(sqliteStaged.payload)).toBeTrue()
    const swapped = reviseRestoreOperation(
      sqliteStaged,
      { kind: 'step', step: 'config-swapped' },
      3,
    )
    expect(restoreReplacementStarted(swapped.payload)).toBeTrue()
    expect(restoreBoundStateServable(swapped.payload)).toBeFalse()
    const pgStaged = reviseRestoreOperation(
      accepted({ provider: 'postgresql' }),
      { kind: 'staged', staged },
      2,
    )
    expect(restoreBoundStateServable(pgStaged.payload)).toBeFalse()
    expect(restoreBoundStateServable(accepted({ provider: 'postgresql' }).payload)).toBeTrue()
  })
})

describe('RFC-715 rollback window and cancel', () => {
  test('SQLite: open past acceptance, or verified with an empty first-write marker', () => {
    const stagedOperation = reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)
    expect(
      restoreRollbackEligibility({ operation: stagedOperation, firstLiveWriteAt: null }).eligible,
    ).toBeTrue()
    expect(restoreRollbackEligibility({ operation: accepted(), firstLiveWriteAt: null })).toEqual({
      eligible: false,
      reason: 'not-started',
    })
    expect(
      restoreRollbackEligibility({ operation: verified(), firstLiveWriteAt: null }).eligible,
    ).toBeTrue()
    expect(restoreRollbackEligibility({ operation: verified(), firstLiveWriteAt: 5 })).toEqual({
      eligible: false,
      reason: 'first-write',
    })
    expect(
      restoreRollbackEligibility({
        operation: verified(),
        firstLiveWriteAt: null,
        superseded: true,
      }),
    ).toEqual({ eligible: false, reason: 'superseded' })
    expect(
      restoreRollbackEligibility({
        operation: verified({ provider: 'postgresql' }),
        firstLiveWriteAt: null,
      }),
    ).toEqual({ eligible: false, reason: 'postgresql' })
  })

  test('cancel only an operation that has not staged anything', () => {
    expect(canCancelRestore(accepted())).toBeTrue()
    expect(
      canCancelRestore(reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)),
    ).toBeFalse()
    expect(canCancelRestore(verified())).toBeFalse()
  })

  // Implementation gate (mutation M15 survived): a duplicate is the newest verified restore of this very backup whose
  // generation is still live — after a later generation change the same backup is a new restore, not the old result.
  test('the duplicate candidate: newest verified, same backup, its generation still live', () => {
    const a = verified({ digest: DIGEST_A })
    const live = a.payload.generationId
    expect(
      latestVerifiedDuplicate({
        operations: [a],
        artifactDigest: DIGEST_A,
        liveGenerationId: live,
      }),
    ).toBe(a)
    expect(
      latestVerifiedDuplicate({
        operations: [a],
        artifactDigest: DIGEST_B,
        liveGenerationId: live,
      }),
    ).toBeNull()
    expect(
      latestVerifiedDuplicate({
        operations: [a],
        artifactDigest: DIGEST_A,
        liveGenerationId: 'dbg_moved_000001',
      }),
    ).toBeNull()
    const b = verified({ digest: DIGEST_B, bound: live })
    expect(
      latestVerifiedDuplicate({
        operations: [a, b],
        artifactDigest: DIGEST_A,
        liveGenerationId: live,
      }),
    ).toBeNull()
    expect(
      latestVerifiedDuplicate({
        operations: [accepted()],
        artifactDigest: DIGEST_A,
        liveGenerationId: live,
      }),
    ).toBeNull()
  })

  // RFC-715 implementation gate S3: a PostgreSQL target holds this operation's copy once a drive began to stage it
  // (a kill mid-copy left it there and the guidance advertised cancel, after which the next boot met a non-empty target
  // and refused with a misleading schema-drift error); SQLite stages privately and stays cancelable until staged.
  test('a PostgreSQL operation that writes into its target can no longer be canceled; a SQLite one still can', () => {
    for (const provider of ['sqlite', 'postgresql'] as const) {
      const fresh = accepted({ provider })
      expect(fresh.payload.times.stagingStartedAt).toBeNull()
      expect(canCancelRestore(fresh)).toBeTrue()
      const writing = reviseRestoreOperation(
        reviseRestoreOperation(fresh, { kind: 'claim', owner }, 6),
        { kind: 'staging' },
        7,
      )
      expect(writing.payload.times.stagingStartedAt).toBe(7)
      // A resumed drive says it again and keeps the first time.
      expect(
        reviseRestoreOperation(writing, { kind: 'staging' }, 9).payload.times.stagingStartedAt,
      ).toBe(7)
      expect(canCancelRestore(writing)).toBe(provider === 'sqlite')
      const failed = reviseRestoreOperation(
        writing,
        { kind: 'failed', failure: { step: 'stage', code: 'x', message: 'killed mid-copy' } },
        8,
      )
      const next = openRestoreView(failed).next
      expect(next).toContain(`agent-workflow restore resume ${failed.payload.operationId}`)
      if (provider === 'postgresql') expect(next).not.toContain('restore cancel')
      else expect(next).toContain('agent-workflow restore cancel')
    }
    // A staged PostgreSQL restore whose boot drive was killed mid-copy (no failure recorded): resume only.
    const stagedWriting = reviseRestoreOperation(
      accepted({ mode: 'staged', provider: 'postgresql' }),
      { kind: 'staging' },
      7,
    )
    expect(openRestoreView(stagedWriting).next).toBe(
      `agent-workflow restore resume ${stagedWriting.payload.operationId}`,
    )
  })

  test('a drive that refused the backup before it wrote anything leaves an operation that can be canceled', () => {
    for (const provider of ['sqlite', 'postgresql'] as const)
      for (const mode of ['cold', 'staged'] as const) {
        const claimed = reviseRestoreOperation(
          accepted({ provider, mode }),
          { kind: 'claim', owner },
          7,
        )
        expect(claimed.payload.times.stagingStartedAt).toBeNull()
        const refused = reviseRestoreOperation(
          claimed,
          { kind: 'failed', failure: { step: 'stage', code: 'x', message: 'refused' } },
          8,
        )
        expect(canCancelRestore(refused)).toBeTrue()
        expect(openRestoreView(refused).next).toContain('agent-workflow restore cancel')
      }
  })

  test('what is staged already is not staged again', () => {
    const operation = reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)
    expect(() => reviseRestoreOperation(operation, { kind: 'staging' }, 3)).toThrow(
      'stage only after acceptance',
    )
  })

  // RFC-715 implementation gate: the conflict a refused request (or upgrade) prints names the commands that end the
  // open restore. A failed acceptance can still be canceled — it used to name only `restore resume`, which cannot
  // succeed when the archive itself is refused (an adopted epoch-1 marker wedged the automatic upgrade).
  test('the open-operation view names the commands that end it', () => {
    const id = (operation: RestoreOperation) => operation.payload.operationId
    const stagedPending = accepted({ mode: 'staged' })
    expect(openRestoreView(stagedPending).next).toBe(
      'agent-workflow restore cancel (or restart the daemon to apply it)',
    )
    for (const mode of ['cold', 'staged'] as const) {
      const failed = reviseRestoreOperation(
        accepted({ mode }),
        { kind: 'failed', failure: { step: 'stage', code: 'x', message: 'refused' } },
        2,
      )
      expect(canCancelRestore(failed)).toBeTrue()
      expect(openRestoreView(failed).next).toContain(`agent-workflow restore resume ${id(failed)}`)
      expect(openRestoreView(failed).next).toContain('agent-workflow restore cancel')
    }
    const stagedSqlite = reviseRestoreOperation(accepted(), { kind: 'staged', staged }, 2)
    expect(openRestoreView(stagedSqlite).next).toContain(
      `agent-workflow restore rollback ${id(stagedSqlite)}`,
    )
    const stagedPostgresql = reviseRestoreOperation(
      accepted({ provider: 'postgresql' }),
      { kind: 'staged', staged },
      2,
    )
    expect(openRestoreView(stagedPostgresql).next).toBe(
      `agent-workflow restore resume ${id(stagedPostgresql)}`,
    )
  })
})
