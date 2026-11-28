// RFC-630 proposal §5.1 / design §9.3 (design/RFC-630-observability-scope-aspect-navigation/):
// the scope bar of the observation page — a breadcrumb of levels (全部 › 类型 › 能力 › 任务).
// What is locked here:
//   · it is a named navigation landmark holding an ordered list; the separators are decoration;
//   · earlier segments are buttons that go up to their level; the current one is marked as the
//     current location and is the only one with a picker (switch to a sibling) and a link to the
//     object's own page;
//   · "选择…" enters the next level, the "only" filter is a removable tag, and the filter picker
//     shows only while no filter is active — all of them the shared Select;
//   · on a narrow screen the bar wraps and its names shrink instead of making the page scroll
//     sideways, and its styles use tokens only.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import i18n from '../src/i18n'
import { ScopeBar, type ScopeBarProps } from '../src/components/ScopeBar'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = (relative: string) => readFileSync(path.resolve(here, relative), 'utf8')

afterEach(cleanup)

const pickerName = (label: string, action: string) =>
  i18n.t('scopeBar.pickerName', { label, action })

function capabilityLevel(overrides: Partial<ScopeBarProps> = {}) {
  const goAll = vi.fn()
  const goType = vi.fn()
  const pick = vi.fn()
  const props: ScopeBarProps = {
    label: '范围',
    segments: [
      { key: 'all', label: '全部', onGo: goAll },
      {
        key: 'type',
        label: '工作流',
        onGo: goType,
        // Ignored: only the current segment has a picker.
        picker: {
          ariaLabel: '换一种类型',
          value: 'workflow',
          options: [{ value: 'workflow', label: '工作流' }],
          onPick: vi.fn(),
        },
      },
      {
        key: 'cap',
        label: '代码审查',
        picker: {
          ariaLabel: '换一个工作流',
          value: 'wf-1',
          options: [
            { value: 'wf-1', label: '代码审查' },
            { value: 'wf-2', label: '发布检查', description: '第 3 版' },
          ],
          onPick: pick,
        },
      },
    ],
    ...overrides,
  }
  render(<ScopeBar {...props} />)
  return { goAll, goType, pick }
}

function open(name: string) {
  fireEvent.click(screen.getByRole('combobox', { name }))
  return screen.getByRole('listbox')
}

describe('ScopeBar', () => {
  test('a named navigation landmark with an ordered list; separators are hidden', () => {
    capabilityLevel()
    const nav = screen.getByRole('navigation', { name: '范围' })
    const list = within(nav).getByRole('list')
    expect(list.tagName).toBe('OL')
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items.map((item) => item.getAttribute('aria-current'))).toEqual([null, null, 'location'])
    const separators = [...nav.querySelectorAll('.scope-bar__sep')]
    expect(separators).toHaveLength(2)
    expect(separators.every((sep) => sep.getAttribute('aria-hidden') === 'true')).toBe(true)
    // The visible caption repeats the landmark's name, so it is not read twice.
    expect(nav.querySelector('.scope-bar__label')!.getAttribute('aria-hidden')).toBe('true')
  })

  test('earlier segments are buttons that go up to their level', () => {
    const { goAll, goType } = capabilityLevel()
    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    expect(goAll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '工作流' }))
    expect(goType).toHaveBeenCalledTimes(1)
    // The current level is not a button that goes anywhere.
    expect(screen.queryByRole('button', { name: '代码审查' })).toBeNull()
  })

  test('only the current segment has a picker, and picking a sibling switches to it', () => {
    const { pick } = capabilityLevel()
    const comboboxes = screen.getAllByRole('combobox')
    expect(comboboxes).toHaveLength(1)
    // Its name says where the reader is, then what the picker does.
    const current = screen.getByRole('combobox', { name: pickerName('代码审查', '换一个工作流') })
    expect(current.textContent).toContain('代码审查')
    expect(screen.queryByRole('combobox', { name: /换一种类型/ })).toBeNull()
    const listbox = open(pickerName('代码审查', '换一个工作流'))
    // Descriptions come with the shared Select.
    expect(within(listbox).getByText('第 3 版')).toBeTruthy()
    fireEvent.mouseDown(within(listbox).getByText('发布检查'))
    expect(pick).toHaveBeenCalledWith('wf-2')
  })

  test('a current segment without a picker is plain text marked as the current location', () => {
    render(<ScopeBar label="范围" segments={[{ key: 'all', label: '全部' }]} />)
    const item = screen.getByRole('listitem')
    expect(item.getAttribute('aria-current')).toBe('location')
    expect(within(item).queryByRole('button')).toBeNull()
    expect(within(item).queryByRole('combobox')).toBeNull()
    expect(item.textContent).toBe('全部')
    expect(document.querySelector('.scope-bar__sep')).toBeNull()
  })

  test('“选择…” enters the next level, with groups and search from the shared Select', () => {
    const onPick = vi.fn()
    const options = [
      { value: 'type:workflow', label: '全部工作流', group: '工作流' },
      ...Array.from({ length: 7 }, (_, index) => ({
        value: `cap:wf-${index}`,
        label: `工作流 ${index}`,
        group: '工作流',
        badge: `${index} 个`,
      })),
      { value: 'type:workgroup', label: '全部工作组', group: '工作组' },
    ]
    render(
      <ScopeBar
        label="范围"
        segments={[{ key: 'all', label: '全部' }]}
        next={{ placeholder: '选择范围…', ariaLabel: '选择范围', options, onPick }}
      />,
    )
    const next = screen.getByRole('combobox', { name: '选择范围' })
    expect(next.textContent).toContain('选择范围…')
    // The next level sits after its own separator, inside the same list.
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[1]!).getByRole('combobox')).toBe(next)
    expect(items[1]!.querySelector('.scope-bar__sep')!.getAttribute('aria-hidden')).toBe('true')
    const listbox = open('选择范围')
    expect(listbox.querySelector('.select__group')).not.toBeNull()
    expect(within(listbox).getByText('工作组')).toBeTruthy()
    // Nine options: the list is searchable.
    expect(listbox.querySelector('.select__search-input')).not.toBeNull()
    fireEvent.mouseDown(within(listbox).getByText('全部工作组'))
    expect(onPick).toHaveBeenCalledWith('type:workgroup')
  })

  test('the filter picker sets “only”; an active filter is a removable tag instead', () => {
    const onPick = vi.fn()
    const filterPicker = {
      placeholder: '只看…',
      ariaLabel: '只看某个 Agent、模型或来源',
      options: [
        { value: 'agent:reviewer', label: 'reviewer', group: 'Agent' },
        { value: 'model:gpt', label: 'gpt', group: '模型' },
      ],
      onPick,
    }
    const view = render(
      <ScopeBar
        label="范围"
        segments={[{ key: 'all', label: '全部' }]}
        filterPicker={filterPicker}
      />,
    )
    const listbox = open('只看某个 Agent、模型或来源')
    fireEvent.mouseDown(within(listbox).getByText('gpt'))
    expect(onPick).toHaveBeenCalledWith('model:gpt')
    const onClear = vi.fn()
    view.rerender(
      <ScopeBar
        label="范围"
        segments={[{ key: 'all', label: '全部' }]}
        filter={{ text: '只看 模型：gpt', clearLabel: '取消只看', onClear }}
        filterPicker={filterPicker}
      />,
    )
    expect(screen.queryByRole('combobox', { name: '只看某个 Agent、模型或来源' })).toBeNull()
    const nav = screen.getByRole('navigation', { name: '范围' })
    expect(within(nav).getByText('只看 模型：gpt')).toBeTruthy()
    const clear = within(nav).getByRole('button', { name: '取消只看' })
    expect(clear.textContent).toBe('×')
    expect(clear.querySelector('[aria-hidden="true"]')!.textContent).toBe('×')
    fireEvent.click(clear)
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  test('the current segment links to the object’s own page; earlier ones do not', async () => {
    const rootRoute = createRootRoute({ component: () => <Outlet /> })
    const page = createRoute({
      getParentRoute: () => rootRoute,
      path: '/observability',
      component: (): ReactElement => (
        <ScopeBar
          label="范围"
          segments={[
            {
              key: 'type',
              label: '工作流',
              onGo: () => {},
              link: { label: '不该出现', to: '/workflows' },
            },
            {
              key: 'cap',
              label: '代码审查',
              link: {
                label: '打开工作流',
                to: '/workflows/$id',
                params: { id: 'wf-1' },
                search: { tab: 'edit' },
              },
            },
          ]}
        />
      ),
    })
    const workflow = createRoute({
      getParentRoute: () => rootRoute,
      path: '/workflows/$id',
      component: () => null,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([page, workflow]),
      history: createMemoryHistory({ initialEntries: ['/observability'] }),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    render(<RouterProvider router={router as any} />)
    const link = await screen.findByRole('link', { name: '打开工作流' })
    expect(link.getAttribute('href')).toMatch(/^\/workflows\/wf-1\?/)
    expect(link.getAttribute('href')).toContain('tab=edit')
    expect(link.closest('li')!.getAttribute('aria-current')).toBe('location')
    expect(screen.queryByRole('link', { name: '不该出现' })).toBeNull()
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  test('the bar wraps and its names shrink instead of overflowing; tokens only', () => {
    const css = source('../src/styles.css')
    const rule = (selector: string) => {
      const start = css.indexOf(`\n${selector} {`)
      expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0)
      return css.slice(start, css.indexOf('}', start))
    }
    for (const selector of ['.scope-bar', '.scope-bar__trail', '.scope-bar__filter']) {
      const body = rule(selector)
      expect([selector, body.includes('flex-wrap: wrap;')]).toEqual([selector, true])
      expect([selector, body.includes('min-width: 0;')]).toEqual([selector, true])
      expect([selector, body.includes('max-width: 100%;')]).toEqual([selector, true])
    }
    expect(rule('.scope-bar__item')).toContain('max-width: 100%;')
    expect(rule('.scope-bar__item')).toContain('min-width: 0;')
    const text = rule('.scope-bar__text')
    expect(text).toContain('text-overflow: ellipsis;')
    expect(text).toContain('min-width: 0;')
    expect(rule('.scope-bar .select')).toContain('max-width: min(100%,')
    expect(rule('.scope-bar .scope-bar__go')).toContain('min-width: 0;')
    // Nothing in the bar scrolls sideways or keeps the whole row on one line.
    const all = [...css.matchAll(/\n(\.scope-bar[^{]*)\{([^}]*)\}/g)]
    expect(all.length).toBeGreaterThanOrEqual(15)
    for (const [, selector, body] of all) {
      expect([selector, /overflow-x|min-width: max-content/.test(body!)]).toEqual([selector, false])
      expect([selector, /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(body!)]).toEqual([selector, false])
    }
    expect(/#[0-9a-fA-F]{6}\b|rgba?\(/.test(source('../src/components/ScopeBar.tsx'))).toBe(false)
  })
})
