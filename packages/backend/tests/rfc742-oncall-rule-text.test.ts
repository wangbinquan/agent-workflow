// RFC-742: `CLAUDE.md` and `AGENTS.md` are read by different models. The rule on who looks after a red
// CI must say the same to all of them, word for word. Both are documents-only paths, so this file is on
// the two lists of the docs check: a push that changes one of them alone turns red by itself.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../../..')

/** Item 4 of the hard rules with its bullets: up to the next item or heading. */
export function onCallRule(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith('4. **CI 红了'))
  if (start < 0) return null
  const length = lines.slice(start + 1).findIndex((line) => /^(?:\d+\. |#)/.test(line))
  return lines
    .slice(start, length < 0 ? undefined : start + 1 + length)
    .join('\n')
    .trimEnd()
}

describe('RFC-742 on-call rule', () => {
  test('CLAUDE.md and AGENTS.md carry the same item 4, with its five bullets and the evidence command', () => {
    const claude = onCallRule(readFileSync(resolve(ROOT, 'CLAUDE.md'), 'utf8'))
    const agents = onCallRule(readFileSync(resolve(ROOT, 'AGENTS.md'), 'utf8'))
    expect(claude).not.toBeNull()
    expect(agents).toBe(claude)
    expect(claude).toStartWith('4. **CI 红了先归因，再修复。**')
    expect(claude!.match(/^ {3}- \*\*/gm) ?? []).toHaveLength(5)
    expect(claude).toContain('`bun scripts/ci/macos-e2e.ts evidence <提交>`')
    expect(claude).toContain('`gh workflow run e2e-macos.yml --ref main`')
    // The user settled on 2026-12-25 that no session owns the intermittent failures.
    expect(claude).not.toContain('RFC-294')
  })

  test('the comparison sees a bullet that differs, and stops at the next heading', () => {
    const rule = '4. **CI 红了先归因，再修复。** 正文\n   - **一。** 甲'
    expect(onCallRule(`3. 前一条\n${rule}\n\n## 下一节\n   - **别处。**`)).toBe(rule)
    expect(onCallRule(`${rule}乙\n5. 后一条`)).not.toBe(onCallRule(rule))
    expect(onCallRule('没有这一条')).toBeNull()
  })
})
