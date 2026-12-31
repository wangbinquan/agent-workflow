// An opened wrapper run, for the tests that play one of the wrapper runtime's parts themselves.
import type {
  OpenWrapperGeneration,
  WrapperNodeKind,
} from '@/modules/task-execution/domain/wrapperExecution'

/** A run that has just been written, with a body of its own; `over`: what is different. */
export function openedRun<K extends WrapperNodeKind>(
  kind: K,
  runId: string,
  over: Partial<OpenWrapperGeneration<K>> = {},
): OpenWrapperGeneration<K> {
  return {
    kind,
    runId,
    resumed: false,
    enteredRunning: true,
    previous: null,
    body: { runId, firstRound: 0, structure: '', listedBefore: [] },
    ...over,
  }
}

/** For a strategy whose wrapper is never asked to stand aside. */
export async function neverHandsOver(): Promise<never> {
  throw new Error('this wrapper has nobody to stand aside for')
}
