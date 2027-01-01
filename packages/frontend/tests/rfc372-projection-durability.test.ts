import { describe, expect, test } from 'vitest'
import {
  ClarifyQuestionSchema,
  clarifyAnswerBasis,
  type ClarifyAnswer,
} from '@agent-workflow/shared'
import {
  compressMindmapCategories,
  mindmapTopologyKey,
  projectClarifyMindmap,
  visibleMindmapNodes,
} from '../src/lib/clarify/mindmap/projection'
import { layoutMindmap } from '../src/lib/clarify/mindmap/layout'
import {
  createClarifyDraftDurabilityController,
  type ClarifyDraftSave,
} from '../src/lib/clarify/durability'
import { clarifyRound } from './helpers/clarifyDraftServer'
import {
  CLARIFY_ROUND_KEY,
  createMemoryRowStore,
  type MemoryRowStore,
} from './helpers/clarifyRowStore'

const question = (id: string, parentQuestionId?: string) =>
  ClarifyQuestionSchema.parse({
    id,
    title: `Question ${id}`,
    kind: 'single',
    options: ['A', 'B'],
    mindmap: { categoryPath: ['Scope'], parentQuestionId },
  })
const answer = (id: string): ClarifyAnswer => ({
  questionId: id,
  selectedOptionIndices: [0],
  selectedOptionLabels: [],
  customText: '',
})

/** A round with these drafts, all in the same version. */
const roundOf = (ids: string[], drafts: Record<string, ClarifyAnswer>, updatedAt: number) =>
  clarifyRound({
    questions: ids.map((id) => question(id)),
    draftAnswers: drafts,
    answerAttributions: Object.fromEntries(
      Object.keys(drafts).map((id) => [id, { userId: 'me', role: 'owner' as const, updatedAt }]),
    ),
  })

/** The draft queue on what `store` keeps. Nothing goes out before a case flushes it. */
function draftQueue(store: MemoryRowStore, send: (save: ClarifyDraftSave) => Promise<unknown>) {
  let ids = 0
  return createClarifyDraftDurabilityController({
    key: CLARIFY_ROUND_KEY,
    userId: 'me',
    now: () => 0,
    schedule: () => () => undefined,
    newId: () => `row-${(ids += 1)}`,
    send,
    read: () => store.read(CLARIFY_ROUND_KEY),
    change: (change) => store.change(CLARIFY_ROUND_KEY, change),
    fetchRound: () => null,
  })
}

describe('RFC-372 shared projection and original draft controller', () => {
  test('collapsed branches aggregate all descendants; parent confirmation alone cannot complete a branch', () => {
    const questions = [question('a'), question('b', 'a'), question('c', 'a')]
    const answers = {
      a: { ...answer('a'), confirmedBasis: clarifyAnswerBasis(questions[0]!, answer('a')) },
      b: answer('b'),
    }
    const nodes = projectClarifyMindmap(questions, answers, new Set(), 'Root')
    expect(nodes[0]?.counts).toEqual({ done: 1, needs_detail: 1, needs_confirmation: 1 })
    expect(nodes.find((n) => n.id === 'q:a')?.status).toBe('needs_detail')
    const visible = visibleMindmapNodes(nodes, new Set(['q:a']))
    expect(visible.some((n) => n.id === 'q:b')).toBe(false)
    expect(visible.find((n) => n.id === 'q:a')?.counts).toEqual(nodes[0]?.counts)
    expect(
      projectClarifyMindmap(questions, answers, new Set(['a', 'b', 'c']), 'Root')[0]?.status,
    ).toBe('done')
  })
  test('5000 questions, 300 siblings and depth 100 stay iterative and preserve counts', () => {
    const questions = Array.from({ length: 5000 }, (_, i) =>
      question(String(i), i > 0 && i < 100 ? String(i - 1) : i >= 100 && i < 400 ? '0' : undefined),
    )
    const nodes = projectClarifyMindmap(questions, {}, new Set(), 'Root')
    const layout = layoutMindmap(nodes, 'root')
    expect(nodes[0]?.counts.needs_detail).toBe(5000)
    expect(layout.nodes).toHaveLength(nodes.length)
    expect(new Set(layout.nodes.map((n) => n.id)).size).toBe(nodes.length)
  })
  test('new questions join the existing queue without losing edits; confirmation survives local/server persistence', async () => {
    const saves: ClarifyDraftSave[] = []
    const store = createMemoryRowStore()
    const controller = draftQueue(store, async (save) => {
      saves.push(save)
      return { updatedAt: 2000 }
    })
    controller.attach(
      roundOf(['a'], { a: answer('a') }, 1000),
      await store.read(CLARIFY_ROUND_KEY),
      new Set(),
    )
    const edited = { ...answer('a'), selectedOptionIndices: [1] }
    controller.edit('a', edited)
    controller.loadRound(roundOf(['a', 'b'], { a: answer('a') }, 1000))
    const b = { ...answer('b'), confirmedBasis: clarifyAnswerBasis(question('b'), answer('b')) }
    controller.edit('b', b)
    await controller.flushLocal()
    expect(store.rows(CLARIFY_ROUND_KEY).map((row) => row.answer)).toEqual([edited, b])
    const left = store.clone()

    await controller.flushServer()
    expect(controller.getStatus().kind).toBe('saved')
    expect(saves.map((save) => save.questionId)).toEqual(['a', 'b'])
    expect(saves[1]?.answer.confirmedBasis).toBe(b.confirmedBasis)

    // What this browser kept is recognised as the answers that the server has got by now.
    const again: ClarifyDraftSave[] = []
    const restored = draftQueue(left, async (save) => void again.push(save))
    restored.attach(
      roundOf(['a', 'b'], { a: edited, b }, 2000),
      await left.read(CLARIFY_ROUND_KEY),
      new Set(),
    )
    expect(restored.getStatus().kind).toBe('saved')
    expect(restored.question('b')?.answer.confirmedBasis).toBe(b.confirmedBasis)
    await controller.seal()
    await restored.seal()
    expect(again).toEqual([])
    expect(left.rows(CLARIFY_ROUND_KEY)).toEqual([])
  })
  test('follow-up flush rejects an unsaved server draft and can recover on retry', async () => {
    let fail = true
    const store = createMemoryRowStore()
    const controller = draftQueue(store, async () => {
      if (fail) throw new Error('offline')
      return { updatedAt: 2000 }
    })
    controller.attach(
      roundOf(['a'], { a: answer('a') }, 1000),
      await store.read(CLARIFY_ROUND_KEY),
      new Set(),
    )
    controller.edit('a', { ...answer('a'), selectedOptionIndices: [1] })
    await expect(controller.flushServer()).rejects.toThrow('offline')
    fail = false
    await controller.flushServer()
    await controller.flushLocal()
    expect(controller.getStatus().kind).toBe('saved')
    await controller.seal()
  })
})

// RFC-636 (design §4.6): the canvas used to be asked for a new layout on every pick,
// because the layout key contained the selected node. The key now says what there is to
// lay out, and nothing else.
describe('RFC-636 layout key', () => {
  const ask = (id: string, categoryPath: string[], parentQuestionId?: string) =>
    ClarifyQuestionSchema.parse({
      id,
      title: `Question ${id}`,
      kind: 'single',
      options: ['A', 'B'],
      mindmap: { categoryPath, ...(parentQuestionId ? { parentQuestionId } : {}) },
    })
  // "Scope" holds only "Data": on the canvas the two categories are one card.
  const questions = [ask('a', ['Scope', 'Data']), ask('b', ['Limits'])]
  const blank = (id: string): ClarifyAnswer => ({ ...answer(id), selectedOptionIndices: [] })
  const drawn = (
    answers: Record<string, ClarifyAnswer>,
    options: {
      selected?: string
      collapsed?: string[]
      title?: string
      items?: typeof questions
    } = {},
  ) =>
    compressMindmapCategories(
      visibleMindmapNodes(
        projectClarifyMindmap(
          options.items ?? questions,
          answers,
          new Set(),
          options.title ?? 'Root',
        ),
        new Set(options.collapsed ?? []),
      ),
      new Set([options.selected ?? 'root']),
    )
  const unanswered = { a: blank('a'), b: blank('b') }
  const key = mindmapTopologyKey(drawn(unanswered))

  test('it covers what the layout is asked with: the nodes, their parents and their order', () => {
    const node = (id: string, parentId: string | null, order: number) =>
      ({
        id,
        parentId,
        order,
        kind: parentId === null ? 'group' : 'question',
        title: id,
        status: 'needs_detail',
        counts: { done: 0, needs_detail: 1, needs_confirmation: 0 },
      }) as Parameters<typeof mindmapTopologyKey>[0][number]
    const [root, a, b] = [node('root', null, 0), node('a', 'root', 1), node('b', 'root', 2)]
    const flat = mindmapTopologyKey([root, a, b])
    // A value, not an identity: the same structure in new objects is the same key.
    expect(mindmapTopologyKey([{ ...root }, { ...a }, { ...b }])).toBe(flat)
    // What a card says is not part of it.
    expect(mindmapTopologyKey([root, { ...a, title: 'Another title', status: 'done' }, b])).toBe(
      flat,
    )
    // The same cards in the same sequence, but "b" hangs under "a" instead of beside it.
    expect(mindmapTopologyKey([root, a, { ...b, parentId: 'a' }])).not.toBe(flat)
    // The same cards under the same parent, in the other order.
    expect(mindmapTopologyKey([root, { ...a, order: 2 }, { ...b, order: 1 }])).not.toBe(flat)
    // One card fewer, one card that is another card.
    expect(mindmapTopologyKey([root, a])).not.toBe(flat)
    expect(mindmapTopologyKey([root, a, { ...b, id: 'c' }])).not.toBe(flat)
    // Names that run together are still different nodes.
    expect(mindmapTopologyKey([root, node('ab', 'c', 1)])).not.toBe(
      mindmapTopologyKey([root, node('a', 'bc', 1)]),
    )
  })

  test('answers, confirmations and titles do not change it', () => {
    const confirmed = {
      a: { ...answer('a'), confirmedBasis: clarifyAnswerBasis(questions[0]!, answer('a')) },
      b: answer('b'),
    }
    expect(mindmapTopologyKey(drawn(confirmed))).toBe(key)
    expect(mindmapTopologyKey(drawn(unanswered, { title: 'Another name' }))).toBe(key)
    // The same structure built again is the same key (it is a value, not an identity).
    expect(mindmapTopologyKey(drawn(unanswered))).toBe(key)
  })

  test('picking a question or the root does not change it', () => {
    for (const selected of ['root', 'q:a', 'q:b', 'g:["Limits"]', 'g:["Scope","Data"]'])
      expect(mindmapTopologyKey(drawn(unanswered, { selected })), selected).toBe(key)
  })

  test('a category that is split out of a merged card, a folded branch and a new question do', () => {
    // "Scope" is merged into "Scope / Data" until it is picked itself.
    const split = mindmapTopologyKey(drawn(unanswered, { selected: 'g:["Scope"]' }))
    expect(split).not.toBe(key)
    const folded = mindmapTopologyKey(drawn(unanswered, { collapsed: ['g:["Limits"]'] }))
    expect(folded).not.toBe(key)
    expect(folded).not.toBe(split)
    const grown = [...questions, ask('c', ['Limits'], 'b')]
    const more = mindmapTopologyKey(drawn({ ...unanswered, c: blank('c') }, { items: grown }))
    expect(new Set([key, split, folded, more]).size).toBe(4)
    // The same question hanging somewhere else is another layout as well.
    const moved = [...questions, ask('c', ['Scope', 'Data'], 'a')]
    expect(mindmapTopologyKey(drawn({ ...unanswered, c: blank('c') }, { items: moved }))).not.toBe(
      more,
    )
  })
})
