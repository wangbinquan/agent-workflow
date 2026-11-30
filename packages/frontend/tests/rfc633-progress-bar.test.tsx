// RFC-633 §11 (design/RFC-633-observability-complete-live-statistics) — the shared progress bar
// (components/ProgressBar.tsx), the one way the app shows how far a long operation has got.
//
// Locks: a native <progress> named by its visible label, its value and the percent as text; an
// unknown amount is an indeterminate bar that says it is in progress instead of a number; a value
// out of range is clamped; the percent text can be left out where the label states it; the line
// under the bar; the done/total helper; both languages; and the two first users — Settings ›
// 数据库 no longer draws a raw <progress> of its own.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ProgressBar, progressPercent } from '../src/components/ProgressBar'
import i18n from '../src/i18n'
import { enUS } from '../src/i18n/en-US'
import { zhCN } from '../src/i18n/zh-CN'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  cleanup()
})

describe('RFC-633 ProgressBar', () => {
  test('a native progress bar named by its label, with its value and the percent beside it', () => {
    render(<ProgressBar label="正在统计" percent={37} detail="分组" data-testid="bar-under-test" />)
    const bar = screen.getByRole('progressbar', { name: '正在统计' })
    expect(bar.tagName).toBe('PROGRESS')
    expect(bar.getAttribute('value')).toBe('37')
    expect(bar.getAttribute('max')).toBe('100')
    expect(bar.getAttribute('aria-valuetext')).toBe('37% · 分组')
    const root = screen.getByTestId('bar-under-test')
    expect(root.className).toBe('progress-bar')
    expect(root.querySelector('.progress-bar__percent')?.textContent).toBe('37%')
    // The percent beside the label is for the eye; the bar itself carries it for assistive tech.
    expect(root.querySelector('.progress-bar__percent')?.getAttribute('aria-hidden')).toBe('true')
    expect(root.querySelector('.progress-bar__detail')?.textContent).toBe('分组')
  })

  test('an unknown amount is an indeterminate bar that says it is in progress', () => {
    render(<ProgressBar label="正在统计" percent={null} data-testid="bar-under-test" />)
    const bar = screen.getByRole('progressbar', { name: '正在统计' })
    expect(bar.hasAttribute('value')).toBe(false)
    expect(bar.getAttribute('aria-valuetext')).toBe('进行中')
    const root = screen.getByTestId('bar-under-test')
    expect(root.querySelector('.progress-bar__percent')?.textContent).toBe('进行中')
    expect(root.querySelector('.progress-bar__detail')).toBeNull()
  })

  test('values out of range are clamped and rounded', () => {
    render(
      <>
        <ProgressBar label="over" percent={140} />
        <ProgressBar label="under" percent={-5} />
        <ProgressBar label="fraction" percent={12.6} />
      </>,
    )
    expect(screen.getByRole('progressbar', { name: 'over' }).getAttribute('value')).toBe('100')
    expect(screen.getByRole('progressbar', { name: 'under' }).getAttribute('value')).toBe('0')
    expect(screen.getByRole('progressbar', { name: 'fraction' }).getAttribute('value')).toBe('13')
  })

  test('the percent text can be left out where the label already says it', () => {
    render(
      <ProgressBar
        label="3/6 张表 · 50%"
        percent={50}
        showPercent={false}
        data-testid="bar-under-test"
      />,
    )
    const root = screen.getByTestId('bar-under-test')
    expect(root.querySelector('.progress-bar__percent')).toBeNull()
    expect(screen.getByRole('progressbar', { name: '3/6 张表 · 50%' }).getAttribute('value')).toBe(
      '50',
    )
  })

  test('the percent of done steps out of a total; none while the total is unknown', () => {
    expect(progressPercent(37, 100)).toBe(37)
    expect(progressPercent(1, 3)).toBe(33)
    expect(progressPercent(5, 4)).toBe(100)
    expect(progressPercent(0, 0)).toBeNull()
    expect(progressPercent(3, -1)).toBeNull()
    expect(progressPercent(Number.NaN, 10)).toBeNull()
  })

  test('both languages name the percent and the indeterminate state', async () => {
    expect(zhCN.progressBar).toEqual({ percent: '{{percent}}%', indeterminate: '进行中' })
    expect(enUS.progressBar.percent).toBe('{{percent}}%')
    expect(enUS.progressBar.indeterminate).toBe('In progress')
    await i18n.changeLanguage('en-US')
    render(<ProgressBar label="Counting" percent={null} />)
    expect(
      screen.getByRole('progressbar', { name: 'Counting' }).getAttribute('aria-valuetext'),
    ).toBe('In progress')
  })

  test('its styles live in their own namespace and use tokens only', () => {
    const css = source('../src/styles.css')
    const rules = [...css.matchAll(/(\.progress-bar[\w-]*)\s*\{([^}]*)\}/g)]
    expect(rules.map((match) => match[1])).toEqual([
      '.progress-bar',
      '.progress-bar__head',
      '.progress-bar__label',
      '.progress-bar__percent',
      '.progress-bar__track',
      '.progress-bar__detail',
    ])
    for (const [, selector, body] of rules)
      expect([selector, /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(body!)]).toEqual([selector, false])
  })

  test('its first users draw no raw <progress> of their own', () => {
    for (const file of [
      '../src/components/settings/DatabaseMigrationSection.tsx',
      '../src/components/observability/ObservationJob.tsx',
      '../src/components/observability/ObservationCoverage.tsx',
    ]) {
      const text = source(file)
      expect(text, file).toContain("from '@/components/ProgressBar'")
      expect(text, file).not.toMatch(/<progress\b/)
    }
    // The migration page's own progress styles went with its raw <progress>.
    expect(source('../src/styles.css')).not.toContain('.database-migration-progress')
  })
})
