import { ulid } from 'ulid'

import type { Actor } from '../application/ports/actor'
import type { SecretBox } from '@/platform/contracts/secretBox'
import type { CommandContext } from '@/modules/identity-access/public/participants'
import type { ResourceRequestContext } from '../public/participants'
import type { PackageResourceRef } from '../public/types'
import type { BundleAppliedOp, BundleReceipt, BundleSkippedSecret } from '../domain/bundlePlan'
import type { HumanMemberMapping, ImportDecision } from '../application/package/commit'
import { exportResourcePackageFromReadPort } from '../application/package/export'
import { parseResourcePackage, type ParsedPackage } from '../application/package/parse'
import { buildPackagePreviewFromReadPort } from '../application/package/preview'
import type { PackageSecretInput } from '../application/package/secretInputs'

interface ResourcePackageExportFence {
  readonly expectedVersion?: number
  readonly expectedContentVersion?: number
  readonly expectedUpdatedAt?: number
  readonly expectedAclRevision?: number
  readonly expectedMetaRevision?: number
  readonly expectedConfigHash?: string
}

interface ResourcePackageInspectExecutionInput {
  readonly actor: Actor
  readonly bytes: Uint8Array
}

interface ResourcePackageApplyExecutionInput {
  readonly actor: Actor
  readonly bytes: Uint8Array
  readonly previewToken: string
  readonly decisions: readonly ImportDecision[]
  readonly humanMemberMappings: readonly HumanMemberMapping[]
  readonly secretInputs: readonly PackageSecretInput[]
}

interface ResourcePackageExportExecutionInput {
  readonly actor: Actor
  readonly root: PackageResourceRef
  readonly exportedAt: number
  readonly expect: ResourcePackageExportFence
}

/** RFC-455 — the package application's execution port, implemented over the `application/package` algorithm layer
 *  (moved from `services/resourcePackage/executionAdapter.ts`; bootstrap binds it). */
export interface ResourcePackageExecutionAdapter {
  inspect(context: CommandContext, input: ResourcePackageInspectExecutionInput): Promise<string>
  apply(context: CommandContext, input: ResourcePackageApplyExecutionInput): Promise<string>
  export(
    context: CommandContext,
    input: ResourcePackageExportExecutionInput,
  ): Promise<Readonly<{ zip: Uint8Array; filename: string }>>
}

interface ResourcePackageReadProvider {
  readonly reads: Parameters<typeof buildPackagePreviewFromReadPort>[0]
  readonly readSkillTree: Parameters<typeof exportResourcePackageFromReadPort>[1]
}

type ResourcePackagePersistedReceipt = Omit<BundleReceipt, 'applied' | 'skippedSecrets'> & {
  readonly applied: readonly (Omit<BundleAppliedOp, 'opId'> & { readonly operationId: string })[]
  readonly skippedSecrets?: readonly BundleSkippedSecret[]
}

/** Keep persisted receipt formats private to the mutation owners. Both initial
 * commits and durable replays expose the same package operation IDs over HTTP. */
function resourcePackageReceiptDocument(receipt: ResourcePackagePersistedReceipt): string {
  return JSON.stringify({
    ...receipt,
    applied: receipt.applied.map((item) => {
      const { operationId, ...resource } = item
      return { opId: operationId, ...resource }
    }),
  })
}

interface ResourcePackageAtomicApplyInput<TMutationSessionFactory> {
  readonly authority: ResourceRequestContext
  readonly actor: Actor
  readonly package: ParsedPackage
  readonly previewToken: string
  readonly decisions: readonly ImportDecision[]
  readonly humanMemberMappings: readonly HumanMemberMapping[]
  readonly secretInputs: readonly PackageSecretInput[]
  readonly mutationSessionFactory: TMutationSessionFactory
}

interface ResourcePackageAtomicApply<TMutationSessionFactory> {
  apply(
    input: ResourcePackageAtomicApplyInput<TMutationSessionFactory>,
  ): Promise<ResourcePackagePersistedReceipt>
}

export interface ResourcePackageExecutionAdapterDependencies<TMutationSessionFactory> {
  readonly box: SecretBox
  readonly provider: ResourcePackageReadProvider & {
    readonly mutationSessionFactory: TMutationSessionFactory
  }
  readonly atomicApply: ResourcePackageAtomicApply<TMutationSessionFactory>
  readonly id?: () => string
}

export function createResourcePackageExecutionAdapter<TMutationSessionFactory>(
  dependencies: ResourcePackageExecutionAdapterDependencies<TMutationSessionFactory>,
): ResourcePackageExecutionAdapter {
  const nextId = dependencies.id ?? ulid
  return Object.freeze({
    async inspect(
      _context: CommandContext,
      input: Parameters<ResourcePackageExecutionAdapter['inspect']>[1],
    ): Promise<string> {
      const pkg = await parseResourcePackage(input.bytes)
      const preview = await buildPackagePreviewFromReadPort(
        dependencies.provider.reads,
        input.actor,
        pkg,
        {
          box: dependencies.box,
          importId: nextId(),
        },
      )
      return JSON.stringify(preview)
    },
    async apply(
      context: CommandContext,
      input: Parameters<ResourcePackageExecutionAdapter['apply']>[1],
    ): Promise<string> {
      const receipt = await dependencies.atomicApply.apply({
        authority: context.authority,
        actor: input.actor,
        package: await parseResourcePackage(input.bytes),
        previewToken: input.previewToken,
        decisions: input.decisions,
        humanMemberMappings: input.humanMemberMappings,
        secretInputs: input.secretInputs,
        mutationSessionFactory: dependencies.provider.mutationSessionFactory,
      })
      return resourcePackageReceiptDocument(receipt)
    },
    async export(
      _context: CommandContext,
      input: Parameters<ResourcePackageExecutionAdapter['export']>[1],
    ) {
      const exported = await exportResourcePackageFromReadPort(
        dependencies.provider.reads,
        dependencies.provider.readSkillTree,
        input.actor,
        { type: input.root.kind, id: input.root.id },
        {
          exportedAt: input.exportedAt,
          expect: { ...input.expect },
        },
      )
      return Object.freeze({ zip: exported.zip, filename: exported.filename })
    },
  })
}
