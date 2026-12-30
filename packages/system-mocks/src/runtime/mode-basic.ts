// RFC-254 T28b — `basic` mode: the port of `stub-opencode.sh`.
//
// Behaviour is byte-for-byte the shell script's, including the deliberately
// non-semver version string (a telemetry-normalisation case depends on it).

import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  emitPromptForContractTest,
  emitTextEvent,
  envelope,
  parseInvocation,
  requireOutputOpen,
  writeInventoryIfRequested,
} from './skeleton'

const NAME = 'stub-opencode'

/** Byte-identical to the heredoc the shell stub wrote. */
const INVENTORY = `{
  "schemaVersion": 1,
  "capturedAt": 1700000000000,
  "agents": [
    {"name": "e2e-stub-coder", "mode": "primary", "modelProviderId": "anthropic", "modelId": "claude-opus-4-7", "readonly": true, "source": "inline"}
  ],
  "skills": [
    {"name": "fixture-skill", "source": "managed", "path": "/tmp/skills/fixture-skill", "description": "stub e2e skill"}
  ],
  "mcps": [
    {"name": "fixture-mcp-ok", "type": "local", "status": "connected", "hint": null},
    {"name": "fixture-mcp-warn", "type": "remote", "status": "needs_auth", "hint": "token missing"}
  ],
  "plugins": [
    {"specifier": "file:///tmp/plugins/aw-inventory-dump.mjs", "source": "inline"}
  ]
}
`

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength

/**
 * RFC-630 — the reply, and on request what it used.
 *
 * With `STUB_OPENCODE_USAGE=1` the reply is followed by one `step_finish` event in OpenCode's own
 * shape: the tokens sit under `part.tokens`, the only path the run-observation usage meter reads
 * (packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/usage.ts), so a
 * run becomes a call with usage that a price applies to, instead of an unreported one. The counts
 * are the UTF-8 bytes of the prompt (input) and of the reply (output): fixed for one prompt and
 * different between agents and tasks. No session id is sent, so no native store is read after it.
 *
 * Unset, stdout stays byte-identical to the shell original (rfc254-stub-differential.test.ts).
 */
function reply(prompt: string, text: string): never {
  emitTextEvent(text)
  if (process.env.STUB_OPENCODE_USAGE === '1') {
    const tokens = {
      input: utf8Bytes(prompt),
      output: utf8Bytes(text),
      reasoning: 0,
      cache: { read: 0, write: 0 },
    }
    const event = { type: 'step_finish', timestamp: 0, part: { type: 'step-finish', tokens } }
    process.stdout.write(`${JSON.stringify(event)}\n`)
  }
  process.exit(0)
}

export function run(argv: readonly string[]): void {
  const call = parseInvocation(argv, NAME)
  if (call.kind === 'version') {
    process.stdout.write('stub-opencode custom-build\n')
    process.exit(0)
  }
  emitPromptForContractTest(call.prompt)
  // Two real, archived review comments seed a process theme. Return only
  // the analysis format; observation resolves their original unit IDs.
  if (
    call.prompt.includes('## source: review') &&
    call.prompt.includes('[r1] RFC702-NOTIFICATION') &&
    call.prompt.includes('[r2] RFC702-NOTIFICATION')
  ) {
    reply(
      call.prompt,
      JSON.stringify({
        groups: [
          {
            source: 'review',
            themes: [
              {
                name: 'Duplicate delivery keys',
                itemIds: ['r1', 'r2'],
                advice: 'Compare delivery count',
              },
            ],
          },
        ],
      }),
    )
  }
  if (call.prompt.includes('RFC702-NOTIFICATION') && call.prompt.includes('"excerpt"')) {
    reply(
      call.prompt,
      JSON.stringify({ expected: 'Agent draft only', counterexample: 'collision case' }),
    )
  }
  const open = requireOutputOpen(call.prompt, NAME)
  if (
    call.prompt.includes('name="reviewResult"') &&
    call.prompt.includes('RFC703-REVIEW-FIXTURE')
  ) {
    const sampleId = Array.from(call.prompt.matchAll(/"sampleId"\s*:\s*"([^"]+)"/gu)).at(-1)?.[1]
    if (!sampleId || call.prompt.includes('ORACLE-ONLY-MARKER'))
      throw new Error('invalid isolated review input')
    // The isolated evaluation fixture asks the real task duration enforcer
    // to cancel a single model call. A retry reuses the paired sample id.
    const delay = process.env.STUB_OPENCODE_REVIEW_DELAY_ONCE_DIR
    if (delay && call.prompt.includes('RFC703-WAIT-ONCE') && /^[a-f0-9]{64}$/u.test(sampleId)) {
      const marker = join(delay, sampleId)
      if (!existsSync(marker)) {
        writeFileSync(marker, 'waiting')
        Bun.sleepSync(90000)
      }
    }
    const bad =
      call.prompt.includes('notifications-missing') || call.prompt.includes('RFC703-EXTRA')
    const observed = {
      schemaVersion: 1,
      sampleId,
      status: 'completed',
      actual: bad ? 'sent one' : 'sent both',
      findings: bad ? [{ id: 'collision', text: 'Second subscriber never notified' }] : [],
      checks: [{ id: 'delivery', passed: !bad, observation: bad ? '1 delivery' : '2 deliveries' }],
      artifacts: [],
    }
    reply(call.prompt, envelope(open, [['reviewResult', JSON.stringify(observed)]]))
  }

  // RFC-746 — a distillation whose event spells out the candidates to answer with. Each names by its
  // title the memory it is about; the id is copied from where a model has it from, the list of
  // approved memories in the prompt.
  const asked = /RFC746-DISTILL (\[.*\])/u.exec(call.prompt)?.[1]
  if (asked !== undefined && call.prompt.includes('name="candidates"')) {
    const listed = Array.from(call.prompt.matchAll(/^- \[([^\]]+)\] (.+?) — /gmu))
    const candidates = (JSON.parse(asked) as Array<{ about: string }>).map(
      ({ about, ...candidate }) => ({
        ...candidate,
        referenceMemoryId: listed.find((line) => line[2] === about)?.[1] ?? null,
      }),
    )
    reply(call.prompt, envelope(open, [['candidates', JSON.stringify({ candidates })]]))
  }

  // RFC-187 T11 (audit TRAP-3) — be WORKGROUP-AWARE.
  //
  // A workgroup host run is fed the wg protocol block and projected onto wg_*
  // ports only, so the fixed "answer" envelope below would parse to ZERO
  // declared ports, fail the turn, and end the group task `failed` — while the
  // Playwright spec still "passed". That is exactly how production once ran ten
  // tasks with zero done and no red test.
  //
  // The role is detected from the protocol block's own port DECLARATIONS
  // (`<port name="wg_decision">`) rather than a bare token: a leader's ledger
  // quotes member results and would otherwise be misread.
  if (call.prompt.includes('name="wg_decision"')) {
    // Leader: close the group immediately (empty assignments = no new work).
    reply(
      call.prompt,
      envelope(open, [
        ['wg_assignments', '[]'],
        ['wg_decision', '{"action":"done","summary":"stub e2e leader done"}'],
      ]),
    )
  }
  if (call.prompt.includes('name="wg_task_results"')) {
    // RFC-215 fc TASK-BATCH run: one entry per Task number (1..N). Matched
    // BEFORE wg_result so the batch protocol's prose mention of wg_result can
    // never shadow this branch.
    // LAST match, like the shell's `sed 's/.*batch of \([0-9]*\).*/\1/'` whose
    // greedy prefix reached the final occurrence. A retry turn can legitimately
    // carry two: `prompts.ts` renders `## Your assignments (batch of N)` and
    // `freeCollab.ts` quotes `batch of N task(s) for @X failed` into the
    // blackboard above it — the same "prompt quotes upstream content" hazard the
    // nonce and the wg_result branch already guard for.
    const batch = [...call.prompt.matchAll(/batch of (\d+)/g)].at(-1)
    const n = batch === undefined ? 1 : Number(batch[1])
    const entries = Array.from(
      { length: n },
      (_, i) => `{"task":${i + 1},"summary":"stub e2e batch task ${i + 1} done"}`,
    ).join(',')
    reply(
      call.prompt,
      envelope(open, [
        ['wg_task_results', `[${entries}]`],
        ['wg_tasks_add', '[]'],
      ]),
    )
  }
  if (call.prompt.includes('name="wg_result"')) {
    // lw worker / fc message turn: report done, add no follow-up tasks
    // (wg_tasks_add is fc-only; a worker never declares it, so the projection
    // just drops it).
    reply(
      call.prompt,
      envelope(open, [
        ['wg_result', '{"summary":"stub e2e member result"}'],
        ['wg_tasks_add', '[]'],
      ]),
    )
  }

  writeInventoryIfRequested(INVENTORY)
  reply(call.prompt, envelope(open, [['answer', 'stub e2e output']]))
}
