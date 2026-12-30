// RFC-747 (design §5.2) — the card "background jobs that keep failing" at the top of the settings page.
//
// Whoever reads it has no log at hand, it is refreshed every five seconds, and it holds one row or dozens. These cases catch
// a card that is there although a job has failed only now and then, or that goes away because the daemon has stopped
// answering, which looks like "all is well"; a code host that is down and fills the page, because every repository gives the
// same reason in words of its own; a row that says how often something is tried that is not tried any more; what is not
// listed and not counted either; a refresh that takes the focus away; and a screen reader that reads the counts out at every
// refresh. What it says about each single job is in rfc747-failing-jobs-table.test.tsx, where it stands on the page in
// settings-route-history.test.tsx.

import { failingRowKey, type FailingEntry } from '@agent-workflow/shared'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { ulid } from 'ulid'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import i18n from '../src/i18n'
import { browserIn } from './helpers/browserTimezone'
import {
  announced,
  failing,
  FIRST_FAILED,
  LAST_FAILED,
  lines,
  renderCard,
  renderJobs,
  rows,
  theCard,
  words,
} from './helpers/failingJobsCard'

const TASK = '01KD0000000000000000000000'
const card = () => within(theCard()!)
const button = (name: string | RegExp) => card().getByRole('button', { name })
/** A row, by its place, once each of what fails in it is listed. */
const eachOf = (row: HTMLElement) => [...row.querySelectorAll('li')].map(words)

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  browserIn('Asia/Tokyo')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RFC-747: when the card is there', () => {
  test('not for what has failed less than three times in a row, or for less than a minute', async () => {
    const { refresh } = await renderJobs(
      failing({ failures: 2 }),
      failing({ job: 'event-center', failures: 59, lastFailedAt: FIRST_FAILED + 59_000 }),
    )
    expect(theCard()).toBeNull()
    expect(announced()).toBe('')

    await refresh({ failingJobs: [failing()] })
    expect(lines()).toHaveLength(1)

    // The job has worked again.
    await refresh({ failingJobs: [] })
    expect(theCard()).toBeNull()
  })

  test('not where the daemon does not send the list', async () => {
    await renderCard({})
    expect(theCard()).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('the page asks again every five seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { asked } = await renderJobs()
    expect(asked).toHaveBeenCalledTimes(1)
    await act(async () => await vi.advanceTimersByTimeAsync(4_000))
    expect(asked).toHaveBeenCalledTimes(1)
    await act(async () => await vi.advanceTimersByTimeAsync(1_500))
    expect(asked).toHaveBeenCalledTimes(2)
  })
})

describe('RFC-747: while the daemon does not answer', () => {
  test.each([
    {
      language: 'en-US',
      sentence: /^Cannot be read right now; this is from \w{3} \d+, \d{4}, \d+:\d\d [AP]M\.$/,
      count: '1 background item keeps failing',
    },
    {
      language: 'zh-CN',
      sentence: /^现在读不到，这是 \d{4}年\d+月\d+日 \d\d:\d\d 时的。$/,
      count: '1 项后台工作反复失败',
    },
  ])(
    '$language: what was read last still stands there, and both the card and the reader say so',
    async ({ language, sentence, count }) => {
      await i18n.changeLanguage(language)
      const { refresh } = await renderJobs(failing())
      const [row] = rows()
      const before = lines()

      await refresh(null)
      const said = words(theCard()!.querySelector('.resource-list')!.previousElementSibling)
      expect(said).toMatch(sentence)
      expect(announced()).toBe(`${count} ${said}`)
      expect(lines()).toEqual(before)
      expect(rows()[0]).toBe(row)

      await refresh({ failingJobs: [failing()] })
      expect(words(theCard())).not.toContain(said)
      expect(announced()).toBe(count)
    },
  )

  test('never answered: one error, which stays while the page asks again', async () => {
    const { asked, refresh } = await renderCard(null)
    const error = screen.getByRole('alert')
    expect(error.textContent).toContain('The state of the background jobs cannot be read right now')
    expect(error.textContent).toContain('the disk is full')
    const text = error.textContent

    let answers!: (answer: Response) => void
    asked.mockReturnValueOnce(new Promise((resolve) => (answers = resolve)))
    const asking = refresh(null)
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)))
    expect(asked).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert')).toBe(error)
    expect(error.textContent).toBe(text)
    answers(new Response('{}', { status: 503 }))
    await asking
    expect(screen.getByRole('alert')).toBe(error)

    await refresh({ failingJobs: [failing()] })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(theCard()).not.toBeNull()
  })

  // No card means that nothing keeps failing, and that is not known any more.
  test('nothing kept failing when it last answered: the same error, and nothing else is read out', async () => {
    const { refresh } = await renderJobs(failing())
    await refresh({ failingJobs: [] })
    await refresh(null)
    expect(screen.getByRole('alert').textContent).toContain('cannot be read right now')
    expect(announced()).toBe('')
  })
})

describe('RFC-747: what a row says', () => {
  test.each([
    {
      language: 'en-US',
      title: 'Background jobs that keep failing',
      hint: 'Only what failed at least 3 times in a row. A job tries again at its own pace and leaves this list with its first success. The daemon log has the full record.',
      line: 'Scheduled tasks · failed 3 times in a row since Jan 5, 2026, 9:00 PMLast reason (Jan 8, 2026, 3:30 AM): the configuration file cannot be read (EACCES)Schedules that are due do not start · Scheduled',
    },
    {
      language: 'zh-CN',
      title: '一直失败的后台作业',
      hint: '只列连续失败 3 次以上的。作业会按自己的节奏再试，成功一次就从这里消失。完整记录在守护进程日志。',
      line: '定时任务 · 自 2026年1月5日 21:00 起连续失败 3 次最近一次（2026年1月8日 03:30）的原因：the configuration file cannot be read（EACCES）到点的定时任务没有启动 · 定时任务',
    },
  ])(
    '$language: which job, since when, how often, why, what stands still, and where to look',
    async ({ language, title, hint, line }) => {
      await i18n.changeLanguage(language)
      await renderJobs(
        failing({ reason: { code: 'EACCES', message: 'the configuration file cannot be read' } }),
      )
      expect(card().getByRole('heading').textContent).toBe(title)
      expect(theCard()!.querySelector('.settings-hint')!.textContent).toBe(hint)
      expect(lines()).toEqual([line])
      expect(card().getByRole('link').getAttribute('href')).toBe('/scheduled')
    },
  )

  // The maintenance card writes the times of a daily schedule in the zone of the schedule.
  test.each([
    { schedule: { kind: 'hourly' }, says: null },
    { schedule: { kind: 'daily', at: '02:00', timezone: 'Asia/Tokyo' }, says: null },
    {
      schedule: { kind: 'daily', at: '02:00', timezone: 'Europe/Berlin' },
      says: 'Times are in Asia/Tokyo.',
    },
  ] as const)(
    'whose time it is, when the other card has another: %j',
    async ({ schedule, says }) => {
      await renderCard({ schedule, failingJobs: [failing()] })
      const hint = theCard()!.querySelector('.settings-hint')!.textContent!
      if (says === null) expect(hint).not.toContain('Times are in')
      else expect(hint.endsWith(` ${says}`)).toBe(true)
    },
  )

  test.each([
    {
      language: 'en-US',
      line: 'Repository refresh (https://git.example/a.git) · failed 3 times in a row since ',
    },
    { language: 'zh-CN', line: '仓库自动刷新（https://git.example/a.git） · 自 ' },
  ])('$language: a piece of a job that fails is named', async ({ language, line }) => {
    await i18n.changeLanguage(language)
    await renderJobs(failing({ job: 'submodule-refresh', piece: 'https://git.example/a.git' }))
    expect(lines()[0]!.startsWith(line)).toBe(true)
  })

  test('a task is a link to it, also where a job has no page of its own', async () => {
    const jobs = [
      'resource-limits',
      'task-idle-timeout',
      'task-orphan-reconcile',
      'human-gate-continuation',
      'workgroup-room-continuation',
      'hosted-workspace-lifecycle',
    ]
    for (const job of jobs) {
      await renderJobs(failing({ job, piece: TASK }))
      const link = card().getByRole('link')
      expect([job, link.textContent, link.getAttribute('href')]).toEqual([
        job,
        TASK,
        `/tasks/${TASK}`,
      ])
      cleanup()
    }
  })

  test('what only looks like a task is no link', async () => {
    await renderJobs(
      // A run on the platform, and a container that belongs to no task.
      failing({ job: 'hosted-execution-settlement', piece: TASK, reason: null }),
      failing({ job: 'hosted-workspace-lifecycle', piece: 'development:shared', reason: null }),
    )
    expect(lines()).toHaveLength(2)
    expect(card().queryByRole('link')).toBeNull()
  })

  test.each([
    {
      language: 'en-US',
      one: 'This event is not received; it is tried again every few seconds. Other events are received as usual',
      all: 'Events are neither collected nor delivered',
    },
    {
      language: 'zh-CN',
      one: '这个事件收不进来，每几秒会自动再试；别的事件照常收取',
      all: '事件没有收取，也没有派发',
    },
  ])(
    '$language: an event that cannot be received does not say that none is',
    async ({ language, one, all }) => {
      await i18n.changeLanguage(language)
      const { refresh } = await renderJobs(
        failing({ job: 'event-center', piece: 'shop, 2026-01-05T12:00:00.000Z' }),
      )
      expect(lines()[0]).toContain('shop, 2026-01-05T12:00:00.000Z')
      expect(lines()[0]).toContain(one)
      expect(lines()[0]).not.toContain(all)

      await refresh({ failingJobs: [failing({ job: 'event-center' })] })
      expect(lines()[0]).toContain(all)
      expect(lines()[0]).not.toContain(one)
    },
  )

  // The page stays open while the daemon behind it is replaced by a newer one.
  test('a job the page does not know goes by its key, and the others are still there', async () => {
    await renderJobs(
      failing({ job: 'moon-phase', piece: 'crater' }),
      failing({ reason: { code: 'job-failed', message: 'another reason' } }),
    )
    expect(lines()).toEqual([
      'moon-phase (crater) · failed 3 times in a row since Jan 5, 2026, 9:00 PMLast reason (Jan 8, 2026, 3:30 AM): the configuration file cannot be read',
      expect.stringMatching(/^Scheduled tasks · /),
    ])
  })
})

describe('RFC-747: the reason', () => {
  const reasonOf = async (code: string, message: string) => {
    await renderJobs(failing({ reason: { code, message } }))
    return words(card().getByText(/^Last reason/))
  }

  test('an error without a code of its own has none here', async () => {
    for (const code of ['job-failed', 'backup-failed']) {
      expect(await reasonOf(code, 'no space left')).toBe(
        'Last reason (Jan 8, 2026, 3:30 AM): no space left',
      )
      cleanup()
    }
  })

  test('its words stay as they are, also when they look like a template', async () => {
    expect(await reasonOf('E1', 'cannot fill {{code}} in {{last}}')).toBe(
      'Last reason (Jan 8, 2026, 3:30 AM): cannot fill {{code}} in {{last}} (E1)',
    )
  })

  test('one that was cut says so, and where the rest is', async () => {
    const whole = 'x'.repeat(2_000)
    expect(await reasonOf('E1', whole)).toBe(`Last reason (Jan 8, 2026, 3:30 AM): ${whole} (E1)`)
    cleanup()
    expect(await reasonOf('E1', `${whole}…`)).toBe(
      `Last reason (Jan 8, 2026, 3:30 AM): ${whole}… (E1) (cut short; the daemon log has all of it)`,
    )
  })

  test('none recorded: it says so, and is not taken for the same as another without one', async () => {
    await renderJobs(
      failing({ job: 'scheduled-backup', reason: null }),
      failing({ job: 'memory-distill', reason: null }),
    )
    expect(lines()).toHaveLength(2)
    for (const line of lines()) expect(line).toContain('No reason was recorded')
  })

  test('a long one is folded, and all of it can be read; one that fits is not', async () => {
    // What git says of a code host that is down.
    const real = `repository refresh failed for http://127.0.0.1:52011/shop/${'a'.repeat(90)}.git: fatal: unable to access 'http://127.0.0.1:52011/shop/${'a'.repeat(90)}.git/': Failed to connect to 127.0.0.1 port 52011 after 0 ms: Couldn't connect to server`
    expect(real.length).toBeGreaterThan(300)
    await reasonOf('job-failed', real)
    expect(card().queryByRole('button')).toBeNull()
    cleanup()

    await reasonOf('job-failed', `first words ${'x'.repeat(1_900)} last words`)
    const reason = card().getByText(/^Last reason .+ last words$/)
    expect(reason.getAttribute('data-expanded')).toBe('false')
    fireEvent.click(button('Show all'))
    expect(reason.getAttribute('data-expanded')).toBe('true')
  })
})

describe('RFC-747: webhooks that were set aside', () => {
  /** Arrived long before the daemon that reports it was started. */
  const ARRIVED = Date.UTC(2025, 11, 30, 12)
  const fileOf = (minute: number) => `${ulid(ARRIVED + minute * 60_000)}.json`
  const setAside = (file: string, changes: Partial<FailingEntry> = {}) =>
    failing({
      job: 'webhook-spool-replay',
      piece: `shop, ${file}`,
      failures: 4_321,
      reason: {
        code: 'job-failed',
        message: 'it was set aside before this start of the daemon, whose log has the reason',
      },
      ...changes,
    })

  test.each([
    {
      language: 'en-US',
      exception:
        ' Webhooks that were set aside are the exception: they are not tried again and wait for you.',
      line: (file: string) =>
        `Webhook spool replay (shop, ${file}) · arrived Dec 30, 2025, 9:00 PM, not received, set asideReason: it was set aside before this start of the daemon, whose log has the reasonIt is not tried again. The file is in ~/.agent-workflow/webhook-spool/failed/: move it one level up to have it received again, or delete it to clear this line`,
    },
    {
      language: 'zh-CN',
      exception: '已搁到一边的 webhook 例外：平台不再试它们，要人来处理。',
      line: (file: string) =>
        `Webhook 暂存重放（shop, ${file}） · 2025年12月30日 21:00 到达，收不进来，已搁到一边原因：it was set aside before this start of the daemon, whose log has the reason平台不再自动重试。文件在 ~/.agent-workflow/webhook-spool/failed/：挪回上一层会重新收，删掉就不再列`,
    },
  ])(
    '$language: which file, when it arrived, and what to do with it; not how often it was tried',
    async ({ language, exception, line }) => {
      await i18n.changeLanguage(language)
      const file = fileOf(0)
      const { refresh } = await renderJobs(setAside(file))
      expect(lines()).toEqual([line(file)])
      expect(card().queryByRole('button')).toBeNull()
      const hint = () => theCard()!.querySelector('.settings-hint')!.textContent!
      expect(hint().endsWith(exception)).toBe(true)

      // The job itself is tried again and again.
      await refresh({ failingJobs: [failing({ job: 'webhook-spool-replay', failures: 8 })] })
      expect(lines()[0]).not.toContain(language === 'en-US' ? 'set aside' : '搁到一边')
      expect(hint()).not.toContain(exception)
    },
  )

  test.each([
    {
      language: 'en-US',
      line: 'Webhook spool replay · 2 set asideReason: it was set aside before this start of the daemon, whose log has the reasonThey are not tried again. The files are in ~/.agent-workflow/webhook-spool/failed/: move a file one level up to have it received again, or delete it to take it off the listEach one',
      unfold: 'Each one',
      each: (file: string, minutes: string) =>
        `Webhook spool replay (shop, ${file}) · arrived Dec 30, 2025, 9:${minutes} PM, not received, set aside`,
    },
    {
      language: 'zh-CN',
      line: 'Webhook 暂存重放 · 共 2 个，已搁到一边原因：it was set aside before this start of the daemon, whose log has the reason平台不再自动重试。文件在 ~/.agent-workflow/webhook-spool/failed/：挪回上一层会重新收，删掉就不再列逐个看',
      unfold: '逐个看',
      each: (file: string, minutes: string) =>
        `Webhook 暂存重放（shop, ${file}） · 2025年12月30日 21:${minutes} 到达，收不进来，已搁到一边`,
    },
  ])(
    '$language: several in one row say the same of all, and each file is one click away',
    async ({ language, line, unfold, each }) => {
      await i18n.changeLanguage(language)
      const files = [fileOf(0), fileOf(5)] as const
      await renderJobs(setAside(files[0]), setAside(files[1]))
      expect(lines()).toEqual([line])
      fireEvent.click(button(unfold))
      expect(eachOf(rows()[0]!)).toEqual([each(files[0], '00'), each(files[1], '05')])
    },
  )

  test('one that is still tried stands apart from them, also when it fails for the same reason', async () => {
    const reason = { code: 'job-failed', message: 'the delivery was not recorded: rate-limited' }
    await renderJobs(
      setAside(fileOf(0), { reason }),
      setAside(fileOf(1), { reason }),
      setAside(fileOf(2), { reason, failures: 4 }),
    )
    expect(lines()).toEqual([
      expect.stringMatching(/^Webhook spool replay · 2 set aside/),
      expect.stringMatching(/^Webhook spool replay \(shop, .+\) · failed 4 times in a row since /),
    ])
  })
})

describe('RFC-747: when many fail', () => {
  /** What the refresh of a repository really fails with: its address twice, and how long the try took. */
  const down = (name: string, ms: number) =>
    `repository refresh failed for http://127.0.0.1:52011/${name}.git: fatal: unable to access 'http://127.0.0.1:52011/${name}.git/': Failed to connect to 127.0.0.1 port 52011 after ${ms} ms: Couldn't connect to server`
  const refused = (name: string) =>
    `repository refresh failed for http://127.0.0.1:52011/${name}.git: fatal: could not read Username for 'http://127.0.0.1:52011': terminal prompts disabled`
  const NAMES = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi'.split(
    ' ',
  )
  const repository = (index: number, reason: (name: string, ms: number) => string = down) =>
    failing({
      job: 'submodule-refresh',
      piece: `http://127.0.0.1:52011/${NAMES[index]}.git`,
      failures: 3 + index,
      lastFailedAt: LAST_FAILED + index * 60_000,
      reason: { code: 'job-failed', message: reason(NAMES[index]!, index) },
    })
  const reasons = () =>
    card()
      .getAllByText(/^Last reason/)
      .map(words)

  test('a code host that is down is one row, and one that wants a new password another', async () => {
    await renderJobs(
      ...Array.from({ length: 7 }, (_, index) => repository(index)),
      ...Array.from({ length: 7 }, (_, index) => repository(7 + index, refused)),
    )
    expect(lines()).toEqual([
      expect.stringMatching(
        /^Repository refresh \(\S+\/alpha\.git\), Repository refresh \(\S+\/beta\.git\) and others, 7 in all/,
      ),
      expect.stringMatching(
        /^Repository refresh \(\S+\/theta\.git\), Repository refresh \(\S+\/iota\.git\) and others, 7 in all/,
      ),
    ])
    // In the words of the last one that failed, and with its time.
    expect(reasons()).toEqual([
      `Last reason (Jan 8, 2026, 3:36 AM): ${down('eta', 6)}`,
      `Last reason (Jan 8, 2026, 3:43 AM): ${refused('xi')}`,
    ])
  })

  test('each of a row can be unfolded, and what they have in common is said once', async () => {
    await renderJobs(...Array.from({ length: 3 }, (_, index) => repository(index)))
    expect(button('Each one').getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(button('Each one'))
    expect(eachOf(rows()[0]!)).toEqual(
      [0, 1, 2].map(
        (index) =>
          `Repository refresh (http://127.0.0.1:52011/${NAMES[index]}.git) · failed ${3 + index} times in a row since Jan 5, 2026, 9:00 PM`,
      ),
    )
    expect(reasons()).toHaveLength(1)
    expect(card().getAllByText(/^The local copy is out of date/)).toHaveLength(1)
    fireEvent.click(button('Hide'))
    expect(eachOf(rows()[0]!)).toEqual([])
  })

  test('two for one reason are both named', async () => {
    await renderJobs(repository(0), repository(1))
    expect(lines()[0]).toMatch(
      /^Repository refresh \(\S+\/alpha\.git\) and Repository refresh \(\S+\/beta\.git\)Last reason/,
    )
  })

  test('different jobs for one reason: what stands still is said of each, with its page', async () => {
    const reason = { code: 'SQLITE_FULL', message: 'database or disk is full' }
    await renderJobs(
      failing({ reason }),
      failing({ job: 'memory-distill', reason }),
      failing({ job: 'scheduled-tasks', piece: 'nightly', reason }),
    )
    expect(lines()).toEqual([
      expect.stringMatching(
        /^Scheduled tasks, Memory distillation and others, 3 in allLast reason .+Scheduled tasks: Schedules that are due do not start · ScheduledEach one$/,
      ),
    ])
    fireEvent.click(button('Each one'))
    expect(eachOf(rows()[0]!)).toEqual([
      expect.stringMatching(/^Scheduled tasks · failed 3 times .+ PM$/),
      expect.stringMatching(
        /^Memory distillation · failed 3 times .+ PMNew distillation jobs keep waiting · Distill Jobs$/,
      ),
      expect.stringMatching(/^Scheduled tasks \(nightly\) · failed 3 times .+ PM$/),
    ])
  })

  test('five rows first, those failing longest; the others are one click away', async () => {
    await renderJobs(
      ...Array.from({ length: 7 }, (_, index) =>
        failing({ piece: `${index}`, reason: { code: `E${index}`, message: 'for a reason' } }),
      ),
    )
    const shown = () => lines().map((line) => /\((E\d)\)/.exec(line)![1])
    expect(shown()).toEqual(['E0', 'E1', 'E2', 'E3', 'E4'])
    const more = button('Show 2 more')
    fireEvent.click(more)
    expect(shown()).toEqual(['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6'])
    // The same button folds them back: whoever got there with the keyboard has not lost their place.
    expect([more.textContent, more.getAttribute('aria-expanded')]).toEqual(['Hide', 'true'])
    fireEvent.click(more)
    expect(shown()).toHaveLength(5)
  })

  test.each([
    {
      language: 'en-US',
      several: /^Repository refresh \(\S+\), Repository refresh \(\S+\) and others, 42 in all/,
      ofRow: '40 more not listed',
      ofJob: 'Finishing memory merges: 3 more not listed',
      count: '46 background items keep failing',
    },
    {
      language: 'zh-CN',
      several: /^仓库自动刷新（\S+?）、仓库自动刷新（\S+?） 等 42 项/,
      ofRow: '另有 40 件没有列出',
      ofJob: '记忆融合的收尾：另有 3 件没有列出',
      count: '46 项后台工作反复失败',
    },
  ])(
    '$language: what the daemon only counted is in every number, and said where it belongs',
    async ({ language, several, ofRow, ofJob, count }) => {
      await i18n.changeLanguage(language)
      await renderCard({
        failingJobs: [repository(0), repository(1), failing()],
        failingJobsNotListed: [
          { job: 'submodule-refresh', rowKey: failingRowKey(repository(0)), count: 40 },
          { job: 'fusion-reconcile', count: 1 },
          // For a reason the page tells apart from the one the daemon meant.
          { job: 'fusion-reconcile', rowKey: 'another', count: 2 },
        ],
      })
      expect(announced()).toBe(count)
      expect(lines()).toHaveLength(2)
      expect(lines()[0]).toMatch(several)
      expect(words(theCard()!.querySelector('.muted'))).toBe(ofJob)
      fireEvent.click(button(language === 'en-US' ? 'Each one' : '各自的次数'))
      expect(eachOf(rows()[0]!)).toHaveLength(3)
      expect(eachOf(rows()[0]!)[2]).toBe(ofRow)
    },
  )

  test('one listed, and others for the same reason only counted', async () => {
    await renderCard({
      failingJobs: [repository(0)],
      failingJobsNotListed: [
        { job: 'submodule-refresh', rowKey: failingRowKey(repository(0)), count: 5 },
      ],
    })
    expect(lines()[0]).toMatch(/^Repository refresh \(\S+\/alpha\.git\) and others, 6 in allLast/)
    expect(button('Each one')).not.toBeNull()
  })
})

describe('RFC-747: a refresh leaves the reader where they are', () => {
  const limit = (piece: string, message: string) =>
    failing({ job: 'resource-limits', piece, reason: { code: 'job-failed', message } })

  test('the focus stays on a link, and what was unfolded stays open, when another joins the row', async () => {
    const long = `the task could not be stopped ${'x'.repeat(500)}`
    const { refresh } = await renderJobs(limit(TASK, `${long} after 12 ms`))
    const link = card().getByRole('link')
    link.focus()
    fireEvent.click(button('Show all'))

    // In other words, and with a second task.
    const other = '01KD0000000000000000000001'
    await refresh({
      failingJobs: [limit(TASK, `${long} after 9 ms`), limit(other, `${long} after 10 ms`)],
    })
    expect(lines()[0]).toContain(
      `Time and token limits (${TASK}) and Time and token limits (${other})`,
    )
    expect(document.activeElement).toBe(link)
    expect(
      card()
        .getByText(/^Last reason/)
        .getAttribute('data-expanded'),
    ).toBe('true')

    // Alone again: each of the row stays unfolded, and its button is still there.
    const each = button('Each one')
    fireEvent.click(each)
    each.focus()
    await refresh({ failingJobs: [limit(TASK, `${long} after 9 ms`)] })
    expect(document.activeElement).toBe(each)
    expect(each.textContent).toBe('Hide')
    expect(eachOf(rows()[0]!)).toHaveLength(1)
  })

  test('the button that shows every row stays when no more than five are left', async () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      failing({ piece: `${index}`, reason: { code: `E${index}`, message: 'for a reason' } }),
    )
    const { refresh } = await renderJobs(...entries)
    const more = button('Show 1 more')
    fireEvent.click(more)
    more.focus()
    await refresh({ failingJobs: entries.slice(0, 5) })
    expect(lines()).toHaveLength(5)
    expect(document.activeElement).toBe(more)
    fireEvent.click(more)
    expect(card().queryByRole('button')).toBeNull()
  })
})

test('RFC-747: read out is how many keep failing, when that changes, and not every new count', async () => {
  const { refresh } = await renderJobs(failing())
  const region = screen.getByRole('status')
  expect(announced()).toBe('1 background item keeps failing')
  const seen: MutationRecord[] = []
  const observer = new MutationObserver((records) => void seen.push(...records))
  observer.observe(region, { childList: true, characterData: true, subtree: true })
  const changes = () => seen.concat(observer.takeRecords()).length

  await refresh({ failingJobs: [failing({ failures: 4 })] })
  expect(lines()[0]).toContain('failed 4 times')
  expect(changes()).toBe(0)
  expect(theCard()!.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(
    0,
  )

  // Two pieces of one job are two items, not two jobs.
  await refresh({
    failingJobs: [
      failing({ job: 'fusion-reconcile', piece: 'one' }),
      failing({ job: 'fusion-reconcile', piece: 'two' }),
    ],
  })
  expect(screen.getByRole('status')).toBe(region)
  expect(announced()).toBe('2 background items keep failing')
  expect(changes()).toBeGreaterThan(0)

  await refresh({ failingJobs: [] })
  expect(announced()).toBe('No background item keeps failing any more')
  await i18n.changeLanguage('zh-CN')
  expect(announced()).toBe('没有反复失败的后台工作了')
  observer.disconnect()
})
