// RFC-739 (design §3, §6): fifteen places in the daemon's session and HTTP assembly each wrote their own line for a failure of
// background work nobody waits for. They now state the level, the text and the fields of the line and one function writes it.
// Guarded here: what the line holds and in which order (a line for people prints its fields in that order), that a value which
// is not an `Error` is told by the message it carries, and that the stack is there only where it was asked for and exists.
// RFC-747 (design §3.4): the six jobs of the run statistics share one text, so the line names the one that failed.
import { describe, expect, test } from 'bun:test'
import { logsFailure, logsFailureWithStack } from '@/platform/logging/logsFailure'
import { recordedLog } from './helpers/recordedLog'

/** What a database client rejects with: not an `Error`, but it says what happened. */
const clientFailure = { message: 'terminating connection', code: '57P01' }

describe('one line for a failure nobody waits for', () => {
  test('the level and the text are the ones stated, and the failure is told by its text', () => {
    const log = recordedLog()
    logsFailure(log, 'warn', 'memory distill tick failed')(new Error('no runtime'))
    logsFailure(log, 'error', 'resource limit enforcement failed')(clientFailure)
    logsFailure(log, 'warn', 'event center cycle failed')('stopped')
    expect(log.lines).toEqual([
      { level: 'warn', message: 'memory distill tick failed', fields: { error: 'no runtime' } },
      {
        level: 'error',
        message: 'resource limit enforcement failed',
        fields: { error: 'terminating connection' },
      },
      { level: 'warn', message: 'event center cycle failed', fields: { error: 'stopped' } },
    ])
  })

  test('the fields that say which piece of work it was come before the failure', () => {
    const log = recordedLog()
    logsFailure(log, 'warn', 'pending human-gate continuation drive failed', {
      taskId: 'task-1',
      continuationRef: 'continuation-1',
    })(new Error('refused'))
    expect(log.lines.map((line) => Object.entries(line.fields!))).toEqual([
      [
        ['taskId', 'task-1'],
        ['continuationRef', 'continuation-1'],
        ['error', 'refused'],
      ],
    ])
  })

  test('the failure is not passed on: the loop that reports it goes on', () => {
    expect(logsFailure(recordedLog(), 'warn', 'tick failed')(new Error('x'))).toBeUndefined()
  })
})

describe('the same with where the failure came from', () => {
  test('an error brings its stack', () => {
    const log = recordedLog()
    const failure = new Error('projection stopped')
    logsFailureWithStack(log, 'error', 'run observation background work failed')(failure)
    expect(log.lines).toEqual([
      {
        level: 'error',
        message: 'run observation background work failed',
        fields: { error: 'projection stopped', stack: failure.stack! },
      },
    ])
    expect(Object.keys(log.lines[0]!.fields!)).toEqual(['error', 'stack'])
  })

  test('what has no stack is told without one', () => {
    const log = recordedLog()
    const report = logsFailureWithStack(log, 'warn', 'background work failed')
    const bare = new Error('without a stack')
    Object.defineProperty(bare, 'stack', { value: undefined })
    report(bare)
    report(clientFailure)
    expect(log.lines.map((line) => line.fields)).toEqual([
      { error: 'without a stack' },
      { error: 'terminating connection' },
    ])
    for (const line of log.lines) expect(line.fields).not.toHaveProperty('stack')
  })

  test('RFC-747: where several jobs share one text, the line begins with the job it was', () => {
    const log = recordedLog()
    const report = logsFailureWithStack(log, 'error', 'run observation background work failed')
    report(new Error('disk full'), 'observation-retention')
    expect(Object.entries(log.lines[0]!.fields!).slice(0, 2)).toEqual([
      ['job', 'observation-retention'],
      ['error', 'disk full'],
    ])
  })
})
