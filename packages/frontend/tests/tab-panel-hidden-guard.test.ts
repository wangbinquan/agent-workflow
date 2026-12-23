// RFC-169 follow-up — regression lock for the keep-mounted tab-panel hidden bug.
//
// The agent Prompt tab and the skill Edit tab render a fill-height
// MarkdownEditor via the `.agent-form__panel--prompt` class. That class needs
// `display: flex` for the fill layout — but a BARE `.agent-form__panel--prompt
// { display: flex }` overrides the UA rule `[hidden] { display: none }` (author
// beats UA), so the keep-mounted (hidden) panel stayed visible on EVERY tab,
// showing the edit/preview panes everywhere (user-reported: "每个 tab 页都有个
// 编辑预览窗", skills the same).
//
// jsdom (vitest, css:false) can't compute `display`, so this is a source-level
// lock: the panel's display rule MUST be scoped to `:not([hidden])` so the
// `hidden` attribute wins when the panel is inactive.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

const CSS = readFileSync(resolve(import.meta.dirname, '..', 'src', 'styles.css'), 'utf8')

const LOCKS = {
  panel: {
    says: [/\.agent-form__panel--prompt:not\(\[hidden\]\)\s*\{/],
    // Without `:not([hidden])` the class beats the attribute again.
    never: [[/\.agent-form__panel--prompt\s*\{/, '.agent-form__panel--prompt { display: flex; }']],
  },
} satisfies Record<string, SourceLock>

describe('agent-form__panel--prompt hidden guard', () => {
  test('the display rule of the prompt/content panel is scoped to :not([hidden])', () => {
    expect(brokenClauses(CSS, LOCKS.panel)).toEqual([])
  })

  test('negative control: a sheet that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
    expect(
      brokenClauses('.agent-form__panel--prompt { display: flex; }', LOCKS.panel),
    ).toHaveLength(2)
  })
})
