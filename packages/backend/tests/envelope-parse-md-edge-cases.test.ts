// Locks in RFC-005 PR-B T9: the port content's path resolution +
// markdown_file traversal hardening.
//
// 5 attack vectors covered, plus the happy path and a no-op for legacy
// `string` ports. If this goes red, check
// packages/backend/src/modules/task-execution/infrastructure/local/filePortOutputValidation.ts — silent
// rewrites of the containment logic regress remote-code-read.

import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveNativePortContentDetailed } from '../src/modules/task-execution/infrastructure/local/filePortOutputValidation'
import { parseEnvelope, extractLastEnvelope } from '@agent-workflow/shared'
import { ValidationError } from '../src/platform/errors/domainErrors'

describe('RFC-005 port content', () => {
  let worktree: string
  let outside: string

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), 'aw-wt-'))
    outside = mkdtempSync(join(tmpdir(), 'aw-outside-'))
    writeFileSync(join(outside, 'secrets.txt'), 'TOP SECRET')
  })

  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  test('kind=string / undefined / markdown → rawContent passes through unchanged', () => {
    expect(
      resolveNativePortContentDetailed({ rawContent: 'hello', worktreePath: worktree }).body,
    ).toBe('hello')
    expect(
      resolveNativePortContentDetailed({
        rawContent: 'hello',
        kind: 'string',
        worktreePath: worktree,
      }).body,
    ).toBe('hello')
    expect(
      resolveNativePortContentDetailed({
        rawContent: '# title\nbody',
        kind: 'markdown',
        worktreePath: worktree,
      }).body,
    ).toBe('# title\nbody')
  })

  test('kind=markdown_file resolves relative paths under the worktree', () => {
    mkdirSync(join(worktree, 'design'), { recursive: true })
    writeFileSync(join(worktree, 'design', 'spec.md'), '# Spec\nbody')

    const out = resolveNativePortContentDetailed({
      rawContent: 'design/spec.md',
      kind: 'markdown_file',
      worktreePath: worktree,
    }).body
    expect(out).toBe('# Spec\nbody')
  })

  test('attack 1: ../etc/passwd traversal → ValidationError', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '../etc/passwd',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('attack 2: deep ../../../../../../etc/passwd → ValidationError', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '../../../../../../etc/passwd',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('attack 3: absolute path /etc/passwd → ValidationError', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '/etc/passwd',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('attack 4: symlink inside worktree pointing outside → ValidationError (RFC-103 T7)', () => {
    // RFC-103 T7 (05-PORT security): a symlink that lives INSIDE the worktree
    // but resolves OUTSIDE it must be rejected (realpath containment). Before
    // RFC-103 this was the documented lexical-only limit and read the outside
    // file through; now it is closed (aligns with worktreeFiles' realpath guard).
    symlinkSync(join(outside, 'secrets.txt'), join(worktree, 'evil-link.md'))
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: 'evil-link.md',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('attack 5: empty / whitespace-only path → ValidationError', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '   ',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('missing file → ValidationError (port-validation-markdown_file-missing-file)', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: 'does-not-exist.md',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })

  test('worktree root itself is not readable (containment passes but read fails)', () => {
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: '.',
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })
})

describe('RFC-005 envelope edge cases — markdown content inside <port>', () => {
  // K2 from the RFC Q&A: md content can contain text that looks like <port>.
  // The "last envelope wins" rule + outer <workflow-output> framing is what
  // protects us; locked here so a future regex rewrite doesn't drop it.

  test('md with fenced code containing fake <port> still parses outer envelope', () => {
    const text = `Some thinking here.
<workflow-output>
<port name="design">
# Title
\`\`\`xml
<port name="fake">should be ignored as md content</port>
\`\`\`
</port>
</workflow-output>`
    const env = extractLastEnvelope(text)
    expect(env).not.toBeNull()
    const r = parseEnvelope(env!, ['design'])
    expect(r.ports.get('design')).toContain('```xml')
    expect(r.ports.get('design')).toContain('<port name="fake">')
  })

  test('two envelopes — last one wins (drafts before final discarded)', () => {
    const text = `<workflow-output><port name="design">v1</port></workflow-output>
some retry
<workflow-output><port name="design">v2-final</port></workflow-output>`
    const env = extractLastEnvelope(text)
    const r = parseEnvelope(env!, ['design'])
    expect(r.ports.get('design')).toBe('v2-final')
  })

  test('content carrying single-quoted port attribute syntax parses', () => {
    const text = `<workflow-output><port name='design'>body</port></workflow-output>`
    const env = extractLastEnvelope(text)
    const r = parseEnvelope(env!, ['design'])
    expect(r.ports.get('design')).toBe('body')
  })

  test('declared port missing from envelope → empty string sentinel', () => {
    const text = `<workflow-output><port name="design">x</port></workflow-output>`
    const env = extractLastEnvelope(text)
    const r = parseEnvelope(env!, ['design', 'plan'])
    expect(r.ports.get('plan')).toBe('')
    expect(r.missingDeclared).toEqual(['plan'])
  })

  test('undeclared port carried separately, not in declared ports map', () => {
    const text = `<workflow-output>
<port name="design">x</port>
<port name="extra">y</port>
</workflow-output>`
    const env = extractLastEnvelope(text)
    const r = parseEnvelope(env!, ['design'])
    expect(r.ports.has('extra')).toBe(false)
    expect(r.undeclared).toEqual([{ name: 'extra', content: 'y' }])
  })
})
