/**
 * The evaluation pages put the focus on what they have just shown, in that very
 * moment. They used to wait for the next frame. On a busy machine it came after
 * somebody had reached another control, took the focus away from it, and their
 * next key went to the wrong place (e2e rfc703-workflow-evaluations:184, red in
 * the nightly runs of December 2026). Here no frame ever comes, so whatever
 * waits for one is red.
 *
 * A browser also takes the focus from a button that leaves the page or gets
 * disabled, and the dialog then puts it on its first control. This environment
 * does not do that; the journey in e2e/rfc703-workflow-evaluations.spec.ts does.
 */
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import type {
  EvaluationBlindQueue,
  EvaluationPreview,
  EvaluationSpec,
} from '@agent-workflow/shared'
import { api } from '@/api/client'
import { Dialog } from '@/components/Dialog'
import {
  evaluationBase,
  initialCase,
  initialPlan,
} from '@/features/review-experiments/evaluationModel'
import { EvaluationWizard } from '@/features/review-experiments/EvaluationWizard'
import EvaluationWorkspace from '@/features/review-experiments/EvaluationWorkspace'
import i18n from '@/i18n'
import { showAndFocus } from '@/lib/show-and-focus'
import { accountWith } from './helpers/accountAnswer'
import { renderWithMemoryRouter } from './helpers/memoryRouter'

const answers: Record<string, unknown> = {}
beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  vi.stubGlobal('requestAnimationFrame', () => 0)
  for (const path of Object.keys(answers)) delete answers[path]
  answers['/api/auth/me'] = accountWith(['tasks:read', 'tasks:execute'])
  vi.spyOn(api, 'get').mockImplementation((path) =>
    Promise.resolve((answers[path] ?? { items: [], total: 0 }) as never),
  )
  vi.spyOn(api, 'post').mockImplementation((path) => Promise.resolve(answers[path] as never))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const focused = () => document.activeElement
const show = (ui: React.ReactElement) =>
  renderWithMemoryRouter(ui, {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  })

/** Presses a control the way a person does: it has the focus first. */
async function press(control: HTMLElement) {
  control.focus()
  fireEvent.click(control)
  // What the page still does in the same moment, and nothing that comes later.
  await act(async () => {})
}

/** A plan whose first two steps have no gap, or a new one that has some. */
function plan(ready: boolean): EvaluationSpec {
  const value = initialPlan('u1', { id: 'method', revision: 1, digest: 'a'.repeat(64) })
  value.name = 'Check delivery'
  value.reviewerId = 'reviewer'
  value.variants[1]!.add = 'Examine every branch.'
  if (!ready) return { ...value, cases: [...value.cases, initialCase('u1', 2)] }
  Object.assign(value.cases[0]!, {
    title: 'First',
    scenario: 'delivery',
    input: 'Send it',
    target: { taskId: 'task', repoId: 'repo', paths: ['notify.ts'] },
    preFixVerified: true,
  })
  Object.assign(value.cases[0]!.oracle, {
    normal: true,
    issues: [],
    applies: 'Active',
    basis: 'Acceptance',
  })
  return value
}

function Wizard({ initial }: { initial: EvaluationSpec }) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open size="full" title="New comparison" onClose={() => {}} dismissDisabled={busy}>
      <EvaluationWizard
        zh={false}
        user="u1"
        canRun
        go={(next) => next()}
        busy={busy}
        setBusy={setBusy}
        setDirty={() => {}}
        move={() => {}}
        initial={initial}
      />
    </Dialog>
  )
}

async function openWizard(initial: EvaluationSpec) {
  show(<Wizard initial={initial} />)
  await waitFor(() =>
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true),
  )
}

describe('the wizard', () => {
  test('forward, back and through the header: the step that is shown has the focus', async () => {
    await openWizard(plan(true))
    const at = (name: string) => expect(focused()).toBe(screen.getByRole('group', { name }))
    await press(screen.getByTestId('stepper-next'))
    at('Choose samples')
    await press(screen.getByTestId('stepper-next'))
    at('Review and run')
    await press(screen.getByTestId('stepper-back'))
    at('Choose samples')
    await press(screen.getByTestId('stepper-back'))
    at('Select change')
    await press(screen.getByTestId('stepper-next'))
    await press(screen.getByTestId('stepper-step-change'))
    at('Select change')
  })

  test('a step that still has gaps, and the gap of another sample', async () => {
    await openWizard(plan(false))
    await press(screen.getByTestId('stepper-next'))
    expect(focused()).toBe(screen.getByRole('group', { name: 'Choose samples' }))
    fireEvent.change(screen.getByRole('textbox', { name: /Case name/ }), {
      target: { value: 'A normal delivery' },
    })
    await press(screen.getByRole('button', { name: 'Q2 · Case name' }))
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: /Case name/ })
    expect(field.value).toBe('')
    expect(focused()).toBe(field)
  })

  test('the preview, as soon as its answer is there', async () => {
    await openWizard(plan(true))
    await press(screen.getByTestId('stepper-next'))
    await press(screen.getByTestId('stepper-next'))
    answers[evaluationBase + '/preview'] = {
      digest: 'd'.repeat(64),
      datasetDigest: 'a'.repeat(64),
      oracleDigest: 'b'.repeat(64),
      variants: [],
      samples: [],
      blockers: [],
      warnings: [],
      seedControl: 'unsupported',
      cells: 2,
      maxAttempts: 2,
      maxCost: null,
      reservationTokens: 1,
      reservationMs: 1,
      holdoutFamilies: 0,
    } satisfies EvaluationPreview
    await press(screen.getByTestId('evaluation-preview'))
    const summary = (await screen.findByTestId('evaluation-ack')).closest('[tabindex="-1"]')
    expect(focused()).toBe(summary)
    expect(summary?.textContent).toContain('Frozen manifest')
  })
})

describe('the blind review', () => {
  const output = (n: number) => ({
    reviewId: String(n).repeat(64),
    sequence: 0,
    oracle: {
      version: 1,
      owner: 'u1',
      applies: 'Active',
      basis: 'Acceptance',
      normal: true,
      issues: [],
      requiredChecks: [],
    },
    input: 'input ' + n,
    scenario: 'scenario ' + n,
    actual: 'actual ' + n,
    findings: [],
    checks: [],
    blind: true,
    previous: null,
    files: [],
  })
  const queue = {
    id: 'ev',
    version: 1,
    status: 'done',
    items: [output(1), output(2), output(3)],
    required: 3,
    remaining: 3,
    revealed: false,
    ready: true,
  } as unknown as EvaluationBlindQueue

  function Review() {
    const trigger = useRef<HTMLButtonElement>(null)
    return (
      <EvaluationWorkspace
        entry={{} as never}
        trigger={trigger}
        initial={{ id: 'ev', view: 'review' }}
        keep={() => {}}
        close={() => {}}
      />
    )
  }
  const chooser = () => screen.getByRole('combobox', { name: 'Choose anonymous output' })
  async function choose(n: number) {
    chooser().focus()
    fireEvent.keyDown(chooser(), { key: 'Enter' })
    const option = (await screen.findAllByRole('option'))[n - 1]!
    // The drop-down gives the focus back to its button right after the choice.
    fireEvent.mouseDown(option)
    await act(async () => {})
  }
  const top = () => screen.getByRole('progressbar').closest('[tabindex="-1"]')

  test('another output: the top of the page has the focus, not the drop-down', async () => {
    answers[evaluationBase + '/ev/reviews'] = queue
    show(<Review />)
    await screen.findByTestId('evaluation-verdict')
    await choose(2)
    expect(chooser().textContent).toMatch(/^2 ·/)
    expect(focused()).toBe(top())
  })

  test('with unsaved notes: the same after they are discarded', async () => {
    answers[evaluationBase + '/ev/reviews'] = queue
    show(<Review />)
    await screen.findByTestId('evaluation-verdict')
    fireEvent.change(screen.getByRole('textbox', { name: /Review evidence/ }), {
      target: { value: 'some notes' },
    })
    await choose(3)
    const question = within(await screen.findByRole('dialog', { name: /Discard/ }))
    expect(chooser().textContent).toMatch(/^1 ·/)
    await press(question.getByRole('button', { name: 'Discard' }))
    expect(chooser().textContent).toMatch(/^3 ·/)
    expect(focused()).toBe(top())
  })
})

test('an answer that comes later is on the page before the focus moves to it', async () => {
  // No key and no click started this update, so React would show it in a task of
  // its own. Outside of act() that is what happens here too.
  let answer = () => {}
  function Late() {
    const [shown, setShown] = useState(false)
    const box = useRef<HTMLInputElement>(null)
    answer = () =>
      showAndFocus(
        () => setShown(true),
        () => box.current?.focus(),
      )
    return shown ? <input aria-label="the answer" ref={box} /> : null
  }
  render(<Late />)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  answer()
  await Promise.resolve()
  expect(focused()).toBe(screen.getByLabelText('the answer'))
})
