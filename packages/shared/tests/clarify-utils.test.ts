// RFC-023 — pure-function helpers for the clarify node (envelope parsing,
// prompt block rendering, deterministic answer synthesis, definition-level
// edge helpers). Locks behaviour referenced by plan.md T2 §B3 + design.md §4.

import { describe, expect, test } from 'bun:test'

import {
  agentHasClarifyChannel,
  buildClarifyEdges,
  CLARIFY_INPUT_PORT_NAME,
  CLARIFY_OUTPUT_PORT_NAME,
  CLARIFY_RESPONSE_TARGET_PORT_NAME,
  CLARIFY_SOURCE_PORT_NAME,
  findClarifyNodeForAgent,
  parseClarifyEnvelopeBody,
  renderClarifyDirectiveTrailer,
  summariseClarifyAnswer,
} from '../src/index'

describe('parseClarifyEnvelopeBody — happy + truncation', () => {
  test('parses a well-formed 2-question body', () => {
    const r = parseClarifyEnvelopeBody(
      JSON.stringify({
        questions: [
          {
            id: 'q1',
            title: 'Which DB?',
            kind: 'single',
            recommended: true,
            options: ['Postgres', 'MySQL'],
          },
          { id: 'q2', title: 'Lang?', kind: 'multi', options: ['Py', 'TS'] },
        ],
      }),
    )
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
    expect(r.body?.questions.length).toBe(2)
    expect(r.body?.questions[0]?.recommended).toBe(true)
  })

  test('truncates > 5 questions with a non-fatal warning', () => {
    const r = parseClarifyEnvelopeBody(
      JSON.stringify({
        questions: Array.from({ length: 7 }, (_, i) => ({
          id: `q${i}`,
          title: 'x',
          kind: 'single',
          options: ['a', 'b'],
        })),
      }),
    )
    expect(r.errors).toEqual([])
    expect(r.warnings[0]?.code).toBe('clarify-questions-too-many')
    expect(r.body?.questions.length).toBe(5)
  })

  test('truncates > 4 options per question with a warning', () => {
    const r = parseClarifyEnvelopeBody(
      JSON.stringify({
        questions: [
          {
            id: 'q1',
            title: 'x',
            kind: 'single',
            options: ['a', 'b', 'c', 'd', 'e'],
          },
        ],
      }),
    )
    expect(r.errors).toEqual([])
    expect(r.warnings[0]?.code).toBe('clarify-options-too-many')
    expect(r.body?.questions[0]?.options.length).toBe(4)
  })

  // RFC-746 D: a question is kept in several places, and whoever answers can neither see nor delete the character. It is
  // replaced before anything looks at the body, so every place gets the same text.
  test('a NUL or half a character is replaced in every text of a question, its id and its options', () => {
    const bad = `a\0b ${'\u{1f600}'.slice(0, 1)}`
    const good = 'a\ufffdb \ufffd'
    const r = parseClarifyEnvelopeBody(
      JSON.stringify({
        questions: [
          {
            id: bad,
            title: bad,
            kind: 'single',
            options: [
              { label: bad, description: bad, recommended: true, recommendationReason: bad },
              { label: 'plain', description: '', recommended: false, recommendationReason: '' },
            ],
          },
        ],
      }),
    )
    expect(r.errors).toEqual([])
    expect(r.body?.questions[0]).toMatchObject({
      id: good,
      title: good,
      options: [{ label: good, description: good, recommendationReason: good }, { label: 'plain' }],
    })
    expect(JSON.stringify(r.body)).not.toContain('\\u0000')
  })

  test('a mindmap keeps its shape: categories and parents are replaced together with the ids they name', () => {
    const question = (id: string, parentQuestionId?: string) => ({
      id,
      title: 'x',
      kind: 'single',
      options: ['a', 'b'],
      mindmap: { categoryPath: ['Data\0'], ...(parentQuestionId ? { parentQuestionId } : {}) },
    })
    const parsed = parseClarifyEnvelopeBody(
      JSON.stringify({ questions: [question('root\0'), question('child', 'root\0')] }),
      { mindmap: true },
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.body?.questions.map((q) => [q.id, q.mindmap])).toEqual([
      ['root\ufffd', { categoryPath: ['Data\ufffd'] }],
      ['child', { categoryPath: ['Data\ufffd'], parentQuestionId: 'root\ufffd' }],
    ])

    // Replaced after the check, two ids that end up the same would both be kept, and one answer would hide the other.
    const twice = parseClarifyEnvelopeBody(
      JSON.stringify({ questions: [question('q\0'), question('q\ufffd')] }),
      { mindmap: true },
    )
    expect(twice.errors).toEqual([
      { code: 'clarify-questions-malformed', detail: 'duplicate question id: q\ufffd' },
    ])
  })

  test('rejects options < 2 with clarify-options-too-few', () => {
    const r = parseClarifyEnvelopeBody(
      JSON.stringify({
        questions: [{ id: 'q1', title: 'x', kind: 'single', options: ['only'] }],
      }),
    )
    expect(r.body).toBe(null)
    expect(r.errors.some((e) => e.code === 'clarify-options-too-few')).toBe(true)
  })

  test('rejects malformed JSON with clarify-questions-malformed', () => {
    const r = parseClarifyEnvelopeBody('not-json')
    expect(r.body).toBe(null)
    expect(r.errors[0]?.code).toBe('clarify-questions-malformed')
  })
})

const optAB = [
  { label: 'A', description: '', recommended: false, recommendationReason: '' },
  { label: 'B', description: '', recommended: false, recommendationReason: '' },
]
const optABC = [
  { label: 'A', description: '', recommended: false, recommendationReason: '' },
  { label: 'B', description: '', recommended: false, recommendationReason: '' },
  { label: 'C', description: '', recommended: false, recommendationReason: '' },
]

describe('summariseClarifyAnswer — 5 cases', () => {
  const single = {
    id: 'q',
    title: 't',
    kind: 'single' as const,
    recommended: false,
    options: optAB,
  }
  const multi = {
    id: 'q',
    title: 't',
    kind: 'multi' as const,
    recommended: false,
    options: optABC,
  }

  test('single + selected = "User chose"', () => {
    expect(
      summariseClarifyAnswer(single, {
        questionId: 'q',
        selectedOptionIndices: [0],
        selectedOptionLabels: ['A'],
        customText: '',
      }),
    ).toBe('User chose: "A"')
  })

  test('single + custom only = "User chose custom answer"', () => {
    expect(
      summariseClarifyAnswer(single, {
        questionId: 'q',
        selectedOptionIndices: [],
        selectedOptionLabels: [],
        customText: 'Redis',
      }),
    ).toBe('User chose custom answer: "Redis"')
  })

  test('multi + labels = "User selected"', () => {
    expect(
      summariseClarifyAnswer(multi, {
        questionId: 'q',
        selectedOptionIndices: [0, 1],
        selectedOptionLabels: ['A', 'B'],
        customText: '',
      }),
    ).toBe('User selected: "A", "B"')
  })

  test('multi + labels + custom = additional note', () => {
    expect(
      summariseClarifyAnswer(multi, {
        questionId: 'q',
        selectedOptionIndices: [0],
        selectedOptionLabels: ['A'],
        customText: 'plus C',
      }),
    ).toBe('User selected: "A" with additional note: "plus C"')
  })

  test('empty selection + empty custom = no-answer line', () => {
    expect(
      summariseClarifyAnswer(multi, {
        questionId: 'q',
        selectedOptionIndices: [],
        selectedOptionLabels: [],
        customText: '',
      }),
    ).toBe('User did not answer this question.')
  })
})

// RFC-023 directive iteration: locks the exact wording the asking agent
// reads in its next-round prompt for each directive. Changing the phrasing
// is a contract break with already-running agents mid-task — keep the
// English sentences load-bearing here so a future refactor can't silently
// soften the "STOP CLARIFYING" instruction.
describe('renderClarifyDirectiveTrailer directive (RFC-023 iter)', () => {
  // RFC-100 lock: the stop trailer releases the agent from ask-back mode, then
  // demands output. Locking its exact wording protects against accidental edits
  // bleeding into the hard-stop directive.
  test('RFC-100: stop trailer wording locked verbatim', () => {
    const trailer = renderClarifyDirectiveTrailer('stop')
    expect(trailer).toBe(
      [
        '### User directive: STOP CLARIFYING',
        '- The user has ended clarification. You are now RELEASED from ask-back mode — do NOT emit another <workflow-clarify> envelope.',
        '- Produce your final <workflow-output> reply now using the answers above. If any detail is still ambiguous, make your best informed call based on the answers and proceed.',
      ].join('\n'),
    )
  })
})

describe('agentHasClarifyChannel / findClarifyNodeForAgent / buildClarifyEdges', () => {
  test('detects channel + finds the linked clarify node id', () => {
    const def = {
      $schema_version: 3 as const,
      inputs: [],
      nodes: [],
      edges: buildClarifyEdges('agent_1', 'clarify_1'),
    }
    expect(agentHasClarifyChannel(def, 'agent_1')).toBe(true)
    expect(agentHasClarifyChannel(def, 'agent_2')).toBe(false)
    expect(findClarifyNodeForAgent(def, 'agent_1')).toBe('clarify_1')
    // verify two edges shape
    expect(def.edges).toHaveLength(2)
    expect(def.edges[0]?.source.portName).toBe(CLARIFY_SOURCE_PORT_NAME)
    expect(def.edges[0]?.target.portName).toBe(CLARIFY_INPUT_PORT_NAME)
    expect(def.edges[1]?.source.portName).toBe(CLARIFY_OUTPUT_PORT_NAME)
    expect(def.edges[1]?.target.portName).toBe(CLARIFY_RESPONSE_TARGET_PORT_NAME)
  })
})
