// A log line can be the only place that keeps a fact: which command ran, which instance failed. This runs a piece of a
// test and returns, beside its result, the lines that carry one message.
import { withScopedLogger } from './scopedLogger'

export async function withLogLines<T>(message: string, run: () => Promise<T>) {
  const lines: Record<string, unknown>[] = []
  const result = await withScopedLogger(async (logger) => {
    logger.configure({ jsonMode: true })
    logger.setStdoutWriter((text) => {
      const line = JSON.parse(text) as Record<string, unknown>
      if (line['message'] === message) lines.push(line)
    })
    return await run()
  })
  return { result, lines }
}
