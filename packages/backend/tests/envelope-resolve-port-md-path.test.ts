// RFC-049 PR-B: locks the post-forgiveness contract. The old auto-promote
// "if the port content is a single-line .md path inside the worktree, read
// the file" behavior was removed; agents that want the file body delivered
// to downstream nodes MUST declare `outputKinds: { port: markdown_file }`.
// Anything else now returns the raw content verbatim, even when a real .md
// file exists at the path. Original incident report (forgiveness path)
// preserved for context: /reviews/01KRPE30VQT3R4G24PV3ZAG82D where the
// upstream designer agent emitted an absolute path and the doc_version body
// rendered as a one-line path string. PR-B's "fix" is to declare the kind.
//
// If any of these go red, check packages/backend/src/modules/task-execution/application/portOutputValidation.ts:
// portOutputValidationPolicy should be a single early-return passthrough
// when kind === undefined; no fs probe.

import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveNativePortContentDetailed } from '../src/modules/task-execution/infrastructure/local/filePortOutputValidation'
import { ValidationError } from '../src/platform/errors/domainErrors'

describe('RFC-049 PR-B raw-passthrough (kind=undefined never reads file)', () => {
  let worktree: string
  let outside: string

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), 'aw-wt-'))
    outside = mkdtempSync(join(tmpdir(), 'aw-out-'))
  })

  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  test('kind=undefined + absolute path inside worktree → raw passthrough (the path string)', () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'design.md'), '# Spec\nbody')
    const absPath = join(worktree, 'docs', 'design.md')
    expect(
      resolveNativePortContentDetailed({ rawContent: absPath, worktreePath: worktree }).body,
    ).toBe(absPath)
  })

  test('kind=undefined + relative path inside worktree → raw passthrough (the path string)', () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'design.md'), '# rel')
    expect(
      resolveNativePortContentDetailed({ rawContent: 'docs/design.md', worktreePath: worktree })
        .body,
    ).toBe('docs/design.md')
  })

  test('kind=string + relative .md path inside worktree → still passthrough (no auto-promote)', () => {
    // 'string' / 'markdown' kinds pass through the handler whose validate
    // returns { ok: true, body: raw } — no file read, regardless of whether
    // the path-shaped string happens to point to a real file.
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'a.md'), 'auto')
    expect(
      resolveNativePortContentDetailed({
        rawContent: 'docs/a.md',
        kind: 'string',
        worktreePath: worktree,
      }).body,
    ).toBe('docs/a.md')
  })

  test('kind=undefined + path-shaped string but file does not exist → passthrough', () => {
    const raw = 'does-not-exist.md'
    expect(resolveNativePortContentDetailed({ rawContent: raw, worktreePath: worktree }).body).toBe(
      raw,
    )
  })

  test('kind=undefined + absolute path OUTSIDE worktree → passthrough (no read, no throw)', () => {
    writeFileSync(join(outside, 'secrets.md'), 'TOP SECRET')
    const raw = join(outside, 'secrets.md')
    expect(resolveNativePortContentDetailed({ rawContent: raw, worktreePath: worktree }).body).toBe(
      raw,
    )
  })

  test('kind=undefined + symlink inside worktree pointing outside → passthrough', () => {
    // realpath() resolves the symlink and the containment recheck rejects it.
    // The strict markdown_file branch follows the symlink (legacy behavior
    // documented in envelope-parse-md-edge-cases.test.ts attack 4); the
    // forgiveness path is stricter precisely because it fires implicitly.
    writeFileSync(join(outside, 'secrets.md'), 'TOP SECRET')
    symlinkSync(join(outside, 'secrets.md'), join(worktree, 'evil.md'))
    expect(
      resolveNativePortContentDetailed({
        rawContent: 'evil.md',
        worktreePath: worktree,
      }).body,
    ).toBe('evil.md')
  })

  test('kind=undefined + multi-line markdown body containing ".md" → passthrough', () => {
    const body = '# Title\n\nsee design/spec.md for details\n'
    expect(
      resolveNativePortContentDetailed({ rawContent: body, worktreePath: worktree }).body,
    ).toBe(body)
  })

  test('kind=undefined + single line not ending in .md → passthrough', () => {
    expect(
      resolveNativePortContentDetailed({
        rawContent: 'just a status string',
        worktreePath: worktree,
      }).body,
    ).toBe('just a status string')
  })

  test('kind=undefined + path points to a directory ending in .md → passthrough', () => {
    mkdirSync(join(worktree, 'weird.md'), { recursive: true })
    expect(
      resolveNativePortContentDetailed({
        rawContent: 'weird.md',
        worktreePath: worktree,
      }).body,
    ).toBe('weird.md')
  })

  test('kind=undefined + .md path containing traversal that escapes worktree → passthrough', () => {
    const raw = '../escape.md'
    writeFileSync(join(outside, 'escape.md'), 'leaked')
    // Even with the file existing outside, lexical containment fails so we
    // never even attempt the read.
    expect(resolveNativePortContentDetailed({ rawContent: raw, worktreePath: worktree }).body).toBe(
      raw,
    )
  })

  test('kind=undefined + empty string → passthrough (no probe)', () => {
    expect(resolveNativePortContentDetailed({ rawContent: '', worktreePath: worktree }).body).toBe(
      '',
    )
  })

  test('kind=markdown_file + absolute path INSIDE worktree → reads file body', () => {
    // Regression for "review-source-resolve-failed" reported on task
    // 058c4a9c-demo / node rev_crqa2g where the upstream designer agent
    // emitted an absolute path inside the task worktree (its own cwd) and
    // dispatchReviewNode rejected it with markdown-file-absolute-path. The
    // containment check is the real security boundary; absolute-vs-relative
    // on the wire is incidental.
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'design.md'), '# Spec')
    expect(
      resolveNativePortContentDetailed({
        rawContent: join(worktree, 'docs', 'design.md'),
        kind: 'markdown_file',
        worktreePath: worktree,
      }).body,
    ).toBe('# Spec')
  })

  test('kind=markdown_file + absolute path OUTSIDE worktree → ValidationError', () => {
    writeFileSync(join(outside, 'secrets.md'), 'TOP SECRET')
    expect(() =>
      resolveNativePortContentDetailed({
        rawContent: join(outside, 'secrets.md'),
        kind: 'markdown_file',
        worktreePath: worktree,
      }),
    ).toThrow(ValidationError)
  })
})
