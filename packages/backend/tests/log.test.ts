import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '../src/platform/logging/logger'
import { useScopedLogger } from './helpers/scopedLogger'

describe('logger', () => {
  const scopedLogger = useScopedLogger()
  let tmp: string
  let logFile: string
  let captured: string

  beforeEach(() => {
    scopedLogger.reset()
    tmp = mkdtempSync(join(tmpdir(), 'aw-log-'))
    logFile = join(tmp, 'daemon.log')
    captured = ''
    scopedLogger.setStdoutWriter((line) => {
      captured += line
    })
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
    scopedLogger.restore()
  })

  test('emits human-readable line by default', () => {
    scopedLogger.configure({ level: 'info', logFile })
    const log = createLogger('demo')
    log.info('hello world', { taskId: 'T1', n: 3 })
    expect(captured).toContain('[demo] hello world')
    expect(captured).toContain('taskId=T1')
    expect(captured).toContain('n=3')
    expect(captured).toMatch(/\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] INFO/)
  })

  test('level filter suppresses debug below info', () => {
    scopedLogger.configure({ level: 'info', logFile })
    const log = createLogger('demo')
    log.debug('hidden')
    log.info('shown')
    expect(captured).not.toContain('hidden')
    expect(captured).toContain('shown')
  })

  test('debug level reveals debug lines', () => {
    scopedLogger.configure({ level: 'debug', logFile })
    const log = createLogger('demo')
    log.debug('visible')
    expect(captured).toContain('visible')
  })

  test('JSON mode emits parseable JSON lines', () => {
    scopedLogger.configure({ level: 'info', logFile, jsonMode: true })
    const log = createLogger('demo')
    log.warn('something', { foo: 'bar' })
    const lines = captured.trim().split('\n')
    expect(lines.length).toBe(1)
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(parsed.level).toBe('warn')
    expect(parsed.service).toBe('demo')
    expect(parsed.message).toBe('something')
    expect(parsed.foo).toBe('bar')
    expect(typeof parsed.ts).toBe('string')
  })

  test('child logger appends service segment', () => {
    scopedLogger.configure({ level: 'info', logFile })
    const log = createLogger('root').child('sub')
    log.info('hello')
    expect(captured).toContain('[root.sub]')
  })

  test('writes to log file in addition to stdout', () => {
    scopedLogger.configure({ level: 'info', logFile })
    const log = createLogger('demo')
    log.info('to disk')
    expect(existsSync(logFile)).toBe(true)
    const onDisk = readFileSync(logFile, 'utf-8')
    expect(onDisk).toContain('to disk')
  })

  test('stdout failure is best-effort and does not suppress file logging', () => {
    scopedLogger.configure({ level: 'info', logFile })
    scopedLogger.setStdoutWriter(() => {
      throw new Error('stdout unavailable')
    })
    const log = createLogger('demo')

    expect(() => log.info('still running')).not.toThrow()
    expect(readFileSync(logFile, 'utf-8')).toContain('still running')
  })

  test('default stdout sink bypasses Bun lazy WriteStream materialization', () => {
    const source = readFileSync(join(import.meta.dir, '../src/platform/logging/logger.ts'), 'utf8')
    expect(source).toContain('writeSync(STDOUT_FD, line)')
    expect(source).not.toContain('process.stdout.write(')
  })

  test('field formatting: quotes values containing spaces or quotes', () => {
    scopedLogger.configure({ level: 'info', logFile })
    const log = createLogger('demo')
    log.info('msg', { plain: 'hello', spaced: 'two words', quoted: 'has "quote"' })
    expect(captured).toContain('plain=hello')
    expect(captured).toMatch(/spaced="two words"/)
    expect(captured).toContain('quoted="has \\"quote\\""')
  })
})
