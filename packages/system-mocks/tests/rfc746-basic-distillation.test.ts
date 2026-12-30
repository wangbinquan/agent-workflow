// RFC-746 — the basic stub runtime can answer a distillation with candidates.
//
// Why this test exists: the browser test of the comparison (e2e/rfc319-memory-panels.spec.ts, MEM-11)
// needs a candidate that a distillation made, reference included. The event says what to answer and
// names the memory by its title; the id must come from the list in the prompt, as it does with a
// model. A stub that had the id from the test would answer the same if the list were gone.
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

const dispatcher = resolve(import.meta.dir, '../src/runtime/dispatch.ts')

const candidate = {
  scopeType: 'global',
  scopeId: null,
  title: 'Merge, do not rebase',
  bodyMd: 'Merge main into a shared branch.',
  action: 'conflict_with',
}

/** The parts of the product's prompt that the stub reads, in the product's order. */
function prompt(event: string): string {
  return [
    '# Source events to distill',
    '',
    '## Task feedback notes',
    '### feedback:fb-1',
    event,
    '',
    '# Currently-approved memories (do not duplicate)',
    '## scope=global/null (tags: git)',
    '- [mem-1] Another one — with some text',
    '- [mem-2] Rebase before you push — always',
    '',
    '# Instructions',
    '<workflow-output nonce="distill-fixture">',
    '  <port name="candidates">...</port>',
    '</workflow-output>',
  ].join('\n')
}

async function answer(event: string): Promise<string> {
  const child = Bun.spawn({
    cmd: [process.execPath, dispatcher, 'run', '--format', 'json', '--', prompt(event)],
    env: { ...process.env, AW_STUB_MODE: 'basic', STUB_OPENCODE_USAGE: undefined },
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
  return (JSON.parse(output) as { part: { text: string } }).part.text
}

const candidatesOf = (reply: string): unknown =>
  JSON.parse(/<port name="candidates">(.*)<\/port>/.exec(reply)?.[1] ?? 'null')

test('the id of the memory that a candidate names comes from the list in the prompt', async () => {
  const asked = [
    { ...candidate, about: 'Rebase before you push' },
    { ...candidate, about: 'A title that is not in the list' },
  ]
  const reply = await answer(`RFC746-DISTILL ${JSON.stringify(asked)}`)
  expect(reply).toContain('nonce="distill-fixture"')
  expect(candidatesOf(reply)).toEqual({
    candidates: [
      { ...candidate, referenceMemoryId: 'mem-2' },
      { ...candidate, referenceMemoryId: null },
    ],
  })
})

test('an event can ask for no candidate at all; one that asks for nothing gets the usual reply', async () => {
  expect(candidatesOf(await answer('RFC746-DISTILL []'))).toEqual({ candidates: [] })
  expect(await answer('Please keep the summary short.')).not.toContain('name="candidates"')
})
