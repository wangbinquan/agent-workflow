import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const sources = ['../src/styles.css', '../src/components/prose/prose.css'].map((relativePath) => ({
  path: relativePath,
  css: readFileSync(path.resolve(here, relativePath), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
}))

// Shiki injects these inline custom properties on highlighted spans/pre nodes.
// They are runtime data, not missing theme declarations.
const RUNTIME_INJECTED_TOKENS = new Set([
  '--shiki-light',
  '--shiki-light-bg',
  '--shiki-dark',
  '--shiki-dark-bg',
])

function mediaBodies(css: string): string[] {
  const marker = '@media (prefers-color-scheme: dark)'
  const bodies: string[] = []
  let cursor = 0
  while ((cursor = css.indexOf(marker, cursor)) >= 0) {
    const start = css.indexOf('{', cursor + marker.length)
    let depth = 1
    let end = start + 1
    while (end < css.length && depth > 0) {
      if (css[end] === '{') depth += 1
      if (css[end] === '}') depth -= 1
      end += 1
    }
    bodies.push(css.slice(start + 1, end - 1))
    cursor = end
  }
  return bodies
}

function topLevelSelectors(body: string): string[] {
  const selectors: string[] = []
  let depth = 0
  let prelude = ''
  for (const character of body) {
    if (character === '{') {
      if (depth === 0) selectors.push(prelude.trim())
      prelude = ''
      depth += 1
    } else if (character === '}') {
      depth -= 1
    } else if (depth === 0) {
      prelude += character
    }
  }
  return selectors.filter(Boolean)
}

/** System-dark rules that also apply below a root with an explicit theme. */
function unscopedDarkSelectors(css: string): string[] {
  return mediaBodies(css)
    .flatMap(topLevelSelectors)
    .flatMap((selectorList) => selectorList.split(','))
    .map((selector) => selector.trim())
    .filter((selector) => !/^:root:not\(\[data-theme\]\)/.test(selector))
}

/** Tokens read without a fallback that no sheet declares. */
function undeclaredTokens(css: string, sheets: readonly string[]): string[] {
  const declared = new Set(
    sheets.flatMap((sheet) => [...sheet.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!)),
  )
  return [...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)]
    .map((match) => match[1]!)
    .filter((name) => !declared.has(name) && !RUNTIME_INJECTED_TOKENS.has(name))
}

/** Foreground aliases used as a solid background. */
const solidForegrounds = (css: string): string[] =>
  css.match(
    /background(?:-color)?:\s*var\(--(?:accent|success|warn|info|danger)\)\s*(?:!important)?;/g,
  ) ?? []

const inEverySheet = (find: (css: string) => string[]): string[] =>
  sources.flatMap((source) => find(source.css).map((hit) => `${source.path}: ${hit}`))

describe('RFC-198 theme source ratchets', () => {
  test('every system-dark fallback is scoped to roots without an explicit theme', () => {
    for (const source of sources)
      expect(mediaBodies(source.css).length, source.path).toBeGreaterThan(0)
    expect(inEverySheet(unscopedDarkSelectors)).toEqual([])
  })

  test('no production CSS references an undefined token without a fallback', () => {
    const sheets = sources.map((source) => source.css)
    expect(inEverySheet((css) => undeclaredTokens(css, sheets))).toEqual([])
  })

  test('foreground compatibility aliases are never used as a solid background', () => {
    expect(inEverySheet(solidForegrounds)).toEqual([])
  })

  test('negative control: each rule sees a made-up sheet that breaks it', () => {
    const dark =
      '@media (prefers-color-scheme: dark) { :root { --bg: #000; } .card { color: red; } }'
    expect(unscopedDarkSelectors(dark)).toEqual([':root', '.card'])
    const fine =
      '@media (prefers-color-scheme: dark) { :root:not([data-theme]) .card { color: red; } }'
    expect(unscopedDarkSelectors(fine)).toEqual([])
    const reads =
      '.card { color: var(--fg); background: var(--gone); border: 1px var(--gone, red); }'
    expect(undeclaredTokens(reads, [':root { --fg: #111; }', reads])).toEqual(['--gone'])
    expect(solidForegrounds('.chip { background: var(--accent); }')).toEqual([
      'background: var(--accent);',
    ])
    expect(solidForegrounds('.chip { background: var(--accent-soft); }')).toEqual([])
  })
})
