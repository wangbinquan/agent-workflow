// RFC-370 §9.2 V2: the task image's side of the workspace protocol — one command decodes its request, runs the operation it
// names and records the outcome in the task volume. Which owner serves which operation is a table the assembly states
// (RFC-739, `bootstrap/workspaceTaskImage.ts`).
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { errorText } from '@/platform/errors/errorText'
import {
  decodeWorkspaceHelperArguments,
  workspaceHelperFailureOf,
  type WorkspaceHelperOutcome,
} from './workspaceProtocol'
import { requireWorkPath } from './workVolumePath'

const VOLUME_ROOT = '/work'

export interface WorkspaceHelperCall {
  readonly operation: string
  readonly input: unknown
  readonly signal: AbortSignal | undefined
  readonly volumeRoot: string
}

/** One owner's operations: the names it serves and how a call reaches it. */
export interface WorkspaceHelperOwner {
  readonly operations: readonly string[]
  readonly run: (call: WorkspaceHelperCall) => unknown
}

export type WorkspaceHelperOperations = (
  operation: string,
  input: unknown,
  signal?: AbortSignal,
  volumeRoot?: string,
) => Promise<unknown>

/** Every operation goes to the owner that names it; one nobody names goes to `otherwise`, which knows what to refuse. */
export function createWorkspaceHelperOperations(input: {
  readonly owners: readonly WorkspaceHelperOwner[]
  readonly otherwise: WorkspaceHelperOwner['run']
}): WorkspaceHelperOperations {
  const runs = new Map<string, WorkspaceHelperOwner['run']>()
  for (const owner of input.owners)
    for (const operation of owner.operations) {
      if (runs.has(operation))
        throw new Error(`workspace-helper-operation-has-two-owners:${operation}`)
      runs.set(operation, owner.run)
    }
  return async (operation, value, signal, volumeRoot = VOLUME_ROOT) =>
    (runs.get(operation) ?? input.otherwise)({ operation, input: value, signal, volumeRoot })
}

/** The outcome is published atomically: a reader sees either no file or the
 * complete outcome, never a partial one, even across a container restart. */
export function writeWorkspaceHelperOutcome(
  resultPath: string,
  outcome: WorkspaceHelperOutcome,
  volumeRoot = VOLUME_ROOT,
): void {
  const target = requireWorkPath(resultPath, volumeRoot)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  const fd = openSync(temporary, 'w', 0o600)
  try {
    writeSync(fd, JSON.stringify(outcome))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, target)
  const directory = openSync(dirname(target), 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

/** Runs only in the CS task image. Control-plane services call this through
 * command subtasks; they never gain native Git, filesystem or script effects.
 * Stdout and stderr carry only the native operation's own output. */
export async function runWorkspaceHelperCommand(input: {
  readonly chunks: readonly string[]
  /** What the operations read from the process environment, put there before the request is decoded. */
  readonly environment: (
    env: Readonly<Record<string, string | undefined>>,
  ) => Readonly<Record<string, string>>
  readonly execute: WorkspaceHelperOperations
  readonly volumeRoot?: string
}): Promise<number> {
  const volumeRoot = input.volumeRoot ?? VOLUME_ROOT
  const stop = new AbortController()
  const onStop = () => stop.abort()
  process.once('SIGTERM', onStop)
  process.once('SIGINT', onStop)
  let resultPath: string | undefined
  try {
    Object.assign(process.env, input.environment(process.env))
    const request = decodeWorkspaceHelperArguments(input.chunks)
    resultPath = request.resultPath
    const value = await input.execute(request.operation, request.input, stop.signal, volumeRoot)
    writeWorkspaceHelperOutcome(resultPath, { ok: true, value: value ?? null }, volumeRoot)
    return 0
  } catch (error) {
    const failure = workspaceHelperFailureOf(error)
    if (resultPath !== undefined) {
      try {
        writeWorkspaceHelperOutcome(resultPath, { ok: false, error: failure }, volumeRoot)
      } catch (writeError) {
        console.error(`workspace helper could not record its outcome: ${errorText(writeError)}`)
      }
    }
    console.error(`${failure.code}: ${failure.message}`)
    return 1
  } finally {
    process.off('SIGTERM', onStop)
    process.off('SIGINT', onStop)
  }
}
