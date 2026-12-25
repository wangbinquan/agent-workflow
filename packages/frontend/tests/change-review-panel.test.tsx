// RFC-239 — the unified structural-change panel. Supersedes (with intent)
// the deleted worktree-diff-panel.test.tsx + structure-view.test.tsx render
// sections + call-chain-entry.test.tsx: the behaviors those files locked
// (file tabs + keyboard order + viewed progress + multi-repo grouping;
// severity chips + jump wiring; ⎇ call-chain entry) live in THIS panel now,
// each re-locked below against the merged UI. Legacy viewed-progress
// localStorage keys must keep matching (P1-4), and legacy tab URL values must
// redirect (validateTaskDetailSearch).

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import i18n from '../src/i18n'
import {
  computeSummary,
  type ChangeNarrative,
  type ChangeNarrativeStatus,
  type StructuralDiff,
  type SymbolNode,
  type TaskDiff,
} from '@agent-workflow/shared'
import { ApiError, api } from '../src/api/client'
import { ChangeReviewPanel } from '../src/components/changes/ChangeReviewPanel'
import { ChangeNarrativeCard } from '../src/components/changes/ChangeNarrativeCard'
import { DrilldownOverlay } from '../src/components/changes/DrilldownOverlay'
import { validateTaskDetailSearch } from '../src/lib/task-detail-route-tabs'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.localStorage.clear()
})
beforeEach(() => {
  window.localStorage.clear()
  vi.spyOn(api, 'get').mockImplementation((url: string) => {
    if (url.includes('/change-narrative')) {
      return Promise.reject(new ApiError(404, 'narrative-not-found', 'none'))
    }
    if (url.includes('/file-symbols')) {
      return Promise.resolve({ lang: 'typescript', status: 'ok', symbols: [] }) as never
    }
    if (url.includes('/file-content')) {
      return Promise.resolve({ exists: true, content: '# doc\n', size: 6 }) as never
    }
    return Promise.resolve({ targets: [] }) as never
  })
  vi.spyOn(api, 'post').mockResolvedValue({ status: 'generating', startedAt: 1 } as never)
})

const DIFF_TEXT = `diff --git a/src/ui/a.ts b/src/ui/a.ts
index 1111..2222 100644
--- a/src/ui/a.ts
+++ b/src/ui/a.ts
@@ -1,2 +1,2 @@
-old line from a
+new line from a
 ctx a
diff --git a/src/ui/b.ts b/src/ui/b.ts
index 3333..4444 100644
--- a/src/ui/b.ts
+++ b/src/ui/b.ts
@@ -1,2 +1,2 @@
-old line from b
+new line from b
 ctx b
diff --git a/src/core/c.ts b/src/core/c.ts
index 5555..6666 100644
--- a/src/core/c.ts
+++ b/src/core/c.ts
@@ -1,2 +1,2 @@
-old line from c
+new line from c
 ctx c
diff --git a/src/core/d.ts b/src/core/d.ts
index 7777..8888 100644
--- a/src/core/d.ts
+++ b/src/core/d.ts
@@ -1,2 +1,2 @@
-old line from d
+new line from d
 ctx d
diff --git a/src/core/e.ts b/src/core/e.ts
index 9999..aaaa 100644
--- a/src/core/e.ts
+++ b/src/core/e.ts
@@ -1,2 +1,2 @@
-old line from e
+new line from e
 ctx e
diff --git a/README.md b/README.md
index bbbb..cccc 100644
--- a/README.md
+++ b/README.md
@@ -1,1 +1,2 @@
 # readme
+more docs
`

const taskDiff = (diff: string): TaskDiff => ({ diff, baseCommit: 'abc', truncated: false })

const sym = (qn: string, kind = 'method', file = 'src/ui/a.ts', line = 1): SymbolNode => ({
  id: `${file}#${qn}:${kind}:${line}`,
  kind: kind as SymbolNode['kind'],
  name: qn.split('.').pop() ?? qn,
  qualifiedName: qn,
  lang: 'typescript',
  filePath: file,
  confidence: 'extracted',
  range: { startLine: line, endLine: line + 1 },
})

function structural(overrides: Partial<StructuralDiff> = {}): StructuralDiff {
  const files: StructuralDiff['files'] = [
    {
      filePath: 'src/ui/a.ts',
      lang: 'typescript',
      status: 'ok',
      edges: [],
      impact: [],
      changes: [{ changeType: 'modified', kind: 'method', after: sym('A.run'), bodyChanged: true }],
    },
  ]
  return {
    scope: 'task',
    taskId: 't1',
    fromRef: 'abc',
    toRef: 'WORKTREE',
    engine: 'baseline',
    status: 'ok',
    files,
    dependencyChanges: [],
    impact: [],
    classEdges: [],
    callChainAvailable: true,
    contentDigest: 'digest-1',
    summary: computeSummary(files, []),
    ...overrides,
  }
}

function renderPanel(
  opts: {
    diff?: TaskDiff
    structuralData?: StructuralDiff
    structuralError?: unknown
    storageKey?: string
    scopeOptions?: Array<{ value: string; label: string }>
  } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={qc}>
      <ChangeReviewPanel
        taskId="t1"
        storageKey={opts.storageKey}
        diff={'diff' in opts ? opts.diff : taskDiff(DIFF_TEXT)}
        diffTruncated={false}
        structural={{
          data: opts.structuralData,
          error: opts.structuralError ?? null,
          isLoading: false,
        }}
        scopeValue="task"
        scopeOptions={opts.scopeOptions ?? [{ value: 'task', label: '整任务' }]}
        onScopeChange={() => {}}
        engineMode="baseline"
        onEngineChange={() => {}}
      />
    </QueryClientProvider>,
  )
  return { ...view, qc }
}

/** RFC-731: every read of the narrative waits until the case answers it. */
function holdNarrativeReads() {
  const other = vi.mocked(api.get).getMockImplementation()
  const reads: Array<{ resolve: (value: null) => void; reject: (error: Error) => void }> = []
  vi.mocked(api.get).mockImplementation(((url: string) =>
    url.includes('/change-narrative')
      ? new Promise<null>((resolve, reject) => reads.push({ resolve, reject }))
      : other?.(url)) as never)
  return reads
}

/** RFC-731: until "never generated" has been answered and drawn; before that no card proves nothing. */
async function narrativeAnswered(qc: QueryClient): Promise<void> {
  await waitFor(() =>
    expect(qc.getQueryState(['tasks', 't1', 'change-narrative'])?.status).toBe('success'),
  )
  // The observers are told in a timer of their own.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** RFC-731: a stored narrative for this task; every other read keeps its default answer. */
function answerNarrative(
  fields: Partial<ChangeNarrative> = {},
  statusOf: (narrative: ChangeNarrative) => ChangeNarrativeStatus = (narrative) => ({
    status: 'ready',
    narrative,
  }),
): void {
  const answer = vi.mocked(api.get).getMockImplementation()
  vi.mocked(api.get).mockImplementation(((url: string) =>
    url.includes('/change-narrative')
      ? Promise.resolve(
          statusOf({
            version: 1,
            overview: 'STORED-OVERVIEW',
            groups: [],
            readingOrder: [],
            generatedAt: 1,
            inputDigest: 'digest-1',
            ...fields,
          }),
        )
      : answer?.(url)) as never)
}

/** Every button that would start a generation, whatever the state calls it. */
const generateButtons = (): HTMLElement[] =>
  screen.queryAllByRole('button', { name: /生成|Generate|Regenerate/ })

function fileSelectors(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.changes__file-tab'))
}

describe('ChangeReviewPanel — grouped sidebar', () => {
  test('code files group by module, docs group separately; counts + weight bars render', () => {
    renderPanel({ structuralData: structural() })
    const groups = screen.getAllByTestId('change-group')
    // 5 code files (>4) split by module: core (3 files) before ui (2) by
    // magnitude tie → both present; README.md lands in the docs group.
    const headers = groups.map((g) => within(g).getByRole('button', { expanded: true }))
    const titles = headers.map((h) => h.textContent ?? '')
    expect(titles.some((x) => x.includes('core'))).toBe(true)
    expect(titles.some((x) => x.includes('ui'))).toBe(true)
    expect(titles.some((x) => /文档|Docs/.test(x))).toBe(true)
    // file rows render basenames; the full path lives on the tab title
    const tabs = fileSelectors()
    expect(tabs.some((el) => el.getAttribute('title') === 'src/ui/a.ts')).toBe(true)
  })

  test('keyboard: file-button ArrowDown moves selection in visual order; Space toggles viewed', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-KEY' })
    const first = fileSelectors()[0]
    expect(first).toBeTruthy()
    fireEvent.click(first as HTMLElement)
    fireEvent.keyDown(first as HTMLElement, { key: 'ArrowDown' })
    const selected = fileSelectors().find((el) => el.getAttribute('aria-current') === 'true')
    expect(selected).toBeTruthy()
    fireEvent.keyDown(selected as HTMLElement, { key: ' ' })
    const progress = screen.getByTestId('diff-viewed-progress')
    expect(progress.textContent).toMatch(/1\s*\/\s*6|已看 1/)
  })

  test('legacy viewed keys keep matching (P1-4: bare header format, per task)', () => {
    // Pre-merge WorktreeDiffPanel persisted bare headers under awf.diffViewed.
    window.localStorage.setItem('awf.diffViewed.T-LEGACY', JSON.stringify(['src/ui/a.ts']))
    renderPanel({ structuralData: structural(), storageKey: 'T-LEGACY' })
    const progress = screen.getByTestId('diff-viewed-progress')
    expect(progress.textContent).toMatch(/1/)
  })

  test('multi-repo markers prefix group keys so same-path files stay distinct', () => {
    const multi = `# === Repo: alpha ===
diff --git a/src/x.ts b/src/x.ts
@@ -1,1 +1,1 @@
-a
+b
# === Repo: beta ===
diff --git a/src/x.ts b/src/x.ts
@@ -1,1 +1,1 @@
-c
+d
`
    renderPanel({ diff: taskDiff(multi) })
    const titles = fileSelectors().map((el) => el.getAttribute('title'))
    expect(titles).toContain('alpha/src/x.ts')
    expect(titles).toContain('beta/src/x.ts')
  })
})

describe('ChangeReviewPanel — structural degradation + empty states', () => {
  test('structural failure only degrades: banner + plain file rows, diff intact', () => {
    renderPanel({ structuralError: new Error('boom') })
    // the default full view mounts its own role=status loader — find the banner
    const statuses = screen.getAllByRole('status').map((el) => el.textContent ?? '')
    expect(statuses.some((s) => /结构分析不可用|Structural analysis is unavailable/.test(s))).toBe(
      true,
    )
    expect(fileSelectors().length).toBeGreaterThan(0)
  })

  test('emptyHint differentiates scratch-space from no-changes', () => {
    const empty = structural({ files: [], emptyHint: 'scratch-space', callChainAvailable: false })
    renderPanel({ diff: taskDiff(''), structuralData: empty })
    expect(screen.getByText(/临时空间|scratch space/)).toBeTruthy()
    cleanup()
    const none = structural({ files: [], emptyHint: 'no-changes', callChainAvailable: false })
    renderPanel({ diff: taskDiff(''), structuralData: none })
    expect(screen.getByText(/未修改任何文件|modified no files/)).toBeTruthy()
  })

  // RFC-731 design §4: a narrative outlives the changes it describes, so it is read here too — but there is nothing to
  // generate from. Before, the empty state returned early and a stored narrative could not be reached.
  const nothingChanged = () =>
    structural({ files: [], emptyHint: 'no-changes', callChainAvailable: false })

  test('no changes and no narrative: no card, and no button that can only be refused', async () => {
    const { qc } = renderPanel({ diff: taskDiff(''), structuralData: nothingChanged() })
    await narrativeAnswered(qc)
    expect(document.querySelector('.changes__narrative')).toBeNull()
    expect(generateButtons()).toEqual([])
  })

  test('no changes and a stored narrative: both are shown, its steps are not buttons, nothing generates', async () => {
    answerNarrative({ readingOrder: [{ ref: 'src/ui/a.ts', why: 'start here' }] })
    renderPanel({ diff: taskDiff(''), structuralData: nothingChanged() })
    const card = await screen.findByTestId('change-narrative')
    expect(screen.getByText(/未修改任何文件|modified no files/)).toBeTruthy()
    expect(within(card).getByText('STORED-OVERVIEW')).toBeTruthy()
    expect(within(card).getByText('src/ui/a.ts')).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'src/ui/a.ts' })).toBeNull()
    expect(generateButtons()).toEqual([])
  })

  // The empty state passes the read state on by itself, apart from the panel's body.
  test('no changes and a narrative that cannot be read: its card stays while it is read again', async () => {
    const reads = holdNarrativeReads()
    renderPanel({ diff: taskDiff(''), structuralData: nothingChanged() })
    await waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => reads[0]?.reject(new Error('unreadable')))
    const line = await screen.findByTestId('change-narrative-read-error')
    const card = line.closest('.changes__narrative')

    fireEvent.click(within(line).getByRole('button', { name: /重试|Retry/ }))
    await waitFor(() => expect(screen.queryByTestId('change-narrative-read-error')).toBeNull())
    expect(reads).toHaveLength(2)
    expect(card).not.toBeNull()
    expect(document.querySelector('.changes__narrative')).toBe(card)

    // Never generated, and nothing to generate from: only now there is nothing to keep.
    await act(async () => reads[1]?.resolve(null))
    await waitFor(() => expect(document.querySelector('.changes__narrative')).toBeNull())
  })

  test.each([
    ['digest-1', false],
    ['digest-0', true],
  ])(
    'no changes: a narrative of %s against digest-1 is marked outdated: %s',
    async (inputDigest, outdated) => {
      answerNarrative({ inputDigest })
      renderPanel({ diff: taskDiff(''), structuralData: nothingChanged() })
      await screen.findByTestId('change-narrative')
      expect(screen.queryByTestId('change-narrative-stale') !== null).toBe(outdated)
      expect(generateButtons()).toEqual([])
    },
  )

  // Without a text diff an empty list says nothing about the task: its worktree is gone, or its files are of a kind the
  // structural analysis does not cover. It used to say that the task had modified no files.
  test.each([
    ['no-changes', /^(本次任务未修改任何文件。|This task modified no files\.)$/],
    ['scratch-space', /临时空间|scratch space/],
    [undefined, null],
  ] as const)(
    'nothing listed without a text diff: no claim about what the task did (hint: %s)',
    (emptyHint, claim) => {
      const data = structural({
        files: [],
        callChainAvailable: false,
        ...(emptyHint === undefined ? {} : { emptyHint }),
      })
      const unlistable = /^(没有可列出的改动。|No changes can be listed\.)$/
      const withDiff = claim ?? i18n.t('tasks.diffNoChanges')
      const gone = renderPanel({ diff: undefined, structuralData: data })
      expect(screen.getByText(unlistable)).toBeTruthy()
      expect(screen.queryByText(withDiff)).toBeNull()
      gone.unmount()

      renderPanel({ diff: taskDiff(''), structuralData: data })
      expect(screen.getByText(withDiff)).toBeTruthy()
      expect(screen.queryByText(unlistable)).toBeNull()
    },
  )
})

/** The outline column defaults collapsed (2026-08-06 directive: 不常驻占位) —
 *  tests that inspect it expand the dock first. */
const expandOutline = (): void => {
  fireEvent.click(screen.getByRole('button', { name: /结构大纲|Structure outline/ }))
}

describe('ChangeReviewPanel — detail pane', () => {
  test('symbol outline renders the changed method with jump affordance; added+safe rows carry no explanation', () => {
    renderPanel({ structuralData: structural() })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    expandOutline()
    const outline = screen.getByTestId('symbol-outline')
    expect(within(outline).getByText('run')).toBeTruthy()
    // modified body-only row DOES render an explanation line
    expect(within(outline).getByText(/body changed|实现/i)).toBeTruthy()
  })

  test('rename shows the old path; ⎇ opens the call-chain drilldown', () => {
    const s = structural()
    const file = s.files[0]
    if (file !== undefined) file.renamedFrom = 'src/old/a.ts'
    renderPanel({ structuralData: s })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    expandOutline()
    expect(screen.getByText(/src\/old\/a\.ts/)).toBeTruthy()
    const entries = screen.getAllByRole('button', { name: /调用链|call chain/i })
    const rowEntry = entries.find((el) => el.classList.contains('structure__callchain-entry'))
    expect(rowEntry).toBeTruthy()
    fireEvent.click(rowEntry as HTMLElement)
    expect(screen.getByTestId('drilldown-callchain')).toBeTruthy()
  })
})

describe('ChangeReviewPanel — all-added top-level fold', () => {
  // Locks the "nothing rendered" fix (debugged on task 01KZ0E7GT332N8K0G3JG73CRN8):
  // an all-new file whose symbols are ALL top-level (container '') collapsed
  // them under a group with NO header — no fold button, no symbol rows and no
  // ⎇ call-chain entry anywhere. The top-level group must render a labeled
  // fold header when allAdded collapses it; expanding reveals the rows + ⎇.
  test('all-added file: top-level group gets a fold header; expanding reveals ⎇ rows', () => {
    const files: StructuralDiff['files'] = [
      {
        filePath: 'src/ui/a.ts',
        lang: 'typescript',
        status: 'ok',
        edges: [],
        impact: [],
        changes: [
          {
            changeType: 'added',
            kind: 'import',
            after: sym('pathlib.Path', 'import'),
          },
          { changeType: 'added', kind: 'function', after: sym('verifyManifest', 'function') },
          {
            changeType: 'added',
            kind: 'function',
            after: sym('isObject', 'function', 'src/ui/a.ts', 5),
          },
        ],
      },
    ]
    renderPanel({ structuralData: structural({ files, summary: computeSummary(files, []) }) })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    expandOutline()
    const outline = screen.getByTestId('symbol-outline')
    const importsFold = within(outline).getByRole('button', {
      name: /导入变更|Import changes/,
    })
    expect(importsFold.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(importsFold)
    expect(importsFold.getAttribute('aria-expanded')).toBe('true')
    expect(within(outline).getByText('Path')).toBeTruthy()
    // collapsed by default (allAdded de-noising) — rows hidden, header present
    expect(within(outline).queryByText('verifyManifest')).toBeNull()
    const fold = within(outline).getByRole('button', { name: /顶层符号|Top-level symbols/ })
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(fold)
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    expect(within(outline).getByText('verifyManifest')).toBeTruthy()
    const entries = within(outline).getAllByRole('button', { name: /调用链|call chain/i })
    expect(entries.some((el) => el.classList.contains('structure__callchain-entry'))).toBe(true)
  })
})

describe('ChangeReviewPanel — drilldown gating + narrative states', () => {
  // Regression: the shared Select is width:100% by default. Leaving it as a
  // loose toolbar child forced the scope control onto its own full-width row,
  // consuming code-review height before the file body even rendered.
  test('keeps scope and engine controls in compact toolbar field groups', () => {
    renderPanel({
      structuralData: structural(),
      scopeOptions: [
        { value: 'task', label: '整任务' },
        { value: 'node:n1', label: '节点 n1' },
      ],
    })

    expect(
      screen
        .getByRole('combobox', { name: /范围|Scope/ })
        .closest('.changes__toolbar-field--scope'),
    ).toBeTruthy()
    expect(
      screen.getByRole('radiogroup', { name: /引擎|Engine/ }).closest('.changes__toolbar-field'),
    ).toBeTruthy()
  })

  test('places the symbol outline beside the code surface in one review workspace', () => {
    renderPanel({ structuralData: structural() })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)

    fireEvent.click(screen.getByRole('radio', { name: /改动|Changes/ }))
    expandOutline()
    const workspace = document.querySelector('.changes__review-workspace')
    const dock = workspace?.querySelector('[data-testid="outline-dock"]')
    const surface = workspace?.querySelector('.changes__review-surface')
    expect(workspace).toBeTruthy()
    expect(dock).toBe(workspace?.firstElementChild)
    expect(dock?.querySelector('[data-testid="symbol-outline"]')).toBeTruthy()
    expect(surface).toBe(dock?.nextElementSibling)
    expect(surface?.querySelector('.changes__diff')).toBeTruthy()
  })

  // 2026-08-06 directive: the outline column must not permanently occupy
  // width — it boots collapsed (slim rail, no symbol-outline mounted) and the
  // expanded/collapsed choice persists across file switches.
  test('outline dock defaults collapsed and persists the toggle across file switches', () => {
    renderPanel({ structuralData: structural() })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    const toggle = screen.getByRole('button', { name: /结构大纲|Structure outline/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('symbol-outline')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('symbol-outline')).toBeTruthy()
    // switch to another file and back — stays open
    const bTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/b.ts')
    if (bTab !== undefined) {
      fireEvent.click(bTab)
      fireEvent.click(aTab as HTMLElement)
      expect(
        screen
          .getByRole('button', { name: /结构大纲|Structure outline/ })
          .getAttribute('aria-expanded'),
      ).toBe('true')
    }
  })

  test('impact/deps buttons appear only with data; graph opens a FULL-size dialog', () => {
    renderPanel({ structuralData: structural() })
    expect(screen.queryByRole('button', { name: /影响面|Impact/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /依赖变更|Dependency changes/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /关系图|Graph/ }))
    expect(screen.getByTestId('drilldown-graph')).toBeTruthy()
    // canvas-like drilldowns use the whole viewport ("弹窗太小" feedback):
    // graph/callchain get size=full; the list drilldowns stay lg.
    expect(document.querySelector('.dialog--full')).toBeTruthy()
  })

  test('narrative starts in the button state (404 → generate CTA)', async () => {
    renderPanel({ structuralData: structural() })
    expect(await screen.findByRole('button', { name: /生成 AI 导读|Generate AI/ })).toBeTruthy()
  })

  test('a stored narrative with the changes still there can be generated again (RFC-731)', async () => {
    answerNarrative()
    renderPanel({ structuralData: structural() })
    const card = await screen.findByTestId('change-narrative')
    expect(within(card).getByRole('button', { name: /^(重新生成|Regenerate)$/ })).toBeTruthy()
  })

  test.each([
    ['digest-1', false],
    ['digest-0', true],
  ])(
    'a narrative of %s against the digest-1 on the page is marked outdated: %s (RFC-731)',
    async (inputDigest, outdated) => {
      answerNarrative({ inputDigest })
      renderPanel({ structuralData: structural() })
      await screen.findByTestId('change-narrative')
      expect(screen.queryByTestId('change-narrative-stale') !== null).toBe(outdated)
    },
  )

  // The sentences are half of what a narrative says; the card shows only the other half, so nothing in the card's own
  // tests would notice that they no longer reach the sidebar.
  test.each<[string, (narrative: ChangeNarrative) => ChangeNarrativeStatus]>([
    ['ready', (narrative) => ({ status: 'ready', narrative })],
    [
      'while another is generated',
      (narrative) => ({ status: 'generating', startedAt: 2, narrative }),
    ],
    [
      'after one that failed',
      (narrative) => ({
        status: 'ready',
        narrative,
        lastAttempt: { outcome: 'failed', code: 'narrative-run-failed', message: 'x', at: 2 },
      }),
    ],
  ])(
    'the sentence of a group is drawn in that group and in no other (RFC-731): %s',
    async (_name, statusOf) => {
      answerNarrative(
        {
          groups: [
            { key: 'mod:ui', summary: 'SENTENCE-UI' },
            { key: 'docs', summary: 'SENTENCE-DOCS' },
          ],
        },
        statusOf,
      )
      renderPanel({ structuralData: structural() })
      await screen.findByText('SENTENCE-UI')
      const drawn = screen
        .getAllByTestId('change-group')
        .map((group) => [
          group.querySelector('.changes__group-title')?.getAttribute('title'),
          [...group.querySelectorAll('.changes__group-sentence')].map((line) => line.textContent),
        ])
      expect(Object.fromEntries(drawn)).toEqual({
        'mod:core': [],
        'mod:ui': ['SENTENCE-UI'],
        docs: ['SENTENCE-DOCS'],
      })
    },
  )

  // The panel passes the read state on by itself; the card's own test cannot see it missing here.
  test('a narrative that cannot be read says so, and its card stays while it is read again (RFC-731)', async () => {
    const reads = holdNarrativeReads()
    renderPanel({ structuralData: structural() })
    await waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => reads[0]?.reject(new Error('unreadable')))
    const line = await screen.findByTestId('change-narrative-read-error')
    const card = line.closest('.changes__narrative')

    fireEvent.click(within(line).getByRole('button', { name: /重试|Retry/ }))
    await waitFor(() => expect(screen.queryByTestId('change-narrative-read-error')).toBeNull())
    expect(reads).toHaveLength(2)
    expect(card).not.toBeNull()
    expect(document.querySelector('.changes__narrative')).toBe(card)

    await act(async () => reads[1]?.resolve(null))
    expect(await screen.findByRole('button', { name: /生成 AI 导读|Generate AI/ })).toBeTruthy()
  })
})

describe('ChangeReviewPanel — survives-GC fallback', () => {
  test('text diff missing (410) but structural data present → renders structural-only entries', () => {
    renderPanel({ diff: undefined, structuralData: structural() })
    fireEvent.click(screen.getByRole('radio', { name: /改动|Changes/ }))
    // the structural-only entry appears in the sidebar; its detail pane notes
    // the missing text diff instead of dead-ending on a loading state
    const tab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    expect(tab).toBeTruthy()
    expandOutline()
    expect(screen.getByTestId('symbol-outline')).toBeTruthy()
    expect(screen.getByText(/文本 diff|text diff/i)).toBeTruthy()
  })

  // RFC-731 design §4: the worktree is gone, so generating is refused with 410; the stored narrative is still useful.
  // Before, it was not even read without a text diff.
  test('text diff missing: the stored narrative is shown and its steps select files; nothing generates', async () => {
    const files: StructuralDiff['files'] = ['src/ui/a.ts', 'src/core/c.ts'].map((filePath) => ({
      filePath,
      lang: 'typescript',
      status: 'ok',
      edges: [],
      impact: [],
      changes: [
        {
          changeType: 'modified',
          kind: 'method',
          after: sym('A.run', 'method', filePath),
          bodyChanged: true,
        },
      ],
    }))
    answerNarrative({
      readingOrder: [
        { ref: 'src/ui/a.ts', why: 'start here' },
        { ref: 'src/core/c.ts', why: 'then here' },
      ],
    })
    renderPanel({
      diff: undefined,
      structuralData: structural({ files, summary: computeSummary(files, []) }),
    })
    const card = await screen.findByTestId('change-narrative')
    // Both ways, so that neither passes by being the file selected at first.
    for (const ref of ['src/ui/a.ts', 'src/core/c.ts', 'src/ui/a.ts']) {
      fireEvent.click(within(card).getByRole('button', { name: ref }))
      const selected = fileSelectors().find((el) => el.getAttribute('aria-current') === 'true')
      expect(selected?.getAttribute('title')).toBe(ref)
    }
    expect(generateButtons()).toEqual([])
  })

  test('text diff missing and never generated: no card and no button (RFC-731)', async () => {
    const { qc } = renderPanel({ diff: undefined, structuralData: structural() })
    await narrativeAnswered(qc)
    expect(document.querySelector('.changes__narrative')).toBeNull()
    expect(generateButtons()).toEqual([])
  })
})

describe('ChangeReviewPanel — impl-gate P2 regressions', () => {
  test('Space on a group header folds the group instead of toggling viewed', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-SPACE' })
    const header = screen.getAllByTestId('change-group')[0]
    const headerButton = within(header as HTMLElement).getByRole('button', { expanded: true })
    headerButton.focus()
    // dispatch ON the header so the event bubbles into the tablist handler
    fireEvent.keyDown(headerButton, { key: ' ' })
    const progress = screen.getByTestId('diff-viewed-progress')
    expect(progress.textContent).toMatch(/^0|已看 0/)
  })

  test('call-chain drill button stays hidden until a ⎇ picked a root', () => {
    renderPanel({ structuralData: structural() })
    const drillButtons = screen
      .queryAllByRole('button', { name: /调用链|call chain/i })
      .filter((el) => el.classList.contains('btn'))
    expect(drillButtons).toHaveLength(0)
  })

  test('group headers surface the change magnitude (± lines)', () => {
    renderPanel({ structuralData: structural() })
    const header = screen.getAllByTestId('change-group')[0]
    expect((header as HTMLElement).textContent).toMatch(/\+\d/)
  })
})

describe('RFC-250 ChangeReview semantic boundaries', () => {
  test('group disclosures, file navigation, and viewed checkboxes are separate native controls', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-SEMANTICS' })

    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByRole('tabpanel')).toBeNull()
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0)

    const firstFile = fileSelectors()[0]
    expect(firstFile?.getAttribute('aria-current')).toBe('true')
    expect(firstFile?.getAttribute('aria-keyshortcuts')).toBe('Space')
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes.length).toBe(fileSelectors().length)
    expect(
      checkboxes.every((checkbox) => checkbox.parentElement?.classList.contains('form-checkbox')),
    ).toBe(true)
  })

  test('clicking the shared viewed checkbox does not activate the adjacent file button', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-CLICK-BOUNDARY' })
    const selectedBefore = fileSelectors().find((button) => button.getAttribute('aria-current'))
    const otherRow = fileSelectors().find((button) => button !== selectedBefore)?.parentElement
    expect(otherRow).toBeTruthy()
    const checkbox = within(otherRow as HTMLElement).getByRole('checkbox')

    fireEvent.click(checkbox)

    expect(fileSelectors().find((button) => button.getAttribute('aria-current'))).toBe(
      selectedBefore,
    )
    expect(screen.getByTestId('diff-viewed-progress').textContent).toMatch(/1\s*\/\s*6|已看 1/)
  })

  test('Arrow/Home/End on group headers and viewed checkboxes are not intercepted', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-NATIVE-KEYS' })
    const selectedBefore = fileSelectors().find((button) => button.getAttribute('aria-current'))
    const header = screen.getAllByTestId('change-group')[0]
    const headerButton = within(header as HTMLElement).getByRole('button', { expanded: true })
    const checkbox = within(header as HTMLElement).getAllByRole('checkbox')[0]

    expect(fireEvent.keyDown(headerButton, { key: 'End' })).toBe(true)
    expect(fireEvent.keyDown(checkbox as HTMLElement, { key: 'ArrowDown' })).toBe(true)
    expect(fileSelectors().find((button) => button.getAttribute('aria-current'))).toBe(
      selectedBefore,
    )
  })

  test('collapsing the group that contains focus returns focus to its disclosure', () => {
    renderPanel({ structuralData: structural(), storageKey: 'T-FOLD-FOCUS' })
    const group = screen.getAllByTestId('change-group')[0] as HTMLElement
    const header = within(group).getByRole('button', { expanded: true })
    const checkbox = within(group).getAllByRole('checkbox')[0] as HTMLInputElement

    checkbox.focus()
    expect(document.activeElement).toBe(checkbox)
    fireEvent.click(header)
    expect(document.activeElement).toBe(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('RFC-258 — full-file view + line-level impact jumps', () => {
  test('code files DEFAULT to the full rendered view; 改动 switches to the hunk lens', async () => {
    renderPanel({ structuralData: structural() })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    // default = full (user directive 2026-08-06)
    await waitFor(() => expect(document.querySelector('.code-viewer')).toBeTruthy())
    fireEvent.click(screen.getByRole('radio', { name: /改动|Changes/ }))
    expect(document.querySelector('.code-viewer')).toBeNull()
    expect(document.querySelector('.changes__diff')).toBeTruthy()
  })

  test('graph member ‹› opens the split source pane WITHOUT unmounting the graph (F-12 keep-alive)', async () => {
    renderPanel({ structuralData: structural() })
    fireEvent.click(screen.getByRole('button', { name: /关系图|Graph/ }))
    // class level so member rows render
    const classBtn = [...document.querySelectorAll('.structure-graph__level button')].find((b) =>
      /类级|Classes/.test(b.textContent ?? ''),
    )
    fireEvent.click(classBtn as Element)
    const src = [...document.querySelectorAll('.sg-card__callchain')].find((b) =>
      /查看源码|View source/.test(b.getAttribute('title') ?? ''),
    )
    expect(src).toBeTruthy()
    const vpBefore =
      document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? ''
    fireEvent.click(src as Element)
    expect(await screen.findByTestId('drill-source-pane')).toBeTruthy()
    // the graph pane is still mounted beside the source pane
    expect(document.querySelector('.changes__drill-graphpane')).toBeTruthy()
    expect(document.querySelector('.changes__drill--split')).toBeTruthy()
    // P1-9① — keep-alive means the viewport transform is BYTE-identical
    const vpAfter =
      document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? ''
    expect(vpAfter).toBe(vpBefore)
    // P1-9② — closing the dialog resets the pane (kind→null explicit reset)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: /关系图|Graph/ }))
    expect(screen.queryByTestId('drill-source-pane')).toBeNull()
  })

  test('hunk-owner click keeps its single existing action — no code-intel query (P1-9③/F-11)', async () => {
    const apiModule = await import('../src/api/client')
    const spy = apiModule.api.get as ReturnType<typeof vi.fn>
    renderPanel({ structuralData: structural() })
    const aTab = fileSelectors().find((el) => el.getAttribute('title') === 'src/ui/a.ts')
    fireEvent.click(aTab as HTMLElement)
    fireEvent.click(screen.getByRole('radio', { name: /改动|Changes/ }))
    const owner = document.querySelector('.changes__hunk-owner') as HTMLElement
    expect(owner).toBeTruthy()
    const callsBefore = spy.mock.calls.filter((c) => String(c[0]).includes('code-intel')).length
    fireEvent.click(owner)
    const callsAfter = spy.mock.calls.filter((c) => String(c[0]).includes('code-intel')).length
    expect(callsAfter).toBe(callsBefore)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  test('impact drilldown rows carry the caller LINE (filePath:line jump)', () => {
    renderPanel({
      structuralData: structural({
        impact: [
          {
            changedSymbolId: 'src/ui/a.ts#A.run:method:1',
            confidence: 'inferred',
            callers: [{ filePath: 'src/ui/b.ts', range: { startLine: 3, endLine: 4 } }],
          },
        ],
      }),
    })
    fireEvent.click(screen.getByRole('button', { name: /影响面|Impact/ }))
    const caller = document.querySelector('.changes__impact-caller') as HTMLElement
    expect(caller.getAttribute('title')).toBe('src/ui/b.ts:3')
  })
})

describe('DrilldownOverlay — call-chain back navigation', () => {
  // User feedback: ⎇ inside the GRAPH dialog swapped the content to the call
  // chain with no way back — closing and reopening was the only "return".
  // When (and only when) the chain was entered from the graph, a back button
  // must restore the graph drilldown.
  test('back button renders only with onBackToGraph and fires it', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onBack = vi.fn()
    const props = {
      kind: 'callchain' as const,
      onClose: () => {},
      data: structural(),
      taskId: 't1',
      callRoot: { ref: 'src/ui/a.ts#A.run', label: 'run()' },
      currentFileKey: null,
    }
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <DrilldownOverlay {...props} onBackToGraph={onBack} />
      </QueryClientProvider>,
    )
    const back = screen.getByRole('button', { name: /返回关系图|Back to graph/ })
    fireEvent.click(back)
    expect(onBack).toHaveBeenCalledTimes(1)
    // entered from the ⎇ of a symbol row (not the graph): no back affordance
    rerender(
      <QueryClientProvider client={qc}>
        <DrilldownOverlay {...props} />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('button', { name: /返回关系图|Back to graph/ })).toBeNull()
  })

  // Follow-up feedback: "返回" landed on a REMOUNTED default graph (package
  // level, all-focus) instead of the pre-jump view. The graph pane must stay
  // mounted (hidden) while the chain is shown so its state survives.
  test('graph pane stays mounted (hidden) under the call chain when it can go back', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const props = {
      kind: 'callchain' as const,
      onClose: () => {},
      data: structural(),
      taskId: 't1',
      callRoot: { ref: 'src/ui/a.ts#A.run', label: 'run()' },
      currentFileKey: null,
    }
    render(
      <QueryClientProvider client={qc}>
        <DrilldownOverlay {...props} onBackToGraph={() => {}} />
      </QueryClientProvider>,
    )
    const pane = document.querySelector('.changes__drill-graphpane') as HTMLElement
    expect(pane).toBeTruthy()
    expect(pane.style.display).toBe('none')
  })
})

describe('ChangeNarrativeCard — collapsible', () => {
  // User feedback: the AI walkthrough box is tall and cannot be put away once
  // read. The ready card gets a fold header; the fold is remembered per task.
  test('ready card folds/unfolds and remembers the fold per task', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const status = {
      status: 'ready',
      narrative: {
        overview: 'OVERVIEW-SENTENCE',
        readingOrder: [{ ref: 'src/ui/a.ts', why: 'start here' }],
        groups: [],
        inputDigest: 'digest-1',
      },
    } as never
    const view = (
      <QueryClientProvider client={qc}>
        <ChangeNarrativeCard taskId="t-fold" status={status} contentDigest="digest-1" />
      </QueryClientProvider>
    )
    const r = render(view)
    expect(screen.getByText('OVERVIEW-SENTENCE')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /AI 导读|AI walkthrough/ }))
    expect(screen.queryByText('OVERVIEW-SENTENCE')).toBeNull()
    // remembered: a fresh mount for the same task starts folded
    r.unmount()
    render(view)
    expect(screen.queryByText('OVERVIEW-SENTENCE')).toBeNull()
    expect(screen.getByRole('button', { name: /AI 导读|AI walkthrough/ })).toBeTruthy()
  })
})

describe('RFC-239 legacy tab URL redirect', () => {
  test('worktree-diff / worktree-structure normalize to changes; junk drops', () => {
    expect(validateTaskDetailSearch({ tab: 'worktree-diff' })).toEqual({ tab: 'changes' })
    expect(validateTaskDetailSearch({ tab: 'worktree-structure' })).toEqual({ tab: 'changes' })
    expect(validateTaskDetailSearch({ tab: 'changes' })).toEqual({ tab: 'changes' })
    expect(validateTaskDetailSearch({ tab: 'bogus' })).toEqual({})
  })
})
