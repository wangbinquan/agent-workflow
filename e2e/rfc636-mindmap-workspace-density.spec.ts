// RFC-636 — the mindmap clarify workspace after the 2026-12-03 hands-on look, in a real
// browser. One first-round mindmap task on the recorded nested-category scenario (real
// daemon, real persistence; the model CLI is the recorded stand-in), read in Simplified
// Chinese because the sizes below are specified for that interface.
//
// Acceptance criteria covered (design/RFC-636-mindmap-workspace-density-and-canvas-feel/proposal.md §5):
//   AC01  no footer; the review entry is in the toolbar and the draft status beside the
//         progress row; the workspace is at least 630 px high at 1440×820 and 530 at
//         1280×720; neither the document nor the page's content area scrolls.
//   AC02  at 390 px wide all three tabs show the review entry.
//   AC03  in the 420 px side panel the first option starts within 160 px of the panel's
//         top and the action bar is one row of buttons, at most 52 px high.
//   AC05  a press on a card that moves pans the map and selects nothing; a press that
//         does not move selects the card.
//   AC06  a picked card that is not wholly in view is brought inside the view insets at
//         the same scale; picking the same card again does so again.
//   AC07  the picked card is not covered by the panel.
//   AC08  the move takes a moment and is marked on the canvas; the wheel takes over at
//         once; with reduced motion there is no move to watch.
//   AC09  a click on an option's description chooses the option; dragging across the
//         words selects them without choosing and offers "ask about this passage".
//   AC10  no minimap while the whole map is in view; "fit" keeps the map above the zoom
//         controls.
//   AC11  at 820 px high the review dialog's first screen shows at least 260 px of list.
import type { Page } from '@playwright/test'
import {
  expect,
  sharedRfc372HierarchyTest as test,
  type Rfc372RecordedContext,
} from './shared-rfc372-mindmap-fixture'
import recording from '../packages/system-mocks/src/runtime/fixtures/rfc372-real-hierarchy.json' with { type: 'json' }

test.setTimeout(240_000)

// Design §4.2: where a card has to be to count as in view (96 at the bottom while the
// minimap shows); §4.5: what "fit" leaves free, and the canvas width the minimap needs.
const INSETS = { top: 32, right: 16, bottom: 64, left: 16 }
const FIT_MARGINS = { top: 48, right: 48, bottom: 72, left: 48 }
const MINIMAP_MIN_WIDTH = 680
const MOTION_MS = 200

let context: Rfc372RecordedContext

interface Round {
  intermediaryNodeRunId: string
  iteration: number
  questions: { id: string; title: string; mindmap: { categoryPath: string[] } }[]
}

test.beforeAll(async ({ rfc372HierarchyContext }) => {
  context = rfc372HierarchyContext
})
test.afterAll(async () => {
  // RFC-700 T2c: restore daemon language back to en-US so sibling specs sharing the
  // worker-scoped hierarchy daemon never inherit zh-CN.
  if (context) {
    await fetch(`${context.daemon.baseUrl}/api/config`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${context.daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ language: 'en-US' }),
    })
  }
})

async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const { daemon } = context
  const response = await fetch(`${daemon.baseUrl}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  expect(response.ok, `${path}: ${response.status} ${text}`).toBe(true)
  return text ? (JSON.parse(text) as T) : (null as T)
}

const mapOf = (page: Page) => page.locator('.mindmap-canvas')
const surfaceOf = (page: Page) => page.locator('.mindmap-canvas__surface')
const panelOf = (page: Page) => page.locator('.mindmap-workspace__detail')
const rowOf = (page: Page, questionId: string) =>
  page.locator(`.mindmap-outline__row[data-node-id="q:${questionId}"]`)
const numbers = (value: string | null) => (value ?? '').split(',').map(Number)

/** The camera once nothing is moving it any more. */
async function cameraOf(page: Page): Promise<{ x: number; y: number; zoom: number }> {
  await expect(mapOf(page)).not.toHaveAttribute('data-moving', 'true')
  const [x, y, zoom] = numbers(await mapOf(page).getAttribute('data-camera'))
  return { x: x!, y: y!, zoom: zoom! }
}
/** A "left,top,right,bottom" attribute of the canvas, once the map has stopped. */
async function boxOf(page: Page, attribute: 'data-selected-box' | 'data-map-box') {
  await expect(mapOf(page)).not.toHaveAttribute('data-moving', 'true')
  await expect(mapOf(page)).toHaveAttribute(attribute, /^-?\d+(,-?\d+){3}$/)
  const [left, top, right, bottom] = numbers(await mapOf(page).getAttribute(attribute))
  return { left: left!, top: top!, right: right!, bottom: bottom! }
}
/** Where the selected card is on the canvas. */
const selectedBox = (page: Page) => boxOf(page, 'data-selected-box')
/** Where the whole map is on the canvas. */
const mapBoxOf = (page: Page) => boxOf(page, 'data-map-box')
/**
 * The selected card ends up wholly in view. Retried, not read once: when a pick opens the
 * panel, the canvas waits for its new size before it moves, so for a frame after the pick
 * nothing is moving yet and the card is still where it was.
 */
async function expectInView(page: Page, top: number = INSETS.top): Promise<void> {
  await expect(async () => {
    const box = await selectedBox(page)
    const canvas = (await surfaceOf(page).boundingBox())!
    // The attribute is rounded to whole pixels.
    expect(box.left).toBeGreaterThanOrEqual(INSETS.left - 1)
    expect(box.top).toBeGreaterThanOrEqual(top - 1)
    expect(box.right).toBeLessThanOrEqual(canvas.width - INSETS.right + 1)
    expect(box.bottom).toBeLessThanOrEqual(canvas.height - INSETS.bottom + 1)
  }).toPass({ timeout: 10_000 })
}
/** Pans with the keyboard, the reader's own move: 60 px a press. */
async function pan(
  page: Page,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
  times: number,
) {
  await surfaceOf(page).focus()
  for (let press = 0; press < times; press++) await page.keyboard.press(key)
}
/**
 * Clicks a question's outline row and records what the canvas reports until the move is
 * over: how many different places the map was in, whether it was ever marked as moving,
 * and where the picked card ended up. With `wheel`, the reader's wheel arrives the
 * moment the canvas says it is moving (it pushes the map further away, so stopping is
 * not mistaken for arriving).
 */
function pickAndWatch(page: Page, questionId: string, options: { wheel?: boolean } = {}) {
  return page.evaluate(
    async ({ questionId, wheel, settle }) => {
      const root = document.querySelector('.mindmap-canvas')!
      const canvas = root.querySelector('canvas')!
      const before = root.getAttribute('data-camera')
      const cameras: string[] = []
      let marked = false
      const observer = new MutationObserver(() => {
        const camera = root.getAttribute('data-camera') ?? ''
        if (camera !== before && cameras.at(-1) !== camera) cameras.push(camera)
        if (root.getAttribute('data-moving') !== 'true' || marked) return
        marked = true
        if (wheel)
          canvas.dispatchEvent(
            new WheelEvent('wheel', { deltaY: -24, bubbles: true, cancelable: true }),
          )
      })
      observer.observe(root, { attributes: true, attributeFilter: ['data-camera', 'data-moving'] })
      document
        .querySelector<HTMLElement>(`.mindmap-outline__row[data-node-id="q:${questionId}"]`)!
        .click()
      await new Promise((resolve) => setTimeout(resolve, settle))
      observer.disconnect()
      return {
        steps: cameras.length,
        marked,
        moving: root.getAttribute('data-moving'),
        box: root.getAttribute('data-selected-box'),
      }
    },
    // Well past the end of a move, also on a busy machine.
    { questionId, wheel: options.wheel === true, settle: MOTION_MS * 5 },
  )
}
const closePanel = async (page: Page) => {
  await panelOf(page).locator('.mindmap-question__toolbar-start .btn').first().click()
  await expect(panelOf(page)).toHaveCount(0)
}

test('the workspace has the height, the panel shows a question, and the canvas follows, pans and animates', async ({
  page,
}, testInfo) => {
  const agent = await api<{ id: string }>('/api/agents', {
    name: 'rfc636-recorded-designer',
    description: '',
    outputs: ['design'],
    outputKinds: { design: 'markdown' },
    readonly: true,
    bodyMd: '',
  })
  const definition = structuredClone(recording.workflow)
  for (const node of definition.nodes) if (node.agentId) node.agentId = agent.id
  const workflow = await api<{ id: string }>('/api/workflows', {
    name: 'RFC-636 recorded hierarchy',
    definition,
  })
  const task = await api<{ id: string }>('/api/tasks', {
    name: 'RFC-636 workspace density',
    workflowId: workflow.id,
    scratch: true,
    inputs: { topic: recording.topic },
  })
  let round: Round | undefined
  await expect
    .poll(
      async () => {
        round = (await api<Round[]>(`/api/clarify?taskId=${task.id}&status=awaiting_human`))[0]
        return !!round
      },
      { timeout: 90_000 },
    )
    .toBe(true)
  const { questions } = await api<Round>(`/api/clarify/${round!.intermediaryNodeRunId}`)
  expect(questions.length).toBeGreaterThanOrEqual(3)
  const [first, second, third] = questions

  await page.addInitScript(
    ({ baseUrl, token }) => {
      localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      localStorage.setItem('agent-workflow.token', token)
      localStorage.setItem('aw-language', 'zh-CN')
    },
    { baseUrl: context.daemon.baseUrl, token: context.daemon.token },
  )
  // The interface language is the daemon's setting; the browser's choice follows it.
  await api('/api/config', { language: 'zh-CN' }, 'PUT')
  await page.setViewportSize({ width: 1440, height: 820 })
  await page.goto(`${context.daemon.baseUrl}/clarify/${round!.intermediaryNodeRunId}`)
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  const map = mapOf(page)
  const surface = surfaceOf(page)
  const panel = panelOf(page)
  const review = page.getByTestId('mindmap-review-open')
  await expect(map).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+,[\d.]+$/)
  await expect(review).toBeEnabled()

  // ---- AC01: no footer; the page's two entries are in the workspace; the height is there.
  await expect(page.locator('.clarify-detail__footer')).toHaveCount(0)
  await expect(
    page.locator('.mindmap-workspace__toolbar').getByTestId('mindmap-review-open'),
  ).toBeVisible()
  const indicator = page.getByTestId('clarify-draft-indicator')
  await expect(
    page.locator('.mindmap-workspace__statusbar').getByTestId('clarify-draft-indicator'),
  ).toBeVisible()
  await expect(
    page.locator('.mindmap-workspace__progress').getByTestId('clarify-draft-indicator'),
  ).toHaveCount(0)
  // One row each: the header, the toolbar, the progress.
  expect(
    (await page.locator('.page--mindmap > .page__header').boundingBox())!.height,
  ).toBeLessThanOrEqual(32)
  expect(
    (await page.locator('.mindmap-workspace__statusbar').boundingBox())!.height,
  ).toBeLessThanOrEqual(28)
  const scrolls = () =>
    page.evaluate(() => {
      const content = document.querySelector('[data-testid="app-shell-main"]')!
      return {
        document: document.documentElement.scrollHeight - document.documentElement.clientHeight,
        content: content.scrollHeight - content.clientHeight,
      }
    })
  const workspaceHeight = async () =>
    (await page.locator('.mindmap-workspace__body').boundingBox())!.height
  expect(await workspaceHeight()).toBeGreaterThanOrEqual(630)
  expect(await scrolls()).toEqual({ document: 0, content: 0 })
  await page.setViewportSize({ width: 1280, height: 720 })
  expect(await workspaceHeight()).toBeGreaterThanOrEqual(530)
  expect(await scrolls()).toEqual({ document: 0, content: 0 })
  await page.setViewportSize({ width: 1440, height: 820 })
  await page.screenshot({ path: testInfo.outputPath('rfc636-page-1440x820.png') })

  // The progress row with more in it than one line holds (a generation in flight adds
  // entries; here they are put in by hand, the layout is the real one): it wraps, the
  // hint keeps a readable stub, and nothing runs into the draft status beside it.
  const crowded = await page.evaluate(() => {
    const bar = document.querySelector('.mindmap-workspace__statusbar')!
    const progress = bar.querySelector('.mindmap-workspace__progress')!
    const note = bar.querySelector('.mindmap-workspace__status-note')!.getBoundingClientRect()
    const added: HTMLElement[] = []
    for (let index = 0; index < 8; index++) {
      const entry = document.createElement('button')
      entry.className = 'btn btn--sm btn--ghost'
      entry.textContent = `查看正在生成问题的位置 ${index + 1}`
      progress.appendChild(entry)
      added.push(entry)
    }
    const edge = bar.getBoundingClientRect().right
    const boxes = Array.from(progress.children, (child) => child.getBoundingClientRect())
    const result = {
      height: bar.getBoundingClientRect().height,
      hint: progress.querySelector('.mindmap-workspace__progress-hint')!.getBoundingClientRect()
        .width,
      // An entry on the note's own line that reaches into it, or past the row's end.
      collisions: boxes.filter(
        (box) =>
          box.right > edge + 0.5 ||
          (box.right > note.left + 0.5 && box.bottom > note.top && box.top < note.bottom),
      ).length,
    }
    for (const entry of added) entry.remove()
    return result
  })
  expect(crowded.height).toBeGreaterThan(40)
  expect(crowded.hint).toBeGreaterThanOrEqual(100)
  expect(crowded.collisions).toBe(0)
  expect(
    (await page.locator('.mindmap-workspace__statusbar').boundingBox())!.height,
  ).toBeLessThanOrEqual(28)

  // ---- AC10: the minimap is there only while part of the map is out of view.
  const canvasBox = (await surface.boundingBox())!
  expect(canvasBox.width).toBeGreaterThan(MINIMAP_MIN_WIDTH)
  const minimap = page.locator('.mindmap-canvas__minimap')
  const opening = await mapBoxOf(page)
  const wholeInView =
    opening.left >= 0 &&
    opening.top >= 0 &&
    opening.right <= canvasBox.width &&
    opening.bottom <= canvasBox.height
  await expect(minimap).toHaveCount(wholeInView ? 0 : 1)
  // Pushed half a canvas to the left, part of the map is out of view: the minimap shows.
  await pan(page, 'ArrowRight', Math.ceil(canvasBox.width / 2 / 60) + 4)
  expect((await mapBoxOf(page)).left).toBeLessThan(0)
  await expect(minimap).toHaveCount(1)
  // "Fit" brings the whole map back: inside its margins, clear of the zoom controls.
  await page.getByRole('button', { name: '适应全图', exact: true }).click()
  const fitted = await mapBoxOf(page)
  expect(fitted.left).toBeGreaterThanOrEqual(FIT_MARGINS.left - 1)
  expect(fitted.top).toBeGreaterThanOrEqual(FIT_MARGINS.top - 1)
  expect(fitted.right).toBeLessThanOrEqual(canvasBox.width - FIT_MARGINS.right + 1)
  expect(fitted.bottom).toBeLessThanOrEqual(canvasBox.height - FIT_MARGINS.bottom + 1)
  const controls = (await page.locator('.mindmap-canvas__controls').boundingBox())!
  expect(canvasBox.y + fitted.bottom).toBeLessThanOrEqual(controls.y)
  await expect(minimap).toHaveCount(0)
  await page.getByRole('button', { name: '可读比例', exact: true }).click()
  const reading = await cameraOf(page)

  // ---- AC05: a press on a card that moves pans the map; one that does not, selects.
  // The root is selected from the start, so the canvas says where its card is.
  const rootBox = await selectedBox(page)
  const at = {
    x: canvasBox.x + (rootBox.left + rootBox.right) / 2,
    y: canvasBox.y + (rootBox.top + rootBox.bottom) / 2,
  }
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(at.x + 60, at.y + 20, { steps: 6 })
  await page.mouse.up()
  const dragged = await cameraOf(page)
  // What was moved before the 5 px threshold is not made up for.
  expect(dragged.x - reading.x).toBeGreaterThanOrEqual(50)
  expect(dragged.x - reading.x).toBeLessThanOrEqual(60)
  expect(dragged.y - reading.y).toBeGreaterThanOrEqual(10)
  expect(dragged.zoom).toBe(reading.zoom)
  await expect(panel).toHaveCount(0)
  // The card moved with the map; a press on it that does not move opens its panel.
  await page.mouse.click(at.x + 60, at.y + 20)
  await expect(panel).toBeVisible()
  await expect(page.locator('.mindmap-workspace__panes')).toHaveAttribute('data-split', 'side')
  await expect(panel).toHaveAttribute('data-compact', 'true')
  // AC07: opening the panel for the root leaves its card beside the panel.
  await expectInView(page)
  await closePanel(page)

  // ---- AC06: a picked card that is not wholly in view is brought in, at the same scale.
  // One canvas height further down, nothing that was in view still is.
  const screenful = Math.ceil(canvasBox.height / 60) + 1
  await pan(page, 'ArrowUp', screenful)
  const away = await cameraOf(page)
  await rowOf(page, second!.id).click()
  await expect(panel.locator('.mindmap-question__title')).toHaveText(second!.title)
  await expectInView(page)
  expect((await cameraOf(page)).zoom).toBe(away.zoom)
  // The same card again, after the reader has moved the map away from it.
  const beside = (await surface.boundingBox())!
  await pan(page, 'ArrowLeft', Math.ceil(beside.width / 60) + 1)
  expect((await selectedBox(page)).left).toBeGreaterThan(beside.width)
  await rowOf(page, second!.id).click()
  await expectInView(page)

  // ---- AC08: the move is marked while it lasts, and the wheel takes over at once.
  // The map is a screenful away again, with the third question's card below the canvas.
  await pan(page, 'ArrowUp', screenful)
  const interrupted = await pickAndWatch(page, third!.id, { wheel: true })
  expect(interrupted.marked).toBe(true)
  expect(interrupted.moving).toBeNull()
  // The move did not go on behind the reader's back: the card is still out of view.
  const besideNow = (await surface.boundingBox())!
  expect(numbers(interrupted.box)[3]).toBeGreaterThan(besideNow.height - INSETS.bottom)
  // A pick is a pick: the same row again takes the map there, and says it is moving.
  const resumed = await pickAndWatch(page, third!.id)
  expect(resumed.marked).toBe(true)
  expect(resumed.steps).toBeGreaterThanOrEqual(1)
  await expectInView(page)
  // With reduced motion the map is simply there: one write, never marked as moving.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await pan(page, 'ArrowUp', screenful)
  const instant = await pickAndWatch(page, first!.id)
  expect({ steps: instant.steps, marked: instant.marked }).toEqual({ steps: 1, marked: false })
  await expectInView(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  // ---- AC03: the 420 px side panel shows the question, not its own chrome.
  await expect(panel.locator('.mindmap-question__title')).toHaveText(first!.title)
  const panelBox = (await panel.boundingBox())!
  expect(panelBox.width).toBeLessThanOrEqual(560)
  const firstOption = (await panel.locator('.clarify-option').first().boundingBox())!
  // The criterion is for a one-line title. The recorded titles are longer than a line
  // of this panel: the lines beyond the first are the question's own, not the panel's.
  const titleLines = await panel.locator('.mindmap-question__title').evaluate((title) => {
    const lineHeight = parseFloat(getComputedStyle(title).lineHeight)
    return { extra: Math.round(title.getBoundingClientRect().height / lineHeight) - 1, lineHeight }
  })
  expect(titleLines.lineHeight).toBeGreaterThan(0)
  expect(titleLines.extra).toBeGreaterThanOrEqual(0)
  expect(firstOption.y - panelBox.y - titleLines.extra * titleLines.lineHeight).toBeLessThanOrEqual(
    160,
  )
  // The path is on the toolbar's row, not on one of its own: one row, every crumb at
  // least two characters wide, none of it under the panel's own actions.
  const toolbarBox = (await panel.locator('.mindmap-question__toolbar').boundingBox())!
  expect(toolbarBox.height).toBeLessThanOrEqual(52)
  const crumbs = panel.locator('.mindmap-workspace__breadcrumbs .btn')
  const actionsStart = (await panel.locator('.mindmap-question__toolbar-end').boundingBox())!.x
  expect(await crumbs.count()).toBeGreaterThanOrEqual(1)
  for (const crumb of await crumbs.all()) {
    const box = (await crumb.boundingBox())!
    expect(box.width).toBeGreaterThanOrEqual(47)
    expect(box.x + box.width).toBeLessThanOrEqual(actionsStart)
  }
  // From the keyboard a crumb's ring is whole: it is drawn inside the crumb, because
  // the path clips its row.
  await panel.locator('.mindmap-question__toolbar-start > .btn').focus()
  // Safari on macOS moves to a button with Option + Tab (as in ux-consistency.spec.ts).
  const browserName = page.context().browser()?.browserType().name()
  await page.keyboard.press(
    process.platform === 'darwin' && browserName === 'webkit' ? 'Alt+Tab' : 'Tab',
  )
  await expect(crumbs.first()).toBeFocused()
  expect(
    await crumbs.first().evaluate((crumb) => {
      const style = getComputedStyle(crumb)
      return { visible: crumb.matches(':focus-visible'), offset: style.outlineOffset }
    }),
  ).toEqual({ visible: true, offset: '-2px' })
  await expect(
    panel.locator('.mindmap-question__toolbar .mindmap-workspace__breadcrumbs .btn').first(),
  ).toBeVisible()
  await expect(
    panel.locator('.mindmap-question__content .mindmap-workspace__breadcrumbs'),
  ).toHaveCount(0)
  const buttons = panel.locator('.mindmap-question__buttons .btn')
  await expect(buttons).toHaveCount(3)
  const rows = new Set<number>()
  for (const button of await buttons.all()) rows.add(Math.round((await button.boundingBox())!.y))
  expect(rows.size).toBe(1)
  expect(
    (await panel.locator('.mindmap-question__actions').boundingBox())!.height,
  ).toBeLessThanOrEqual(52)
  await expect(buttons.first()).toHaveAttribute('title', '数字键选择选项 · 回车确认并前进')
  await page.screenshot({ path: testInfo.outputPath('rfc636-side-panel-1440x820.png') })

  // ---- AC09: a click on an option's description chooses it; a drag across words does not.
  const descriptions = panel.locator('.clarify-option__description')
  await descriptions.nth(1).click({ position: { x: 12, y: 6 } })
  await expect(panel.locator('input[data-option-idx="1"]')).toBeChecked()
  const words = (await descriptions.nth(2).boundingBox())!
  await page.mouse.move(words.x + 2, words.y + 8)
  await page.mouse.down()
  await page.mouse.move(words.x + Math.min(words.width - 2, 160), words.y + 8, { steps: 8 })
  await page.mouse.up()
  await expect(panel.locator('.mindmap-question__selection')).toBeVisible()
  await expect(panel.locator('input[data-option-idx="2"]')).not.toBeChecked()
  await expect(panel.locator('input[data-option-idx="1"]')).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(panel.locator('.mindmap-question__selection')).toHaveCount(0)
  await expect(indicator).toHaveAttribute('data-draft-status', 'saved')

  // ---- AC11: the review dialog's first screen shows the list.
  await review.click()
  const dialog = page.getByTestId('mindmap-review')
  await expect(dialog).toBeVisible()
  const listHeight = await page.evaluate(() => {
    const first = document.querySelector('.mindmap-review__group')!.getBoundingClientRect()
    const next = document.querySelector('.mindmap-review__next')!.getBoundingClientRect()
    return Math.round(next.top - first.top)
  })
  expect(listHeight).toBeGreaterThanOrEqual(260)
  // The counts and the filter are on one row.
  const summary = (await dialog.getByTestId('mindmap-review-summary').boundingBox())!
  const filter = (await dialog.locator('.mindmap-review__bar .segmented').boundingBox())!
  expect(
    Math.abs(summary.y + summary.height / 2 - (filter.y + filter.height / 2)),
  ).toBeLessThanOrEqual(12)
  await page.screenshot({ path: testInfo.outputPath('rfc636-review-1440x820.png') })
  await dialog.locator('.dialog__footer .btn').first().click()
  await expect(dialog).toHaveCount(0)

  // ---- A narrow canvas (a 1366 px window with the panel open): a card brought in from
  // above stops under the help text, however many lines that takes.
  await page.setViewportSize({ width: 1366, height: 768 })
  await rowOf(page, second!.id).click()
  await expect(page.locator('.mindmap-workspace__panes')).toHaveAttribute('data-split', 'side')
  await expectInView(page)
  const narrowCanvas = (await surface.boundingBox())!
  // Whether the text needs a second line at this width is up to the platform's fonts: it
  // does on macOS and Windows and does not on the Linux runner (the first CI run of this
  // spec failed on exactly that assumption). The rule is about where the text ends, so
  // it gets too little room for one line on any platform.
  const help = page.locator('.mindmap-canvas__help')
  await help.evaluate((text) => {
    ;(text as HTMLElement).style.maxWidth = '180px'
  })
  const helpBox = (await help.boundingBox())!
  const helpEnd = Math.round(helpBox.y + helpBox.height - narrowCanvas.y)
  expect(helpEnd).toBeGreaterThan(INSETS.top + 8)
  // The reader moves the map up by a screenful: the card leaves through the top edge,
  // and picking it again brings it back in from above.
  await pan(page, 'ArrowDown', Math.ceil(narrowCanvas.height / 60) + 1)
  expect((await selectedBox(page)).bottom).toBeLessThan(0)
  await rowOf(page, second!.id).click()
  await expectInView(page, helpEnd)
  // Brought in from above by the smallest move: it stops right under the text.
  expect((await selectedBox(page)).top).toBeLessThanOrEqual(helpEnd + 1)
  await help.evaluate((text) => {
    ;(text as HTMLElement).style.maxWidth = ''
  })

  // ---- AC02: on a phone every tab keeps the review entry, and there is still no footer.
  await page.setViewportSize({ width: 390, height: 844 })
  const tabs = page.locator('.mindmap-workspace__mobile .segmented__option')
  await expect(tabs).toHaveCount(3)
  for (let index = 0; index < 3; index++) {
    await tabs.nth(index).click()
    await expect(review).toBeVisible()
    await review.click({ trial: true })
    const entry = (await review.boundingBox())!
    expect(entry.x).toBeGreaterThanOrEqual(0)
    expect(entry.x + entry.width).toBeLessThanOrEqual(390)
  }
  await expect(page.locator('.clarify-detail__footer')).toHaveCount(0)
  // The page fits under the shell's top bar here as well: nothing scrolls.
  expect(await scrolls()).toEqual({ document: 0, content: 0 })
  // The map's own tools show on the map's tab only.
  await tabs.nth(1).click()
  await expect(page.locator('.mindmap-workspace__map-tools')).toBeVisible()
  await tabs.nth(0).click()
  await expect(page.locator('.mindmap-workspace__map-tools')).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('rfc636-phone-outline.png') })
})
