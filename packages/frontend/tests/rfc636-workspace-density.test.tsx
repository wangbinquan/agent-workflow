// RFC-636 (design §2, §3, §4.2, §4.6): the mindmap workspace after the 2026-12-03
// hands-on look. What these cases keep from returning:
//   - the page's review / submit entry and its draft status had a footer of their own,
//     62 px that the workspace did not have; they are placed in the toolbar and beside
//     the progress row, and the draft status is announced on its own, not inside the
//     progress (which would re-read the whole row on every autosave);
//   - the question panel spent a row on the breadcrumbs and a row on the handler picker,
//     and in a narrow panel its three buttons did not fit one row;
//   - every pick is followed by the canvas, the same node again included, and a picked
//     node is on the map (the branches above it unfold), whatever asked for the pick;
//   - the camera lived in the workspace, so every frame of a drag re-rendered the outline
//     and the panel; picking a question asked for a new layout although nothing moved.
// The implementation gate (2026-12-03) added four, all found by laying the page out for
// real, which this DOM does not do:
//   - with English labels the panel's toolbar did not wrap: its start group could shrink
//     below the way back, which then lay over the panel's own actions, and the path was
//     left no width at all;
//   - the progress row could not wrap, so with enough in it its last entries ran into the
//     draft status beside it;
//   - the path clips its row, which cut the focus ring of every crumb;
//   - pressing the review entry made it the place the keyboard returns to when the
//     panel is put away.
// The canvas itself is replaced here: its own behaviour is in rfc372-mindmap-canvas.test.tsx.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { useState, type ReactNode } from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { createMindmapCanvasRender } from './helpers/mindmapCanvasStub'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  ClarifyQuestionSchema,
  clarifyAnswerBasis,
  type ClarifyAnswer,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import {
  MINDMAP_COMPACT_WIDTH,
  MindmapWorkspace,
} from '../src/components/clarify/mindmap/MindmapWorkspace'
import { QuestionForm } from '../src/components/clarify/QuestionForm'

// What the workspace hands the canvas is readable from the stand-in, and the stand-in
// can do what the real canvas does to its owner: pick a node, move the camera.
const render = createMindmapCanvasRender((props) => (
  <div
    role="img"
    aria-label="Test map"
    data-nodes={props.nodes.map((node) => node.id).join(' ')}
    data-selected={props.selectedId ?? ''}
    data-revision={props.selectionRevision}
    data-topology={String(props.topologyRevision)}
    data-camera={props.camera ? `${props.camera.x},${props.camera.y},${props.camera.zoom}` : ''}
  >
    <button onClick={() => props.onSelect('q:q0')}>Canvas Q0</button>
    <button onClick={() => props.onSelect('q:q1')}>Canvas Q1</button>
    <button
      onClick={() => props.onCameraChange({ x: (props.camera?.x ?? 0) + 10, y: 5, zoom: 0.85 })}
    >
      Move camera
    </button>
  </div>
))
afterEach(() => vi.unstubAllGlobals())

/** The stage reports this size as soon as it is observed (as in rfc490-workspace-panel). */
function stageSize(width: number, height = 700) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(
        private callback: (
          entries: { target: Element; contentRect: { width: number; height: number } }[],
        ) => void,
      ) {}
      observe(target: Element) {
        if (target.classList.contains('mindmap-workspace__stage'))
          this.callback([{ target, contentRect: { width, height } }])
      }
      unobserve() {}
      disconnect() {}
    },
  )
}

const make = (id: string, title: string, categoryPath: string[]): ClarifyQuestion =>
  ClarifyQuestionSchema.parse({
    id,
    title,
    kind: 'single',
    options: [
      { label: 'Streaming replica', description: 'Needs a standby instance' },
      { label: 'Nightly backup', description: 'Cheapest option' },
    ],
    mindmap: { categoryPath },
  })
// "Reliability" holds nothing but "Recovery": on the canvas the two are one card.
const questions = [
  make('q0', 'Recovery target', ['Reliability', 'Recovery']),
  make('q1', 'Replica lag', ['Performance']),
]
const blank = (questionId: string): ClarifyAnswer => ({
  questionId,
  selectedOptionIndices: [],
  selectedOptionLabels: [],
  customText: '',
})
const confirmed = (question: ClarifyQuestion): ClarifyAnswer => {
  const value = { ...blank(question.id), selectedOptionIndices: [0] }
  return { ...value, confirmedBasis: clarifyAnswerBasis(question, value) }
}

function Harness(props: {
  initial?: Record<string, ClarifyAnswer>
  actions?: ReactNode
  statusNote?: ReactNode
  renderHandler?: (question: ClarifyQuestion) => ReactNode
  focusRequest?: { questionId: string; sequence: number }
  /** Called every time the panel renders a question's form. */
  onPanelRender?: () => void
}) {
  const [answers, setAnswers] = useState<Record<string, ClarifyAnswer>>(
    props.initial ?? Object.fromEntries(questions.map((q) => [q.id, blank(q.id)])),
  )
  return (
    <MindmapWorkspace
      title="Report service"
      questions={questions}
      answers={answers}
      locked={new Set()}
      disabled={false}
      roundStatus="awaiting_human"
      followupPending={false}
      focusRequest={props.focusRequest}
      actions={props.actions}
      statusNote={props.statusNote}
      onChange={(id, value) => setAnswers((old) => ({ ...old, [id]: value }))}
      onFollowup={async () => {}}
      onCancelFollowup={async () => {}}
      renderQuestion={(question, index) => {
        props.onPanelRender?.()
        return (
          <QuestionForm
            key={question.id}
            question={question}
            index={index + 1}
            value={answers[question.id]!}
            onChange={(value) => setAnswers((old) => ({ ...old, [question.id]: value }))}
            hideHeading
            hideInactiveCustom
          />
        )
      }}
      renderHandler={props.renderHandler}
    />
  )
}
const map = () => screen.getByRole('img', { name: 'Test map' })
const pane = () => screen.getByRole('region', { name: 'Answer and confirm' })
const row = (name: RegExp) => screen.getByRole('treeitem', { name })
const noRow = (name: RegExp) => expect(screen.queryByRole('treeitem', { name })).toBeNull()
const following = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)

describe('RFC-636 the page’s own entries are placed by the workspace (design §2.2)', () => {
  test('actions end the toolbar, after the map’s tools; the status note stands beside the progress', () => {
    render(
      <Harness
        actions={<button type="button">Review decisions and submit</button>}
        statusNote={<span role="status">Draft saved</span>}
      />,
    )
    const toolbar = document.querySelector('.mindmap-workspace__toolbar')!
    const tools = toolbar.querySelector('.mindmap-workspace__map-tools')!
    const review = screen.getByRole('button', { name: 'Review decisions and submit' })
    // The map's own tools are one group, so a phone can show them on the map's tab only.
    expect(
      within(tools as HTMLElement).getByRole('button', { name: 'Highlight pending' }),
    ).toBeTruthy()
    expect(within(tools as HTMLElement).getByRole('button', { name: /Next pending/ })).toBeTruthy()
    expect(toolbar.contains(review)).toBe(true)
    expect(tools.contains(review)).toBe(false)
    expect(following(tools, review)).toBe(true)
    // Two announcements side by side: the note is a sibling of the progress region.
    const bar = document.querySelector('.mindmap-workspace__statusbar')!
    const progress = bar.querySelector(':scope > .mindmap-workspace__progress')!
    const holder = bar.querySelector(':scope > .mindmap-workspace__status-note')!
    expect(progress.getAttribute('role')).toBe('status')
    expect(holder.textContent).toBe('Draft saved')
    expect(progress.contains(holder)).toBe(false)
    expect(following(progress, holder)).toBe(true)
    // The hint can give way; its whole wording stays in reach.
    const hint = progress.querySelector('.mindmap-workspace__progress-hint')!
    expect(hint.getAttribute('title')).toBe(hint.textContent)
  })

  test('without a status note there is no holder for one, and the workspace works without actions', () => {
    render(<Harness />)
    expect(document.querySelector('.mindmap-workspace__status-note')).toBeNull()
    expect(document.querySelector('.mindmap-workspace__statusbar')).not.toBeNull()
    expect(document.querySelector('.mindmap-workspace__page-actions')).toBeNull()
    expect(screen.getByRole('button', { name: /Next pending/ })).toBeTruthy()
  })

  // The review entry used to be outside the workspace. Inside it, a press on it counted
  // as "the last thing pressed outside the panel", which is where the keyboard goes back
  // to when the panel is put away.
  test('pressing a page action does not make it the place the keyboard returns to', () => {
    stageSize(1300)
    render(<Harness actions={<button type="button">Review decisions and submit</button>} />)
    const review = screen.getByRole('button', { name: 'Review decisions and submit' })
    expect(review.parentElement!.className).toBe('mindmap-workspace__page-actions')
    // The panel is opened from this outline row …
    const opener = row(/Recovery target/)
    fireEvent.pointerDown(opener)
    fireEvent.click(opener)
    // … the review entry is pressed (its dialog opens and closes elsewhere) …
    fireEvent.pointerDown(review)
    fireEvent.click(review)
    // … and Escape from inside the panel hands the keyboard back to the row.
    const option = within(pane()).getByLabelText(/Streaming replica/)
    option.focus()
    fireEvent.keyDown(option, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Answer and confirm' })).toBeNull()
    expect(document.activeElement).toBe(row(/Recovery target/))
    // A press on one of the map's own tools still counts, as before.
    fireEvent.pointerDown(row(/Recovery target/))
    fireEvent.click(row(/Recovery target/))
    const highlight = screen.getByRole('button', { name: 'Highlight pending' })
    fireEvent.pointerDown(highlight)
    const again = within(pane()).getByLabelText(/Streaming replica/)
    again.focus()
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(document.activeElement).toBe(highlight)
  })
})

describe('RFC-636 the question panel (design §3)', () => {
  test('the path is in the panel’s toolbar, on the row of the way back, and still leads to its category', () => {
    stageSize(1300)
    render(<Harness />)
    fireEvent.click(row(/Recovery target/))
    const toolbar = pane().querySelector('.mindmap-question__toolbar')!
    const path = within(toolbar as HTMLElement).getByRole('navigation', { name: 'Branch path' })
    // Before the panel's own actions, after the way back.
    const start = toolbar.querySelector('.mindmap-question__toolbar-start')!
    const end = toolbar.querySelector('.mindmap-question__toolbar-end')!
    expect(start.contains(path)).toBe(true)
    expect(
      within(start as HTMLElement).getByRole('button', { name: /Back to mindmap/ }),
    ).toBeTruthy()
    expect(
      within(end as HTMLElement).getByRole('button', { name: 'Open in focused answers' }),
    ).toBeTruthy()
    // Nothing of it is left in the reading area.
    expect(pane().querySelector('.mindmap-question__content nav')).toBeNull()
    // A crumb that had to shrink still says what it is, and still leads there.
    const crumbs = within(path).getAllByRole('button')
    expect(crumbs.map((crumb) => crumb.textContent)).toEqual(['Reliability', 'Recovery'])
    expect(crumbs.map((crumb) => crumb.getAttribute('title'))).toEqual(['Reliability', 'Recovery'])
    // The row keeps room for as many crumbs as there are (the stylesheet turns the count
    // into a width), and what stands between two crumbs is not part of either button.
    expect(path.style.getPropertyValue('--mindmap-crumbs')).toBe('2')
    expect(Array.from(path.children, (child) => child.tagName)).toEqual([
      'BUTTON',
      'SPAN',
      'BUTTON',
    ])
    const separator = path.children[1]!
    expect(separator.className).toBe('mindmap-workspace__crumb-separator')
    expect(separator.getAttribute('aria-hidden')).toBe('true')
    fireEvent.click(crumbs[1]!)
    expect(within(pane()).getByRole('heading', { name: 'Recovery' })).toBeTruthy()
    // One level up: one crumb, no separator. A top-level category has no path at all.
    const shorter = within(pane()).getByRole('navigation', { name: 'Branch path' })
    expect(shorter.style.getPropertyValue('--mindmap-crumbs')).toBe('1')
    expect(Array.from(shorter.children, (child) => child.tagName)).toEqual(['BUTTON'])
    fireEvent.click(row(/^Performance/))
    const none = within(pane()).getByRole('navigation', { name: 'Branch path' })
    expect(none.style.getPropertyValue('--mindmap-crumbs')).toBe('0')
    expect(none.children).toHaveLength(0)
  })

  test('the handler is on the question’s number row; no handler, no place kept for one', () => {
    stageSize(1300)
    const view = render(
      <Harness renderHandler={(question) => <span data-testid="handler">{question.id}</span>} />,
    )
    fireEvent.click(row(/Recovery target/))
    const handler = within(pane()).getByTestId('handler')
    expect(handler.textContent).toBe('q0')
    const numberRow = pane().querySelector('.mindmap-question__eyebrow')!
    expect(numberRow.contains(handler)).toBe(true)
    expect(handler.parentElement!.className).toBe('mindmap-question__handler')
    expect(following(numberRow.querySelector('.mindmap-question__number')!, handler)).toBe(true)
    expect(handler.closest('.mindmap-question__form')).toBeNull()
    // A category has no handler.
    fireEvent.click(row(/^Performance/))
    expect(within(pane()).queryByTestId('handler')).toBeNull()
    view.unmount()
    render(<Harness />)
    fireEvent.click(row(/Recovery target/))
    expect(pane().querySelector('.mindmap-question__handler')).toBeNull()
  })

  test('a narrow panel is compact: small buttons on one row, the keys as the main button’s tooltip', async () => {
    expect(MINDMAP_COMPACT_WIDTH).toBe(560)
    // 800 wide: the panel beside the canvas gets 420.
    stageSize(800)
    render(<Harness />)
    fireEvent.click(row(/Recovery target/))
    await waitFor(() => expect(pane().getAttribute('data-compact')).toBe('true'))
    fireEvent.click(within(pane()).getByLabelText(/Streaming replica/))
    const bar = pane().querySelector('.mindmap-question__buttons')!
    const buttons = within(bar as HTMLElement).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Confirm and next →',
      'Confirm this answer',
      'Next pending →',
    ])
    for (const button of buttons) expect(button.className).toContain('btn--sm')
    expect(buttons[0]!.className).toContain('btn--primary')
    // No room for the hint beside them: it is what the main button says on hover.
    expect(
      within(pane()).queryByText('Digits pick an option · Enter confirms and moves on'),
    ).toBeNull()
    expect(buttons[0]!.getAttribute('title')).toBe(
      'Digits pick an option · Enter confirms and moves on',
    )
    expect(buttons[1]!.hasAttribute('title')).toBe(false)
    // With nothing else pending the one confirm button is the main one, and carries it.
    fireEvent.click(buttons[0]!)
    fireEvent.click(within(pane()).getByLabelText(/Nightly backup/))
    const alone = within(pane()).getByRole('button', { name: 'Confirm this answer' })
    expect(alone.className).toContain('btn--primary')
    expect(alone.getAttribute('title')).toBe('Digits pick an option · Enter confirms and moves on')
  })

  test('a panel with room keeps its full-size buttons and shows the keys beside them', async () => {
    // 1300 wide: the panel beside the canvas gets 598.
    stageSize(1300)
    render(<Harness />)
    fireEvent.click(row(/Recovery target/))
    await waitFor(() => expect(pane().querySelector('.mindmap-question__keys')).not.toBeNull())
    expect(pane().hasAttribute('data-compact')).toBe(false)
    fireEvent.click(within(pane()).getByLabelText(/Streaming replica/))
    const bar = pane().querySelector('.mindmap-question__buttons')!
    for (const button of within(bar as HTMLElement).getAllByRole('button')) {
      expect(button.className).not.toContain('btn--sm')
      expect(button.hasAttribute('title')).toBe(false)
    }
    expect(
      within(pane()).getByText('Digits pick an option · Enter confirms and moves on'),
    ).toBeTruthy()
  })

  test('the focused view is compact only when the whole stage is narrow', async () => {
    stageSize(520)
    const narrow = render(<Harness />)
    fireEvent.click(screen.getByRole('radio', { name: 'Focused answers' }))
    await waitFor(() => expect(pane().getAttribute('data-compact')).toBe('true'))
    narrow.unmount()
    // 800 wide: beside the canvas the panel would be 420 and compact; the focused view
    // has the whole 800 and is not.
    stageSize(800)
    render(<Harness />)
    fireEvent.click(row(/Recovery target/))
    await waitFor(() => expect(pane().getAttribute('data-compact')).toBe('true'))
    fireEvent.click(screen.getByRole('radio', { name: 'Focused answers' }))
    expect(pane().hasAttribute('data-compact')).toBe(false)
    expect(pane().querySelector('.mindmap-question__keys')).not.toBeNull()
  })
})

describe('RFC-636 picks, and what the canvas is asked to do (design §4.2, §4.6)', () => {
  const revision = () => Number(map().getAttribute('data-revision'))

  test('every pick is counted for the canvas, the same node again included', () => {
    stageSize(1300)
    render(<Harness initial={{ q0: confirmed(questions[0]!), q1: blank('q1') }} />)
    const start = revision()
    fireEvent.click(row(/Replica lag/))
    expect(map().getAttribute('data-selected')).toBe('q:q1')
    expect(revision()).toBe(start + 1)
    // The same row again: nothing new is selected, and it is still a pick.
    fireEvent.click(row(/Replica lag/))
    expect(map().getAttribute('data-selected')).toBe('q:q1')
    expect(revision()).toBe(start + 2)
    // "Next pending" with one question left comes back to that question.
    fireEvent.click(within(pane()).getByRole('button', { name: /Next pending/ }))
    expect(map().getAttribute('data-selected')).toBe('q:q1')
    expect(revision()).toBe(start + 3)
    // A pick on the canvas, the breadcrumbs, the outline's arrow keys: all counted.
    fireEvent.click(screen.getByRole('button', { name: 'Canvas Q0' }))
    expect(revision()).toBe(start + 4)
    fireEvent.click(within(pane()).getByRole('button', { name: 'Recovery' }))
    expect(map().getAttribute('data-selected')).toBe('g:["Reliability","Recovery"]')
    expect(revision()).toBe(start + 5)
    fireEvent.keyDown(row(/^Recovery/), { key: 'ArrowDown' })
    expect(map().getAttribute('data-selected')).toBe('q:q0')
    expect(revision()).toBe(start + 6)
  })

  test('a picked node is on the map: the branches above it unfold, whatever asked for the pick', async () => {
    stageSize(1300)
    const view = render(<Harness />)
    // Fold the branch the first question is under.
    fireEvent.click(screen.getByRole('button', { name: 'Collapse children Reliability' }))
    noRow(/Recovery target/)
    expect(map().getAttribute('data-nodes')).not.toContain('q:q0')
    // "Next pending" picks that question: it is back in the outline and on the canvas.
    fireEvent.click(screen.getByRole('button', { name: /Next pending/ }))
    expect(map().getAttribute('data-selected')).toBe('q:q0')
    expect(row(/Recovery target/)).toBeTruthy()
    expect(map().getAttribute('data-nodes')).toContain('q:q0')
    // The review's "locate" comes in as a request from the page, not through a click.
    fireEvent.click(screen.getByRole('button', { name: /Back to mindmap/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse children Performance' }))
    noRow(/Replica lag/)
    const before = Number(map().getAttribute('data-revision'))
    view.rerender(<Harness focusRequest={{ questionId: 'q1', sequence: 1 }} />)
    await waitFor(() =>
      expect(within(pane()).getByRole('heading', { name: 'Replica lag' })).toBeTruthy(),
    )
    expect(row(/Replica lag/)).toBeTruthy()
    // It is a pick like any other: when the map is shown again, the canvas has it.
    fireEvent.click(screen.getByRole('button', { name: /Back to mindmap/ }))
    expect(map().getAttribute('data-selected')).toBe('q:q1')
    expect(map().getAttribute('data-nodes')).toContain('q:q1')
    expect(Number(map().getAttribute('data-revision'))).toBe(before + 1)
  })

  test('the layout key follows what the canvas lays out, not what is selected', () => {
    stageSize(1300)
    render(<Harness />)
    const key = () => map().getAttribute('data-topology')
    const initial = key()
    // Picking questions, answering and confirming move nothing.
    fireEvent.click(row(/Recovery target/))
    fireEvent.click(within(pane()).getByLabelText(/Streaming replica/))
    fireEvent.click(within(pane()).getByRole('button', { name: 'Confirm this answer' }))
    fireEvent.click(row(/Replica lag/))
    expect(key()).toBe(initial)
    // "Reliability" is merged into "Reliability / Recovery" on the canvas until it is
    // picked itself: then it is a card of its own, and that is a new layout.
    expect(map().getAttribute('data-nodes')).not.toContain('g:["Reliability"] ')
    fireEvent.click(row(/^Reliability/))
    expect(map().getAttribute('data-nodes')).toContain('g:["Reliability"] ')
    const split = key()
    expect(split).not.toBe(initial)
    // Leaving it merges the two again.
    fireEvent.click(row(/Replica lag/))
    expect(key()).toBe(initial)
    // Folding a branch is a new layout too.
    fireEvent.click(screen.getByRole('button', { name: 'Collapse children Performance' }))
    expect(key()).not.toBe(initial)
    expect(key()).not.toBe(split)
  })

  test('a camera change re-renders the canvas and nothing else of the workspace', () => {
    stageSize(1300)
    const panelRender = vi.fn()
    render(<Harness onPanelRender={panelRender} />)
    fireEvent.click(row(/Recovery target/))
    expect(map().getAttribute('data-camera')).toBe('')
    const renders = panelRender.mock.calls.length
    expect(renders).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Move camera' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move camera' }))
    // The canvas has its camera …
    expect(map().getAttribute('data-camera')).toBe('20,5,0.85')
    // … and the panel (with the outline, a child of the same workspace) did not render.
    expect(panelRender).toHaveBeenCalledTimes(renders)
    // Anything the workspace itself changes still renders it.
    fireEvent.click(row(/Replica lag/))
    expect(panelRender.mock.calls.length).toBeGreaterThan(renders)
    // The camera is the canvas's own: a workspace render does not reset it.
    expect(map().getAttribute('data-camera')).toBe('20,5,0.85')
  })
})

describe('RFC-636 the styles the layout rests on (the test DOM lays nothing out)', () => {
  const css = readFileSync(
    join(__dirname, '../src/components/clarify/mindmap/mindmap.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '')
  /** Bodies of the top-level rules whose selector list contains `selector`. */
  const rules = (selector: string, source = css) =>
    [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((match) =>
        match[1]!
          .split(',')
          .map((part) => part.trim().replace(/\s+/g, ' '))
          .includes(selector),
      )
      .map((match) => match[2]!)
      .join('\n')
  /** The body of an at-rule block, braces balanced. */
  const block = (opening: string) => {
    const start = css.indexOf(opening)
    expect(start, opening).toBeGreaterThan(-1)
    let depth = 0
    for (let index = css.indexOf('{', start); index < css.length; index++) {
      if (css[index] === '{') depth++
      else if (css[index] === '}' && --depth === 0)
        return css.slice(css.indexOf('{', start) + 1, index)
    }
    throw new Error(`unbalanced block: ${opening}`)
  }

  test('the page fills the content box, has no footer rules left, and its header is one row', () => {
    const page = rules('.page--mindmap')
    expect(page).toMatch(/height:\s*calc\(100dvh - 48px\)/)
    expect(page).toMatch(/min-height:\s*520px/)
    expect(css).not.toContain('clarify-detail__footer')
    expect(css).not.toContain('clarify-detail__submit-group')
    const heading = rules('.page--mindmap .page__heading')
    expect(heading).toMatch(/flex-direction:\s*row/)
    expect(heading).toMatch(/flex-wrap:\s*wrap/)
    expect(heading).toMatch(/align-items:\s*baseline/)
    expect(rules('.page--mindmap .page__hint')).toMatch(/margin:\s*0/)
    // Tablets and below: the same page under the shell's top bar. That bar is 53 px high
    // (52 and its border) and the content box pads 12 px above and below: 77 in all. With
    // 76 the content area had one pixel to scroll.
    const narrow = rules('.page--mindmap', block('@media (max-width: 900px)'))
    expect(narrow).toMatch(/min-height:\s*520px/)
    expect(narrow).toMatch(/height:\s*calc\(100dvh - 77px - env\(safe-area-inset-top\)\)/)
    const shell = readFileSync(join(__dirname, '../src/styles.css'), 'utf8')
    const topbar = shell.slice(shell.lastIndexOf('.mobile-topbar {'))
    expect(topbar.slice(0, topbar.indexOf('}'))).toMatch(
      /min-height:\s*calc\(52px \+ env\(safe-area-inset-top\)\);[\s\S]*border-bottom:\s*1px solid/,
    )
  })

  test('the progress row: the hint gives way first, then the row wraps; it never runs into the status note', () => {
    expect(rules('.mindmap-workspace__statusbar')).toMatch(/display:\s*flex/)
    // The row may wrap (the shared rule above gives it `flex-wrap: wrap`): nothing here
    // takes that back, and nothing is forbidden to shrink.
    const group = rules('.mindmap-workspace__progress')
    expect(group).toMatch(/flex-wrap:\s*wrap/)
    expect(group).not.toMatch(/nowrap/)
    expect(group).toMatch(/min-width:\s*0/)
    expect(css).not.toContain('.mindmap-workspace__progress > * {')
    // The hint asks for a readable stub and grows to its own length when there is room.
    const hint = rules('.mindmap-workspace__progress > .mindmap-workspace__progress-hint')
    expect(hint).toMatch(/flex:\s*1 1 12em/)
    expect(hint).toMatch(/max-width:\s*max-content/)
    expect(hint).toMatch(/text-overflow:\s*ellipsis/)
    expect(hint).toMatch(/white-space:\s*nowrap/)
    const note = rules('.mindmap-workspace__status-note')
    expect(note).toMatch(/flex-shrink:\s*0/)
    expect(note).toMatch(/margin-left:\s*auto/)
  })

  test('on a phone the toolbar stays on every tab with what applies there', () => {
    const phone = block('@container mindmap (max-width: 650px)')
    const hidden = [...phone.matchAll(/([^{}]+)\{\s*display:\s*none;?\s*\}/g)].map((match) =>
      match[1]!.replace(/\s+/g, ' ').trim(),
    )
    const gone = hidden.join(' | ')
    // The map's own tools leave the other two tabs …
    expect(gone).toContain('.mindmap-workspace--detail .mindmap-workspace__map-tools')
    expect(gone).toContain('.mindmap-workspace--outline .mindmap-workspace__map-tools')
    // … and the toolbar itself, with the review entry in it, never leaves. The entry
    // keeps its place at the end of the row whether or not the tools are beside it.
    expect(rules('.mindmap-workspace__page-actions')).toMatch(/margin-left:\s*auto/)
    expect(gone).not.toMatch(/\.mindmap-workspace__toolbar(?![-_\w]| >| \.)/)
    expect(gone).not.toContain('__toolbar-actions')
    // The status note may go to a line of its own there, and so does the hint.
    expect(rules('.mindmap-workspace__statusbar', phone)).toMatch(/flex-wrap:\s*wrap/)
    const phoneHint = rules(
      '.mindmap-workspace__progress > .mindmap-workspace__progress-hint',
      phone,
    )
    expect(phoneHint).toMatch(/flex:\s*0 0 100%/)
    expect(phoneHint).toMatch(/max-width:\s*none/)
    expect(phoneHint).toMatch(/white-space:\s*normal/)
  })

  test('the path shrinks crumb by crumb to a floor; past that the toolbar wraps instead of overlapping', () => {
    expect(rules('.mindmap-question__toolbar')).toMatch(/flex-wrap:\s*wrap/)
    // The start group is never narrower than what it has to show. `min-width: 0` here is
    // what let the way back lie over the panel's actions.
    const start = rules('.mindmap-question__toolbar-start')
    expect(start).toMatch(/flex:\s*1 1 0/)
    expect(start).toMatch(/min-width:\s*min-content/)
    expect(start).not.toMatch(/min-width:\s*0/)
    expect(rules('.mindmap-question__toolbar-end')).toMatch(/flex-shrink:\s*0/)
    // The path asks for its floor, not for its content: as many crumbs as the panel says
    // (four at most), each two characters wide plus the small button's own 22 px, with
    // the separators between them.
    const path = rules('.mindmap-workspace__breadcrumbs').replace(/\s+/g, ' ')
    expect(path).toContain('--mindmap-crumb-floor: calc(2em + 22px)')
    expect(path).toMatch(/flex:\s*1 1 0/)
    expect(path).toMatch(/(^|; )width:\s*0;/)
    expect(path.replace(/\s/g, '')).toContain(
      'min-width:calc(min(var(--mindmap-crumbs,0),4)*(var(--mindmap-crumb-floor)+1em)-1em)',
    )
    expect(path).not.toMatch(/margin-bottom/)
    // A path deeper than its room loses its outermost levels, not the nearest category.
    expect(path).toMatch(/overflow:\s*hidden/)
    expect(path).toMatch(/justify-content:\s*flex-end/)
    expect(rules('.mindmap-workspace__breadcrumbs .btn:last-child')).toMatch(/margin-right:\s*auto/)
    const crumb = rules('.mindmap-workspace__breadcrumbs .btn')
    expect(crumb).toMatch(/min-width:\s*var\(--mindmap-crumb-floor\)/)
    expect(crumb).toMatch(/text-overflow:\s*ellipsis/)
    expect(crumb).toMatch(/white-space:\s*nowrap/)
    expect(crumb).toMatch(/flex:\s*0 1 auto/)
    expect(rules('.mindmap-workspace__crumb-separator')).toMatch(/flex:\s*0 0 1em/)
    // The separator is an element of the row now, not part of a crumb's own box.
    expect(css).not.toContain('.btn + .btn::before')
    // The small button the floor is worked out for: 10 px of padding and a 1 px border
    // on each side, at 13 px.
    const shared = readFileSync(join(__dirname, '../src/styles.css'), 'utf8')
    expect(shared).toMatch(/\.btn--sm \{\s*padding: 4px 10px;\s*font-size: 13px;\s*\}/)
    expect(path).toMatch(/font-size:\s*13px/)
    expect(rules('.mindmap-question__content')).toMatch(/padding:\s*16px /)
  })

  test('a crumb’s focus ring is drawn inside it, where the clipped row cannot cut it', () => {
    expect(rules('.mindmap-workspace__breadcrumbs .btn:focus-visible')).toMatch(
      /outline-offset:\s*var\(--focus-ring-offset-inset\)/,
    )
    const shared = readFileSync(join(__dirname, '../src/styles.css'), 'utf8')
    expect(shared).toContain('--focus-ring-offset-inset: calc(-1 * var(--focus-ring-width));')
  })

  test('the compact rules follow the attribute the workspace sets, and only that', () => {
    const scope = ".mindmap-workspace__detail[data-compact='true']"
    expect(rules(`${scope} .mindmap-question__actions`)).toMatch(/padding:\s*8px 12px/)
    expect(rules(`${scope} .mindmap-question__toolbar`)).toMatch(/padding:\s*8px 12px/)
    expect(rules(`${scope} .mindmap-question__title`)).toMatch(/font-size:\s*18px/)
    expect(rules(`${scope} .clarify-option`)).toMatch(/padding:\s*10px 12px/)
    expect(rules(`${scope} .clarify-option__description`)).toMatch(/line-height:\s*1\.5/)
    expect(rules(`${scope} .clarify-question__options`)).toMatch(/gap:\s*8px/)
    // No second mechanism: neither a container query on the panel nor the old phone copy.
    expect(css).not.toMatch(/container:\s*mindmap-pane/)
    expect(block('@container mindmap (max-width: 650px)')).not.toContain('.mindmap-question__title')
  })

  test('the handler on the number row takes the room it needs, not the row', () => {
    expect(rules('.mindmap-question__handler')).toMatch(/margin-left:\s*auto/)
    const select = rules(
      '.mindmap-workspace__detail .mindmap-question__handler .clarify-handler > .select',
    )
    expect(select).toMatch(/width:\s*auto/)
    expect(select).toMatch(/max-width:\s*220px/)
    expect(rules('.mindmap-workspace__detail .mindmap-question__handler .clarify-handler')).toMatch(
      /margin:\s*0/,
    )
  })

  // The handler's box holds the sentences about the wrappers too. Left as it was, their width pushed the picker off the row.
  test('what sending the question does stands on its own line; the picker stays at the end of the number row', () => {
    const box = '.mindmap-question__handler:has(> .question-dispatch-hint)'
    expect(rules('.mindmap-question__eyebrow')).toMatch(/flex-wrap:\s*wrap/)
    expect(rules(box)).toMatch(/display:\s*contents/)
    expect(rules(`.mindmap-workspace__detail ${box} > .clarify-handler`)).toMatch(
      /margin-left:\s*auto/,
    )
    expect(rules(`.mindmap-workspace__detail ${box} > :not(.clarify-handler)`)).toMatch(
      /flex:\s*1 0 100%/,
    )
  })

  test('an option card is one click target, and its words can still be selected', () => {
    expect(css).not.toMatch(/cursor:\s*text/)
    expect(rules('.mindmap-workspace__detail .clarify-option')).toMatch(/user-select:\s*text/)
  })

  test('the review dialog keeps what stands above its list short', () => {
    expect(rules('.mindmap-review')).toMatch(/gap:\s*var\(--space-3\)/)
    expect(rules('.mindmap-review > h3')).toMatch(/margin:\s*0/)
    expect(rules('.mindmap-review > p')).toMatch(/margin:\s*0/)
    const bar = rules('.mindmap-review__bar')
    expect(bar).toMatch(/display:\s*flex/)
    expect(bar).toMatch(/flex-wrap:\s*wrap/)
    expect(bar).toMatch(/justify-content:\s*space-between/)
    expect(rules('.mindmap-review__next')).toMatch(/padding-block:\s*var\(--space-2\)/)
  })
})
