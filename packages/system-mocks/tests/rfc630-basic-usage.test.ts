// RFC-630 — the basic stub runtime can report what a run used.
//
// Why this test exists: the end-to-end spec of the observation page adds costs up level by level
// ("钱花在哪"). With a stub that reports no usage every cost on the page is ¥0.00 and those sums
// compare zeros (found by the implementation gate, 2026-11-28). `STUB_OPENCODE_USAGE=1` makes the
// basic mode follow its reply with one `step_finish` event whose tokens sit under `part.tokens` —
// the only path the OpenCode usage meter reads. Unset, stdout must stay what it always was: the
// RFC-254 differential test compares it byte for byte with the shell original.
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

const dispatcher = resolve(import.meta.dir, '../src/runtime/dispatch.ts')
const PROMPT = 'Summarize 订单导出 for the reviewer.\n<workflow-output nonce="usage-fixture">'

async function lines(usage: string | undefined): Promise<unknown[]> {
  const env = { ...process.env, AW_STUB_MODE: 'basic', STUB_OPENCODE_USAGE: usage }
  const child = Bun.spawn({
    cmd: [process.execPath, dispatcher, 'run', '--format', 'json', '--', PROMPT],
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(errors).toBe('')
  expect(code).toBe(0)
  return output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown)
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength

test('without the variable the reply is the only event', async () => {
  for (const value of [undefined, '', '0']) {
    const events = await lines(value)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'text', part: { type: 'text' } })
  }
})

test('with STUB_OPENCODE_USAGE=1 the reply is followed by its usage, under part.tokens', async () => {
  const [plain] = await lines(undefined)
  const events = await lines('1')
  expect(events).toHaveLength(2)
  // The reply itself is unchanged.
  expect(events[0]).toEqual(plain)
  const reply = (events[0] as { part: { text: string } }).part.text
  expect(reply).toContain('nonce="usage-fixture"')
  expect(events[1]).toEqual({
    type: 'step_finish',
    timestamp: 0,
    part: {
      type: 'step-finish',
      tokens: {
        // Fixed for one prompt, different between prompts: the bytes of what went in and out.
        input: bytes(PROMPT),
        output: bytes(reply),
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    },
  })
  // Multi-byte text counts in bytes, not in characters.
  expect(bytes(PROMPT)).toBeGreaterThan(PROMPT.length)
})
