// RFC-739: the platform's side of a hosted switch, spoken over its versioned control URL (U6). It keeps the operation's
// artifacts, confirms that the source is frozen, observes and reverses the activation, and hands out an old backup.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCrewStationObjectReader } from '@/platform/crewstation/objectStorage'
import { createCrewStationPlatformApi } from '@/platform/crewstation/platformApi'
import type { InventoryObjectReader } from '@/platform/content/inventory/objects'
import { bytesDigest } from '@/platform/persistence/migration/conversion/digest'
import type { HostedEpochSwitchControl } from '../epochSwitch/hostedActivation'
import type { HostedFreezeAcknowledgement } from '../epochSwitch/hostedFreeze'
import type { HostedEpochArtifacts } from '../epochSwitch/metaJournal'

/** What the platform does for one operation. */
export interface HostedSwitchPlatform {
  readonly artifacts: HostedEpochArtifacts
  verifyFreeze(acknowledgement: HostedFreezeAcknowledgement): Promise<boolean>
  readonly control: HostedEpochSwitchControl
  downloadBackup(reference: string, destination: string): Promise<string>
  readonly objects: InventoryObjectReader
  /** The platform knows whether the installation ever ran on SQLite. */
  readonly sourceBornOnPostgresql: boolean
}

export function createHostedSwitchPlatform(
  env: Readonly<Record<string, string | undefined>>,
): (operationId: string) => HostedSwitchPlatform {
  const url = env.CS_DATABASE_MIGRATION_CONTROL_URL
  if (!url)
    throw new Error(
      'CS_DATABASE_MIGRATION_CONTROL_URL is required; the CrewStation migration control adapter must be integrated before a hosted epoch switch',
    )
  const api = createCrewStationPlatformApi({ baseUrl: url })
  return (operationId) => {
    const path = `/v1/operations/${encodeURIComponent(operationId)}`
    return {
      sourceBornOnPostgresql: env.CS_DATABASE_MIGRATION_SOURCE_BORN_ON_POSTGRESQL === '1',
      objects: createCrewStationObjectReader({
        baseUrl: env.CS_PLATFORM_API_URL ?? url,
        token: env.CS_PLATFORM_API_TOKEN,
      }),
      artifacts: {
        async writeOnce(id, name, bytes) {
          const digest = bytesDigest(bytes)
          const receipt = await api.post<{ digest: string; bytes: number }>(`${path}/artifacts`, {
            operationId: id,
            name,
            digest,
            bytes: Buffer.from(bytes).toString('base64'),
            requestKey: `${id}:${name}:${digest}`,
          })
          if (receipt.digest !== digest || receipt.bytes !== bytes.byteLength)
            throw new Error('hosted-artifact-receipt-mismatch')
          return {
            path: `${path}/artifacts/${encodeURIComponent(name)}`,
            digest,
            bytes: receipt.bytes,
          }
        },
        async read(id, name) {
          const value = await api.get<{ bytes: string; digest: string } | null>(
            `${path}/artifacts`,
            { operationId: id, name },
          )
          if (!value) return null
          const bytes = Buffer.from(value.bytes, 'base64')
          if (bytesDigest(bytes) !== value.digest)
            throw new Error('hosted-artifact-content-mismatch')
          return bytes
        },
      },
      verifyFreeze: async (acknowledgement) =>
        (await api.post<{ verified: boolean }>(`${path}/freeze/verify`, acknowledgement)).verified,
      control: {
        async prepared(input) {
          await api.post(`${path}/prepared`, {
            ...input,
            requestKey: `${input.operationId}:${input.receiptDigest}`,
          })
        },
        observe: (id) => api.get(`${path}/activation`, { operationId: id }),
        async rollback() {
          await api.post(`${path}/rollback`, { requestKey: `${operationId}:rollback` })
        },
      },
      async downloadBackup(reference, destination) {
        const artifact = await api.get<{ bytes: string; digest: string }>(`${path}/backup`, {
          reference,
        })
        const bytes = Buffer.from(artifact.bytes, 'base64')
        if (bytesDigest(bytes) !== artifact.digest)
          throw new Error('hosted-restore-artifact-mismatch')
        await mkdir(destination, { recursive: true })
        const file = join(destination, 'source-backup.tar.gz')
        await writeFile(file, bytes)
        return file
      },
    }
  }
}
