import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { WorkspaceHelper } from '@/platform/crewstation/workspaceProtocol'
import {
  hostedVolumeLocation,
  type WorkspaceLocations,
} from '@/modules/source-control/public/participants'
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import type {
  VerificationCommandEffectsFactory,
  VerificationProgramRef,
} from '../../application/ports/verificationCommandEffects'
import { programCannotStart } from '../../domain/verificationProfile'
import { HOSTED_START_FAILURE, type HostedVerificationReceipt } from './taskImageVerification'

const startErrorOf = (error: unknown): string | null =>
  error instanceof Error && error.message.startsWith(HOSTED_START_FAILURE)
    ? error.message.slice(HOSTED_START_FAILURE.length)
    : null

export function createCrewStationVerificationCommandEffectsFactory(input: {
  readonly helper: WorkspaceHelper
  /** RFC-733: Source Control's interpretation of references (it replaced the `locate` / `reference` closures). */
  readonly locations: WorkspaceLocations
  readonly retainWorkspace: (reference: string, retained: boolean) => void
}): VerificationCommandEffectsFactory {
  // The verification ports carry the workspace reference as a string; a hosted command runs in its volume.
  const locate = (reference: string) =>
    hostedVolumeLocation(input.locations, storedWorkspaceRef(reference))
  return {
    async environment(workspaceRef) {
      const source = locate(workspaceRef)
      return await input.helper.call(source.taskId, 'verification-command', {
        method: 'environment',
        path: source.path,
      })
    },
    create({ evidence }) {
      const programs = new WeakMap<
        VerificationProgramRef,
        { programRef: string; argsRef: string | null; workspaceRef: string; id: string }
      >()
      return {
        async invokeBehavior(request) {
          const source = locate(request.workspaceRef)
          input.retainWorkspace(request.workspaceRef, true)
          const result = await input.helper.call<{
            exitCode: number
            timedOut: boolean
            outputJson: string
            error: string
          }>(
            source.taskId,
            'verification-command',
            {
              method: 'behavior',
              path: source.path,
              id: randomUUID(),
              programRef: request.programRef,
              inputJson: request.inputJson,
              timeoutMs: request.timeoutMs,
            },
            { timeoutMs: request.timeoutMs + 30_000 },
          )
          input.retainWorkspace(request.workspaceRef, false)
          return result
        },
        async resolveProgram(request) {
          const source = locate(request.workspaceRef)
          if (
            !(await input.helper.call<boolean>(source.taskId, 'verification-command', {
              method: 'resolve',
              path: source.path,
              programRef: request.programRef,
              argsRef: request.argsRef,
            }))
          )
            return null
          const ref = {}
          programs.set(ref, { ...request, id: randomUUID() })
          return ref
        },
        async execute({ program, workspaceRef, step }) {
          const spec = programs.get(program)
          if (
            spec === undefined ||
            spec.workspaceRef !== workspaceRef ||
            spec.programRef !== step.programRef ||
            spec.argsRef !== step.argsRef
          )
            throw new Error('hosted-verification-program-owner-mismatch')
          const source = locate(workspaceRef)
          input.retainWorkspace(workspaceRef, true)
          // An uncertain call leaves the workspace retained. A retry uses the same
          // CS request and the task-image receipt; it cannot launch another writer.
          let receipt: HostedVerificationReceipt
          try {
            receipt = await input.helper.call<HostedVerificationReceipt>(
              source.taskId,
              'verification-command',
              {
                method: 'run',
                path: source.path,
                id: spec.id,
                step,
              },
              { operationId: `verification:${spec.id}`, timeoutMs: step.timeoutMs + 30_000 },
            )
          } catch (error) {
            const startError = startErrorOf(error)
            if (startError === null) throw error
            // Nothing was started, so nothing can still be writing.
            input.retainWorkspace(workspaceRef, false)
            if (!programCannotStart(startError)) throw error
            // A task container of an earlier version answers so for a script it cannot start. It left no receipt, so
            // there is nothing to dispose of.
            return {
              exitCode: null,
              timedOut: false,
              outputTailRef: await evidence.contexts.save(startError),
            }
          }
          input.retainWorkspace(workspaceRef, false)
          const outputTailRef =
            receipt.outputFile === null
              ? null
              : (
                  await evidence.putBlobFromFile(
                    input.locations.reference(source.taskId, receipt.outputFile),
                  )
                ).sha256
          await input.helper.call(
            source.taskId,
            'verification-command',
            { method: 'dispose', id: spec.id },
            { operationId: `verification-dispose:${spec.id}` },
          )
          return { exitCode: receipt.exitCode, timedOut: receipt.timedOut, outputTailRef }
        },
        async collectFiles({ workspaceRef, pattern }) {
          const source = locate(workspaceRef)
          const paths = await input.helper.call<string[]>(source.taskId, 'verification-command', {
            method: 'collect',
            path: source.path,
            pattern,
          })
          const result = []
          for (const path of paths)
            result.push({
              selector: `file-glob:${pattern}`,
              path,
              ...(await evidence.putBlobFromFile(
                input.locations.reference(source.taskId, posix.join(source.path, path)),
              )),
            })
          return result
        },
      }
    },
  }
}
