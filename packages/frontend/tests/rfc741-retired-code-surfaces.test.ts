// RFC-741 — four frontend files of the retired "code capability" feature had no
// page using them (the capability stage flow, its layout and response reader,
// and the template upstream panel). They were deleted together with their styles
// and texts. The frontend has no gate for unreachable files, so this test is
// what notices if one of them comes back.
//
// Texts are looked up by object path, not by searching the source: `upstream`
// alone is an ordinary key that another area may use one day.

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

import { enUS } from '../src/i18n/en-US'
import { zhCN } from '../src/i18n/zh-CN'
import { readFrontendStylesCss } from './helpers/frontendSourceCorpus'

const SRC = resolve(import.meta.dirname, '..', 'src')

const RETIRED_FILES = [
  'components/code/CapabilityFlow.tsx',
  'components/code/stageLayout.ts',
  'components/code/graphResponse.ts',
  'components/code/TemplateUpstreamPanel.tsx',
] as const

const RETIRED_TEXTS = ['capabilityFlow', 'code.upstream'] as const

function filesPresent(files: readonly string[]): string[] {
  return files.filter((file) => existsSync(resolve(SRC, file)))
}

function textsPresent(texts: object, paths: readonly string[]): string[] {
  return paths.filter((path) => {
    let node: unknown = texts
    for (const key of path.split('.')) {
      if (typeof node !== 'object' || node === null || !Object.hasOwn(node, key)) return false
      node = (node as Record<string, unknown>)[key]
    }
    return true
  })
}

function retiredSelectors(css: string): string[] {
  return css.match(/\.stage-(?:flow|node|edge)[\w-]*/g) ?? []
}

describe('RFC-741 retired code surfaces stay deleted', () => {
  test('the four files without a page do not exist', () => {
    expect(filesPresent(RETIRED_FILES)).toEqual([])
  })

  test.each([
    ['en-US', enUS],
    ['zh-CN', zhCN],
  ])('%s has no texts for them', (_language, texts) => {
    expect(textsPresent(texts, RETIRED_TEXTS)).toEqual([])
  })

  test('the stylesheet has no rules for them', () => {
    expect(retiredSelectors(readFrontendStylesCss())).toEqual([])
  })
})

describe('RFC-741 negative control: the same lookups report what is there', () => {
  test('a file that exists', () => {
    expect(filesPresent(['components/code/CodeViewer.tsx', ...RETIRED_FILES])).toEqual([
      'components/code/CodeViewer.tsx',
    ])
  })

  test('texts at the retired paths, and only at those paths', () => {
    expect(
      textsPresent({ capabilityFlow: { empty: 'x' }, code: { upstream: {} } }, RETIRED_TEXTS),
    ).toEqual([...RETIRED_TEXTS])
    expect(
      textsPresent({ upstream: {}, code: { title: 'x' }, git: { upstream: {} } }, RETIRED_TEXTS),
    ).toEqual([])
    // The real texts have a `code` area, so a missing `code.upstream` is not a wrong path.
    expect(textsPresent(enUS, ['code'])).toEqual(['code'])
    expect(textsPresent(zhCN, ['code'])).toEqual(['code'])
  })

  test('each retired selector, but not selectors with similar names', () => {
    expect(
      retiredSelectors(
        '.stage-flow {} .stage-node--ai {} .stage-node__body {} .stage-edge--carried .x {}',
      ),
    ).toEqual(['.stage-flow', '.stage-node--ai', '.stage-node__body', '.stage-edge--carried'])
    expect(
      retiredSelectors(
        '.employee-execution-stage-node {} .mission-stage-board {} .canvas-node--card {}',
      ),
    ).toEqual([])
  })
})
