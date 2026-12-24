/**
 * Waits until `ms` have passed or `signal` aborts, whichever comes first, and resolves either way: the caller looks at
 * its signal. The timer keeps the process alive (it settles an awaited promise, RFC-254), so a loop that waits here has
 * to be stopped through its signal.
 */
export function waitOrAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const settle = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', settle)
      resolve()
    }
    const timer = setTimeout(settle, ms)
    signal.addEventListener('abort', settle, { once: true })
  })
}
