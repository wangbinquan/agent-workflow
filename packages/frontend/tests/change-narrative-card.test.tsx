// RFC-731 — the change narrative card: what the last generation came to is always visible, and always has a way on.
//
// What was wrong before: the status lines and buttons sat inside the fold and the scrolling text area, a refused
// request left no trace, a failed read made the card disappear, a running generation could not be canceled, and an
// earlier narrative vanished as soon as a new generation started or failed.
// Asserted here: RFC-731 design §4 (one line per outcome with its one action, outside the fold and the scroll area;
// the earlier narrative stays readable) and proposal §4.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import type {
  ChangeNarrative,
  ChangeNarrativeLastAttempt,
  ChangeNarrativeStatus,
  ExecutionStatus,
} from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ApiError, api } from '../src/api/client'
import {
  ChangeNarrativeCard,
  StandaloneChangeNarrative,
  narrativeGroupSummaries,
  narrativeReadState,
  useChangeNarrative,
} from '../src/components/changes/ChangeNarrativeCard'
import { ExecutionStatusContext } from '../src/hooks/useExecutionAvailability'
import i18n from '../src/i18n'

const PATH = '/api/tasks/t1/change-narrative'
const OVERVIEW = '先看入口，再看引擎。'

const NARRATIVE: ChangeNarrative = {
  version: 1,
  overview: OVERVIEW,
  groups: [{ key: 'mod:ui', summary: '界面层的改动。' }],
  readingOrder: [{ ref: 'src/ui/a.ts', why: '入口在这里。' }],
  generatedAt: 1,
  inputDigest: 'digest-1',
}

const FAILED: ChangeNarrativeLastAttempt = {
  outcome: 'failed',
  code: 'narrative-run-timeout',
  message: 'narrative agent run failed: timeout (raw text of the run)',
  at: 2,
}
const INTERRUPTED: ChangeNarrativeLastAttempt = { outcome: 'interrupted', at: 2 }
const CANCELED: ChangeNarrativeLastAttempt = { outcome: 'canceled', at: 2 }

const ready = (lastAttempt?: ChangeNarrativeLastAttempt): ChangeNarrativeStatus => ({
  status: 'ready',
  narrative: NARRATIVE,
  ...(lastAttempt === undefined ? {} : { lastAttempt }),
})
const failedOnly: ChangeNarrativeStatus = {
  status: 'failed',
  code: 'narrative-run-timeout',
  message: 'narrative agent run failed: timeout (raw text of the run)',
  at: 2,
}

let post: ReturnType<typeof vi.spyOn>
let request: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  window.localStorage.clear()
  await i18n.changeLanguage('zh-CN')
  post = vi.spyOn(api, 'post').mockResolvedValue(undefined as never)
  // RFC-743: canceling goes by its contract, through `api.request`. It is handed to the same stand-in, which the tests below
  // make answer, refuse and count.
  request = vi
    .spyOn(api, 'request')
    .mockImplementation((path, opts) => api.post(path, opts?.body) as never)
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

function wrap(node: ReactElement, execution?: ExecutionStatus): ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const inner = <QueryClientProvider client={qc}>{node}</QueryClientProvider>
  return execution === undefined ? (
    inner
  ) : (
    <ExecutionStatusContext.Provider value={execution}>{inner}</ExecutionStatusContext.Provider>
  )
}

/** The card with its status read by the real query: reading, polling and reading again included. */
function LiveCard() {
  const narrative = useChangeNarrative('t1')
  return (
    <ChangeNarrativeCard taskId="t1" contentDigest="digest-1" {...narrativeReadState(narrative)} />
  )
}

const card = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>('.changes__narrative')
  if (element === null) throw new Error('the narrative card is not drawn')
  return element
}
const buttons = (scope: HTMLElement = card()): string[] =>
  within(scope)
    .queryAllByRole('button')
    .map((button) => (button.textContent ?? '').trim())
/** The status lines drawn, in order, by the part of their testid after `change-narrative-`. */
const lines = (): string[] =>
  [...card().querySelectorAll('[data-testid^="change-narrative-"]')].map((line) =>
    (line.getAttribute('data-testid') ?? '').replace('change-narrative-', ''),
  )
const postedPaths = (): unknown[] => post.mock.calls.map((call: unknown[]) => call[0])

describe('RFC-731 narrative card: every state has its line and its way on', () => {
  test('nothing is drawn before the first answer', () => {
    const view = render(wrap(<ChangeNarrativeCard taskId="t1" status={undefined} />))
    expect(view.container.innerHTML).toBe('')
  })

  test.each<[string, ChangeNarrativeStatus | null, string[], string[]]>([
    ['never generated', null, [], ['生成 AI 导读']],
    ['generating', { status: 'generating', startedAt: 1 }, ['generating'], ['取消']],
    ['failed', failedOnly, ['failed'], ['重试']],
    ['interrupted', { status: 'interrupted', at: 2 }, ['interrupted'], ['重试']],
    ['canceled', { status: 'canceled', at: 2 }, ['canceled'], ['生成 AI 导读']],
  ])('without an earlier narrative: %s', (_name, status, expectedLines, expectedButtons) => {
    render(wrap(<ChangeNarrativeCard taskId="t1" status={status} contentDigest="digest-1" />))
    expect(screen.getByTestId('change-narrative-empty')).toBe(card())
    expect(screen.queryByTestId('change-narrative')).toBeNull()
    expect(lines()).toEqual(expectedLines)
    expect(buttons()).toEqual(expectedButtons)
  })

  test.each<[string, ChangeNarrativeStatus, string[], string[]]>([
    ['ready', ready(), [], ['▾ AI 导读', '重新生成']],
    [
      'generating another',
      { status: 'generating', startedAt: 1, narrative: NARRATIVE },
      ['generating'],
      ['取消', '▾ AI 导读', '重新生成'],
    ],
    ['failed', ready(FAILED), ['failed'], ['重试', '▾ AI 导读', '重新生成']],
    ['interrupted', ready(INTERRUPTED), ['interrupted'], ['重试', '▾ AI 导读', '重新生成']],
    ['canceled', ready(CANCELED), ['canceled'], ['▾ AI 导读', '重新生成']],
  ])(
    'with an earlier narrative, which stays readable: %s',
    (_name, status, expectedLines, expectedButtons) => {
      render(wrap(<ChangeNarrativeCard taskId="t1" status={status} contentDigest="digest-1" />))
      expect(screen.getByTestId('change-narrative')).toBe(card())
      expect(within(card()).getByText(OVERVIEW)).toBeTruthy()
      expect(lines()).toEqual(expectedLines)
      expect(buttons()).toEqual(expectedButtons)
    },
  )

  test('a failure names its reason in Chinese and keeps the original text in the details', () => {
    render(wrap(<ChangeNarrativeCard taskId="t1" status={failedOnly} />))
    const line = screen.getByTestId('change-narrative-failed')
    expect(line.textContent).toContain('上次 AI 导读生成失败：模型调用超时。')
    const details = line.querySelector('details')
    expect(details?.open).toBe(false)
    expect(details?.textContent).toContain('raw text of the run')
  })

  test('interrupted and canceled say so in Chinese', () => {
    const view = render(wrap(<ChangeNarrativeCard taskId="t1" status={ready(INTERRUPTED)} />))
    expect(screen.getByTestId('change-narrative-interrupted').textContent).toContain(
      '上次 AI 导读生成被中断。',
    )
    view.unmount()
    render(wrap(<ChangeNarrativeCard taskId="t1" status={ready(CANCELED)} />))
    expect(screen.getByTestId('change-narrative-canceled').textContent).toContain(
      '上次 AI 导读生成已取消。',
    )
  })

  // Without an earlier narrative the line is all the changes page says about the walkthrough: a sentence that does not
  // name it reads as if the task itself had failed.
  test.each<[string, string, ChangeNarrativeStatus, string]>([
    ['zh-CN', 'failed', failedOnly, '上次 AI 导读生成失败：模型调用超时。'],
    ['zh-CN', 'interrupted', { status: 'interrupted', at: 2 }, '上次 AI 导读生成被中断。'],
    ['zh-CN', 'canceled', { status: 'canceled', at: 2 }, '上次 AI 导读生成已取消。'],
    [
      'en-US',
      'failed',
      failedOnly,
      'The last AI walkthrough generation failed: The model call timed out.',
    ],
    [
      'en-US',
      'interrupted',
      { status: 'interrupted', at: 2 },
      'The last AI walkthrough generation was interrupted.',
    ],
    [
      'en-US',
      'canceled',
      { status: 'canceled', at: 2 },
      'The last AI walkthrough generation was canceled.',
    ],
  ])('the line says what was generated (%s): %s', async (language, line, status, sentence) => {
    await i18n.changeLanguage(language)
    render(wrap(<ChangeNarrativeCard taskId="t1" status={status} />))
    expect(screen.getByTestId(`change-narrative-${line}`).textContent).toContain(sentence)
  })

  test('while another is generated the button next to the title cannot start a second one', () => {
    render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={{ status: 'generating', startedAt: 1, narrative: NARRATIVE }}
        />,
      ),
    )
    const regenerate = screen.getByRole<HTMLButtonElement>('button', { name: '重新生成' })
    expect(regenerate.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消' }).disabled).toBe(false)
  })

  test('outdated: a line of its own, and one Regenerate, next to the title; no line when current, unknown, or while generating', () => {
    const view = render(
      wrap(<ChangeNarrativeCard taskId="t1" status={ready()} contentDigest="digest-2" />),
    )
    expect(lines()).toEqual(['stale'])
    expect(buttons(screen.getByTestId('change-narrative-stale'))).toEqual([])
    expect(buttons()).toEqual(['▾ AI 导读', '重新生成'])
    view.unmount()

    for (const [status, digest] of [
      [ready(), 'digest-1'],
      [ready(), undefined],
      [{ status: 'generating', startedAt: 1, narrative: NARRATIVE }, 'digest-2'],
    ] as const) {
      const other = render(
        wrap(<ChangeNarrativeCard taskId="t1" status={status} contentDigest={digest} />),
      )
      expect(screen.queryByTestId('change-narrative-stale')).toBeNull()
      other.unmount()
    }
  })

  test('outdated and failed at once: two lines, and only the failure has a button', () => {
    render(
      wrap(<ChangeNarrativeCard taskId="t1" status={ready(FAILED)} contentDigest="digest-2" />),
    )
    expect(lines()).toEqual(['failed', 'stale'])
    expect(buttons(screen.getByTestId('change-narrative-failed'))).toEqual(['重试'])
    expect(buttons(screen.getByTestId('change-narrative-stale'))).toEqual([])
    expect(buttons()).toEqual(['重试', '▾ AI 导读', '重新生成'])
  })

  test('nothing to generate from: no button that generates, but a running one can be canceled', () => {
    const none = render(wrap(<ChangeNarrativeCard taskId="t1" status={null} canGenerate={false} />))
    expect(none.container.innerHTML).toBe('')
    none.unmount()

    const outdated = render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={ready(FAILED)}
          contentDigest="digest-2"
          canGenerate={false}
        />,
      ),
    )
    expect(lines()).toEqual(['failed', 'stale'])
    expect(buttons()).toEqual(['▾ AI 导读'])
    outdated.unmount()

    render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={{ status: 'generating', startedAt: 1 }}
          canGenerate={false}
        />,
      ),
    )
    expect(buttons()).toEqual(['取消'])
  })

  test('the reading order jumps where there is something to jump to, and is plain text otherwise', () => {
    const onJumpToRef = vi.fn()
    const view = render(
      wrap(<ChangeNarrativeCard taskId="t1" status={ready()} onJumpToRef={onJumpToRef} />),
    )
    fireEvent.click(screen.getByRole('button', { name: 'src/ui/a.ts' }))
    expect(onJumpToRef.mock.calls).toEqual([['src/ui/a.ts']])
    view.unmount()

    render(wrap(<ChangeNarrativeCard taskId="t1" status={ready()} />))
    expect(screen.getByText('src/ui/a.ts')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'src/ui/a.ts' })).toBeNull()
  })

  test('every step of the reading order says why', () => {
    const readingOrder = [
      { ref: 'src/ui/a.ts', why: '入口在这里。' },
      { ref: 'mod:core', why: '再看引擎。' },
    ]
    render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={{ status: 'ready', narrative: { ...NARRATIVE, readingOrder } }}
        />,
      ),
    )
    const steps = within(card()).getAllByRole('listitem')
    expect(steps).toHaveLength(2)
    readingOrder.forEach(({ ref, why }, index) => {
      expect(within(steps[index] as HTMLElement).getByText(ref)).toBeTruthy()
      expect(within(steps[index] as HTMLElement).getByText(why)).toBeTruthy()
    })
  })
})

describe('RFC-731 narrative card: the status is outside the fold and the scroll area', () => {
  // Canceled has no Retry on its line; there the button next to the title is the way on.
  test.each<[string, ChangeNarrativeLastAttempt, string]>([
    ['failed', FAILED, '重试'],
    ['interrupted', INTERRUPTED, '重试'],
    ['canceled', CANCELED, '重新生成'],
  ])(
    'folded: the outcome is still there, and the button that generates again works: %s',
    async (line, attempt, button) => {
      window.localStorage.setItem('aw:changes-narrative-collapsed:t1', '1')
      render(
        wrap(<ChangeNarrativeCard taskId="t1" status={ready(attempt)} contentDigest="digest-2" />),
      )
      expect(screen.queryByText(OVERVIEW)).toBeNull()
      expect(lines()).toEqual([line, 'stale'])
      const generate = screen.getByRole<HTMLButtonElement>('button', { name: button })
      expect(generate.disabled).toBe(false)
      fireEvent.click(generate)
      await waitFor(() => expect(post.mock.calls).toEqual([[PATH, { scope: 'task' }]]))
    },
  )

  test('the title button says whether the text is shown', () => {
    render(wrap(<ChangeNarrativeCard taskId="t1" status={ready()} />))
    const fold = screen.getByRole('button', { name: /AI 导读/ })
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText(OVERVIEW)).not.toBeNull()
    fireEvent.click(fold)
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(OVERVIEW)).toBeNull()
    fireEvent.click(fold)
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText(OVERVIEW)).not.toBeNull()
  })

  test('no status line and no button is inside the scrolling body; the text is', async () => {
    post.mockRejectedValue(new ApiError(409, 'narrative-nothing-to-narrate', 'raw'))
    render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={ready(FAILED)}
          contentDigest="digest-2"
          readError={new ApiError(500, 'internal-error', 'raw')}
        />,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByTestId('change-narrative-rejected')
    expect(lines()).toEqual(['read-error', 'failed', 'stale', 'rejected'])
    for (const line of card().querySelectorAll('[data-testid^="change-narrative-"]')) {
      expect(line.parentElement).toBe(card())
    }
    expect(screen.getByText(OVERVIEW).closest('.changes__narrative-body')).toBeTruthy()
    for (const button of within(card()).getAllByRole('button')) {
      expect(button.closest('.changes__narrative-body')).toBeNull()
    }
  })

  test('the running line with its Cancel is not inside the scrolling body either', () => {
    render(
      wrap(
        <ChangeNarrativeCard
          taskId="t1"
          status={{ status: 'generating', startedAt: 1, narrative: NARRATIVE }}
        />,
      ),
    )
    expect(screen.getByTestId('change-narrative-generating').parentElement).toBe(card())
  })
})

describe('RFC-731 narrative card: canceling, refusals and execution authority', () => {
  test('the task id is encoded in every request', async () => {
    const encoded = '/api/tasks/a%2Fb%20%3Fc%23d/change-narrative'
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValue({ status: 'generating', startedAt: 1 } as never)
    const reading = render(wrap(<StandaloneChangeNarrative taskId="a/b ?c#d" />))
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    await waitFor(() => expect(postedPaths()).toEqual([`${encoded}/cancel`]))
    expect(new Set(get.mock.calls.map((call) => call[0]))).toEqual(new Set([encoded]))
    reading.unmount()

    render(wrap(<ChangeNarrativeCard taskId="a/b ?c#d" status={null} />))
    fireEvent.click(screen.getByRole('button', { name: '生成 AI 导读' }))
    await waitFor(() => expect(postedPaths()).toEqual([`${encoded}/cancel`, encoded]))
  })

  test.each<[string, ChangeNarrativeStatus | null, string, string[]]>([
    ['Generate', null, '生成 AI 导读', ['生成 AI 导读']],
    ['Retry', ready(FAILED), '重试', ['重试', '重新生成']],
    ['Regenerate', ready(FAILED), '重新生成', ['重试', '重新生成']],
    ['Cancel', { status: 'generating', startedAt: 1 }, '取消', ['取消']],
  ])(
    'until the answer to a command arrives no button sends another: %s',
    async (_name, status, clicked, names) => {
      let answer: () => void = () => {}
      post.mockImplementation(
        (() =>
          new Promise<void>((resolve) => {
            answer = resolve
          })) as never,
      )
      render(wrap(<ChangeNarrativeCard taskId="t1" status={status} />))
      const disabled = (): boolean[] =>
        names.map((name) => screen.getByRole<HTMLButtonElement>('button', { name }).disabled)
      expect(disabled()).toEqual(names.map(() => false))

      fireEvent.click(screen.getByRole('button', { name: clicked }))
      await waitFor(() => expect(disabled()).toEqual(names.map(() => true)))
      for (const name of names) fireEvent.click(screen.getByRole('button', { name }))
      expect(post).toHaveBeenCalledTimes(1)

      await act(async () => answer())
      await waitFor(() => expect(disabled()).toEqual(names.map(() => false)))
    },
  )

  test('Cancel posts to the cancel endpoint only, and the card reads what became of it', async () => {
    let current: ChangeNarrativeStatus = { status: 'generating', startedAt: 1 }
    vi.spyOn(api, 'get').mockImplementation((() => Promise.resolve(current)) as never)
    post.mockImplementation((() => {
      current = { status: 'canceled', at: 2 }
      return Promise.resolve(undefined)
    }) as never)
    render(wrap(<LiveCard />))
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(await screen.findByTestId('change-narrative-canceled')).toBeTruthy()
    expect(postedPaths()).toEqual([`${PATH}/cancel`])
    expect(request.mock.calls).toEqual([
      [`${PATH}/cancel`, expect.objectContaining({ method: 'POST', body: undefined })],
    ])
    expect(buttons()).toEqual(['生成 AI 导读'])
  })

  test('without execution authority nothing can be generated, with the reason; canceling still works', async () => {
    const standby: ExecutionStatus = { mode: 'crewstation', state: 'standby', reason: null }
    const reason = i18n.t('execution.unavailable', { group: i18n.t('execution.group.task') })
    for (const [status, names] of [
      [null, ['生成 AI 导读']],
      [ready(FAILED), ['重试', '重新生成']],
    ] as const) {
      const view = render(wrap(<ChangeNarrativeCard taskId="t1" status={status} />, standby))
      for (const name of names) {
        const button = screen.getByRole<HTMLButtonElement>('button', { name })
        expect(button.disabled).toBe(true)
        expect(button.title).toBe(reason)
        fireEvent.click(button)
      }
      view.unmount()
    }
    expect(postedPaths()).toEqual([])

    render(
      wrap(
        <ChangeNarrativeCard taskId="t1" status={{ status: 'generating', startedAt: 1 }} />,
        standby,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(postedPaths()).toEqual([`${PATH}/cancel`]))
  })

  test.each<[string, ChangeNarrativeStatus | null, string, string, string]>([
    [
      'never generated',
      null,
      '生成 AI 导读',
      'narrative-nothing-to-narrate',
      '这个任务没有改动文件，没有内容可以生成导读。',
    ],
    ['ready', ready(), '重新生成', 'task-worktree-missing', '任务工作区已不存在'],
    ['failed', failedOnly, '重试', 'database-maintenance', '正在切换数据库'],
    [
      'generating (canceling refused)',
      { status: 'generating', startedAt: 1 },
      '取消',
      'database-maintenance',
      '正在切换数据库',
    ],
  ])(
    'a refused request says why, in Chinese, and the next accepted one clears it: %s',
    async (_name, status, button, code, text) => {
      post.mockRejectedValueOnce(new ApiError(409, code, 'raw english'))
      render(wrap(<ChangeNarrativeCard taskId="t1" status={status} />))
      const before = lines()
      fireEvent.click(screen.getByRole('button', { name: button }))
      const refusal = await screen.findByTestId('change-narrative-rejected')
      expect(refusal.textContent).toContain(text)
      expect(lines()).toEqual([...before, 'rejected'])

      fireEvent.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(screen.queryByTestId('change-narrative-rejected')).toBeNull())
      expect(post).toHaveBeenCalledTimes(2)
    },
  )

  test('a refused cancel leaves nothing behind once a later generation is accepted', async () => {
    let current: ChangeNarrativeStatus = { status: 'generating', startedAt: 1 }
    vi.spyOn(api, 'get').mockImplementation((() => Promise.resolve(current)) as never)
    post.mockImplementationOnce((() => {
      current = failedOnly // the run ended by itself while the cancel was refused
      return Promise.reject(new ApiError(503, 'database-maintenance', 'raw'))
    }) as never)
    render(wrap(<LiveCard />))
    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    // The status is read again before the refusal is shown, so this one is last.
    await screen.findByTestId('change-narrative-rejected')
    expect(lines()).toEqual(['failed', 'rejected'])

    post.mockImplementationOnce((() => {
      current = { status: 'generating', startedAt: 3 }
      return Promise.resolve(current)
    }) as never)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByTestId('change-narrative-generating')
    expect(lines()).toEqual(['generating'])
    expect(postedPaths()).toEqual([`${PATH}/cancel`, PATH])
  })
})

describe('RFC-731 narrative card: a status that cannot be read', () => {
  // The standalone card passes the read state on by itself, so it is rendered here as well as the one above.
  test.each<[string, () => ReactElement]>([
    ['with a diff', () => <LiveCard />],
    ['standing alone', () => <StandaloneChangeNarrative taskId="t1" />],
  ])(
    'the first read fails: an error with Retry; the card stays while it is read again: %s',
    async (_name, owner) => {
      let answer: (status: ChangeNarrativeStatus) => void = () => {}
      vi.spyOn(api, 'get')
        .mockRejectedValueOnce(new ApiError(500, 'internal-error', 'raw'))
        .mockImplementationOnce(
          (() =>
            new Promise<ChangeNarrativeStatus>((resolve) => {
              answer = resolve
            })) as never,
        )
      const view = render(wrap(owner()))
      expect(view.container.innerHTML).toBe('') // the first read draws nothing, not even a loader
      await screen.findByTestId('change-narrative-read-error')
      expect(lines()).toEqual(['read-error'])
      expect(buttons()).toEqual(['重试'])
      const container = card()

      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      await waitFor(() => expect(screen.queryByTestId('change-narrative-read-error')).toBeNull())
      expect(card()).toBe(container)
      expect(within(container).getByTestId('loading-state')).toBeTruthy()

      await act(async () => answer(ready()))
      expect(await screen.findByText(OVERVIEW)).toBeTruthy()
      expect(screen.queryByTestId('loading-state')).toBeNull()
    },
  )

  test('a generation is followed through a failed read, and no longer read once it ended', async () => {
    vi.useFakeTimers()
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValue(ready() as never)
      .mockResolvedValueOnce({
        status: 'generating',
        startedAt: 1,
        narrative: NARRATIVE,
      } as never)
      .mockRejectedValueOnce(new ApiError(500, 'internal-error', 'raw'))
    const wait = (ms: number): Promise<void> =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    render(wrap(<LiveCard />))
    await wait(100)
    expect(lines()).toEqual(['generating'])

    await wait(2_000)
    expect(get).toHaveBeenCalledTimes(2)
    // What was read before stays: the narrative, and that one is being generated.
    expect(lines()).toEqual(['read-error', 'generating'])
    expect(screen.getByText(OVERVIEW)).toBeTruthy()

    await wait(2_000)
    expect(get).toHaveBeenCalledTimes(3)
    expect(lines()).toEqual([])

    await wait(20_000)
    expect(get).toHaveBeenCalledTimes(3)
  })
})

describe('RFC-731 group sentences follow the narrative that is shown', () => {
  test('also while another is generated, and after one that did not succeed', () => {
    const sentences = [['mod:ui', '界面层的改动。']]
    for (const status of [
      ready(),
      ready(FAILED),
      ready(INTERRUPTED),
      ready(CANCELED),
      { status: 'generating', startedAt: 1, narrative: NARRATIVE } as const,
    ]) {
      expect([...narrativeGroupSummaries(status)]).toEqual(sentences)
    }
    for (const status of [
      undefined,
      null,
      failedOnly,
      { status: 'interrupted', at: 2 } as const,
      { status: 'canceled', at: 2 } as const,
      { status: 'generating', startedAt: 1 } as const,
    ]) {
      expect(narrativeGroupSummaries(status).size).toBe(0)
    }
  })
})
