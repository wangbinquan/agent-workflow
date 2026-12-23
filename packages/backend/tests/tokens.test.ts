// P-4-05: the token fields of one opencode JSON event, in every shape it carries them in.
//
// What a run makes of them is in `runner.test.ts` ("the token totals of a run are the sum over its events").

import { describe, expect, test } from 'bun:test'
import { parseEvent } from '../src/modules/runtime-management/infrastructure/drivers/opencode/events'

/** The token delta of one event, read the way a run reads it: from its stdout line. */
const tokensOf = (event: Record<string, unknown>) => parseEvent(JSON.stringify(event))?.tokens

describe('the token delta of one opencode event', () => {
  test('top-level tokens object (snake_case)', () => {
    expect(
      tokensOf({
        type: 'step-finish',
        tokens: { input: 100, output: 50, cache_creation: 10, cache_read: 5 },
      }),
    ).toEqual({ input: 100, output: 50, cacheCreate: 10, cacheRead: 5 })
  })

  test('nested under part', () => {
    expect(
      tokensOf({ type: 'text', part: { type: 'text', tokens: { input: 20, output: 30 } } }),
    ).toEqual({ input: 20, output: 30, cacheCreate: 0, cacheRead: 0 })
  })

  test('Anthropic-style usage with snake_case (prompt_tokens / completion_tokens)', () => {
    expect(tokensOf({ usage: { prompt_tokens: 42, completion_tokens: 13 } })).toEqual({
      input: 42,
      output: 13,
      cacheCreate: 0,
      cacheRead: 0,
    })
  })

  test('top-level input_tokens / output_tokens (Bedrock-style)', () => {
    expect(tokensOf({ input_tokens: 5, output_tokens: 7 })).toEqual({
      input: 5,
      output: 7,
      cacheCreate: 0,
      cacheRead: 0,
    })
  })

  test('events without tokens are ignored', () => {
    expect(tokensOf({ type: 'tool_use', name: 'read' })).toBeUndefined()
    expect(tokensOf({})).toBeUndefined()
  })
})
