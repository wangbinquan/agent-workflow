// One write sequence as a generator, and the interpreter a transaction body runs it with.
// The interpreter preserves the original Intent next/execute/error ordering.

export type TransactionProgramStep = () => void | Promise<void>

function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  )
}

/** Keep the typed result in the operation's closure instead of casting a resume value. */
export function* transactionStep<T>(
  execute: () => T | PromiseLike<T>,
): Generator<TransactionProgramStep, T, void> {
  let result: { readonly value: T } | undefined
  yield () => {
    const value = execute()
    if (isThenable(value)) {
      return Promise.resolve(value).then((resolved) => {
        result = { value: resolved }
      })
    }
    result = { value }
  }
  if (result === undefined) throw new Error('transaction program resumed before its step completed')
  return result.value
}

export async function driveAsyncProgram<Step, Result, Resume>(
  program: Generator<Step, Result, Resume>,
  execute: (step: Step) => Resume | PromiseLike<Resume>,
): Promise<Result> {
  let state = program.next()
  while (!state.done) state = program.next(await execute(state.value))
  return state.value
}
