// A log that keeps what was said to it, for functions that take their log as an input: whoever does the work says what came
// of it (RFC-739), so its tests read the lines.
import type { Logger, LogLevel } from '@/platform/logging/logger'

export interface RecordedLogLine {
  readonly level: LogLevel
  readonly message: string
  readonly fields?: Record<string, unknown>
}

export interface RecordedLog extends Logger {
  readonly lines: RecordedLogLine[]
}

export function recordedLog(): RecordedLog {
  const lines: RecordedLogLine[] = []
  const say =
    (level: LogLevel) =>
    (message: string, fields?: Record<string, unknown>): void => {
      lines.push(fields === undefined ? { level, message } : { level, message, fields })
    }
  const log: RecordedLog = {
    lines,
    debug: say('debug'),
    info: say('info'),
    warn: say('warn'),
    error: say('error'),
    child: () => log,
  }
  return log
}
