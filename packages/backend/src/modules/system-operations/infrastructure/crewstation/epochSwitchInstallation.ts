// RFC-739: what a hosted job answers when a switch asks about the installation. The platform decided all of it before the job
// started, so the answers are fixed.
import { join } from 'node:path'
import type { ContentRootSpec } from '@/platform/persistence/migration/run/types'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import type { HostedEpochJobContract } from '../../application/epochSwitch/hostedJob'
import type { SourceRetentionPort } from '../../application/ports/epochSwitch'
import type { HostedFreezeAcknowledgement } from '../epochSwitch/hostedFreeze'
import { HOSTED_SOURCE_PROFILE } from '../epochSwitch/switchDatabases'

/** Under this name a run records the program of a hosted job. */
export const HOSTED_SWITCH_CANDIDATE = 'rfc395-epoch2-hosted-candidate'

/** A PostgreSQL database that is there, and no switch in progress but the job's own. */
export const hostedInstallation: EpochSwitchDependencies['installation'] = async () => ({
  source: { kind: 'postgresql-database', profileRef: HOSTED_SOURCE_PROFILE },
  pointerBytes: null,
  facts: {
    pointer: null,
    provider: 'postgresql',
    sourceExists: true,
    operation: null,
    rfc349Operation: null,
    activationReceiptDigest: null,
    targetState: null,
    rollbackIncomplete: false,
  },
})

/** The platform keeps the source; the receipt only names it. */
export const hostedSourceRetention: SourceRetentionPort = {
  async retain({ source }) {
    switch (source.kind) {
      case 'backup':
        return [source.artifact]
      case 'postgresql-database':
      case 'sqlite-file':
        return [HOSTED_SOURCE_PROFILE]
    }
  },
}

/** The reference under which the platform stopped the writers of the source. It is asked to confirm it at every freeze. */
export function hostedFreezeAcknowledgement(
  job: Pick<HostedEpochJobContract, 'operationId' | 'sourceGenerationId' | 'freezeReference'>,
): HostedFreezeAcknowledgement {
  return {
    operationId: job.operationId,
    reference: job.freezeReference ?? '',
    sourceGenerationId: job.sourceGenerationId,
    writersStopped: job.freezeReference !== undefined,
  }
}

/** Files of an old release come with the objects of the platform, not with a home directory. */
export function hostedContentRoot(scratchRoot: string, operationId: string): ContentRootSpec {
  return {
    kind: 'app-home',
    root: join(scratchRoot, operationId, 'content'),
    runsSupplied: false,
    objects: 'crewstation',
  }
}

/** The key of the source installation, which has no home directory to keep it in. */
export function hostedSourceKey(
  env: Readonly<Record<string, string | undefined>>,
): () => Uint8Array | null {
  return () => {
    const key = env.CS_DATABASE_MIGRATION_SOURCE_KEY
    return key ? Buffer.from(key, 'base64') : null
  }
}
