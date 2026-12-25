// RFC-398 design §1 / §3.4: adapt the module's journal identities to the database provisioning port.
import type { DatabaseProvisioning } from '@/platform/persistence/migration/databaseProvisioning'
import { createPostgresqlProvisioning } from '@/platform/persistence/migration/postgresqlProvisioning'
import type { EpochTargetProvisioningPort } from '../../application/ports/epochSwitch'
import { readEpochTargetEvidence } from './installationProbe'

/** The target and scratch databases of an automatic upgrade, on the server the installation already uses. */
export function createServerUpgradeProvisioning(
  input: Omit<Parameters<typeof createPostgresqlProvisioning>[0], 'readTargetEvidence'>,
): EpochTargetProvisioningPort {
  return createAutoUpgradeProvisioning(
    createPostgresqlProvisioning({ ...input, readTargetEvidence: readEpochTargetEvidence }),
  )
}

export function createAutoUpgradeProvisioning(
  database: DatabaseProvisioning,
): EpochTargetProvisioningPort {
  const port: EpochTargetProvisioningPort = {
    prepare: (request) => database.prepare(request),
    retained: () => database.retained(),
    // RFC-626 §3.5: the read-only question the session asks before it records anything.
    ...(database.precheck ? { precheck: () => database.precheck!() } : {}),
    async nextTargetLocation(previous, next) {
      if (!next.payload.run || !next.payload.target.generationId)
        throw new Error('postgresql-next-generation-required')
      if (
        previous.payload.operationId !== next.payload.operationId ||
        next.payload.run!.runId === previous.payload.run?.runId
      )
        throw new Error('postgresql-next-run-identity-invalid')
      const receipt = await port.prepare({
        sessionOperationId: next.payload.operationId,
        runId: next.payload.run!.runId,
        generationId: next.payload.target.generationId,
      })
      if (next.payload.inputs.scratchProfileRef !== receipt.scratch.profileRef)
        throw new Error('postgresql-next-scratch-binding-mismatch')
      return { kind: 'postgresql-target', profileRef: receipt.target.profileRef }
    },
  }
  return port
}
