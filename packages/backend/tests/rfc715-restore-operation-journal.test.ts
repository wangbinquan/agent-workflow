// RFC-715 design §0 2.3–2.4 — the file journal of restore operations: atomic acceptance (temporary directory renamed
// to the operation directory; the same identity accepted twice is the same operation), compare-and-swap rewrites
// (a stale writer is refused), the archive of an ended identity, the temporary-directory sweep (dead owners only) and
// fail-closed reading of a corrupt journal.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRestoreOperation } from '@/modules/system-operations/domain/restoreOperation'
import {
  createFileRestoreOperationJournal,
  restoreArtifactFacts,
} from '@/modules/system-operations/infrastructure/local/fileRestoreOperationJournal'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function fixture() {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc715-journal-'))
  homes.push(appHome)
  const artifact = join(appHome, 'backup.tar.gz')
  writeFileSync(artifact, 'backup bytes')
  return { appHome, artifact }
}

const operation = async (artifact: string, bound: string | null = 'dbg_live_000001') => {
  const facts = await restoreArtifactFacts(artifact)
  return newRestoreOperation({
    mode: 'staged',
    provider: 'sqlite',
    artifactDigest: facts.digest,
    artifactBytes: facts.bytes,
    boundGenerationId: bound,
    boundPointerDigest: bound === null ? null : `sha256:${'c'.repeat(64)}`,
    options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
    owner: { pid: process.pid, host: 'h', nonce: 'n', at: 1 },
    now: 10,
  })
}

describe('RFC-715 restore operation journal', () => {
  test('acceptance copies the archive and the journal atomically; the same identity is accepted once', async () => {
    const { appHome, artifact } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const created = await operation(artifact)
    const accepted = await journal.accept(created, artifact)
    expect(accepted).toEqual(created)
    expect(await journal.accept(created, artifact)).toBeNull()
    expect(journal.list().map((entry) => entry.payload.operationId)).toEqual([
      created.payload.operationId,
    ])
    expect(existsSync(journal.artifactPath(created.payload.operationId))).toBeTrue()
    expect(
      readdirSync(join(appHome, 'restore-operations')).filter((name) => name.startsWith('.tmp-')),
    ).toEqual([])
    expect(journal.hasAny()).toBeTrue()
  })

  test('a rewrite is a compare-and-swap: a writer holding a stale revision is refused', async () => {
    const { appHome, artifact } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const accepted = (await journal.accept(await operation(artifact), artifact))!
    const claimed = journal.revise(
      accepted,
      { kind: 'claim', owner: { pid: 2, host: 'h', nonce: 'x', at: 2 } },
      20,
    )
    expect(claimed.payload.revision).toBe(1)
    expect(() => journal.revise(accepted, { kind: 'canceled', reason: 'requested' }, 30)).toThrow(
      /changed underneath/,
    )
    expect(
      journal.revise(claimed, { kind: 'canceled', reason: 'requested' }, 30).payload.status,
    ).toBe('canceled')
  })

  test('an ended identity is archived before it is accepted again', async () => {
    const { appHome, artifact } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const accepted = (await journal.accept(await operation(artifact), artifact))!
    const canceled = journal.revise(accepted, { kind: 'canceled', reason: 'requested' }, 20)
    journal.archive(canceled)
    expect(journal.read(canceled.payload.operationId)).toBeNull()
    expect(readdirSync(join(appHome, 'restore-operations', '.history'))).toHaveLength(1)
    expect(await journal.accept(await operation(artifact), artifact)).not.toBeNull()
  })

  test('only temporary acceptances of dead processes are swept', async () => {
    const { appHome } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const root = join(appHome, 'restore-operations')
    mkdirSync(join(root, '.tmp-999999-dead'), { recursive: true })
    mkdirSync(join(root, `.tmp-${process.pid}-mine`), { recursive: true })
    expect(journal.hasAny()).toBeTrue()
    expect(journal.sweepTemporary()).toBe(1)
    expect(existsSync(join(root, '.tmp-999999-dead'))).toBeFalse()
    expect(existsSync(join(root, `.tmp-${process.pid}-mine`))).toBeTrue()
  })

  test('a corrupt journal fails closed (the boot never guesses)', async () => {
    const { appHome, artifact } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const accepted = (await journal.accept(await operation(artifact), artifact))!
    writeFileSync(
      join(appHome, 'restore-operations', accepted.payload.operationId, 'operation.json'),
      '{"payload":',
    )
    expect(() => journal.list()).toThrow(/unreadable/)
  })

  test('a home that never restored is not touched by the boot step', () => {
    const { appHome } = fixture()
    expect(createFileRestoreOperationJournal({ appHome }).hasAny()).toBeFalse()
  })

  // RFC-715 implementation gate: "the newest restore" (duplicates, the rollback window's `superseded`) is the last of
  // `list()`, so the journal must list by acceptance time, never by directory (operation id) order.
  test('operations are listed oldest first by acceptance time, whatever their ids', async () => {
    const { appHome, artifact } = fixture()
    const journal = createFileRestoreOperationJournal({ appHome })
    const accepted: string[] = []
    for (let index = 0; index < 4; index++) {
      writeFileSync(artifact, `backup bytes ${index}`)
      const facts = await restoreArtifactFacts(artifact)
      const created = newRestoreOperation({
        mode: 'cold',
        provider: 'sqlite',
        artifactDigest: facts.digest,
        artifactBytes: facts.bytes,
        boundGenerationId: 'dbg_live_000001',
        boundPointerDigest: `sha256:${'c'.repeat(64)}`,
        options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
        owner: { pid: process.pid, host: 'h', nonce: 'n', at: 1 },
        now: 100 + index,
      })
      await journal.accept(created, artifact)
      accepted.push(created.payload.operationId)
    }
    expect([...accepted].sort()).not.toEqual(accepted)
    expect(journal.list().map((entry) => entry.payload.operationId)).toEqual(accepted)
  })
})
