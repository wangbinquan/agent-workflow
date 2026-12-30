// RFC-746 C1 — the card "Memory given to agent runs" (Settings → System agents): five numbers, one per memory scope.
//
// What these cases catch: a box that shows nothing although a default is in use; saving one number and thereby losing the
// other four (the setting is one object that every save replaces); a 0 taken for "not set"; the key missing from the list of
// what this tab may write, in which case saving looks fine and changes nothing.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  DEFAULT_CONFIG,
  DEFAULT_MEMORY_INJECTION_BUDGET,
  type Config,
} from '@agent-workflow/shared'
import { SystemAgentsTab } from '../src/routes/settings'
import i18n from '../src/i18n'
import { clearToken, setBaseUrl, setToken } from '../src/stores/auth'

const SCOPES = ['agent', 'workflow', 'repo', 'repo_group', 'global'] as const

function open(overrides: Partial<Config> = {}) {
  const config: Config = { ...DEFAULT_CONFIG, ...overrides }
  const saved: Array<Record<string, unknown>> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.includes('/api/config') && init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>
      saved.push(patch)
      return Response.json({ ...config, ...patch })
    }
    return Response.json({})
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SystemAgentsTab config={config} />
    </QueryClientProvider>,
  )
  return saved
}

const card = () =>
  screen
    .getByRole('heading', { name: i18n.t('settings.systemAgents.memoryInjectionTitle'), level: 3 })
    .closest('section')!

function box(scope: (typeof SCOPES)[number]): HTMLInputElement {
  const label = within(card()).getByText(i18n.t(`memory.scope.${scope}`), {
    selector: '.form-field__label',
  })
  return within(label.closest('label')!).getByRole('spinbutton')
}

const shown = () => SCOPES.map((scope) => box(scope).value)

function type(scope: (typeof SCOPES)[number], value: string) {
  act(() => {
    fireEvent.change(box(scope), { target: { value } })
  })
}

const saveButton = () =>
  screen.getAllByRole('button').find((button) => /保存|Save/.test(button.textContent ?? ''))!

beforeEach(async () => {
  setBaseUrl(`http://settings-memory-budget-${crypto.randomUUID()}.test`)
  setToken('tok')
  await i18n.changeLanguage('zh-CN')
})
afterEach(() => {
  cleanup()
  clearToken()
  vi.restoreAllMocks()
})

describe('the card "Memory given to agent runs"', () => {
  test('nothing set: the five boxes show the numbers in use', () => {
    open()
    expect(shown()).toEqual(['1500', '800', '800', '800', '500'])
  })

  test('a setting older than repository groups: its four numbers, and the default for the fifth', () => {
    open({ memoryInjectionBudget: { agent: 11, workflow: 22, repo: 33, global: 44 } })
    expect(shown()).toEqual(['11', '22', '33', '800', '44'])
  })

  test('changing one number saves all five, and nothing else', async () => {
    const saved = open()
    type('repo_group', '0')
    act(() => {
      fireEvent.click(saveButton())
    })
    await waitFor(() =>
      expect(saved).toEqual([
        { memoryInjectionBudget: { ...DEFAULT_MEMORY_INJECTION_BUDGET, repoGroup: 0 } },
      ]),
    )
    // The saved 0 stays a 0; it is not shown as the default again.
    await waitFor(() => expect(box('repo_group').value).toBe('0'))
  })

  test('an emptied box goes back to the default instead of leaving the number out', async () => {
    const saved = open({
      memoryInjectionBudget: { agent: 11, workflow: 22, repo: 33, repoGroup: 55, global: 44 },
    })
    type('workflow', '')
    expect(shown()).toEqual(['11', '800', '33', '55', '44'])
    act(() => {
      fireEvent.click(saveButton())
    })
    await waitFor(() =>
      expect(saved).toEqual([
        {
          memoryInjectionBudget: { agent: 11, workflow: 800, repo: 33, repoGroup: 55, global: 44 },
        },
      ]),
    )
  })

  test('8001 is marked as out of range and cannot be saved', async () => {
    open()
    type('agent', '8001')
    expect(box('agent').getAttribute('aria-invalid')).toBe('true')
    await waitFor(() => expect(saveButton()).toHaveProperty('disabled', true))
  })

  test('title and explanation in both languages', async () => {
    const text = (key: 'Title' | 'Hint') => i18n.t(`settings.systemAgents.memoryInjection${key}`)
    expect(text('Title')).toBe('每次运行给代理的记忆')
    expect(text('Hint')).toBe(
      '每个范围最多放这么多 token，从最新的开始放；放不下的那一条和比它更早的都不放。按“字符数 ÷ 4”估算，中文实际占用更多。0 = 不放。所有范围合计最多 64 KB（Windows 上最多 24,000 个字符），按代理、工作流、仓库、仓库组、全局的次序放，放满为止。从下一次代理运行开始生效。',
    )
    await i18n.changeLanguage('en-US')
    expect(text('Title')).toBe('Memory given to agent runs')
    expect(text('Hint')).toBe(
      'The most tokens of each scope, newest memories first; the first one that does not fit and all older ones are left out. Estimated as characters ÷ 4; Chinese text really uses more. 0 = none. All scopes together: at most 64 KB (24,000 characters on Windows), filled in the order agent, workflow, repository, repository group, global. Applies from the next agent run.',
    )
  })
})
