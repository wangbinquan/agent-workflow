// RFC-716 — the restore door's archive check. Before an archive is classified, planned, staged or restored, it is read
// once: gunzip checks every member's CRC-32 / ISIZE (one flipped byte outside the database payload used to restore a
// silently different skill file, research P13; `tar -t` misses it, P14) and the sha-256 of the bytes is compared with
// the receipt beside the archive. A damaged archive is refused with `restore-artifact-damaged`; the CLI's
// `--skip-integrity-check` skips this check (and the database `quick_check`, as before). The digest is the restore
// operation's `artifactDigest`: the verifier instance keeps it (one per composed restore assembly; the CLI shares one
// between the classification and the restore operations), so the door does not read the file again.
import { resolve } from 'node:path'
import { statSync } from 'node:fs'
import { DomainError } from '@/platform/errors/domainErrors'
import { readBackTarGz } from '@/platform/persistence/archiveReadBack'
import type { BackupReceipt } from '../../domain/backupOperation'
import type { RestoreArtifactFacts } from '../../application/ports/restoreOperations'
import { readBackupReceipts } from './backupCatalog'
import { receiptBeside } from './backupPublication'

interface Verified {
  readonly key: string
  readonly facts: RestoreArtifactFacts
}

function identityOf(path: string): { readonly resolved: string; readonly key: string } {
  const resolved = resolve(path)
  const stat = statSync(resolved)
  return { resolved, key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` }
}

export function restoreArtifactDamagedError(path: string, reason: string): DomainError {
  return new DomainError(
    'restore-artifact-damaged',
    `restore refused: the backup archive is damaged (${reason}): ${path}. ` +
      'It cannot be restored as it is; pick another backup (agent-workflow backup list), ' +
      'or pass --skip-integrity-check to restore it anyway (unsafe).',
    'validation',
    { path, reason },
  )
}

/** The restore door's archive check, with the digests this instance verified (RFC-546: an instance, not a module map). */
export interface RestoreArtifactVerifier {
  /**
   * Read the archive once (gunzip + sha-256 + the tar walk) and compare it with the receipt beside it. Throws
   * `restore-artifact-damaged`; returns the digest and the matching receipt.
   */
  verify(path: string): Promise<RestoreArtifactFacts & { readonly receipt: BackupReceipt | null }>
  /**
   * RFC-715's `artifactDigest` of an archive: the verified digest when this instance already read it, otherwise one
   * read (the `--skip-integrity-check` path digests without judging the gzip stream).
   */
  digest(
    path: string,
    digestOf: (path: string) => Promise<RestoreArtifactFacts>,
  ): Promise<RestoreArtifactFacts>
  /** The receipt naming a verified archive: beside it, or in the installation's catalog with the same digest. */
  receiptFor(
    appHome: string,
    path: string,
  ): Pick<BackupReceipt, 'backupId' | 'kind' | 'times'> | null
}

export function createRestoreArtifactVerifier(): RestoreArtifactVerifier {
  const verified = new Map<string, Verified>()
  const known = (path: string): RestoreArtifactFacts | null => {
    try {
      const { resolved, key } = identityOf(path)
      const cached = verified.get(resolved)
      return cached !== undefined && cached.key === key ? cached.facts : null
    } catch {
      return null
    }
  }
  return Object.freeze({
    async verify(path: string) {
      const { resolved, key } = identityOf(path)
      let facts = known(resolved)
      if (facts === null) {
        try {
          const readBack = await readBackTarGz(resolved)
          facts = { digest: readBack.digest, bytes: readBack.sizeBytes }
        } catch (error) {
          throw restoreArtifactDamagedError(
            path,
            error instanceof Error ? error.message : String(error),
          )
        }
        // An archive that changed while it was read is not the one that was checked.
        if (identityOf(resolved).key !== key)
          throw restoreArtifactDamagedError(path, 'the archive changed while it was read')
        verified.set(resolved, { key, facts })
      }
      const receipt = receiptBeside(resolved)
      if (
        receipt !== null &&
        (receipt.archiveDigest !== facts.digest || receipt.sizeBytes !== facts.bytes)
      )
        throw restoreArtifactDamagedError(
          path,
          `its bytes differ from its receipt ${receipt.backupId}`,
        )
      return { ...facts, receipt }
    },
    async digest(path: string, digestOf: (path: string) => Promise<RestoreArtifactFacts>) {
      return known(path) ?? (await digestOf(path))
    },
    receiptFor(appHome: string, path: string) {
      const digest = known(path)?.digest ?? null
      if (digest === null) return null
      const beside = receiptBeside(path)
      if (beside !== null && beside.archiveDigest === digest) return beside
      return readBackupReceipts(appHome).find((receipt) => receipt.archiveDigest === digest) ?? null
    },
  })
}
