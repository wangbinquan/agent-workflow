// RFC-201 T3.2 — file selection no longer owns a lossy one-file buffer.  Every
// path is a route-owned staged scope, so switching files preserves edits and
// create/delete remain reversible until Save All.
//
// RFC-746 E — the last group: what the tree shows of the name a new file gets, of a clash, and of the clashes an older
// release stored.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import type { FileNode, SkillContent } from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SkillFileTree } from '../src/components/SkillFileTree'
import {
  createSkillCompositeDraft,
  editSkillFile,
  editSkillNewPath,
  receiveSkillFile,
  stageSkillFileCreate,
  stageSkillFileDelete,
  undoSkillFile,
  type SkillCompositeDraftState,
} from '../src/lib/skill-composite-draft'
import { setBaseUrl, setToken } from '../src/stores/auth'
import '../src/i18n'

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const FILES: FileNode[] = [
  { path: 'a.txt', type: 'file' },
  { path: 'b.txt', type: 'file' },
]

const INITIAL: SkillContent = {
  name: 'sk1',
  description: 'd',
  bodyMd: 'b',
  frontmatterExtra: {},
  token: 'TOK1',
}

function Harness() {
  const [selected, setSelected] = useState<string | null>(null)
  const [state, setState] = useState<SkillCompositeDraftState>(() =>
    createSkillCompositeDraft(INITIAL),
  )
  return (
    <SkillFileTree
      skillId="skill-1"
      selected={selected}
      onSelectedChange={setSelected}
      newPath={state.newPath.draft}
      onNewPathChange={(path) => setState((current) => editSkillNewPath(current, path))}
      fileScopes={state.files}
      onFileLoaded={(path, content, epoch) =>
        setState((current) => receiveSkillFile(current, path, content, epoch))
      }
      onFileChange={(path, content) => setState((current) => editSkillFile(current, path, content))}
      onStageCreate={(path) => setState((current) => stageSkillFileCreate(current, path))}
      onStageDelete={(path) => setState((current) => stageSkillFileDelete(current, path))}
      onUndo={(path) => setState((current) => undoSkillFile(current, path))}
    />
  )
}

function setup(files: readonly FileNode[] = FILES) {
  const calls: Array<{ url: string; method: string }> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ url, method })
    if (url.includes('/files')) return json(files)
    if (url.includes('/file')) {
      const path = new URL(url).searchParams.get('path')
      return json({ content: path === 'b.txt' ? 'beta' : 'alpha' })
    }
    return new Response('not found', { status: 404 })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  )
  return calls
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('RFC-201 controlled SkillFileTree', () => {
  test('switching paths preserves every staged draft without a discard dialog', async () => {
    setup()
    fireEvent.click(await screen.findByRole('button', { name: /a\.txt/i }))
    fireEvent.change(await screen.findByDisplayValue('alpha'), {
      target: { value: 'edited alpha' },
    })

    fireEvent.click(screen.getByRole('button', { name: /b\.txt/i }))
    expect(await screen.findByDisplayValue('beta')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /a\.txt/i }))
    expect(await screen.findByDisplayValue('edited alpha')).toBeTruthy()
    expect(screen.getAllByText(/edited · pending/i).length).toBeGreaterThan(0)
  })

  test('create and delete are staged, reversible, and send no write request', async () => {
    const calls = setup()
    const pathInput = await screen.findByTestId('skill-new-path')
    fireEvent.change(pathInput, { target: { value: 'new.md' } })
    fireEvent.click(screen.getByRole('button', { name: /add to changes/i }))
    await waitFor(() => {
      const editor = document.querySelector<HTMLTextAreaElement>('.file-tree__editor textarea')
      expect(editor).not.toBeNull()
      fireEvent.change(editor!, { target: { value: 'draft' } })
    })
    expect(screen.getAllByText(/new · pending/i).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: /undo pending change/i }))
    expect(screen.queryByRole('button', { name: /new\.md/i })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /b\.txt/i }))
    await screen.findByDisplayValue('beta')
    fireEvent.click(screen.getByRole('button', { name: /mark for deletion/i }))
    expect(await screen.findByText(/marked for deletion/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /undo pending change/i }))
    expect(await screen.findByDisplayValue('beta')).toBeTruthy()

    expect(calls.every((call) => call.method === 'GET')).toBe(true)
  })
})

describe('RFC-746 the names of files in the tree', () => {
  const TREE: FileNode[] = [
    { path: 'docs', type: 'dir' },
    { path: 'docs/a.md', type: 'file' },
    { path: 'notes.md', type: 'file' },
  ]
  const rows = () =>
    within(document.querySelector<HTMLElement>('.file-tree__list')!).queryAllByRole('button')
  const rowNames = () =>
    rows().map((row) => `${row.querySelector('.file-tree__icon')!.textContent} ${pathOf(row)}`)
  const pathOf = (row: HTMLElement) => row.querySelector('.file-tree__path')!.textContent
  /** The row of a file; a folder of the same name has one too, which cannot be chosen. */
  const fileRow = (path: string) =>
    rows().find((row) => pathOf(row) === path && !(row as HTMLButtonElement).disabled)!

  async function type(path: string) {
    await screen.findByRole('button', { name: /notes\.md/ })
    fireEvent.change(screen.getByTestId('skill-new-path'), { target: { value: path } })
  }
  const add = () => fireEvent.click(screen.getByRole('button', { name: /add to changes/i }))

  async function markDeleted(path: string) {
    await waitFor(() => expect(fileRow(path)).toBeDefined())
    fireEvent.click(fileRow(path))
    fireEvent.click(await screen.findByRole('button', { name: /mark for deletion/i }))
    await screen.findByText(/marked for deletion/i)
  }

  test('a name is shown as it will be stored, and stored like that', async () => {
    setup(TREE)
    await type('./docs//new.md')
    expect(screen.getByText('Will be stored as docs/new.md')).toBeTruthy()
    add()
    await waitFor(() => expect(rowNames()).toContain('· docs/new.md'))
    expect(rowNames()).toHaveLength(TREE.length + 1)
    expect(screen.queryByText(/will be stored as/i)).toBeNull()
  })

  test('nothing is said about a name that is stored as it is typed, or not at all', async () => {
    setup(TREE)
    for (const typed of ['docs/new.md', './docs/a.md', './SKILL.md', '../x.md', 'Notes.md']) {
      await type(typed)
      expect([typed, screen.queryByText(/will be stored as/i)]).toEqual([typed, null])
    }
  })

  test('a name that clashes is not staged; the reason stands at the box until it is typed anew', async () => {
    const calls = setup(TREE)
    const reasons: readonly (readonly [string, RegExp])[] = [
      ['docs', /"docs" clashes with "docs\/a\.md": one name cannot be both a file and a folder/],
      ['Notes.md', /"Notes\.md" differs from "notes\.md" only in upper\/lower case/],
      ['Docs/b.md', /"Docs" differs from "docs" only in upper\/lower case/],
      ['../x.md', /that file path is not allowed/i],
      ['notes.md', /already exists/i],
    ]
    for (const [typed, reason] of reasons) {
      await type(typed)
      expect(screen.queryByRole('alert')).toBeNull()
      add()
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toMatch(reason)
      const box = screen.getByTestId('skill-new-path')
      expect(box.getAttribute('aria-invalid')).toBe('true')
      expect(box.getAttribute('aria-describedby')).toBe(alert.id)
      expect(rowNames()).toEqual(['▸ docs', '· docs/a.md', '· notes.md'])
    }
    // What a path may look like is said only where the path itself is at fault.
    await type('../x.md')
    add()
    expect(screen.getByText(/no "\.\.", no leading "\/" or drive letter/)).toBeTruthy()
    await type('docs')
    add()
    expect(screen.queryByText(/drive letter/)).toBeNull()
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
  })

  test('a file marked for deletion makes room for another, and cannot come back while that one is there', async () => {
    setup(TREE)
    await markDeleted('docs/a.md')
    await type('docs')
    add()
    await waitFor(() => expect(fileRow('docs')).toBeDefined())

    fireEvent.click(fileRow('docs/a.md'))
    const undo = await screen.findByRole('button', { name: /undo pending change/i })
    expect((undo as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/"docs" clashes with "docs\/a\.md"/)

    fireEvent.click(fileRow('docs'))
    fireEvent.click(await screen.findByRole('button', { name: /undo pending change/i }))
    await waitFor(() => expect(fileRow('docs')).toBeUndefined())
    fireEvent.click(fileRow('docs/a.md'))
    const undoAgain = await screen.findByRole('button', { name: /undo pending change/i })
    expect((undoAgain as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // The two used to share one row, and the folder took it: the file could be neither read nor deleted.
  test('a file and a folder of one name each have a row, and only the file is marked', async () => {
    setup([
      { path: 'docs', type: 'dir' },
      { path: 'docs', type: 'file' },
      { path: 'docs/a.md', type: 'file' },
    ])
    await waitFor(() => expect(rowNames()).toEqual(['· docs', '▸ docs', '· docs/a.md']))
    await markDeleted('docs')
    const marked = rows().filter((row) => /delete · pending/i.test(row.textContent ?? ''))
    expect(marked).toEqual([fileRow('docs')])
    // The clash was there before, so it does not keep the file from coming back.
    const undo = screen.getByRole('button', { name: /undo pending change/i })
    expect((undo as HTMLButtonElement).disabled).toBe(false)
  })
})
