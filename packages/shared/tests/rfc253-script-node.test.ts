// RFC-253 — the script node's pure oracles.
//
// These lock the decisions the design gate forced into their current shape, so
// a future refactor that quietly reverts one goes red with a named reason:
//   - the sensitive projection must cover INBOUND EDGES and WRAPPER PLACEMENT,
//     not just the node's own fields (design-gate P1): rewiring a script's
//     inputs or dropping it into a 50-iteration loop changes what the host
//     executes without touching a byte of the body;
//   - dependency grammars are PER LANGUAGE and pins are exact (F10 / P1);
//   - a spilled port value must never also be present inline (a truncated
//     half-value read as if whole is worse than an absent one).

import { describe, expect, test } from 'bun:test'
import {
  declaredScriptOutputs,
  normalizeScriptDependencies,
  planScriptPortEnv,
  scriptDependencyIssue,
  scriptEnvSuffix,
  scriptOutputMode,
  scriptPortEnvCollisions,
  scriptReservedEnvKeyIssue,
  ScriptNodeSchema,
  serializeScriptDepsEnvKeyV1,
  serializeScriptSensitiveProjectionV1,
  SCRIPT_ENV_INLINE_LIMIT,
  SCRIPT_ENV_TOTAL_LIMIT,
  buildScriptEnvelopeSnippet,
  buildScriptInputSnippet,
  scriptPortNameUnquotable,
  type WorkflowDefinition,
  type WorkflowNode,
} from '../src/index'

function scriptNode(extra: Record<string, unknown> = {}): WorkflowNode {
  return {
    id: 's1',
    kind: 'script',
    language: 'python',
    script: 'print(1)',
    ...extra,
  } as WorkflowNode
}

function defWith(
  nodes: WorkflowNode[],
  edges: WorkflowDefinition['edges'] = [],
): WorkflowDefinition {
  return { $schema_version: 4, inputs: [], nodes, edges }
}

describe('port → environment variable mapping', () => {
  test('folds to a POSIX identifier and prefixes a digit-leading name', () => {
    expect(scriptEnvSuffix('report')).toBe('REPORT')
    expect(scriptEnvSuffix('my-port.v2')).toBe('MY_PORT_V2')
    expect(scriptEnvSuffix('2nd')).toBe('_2ND')
  })

  test('collisions are detected so the validator can reject them at save time', () => {
    expect(scriptPortEnvCollisions(['my-port', 'my_port'])).toEqual([
      { suffix: 'MY_PORT', portNames: ['my-port', 'my_port'] },
    ])
    expect(scriptPortEnvCollisions(['a', 'b'])).toEqual([])
  })

  test('a value past the single-value ceiling spills and is NOT also inline', () => {
    const big = 'x'.repeat(SCRIPT_ENV_INLINE_LIMIT + 1)
    const plan = planScriptPortEnv({ small: 'ok', big })
    expect(plan.inline.AW_PORT_SMALL).toBe('ok')
    expect(plan.inline.AW_PORT_BIG).toBeUndefined()
    expect(plan.spilled).toEqual([{ portName: 'big', envName: 'AW_PORT_FILE_BIG', value: big }])
  })

  test('the aggregate ceiling spills later values once the budget is spent', () => {
    // Three values that each fit alone but together exceed the total budget.
    const chunk = 'y'.repeat(SCRIPT_ENV_INLINE_LIMIT)
    const count = Math.ceil(SCRIPT_ENV_TOTAL_LIMIT / SCRIPT_ENV_INLINE_LIMIT) + 1
    const inputs: Record<string, string> = {}
    for (let i = 0; i < count; i++) inputs[`p${String(i).padStart(2, '0')}`] = chunk
    const plan = planScriptPortEnv(inputs)
    expect(plan.spilled.length).toBeGreaterThan(0)
    expect(Object.keys(plan.inline).length).toBeLessThan(count)
    // Deterministic: the same inputs always split the same way, so "did my
    // value spill?" has a stable answer.
    expect(planScriptPortEnv(inputs)).toEqual(plan)
  })

  test('RFC-746: a value with a NUL is handed over as a file, whatever its size', () => {
    // No environment variable can hold the character, and the script would not start at all.
    const plan = planScriptPortEnv({ before: 'ok', port: 'a\0b', after: 'ok' })
    expect(plan.inline).toEqual({ AW_PORT_BEFORE: 'ok', AW_PORT_AFTER: 'ok' })
    expect(plan.spilled).toEqual([
      { portName: 'port', envName: 'AW_PORT_FILE_PORT', value: 'a\0b' },
    ])
  })

  test('multi-byte characters are counted as UTF-8 bytes, not code units', () => {
    // 2 bytes per char in UTF-8, so half the ceiling in chars still fits.
    const half = 'é'.repeat(SCRIPT_ENV_INLINE_LIMIT / 2 - 1)
    expect(planScriptPortEnv({ p: half }).spilled).toEqual([])
    const over = 'é'.repeat(SCRIPT_ENV_INLINE_LIMIT / 2 + 8)
    expect(planScriptPortEnv({ p: over }).spilled.length).toBe(1)
  })
})

describe('output shape', () => {
  test('no declared ports ⇒ single-port mode with the fixed stdout outlet', () => {
    expect(scriptOutputMode(scriptNode())).toBe('single')
    expect(declaredScriptOutputs(scriptNode())).toEqual([{ name: 'stdout' }])
  })

  test('declared ports ⇒ envelope mode, deduped for stable rendering', () => {
    const node = scriptNode({
      outputs: [{ name: 'files', kind: 'list<string>' }, { name: 'files' }, { name: 'summary' }],
    })
    expect(scriptOutputMode(node)).toBe('envelope')
    expect(declaredScriptOutputs(node)).toEqual([
      { name: 'files', kind: 'list<string>' },
      { name: 'summary' },
    ])
  })
})

describe('dependency specs', () => {
  test('accepts exact pins in each language grammar', () => {
    expect(scriptDependencyIssue('python', 'requests==2.32.3')).toBeNull()
    expect(scriptDependencyIssue('python', 'pandas[performance]==2.2.2')).toBeNull()
    expect(scriptDependencyIssue('node', 'lodash@4.17.21')).toBeNull()
    expect(scriptDependencyIssue('node', '@scope/pkg@1.2.3')).toBeNull()
  })

  test('rejects unpinned specs with a message that says what to do', () => {
    for (const [lang, spec] of [
      ['python', 'requests'],
      ['python', 'requests>=2.0'],
      ['node', 'lodash'],
      ['node', 'lodash@^4'],
    ] as const) {
      expect(scriptDependencyIssue(lang, spec)).toContain('exact version')
    }
  })

  test('rejects every shape that would fetch code from somewhere else', () => {
    for (const spec of [
      '-r requirements.txt',
      '--index-url=https://evil.test/simple',
      'git+https://evil.test/pkg.git',
      '../../etc/passwd',
      'pkg; rm -rf /',
      'requests==2.32.3 ; sys_platform == "linux"',
    ]) {
      expect(scriptDependencyIssue('python', spec)).not.toBeNull()
    }
  })

  test('bash cannot declare dependencies at all', () => {
    expect(scriptDependencyIssue('bash', 'anything==1.0')).not.toBeNull()
  })

  test('the environment key is order- and duplicate-insensitive but version-sensitive', () => {
    const base = {
      language: 'python' as const,
      interpreterPath: '/usr/bin/python3',
      interpreterVersion: 'Python 3.12.1',
    }
    const a = serializeScriptDepsEnvKeyV1({ ...base, specs: ['b==2', 'a==1', 'a==1'] })
    const b = serializeScriptDepsEnvKeyV1({ ...base, specs: ['a==1', 'b==2'] })
    expect(a).toBe(b)
    const other = serializeScriptDepsEnvKeyV1({
      ...base,
      interpreterVersion: 'Python 3.13.0',
      specs: ['a==1', 'b==2'],
    })
    expect(other).not.toBe(a)
    expect(normalizeScriptDependencies([' b==2 ', 'a==1', 'a==1'])).toEqual(['a==1', 'b==2'])
  })
})

describe('reserved environment keys', () => {
  test('refuses product-owned and pre-execution loader keys', () => {
    for (const key of ['PWD', 'PYTHONPATH', 'NODE_OPTIONS']) {
      expect(scriptReservedEnvKeyIssue(key)).not.toBeNull()
    }
    expect(scriptReservedEnvKeyIssue('AW_PORT_X')).not.toBeNull()
    expect(scriptReservedEnvKeyIssue('GIT_AUTHOR_NAME')).not.toBeNull()
  })

  test('ordinary keys pass', () => {
    expect(scriptReservedEnvKeyIssue('API_TOKEN')).toBeNull()
    expect(scriptReservedEnvKeyIssue('MY_SETTING')).toBeNull()
    expect(scriptReservedEnvKeyIssue('PATH')).toBeNull()
    expect(scriptReservedEnvKeyIssue('HOME')).toBeNull()
    expect(scriptReservedEnvKeyIssue('TMPDIR')).toBeNull()
  })
})

describe('sensitive projection (the scripts:author gate oracle)', () => {
  const base = defWith([
    scriptNode(),
    { id: 'a1', kind: 'agent-single', agentId: 'AG1', promptTemplate: 'x' } as WorkflowNode,
  ])

  test('unchanged definition ⇒ identical bytes', () => {
    expect(serializeScriptSensitiveProjectionV1(base)).toBe(
      serializeScriptSensitiveProjectionV1(defWith([...base.nodes])),
    )
  })

  test('editing anything the host executes changes the projection', () => {
    const variants: Array<[string, WorkflowDefinition]> = [
      ['body', defWith([scriptNode({ script: 'print(2)' }), base.nodes[1]!])],
      ['language', defWith([scriptNode({ language: 'bash' }), base.nodes[1]!])],
      [
        'dependencies',
        defWith([scriptNode({ dependencies: ['requests==2.32.3'] }), base.nodes[1]!]),
      ],
      ['env', defWith([scriptNode({ env: { API_TOKEN: 'x' } }), base.nodes[1]!])],
      ['readonly', defWith([scriptNode({ readonly: true }), base.nodes[1]!])],
      ['outputs', defWith([scriptNode({ outputs: [{ name: 'x' }] }), base.nodes[1]!])],
      ['added node', defWith([...base.nodes, scriptNode({ id: 's2' })])],
      ['removed node', defWith([base.nodes[1]!])],
    ]
    for (const [label, def] of variants) {
      expect(
        serializeScriptSensitiveProjectionV1(def),
        `${label} must be inside the gated projection`,
      ).not.toBe(serializeScriptSensitiveProjectionV1(base))
    }
  })

  test('removed network field is rejected instead of pretending to enforce it', () => {
    const parsed = ScriptNodeSchema.safeParse(scriptNode({ network: 'deny' }))
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path[0] === 'network')).toBe(true)
    }
  })

  test('rewiring an inbound edge changes the projection (design-gate P1)', () => {
    // The edge names AND fills AW_PORT_DATA; repointing it at another source
    // changes what the already-authorized body will process.
    const withEdge = defWith(base.nodes as WorkflowNode[], [
      {
        id: 'e1',
        source: { nodeId: 'a1', portName: 'out' },
        target: { nodeId: 's1', portName: 'data' },
      },
    ])
    const repointed = defWith(base.nodes as WorkflowNode[], [
      {
        id: 'e1',
        source: { nodeId: 'a1', portName: 'other' },
        target: { nodeId: 's1', portName: 'data' },
      },
    ])
    expect(serializeScriptSensitiveProjectionV1(withEdge)).not.toBe(
      serializeScriptSensitiveProjectionV1(base),
    )
    expect(serializeScriptSensitiveProjectionV1(repointed)).not.toBe(
      serializeScriptSensitiveProjectionV1(withEdge),
    )
  })

  test('wrapper placement and iteration ceiling are inside the projection', () => {
    const loop = {
      id: 'w1',
      kind: 'wrapper-loop',
      nodeIds: ['s1'],
      maxIterations: 3,
    } as WorkflowNode
    const inLoop = defWith([...base.nodes, loop])
    const moreIterations = defWith([...base.nodes, { ...loop, maxIterations: 50 } as WorkflowNode])
    expect(serializeScriptSensitiveProjectionV1(inLoop)).not.toBe(
      serializeScriptSensitiveProjectionV1(base),
    )
    expect(serializeScriptSensitiveProjectionV1(moreIterations)).not.toBe(
      serializeScriptSensitiveProjectionV1(inLoop),
    )
  })

  test('cosmetic edits do NOT require the permission', () => {
    const moved = defWith([
      scriptNode({ position: { x: 500, y: 900 }, title: 'renamed' }),
      base.nodes[1]!,
    ])
    const otherNodeEdited = defWith([
      scriptNode(),
      { ...(base.nodes[1] as object), promptTemplate: 'totally different' } as WorkflowNode,
    ])
    const reordered = defWith([base.nodes[1]!, scriptNode()])
    for (const def of [moved, otherNodeEdited, reordered]) {
      expect(serializeScriptSensitiveProjectionV1(def)).toBe(
        serializeScriptSensitiveProjectionV1(base),
      )
    }
  })

  test('env key order does not change the projection', () => {
    const one = defWith([scriptNode({ env: { A: '1', B: '2' } })])
    const two = defWith([scriptNode({ env: { B: '2', A: '1' } })])
    expect(serializeScriptSensitiveProjectionV1(one)).toBe(
      serializeScriptSensitiveProjectionV1(two),
    )
  })
})

// Implementation-gate 1.2 (2026-08-04): the projection covered only the DIRECT
// wrapper and only its `maxIterations`, so two constructions changed how many
// times a script ran while leaving the gated bytes identical.
describe('projection covers the full wrapper ancestry and its exit terms', () => {
  const script = { id: 's1', kind: 'script', language: 'bash', script: 'echo hi' } as WorkflowNode
  const inner = {
    id: 'w_inner',
    kind: 'wrapper-loop',
    nodeIds: ['s1'],
    maxIterations: 1,
  } as WorkflowNode
  const base: WorkflowDefinition = {
    $schema_version: 4,
    inputs: [],
    nodes: [script, inner],
    edges: [],
  }

  test('wrapping the direct loop in an outer loop is a gated change', () => {
    // The script's own loop still says maxIterations: 1 — the 50× multiplier
    // comes from a container one level up.
    const nested: WorkflowDefinition = {
      ...base,
      nodes: [
        script,
        inner,
        {
          id: 'w_outer',
          kind: 'wrapper-loop',
          nodeIds: ['w_inner'],
          maxIterations: 50,
        } as WorkflowNode,
      ],
    }
    expect(serializeScriptSensitiveProjectionV1(nested)).not.toBe(
      serializeScriptSensitiveProjectionV1(base),
    )
  })

  test('changing a containing loop’s exit condition is a gated change', () => {
    const withExit: WorkflowDefinition = {
      ...base,
      nodes: [
        script,
        { ...(inner as object), exitCondition: { kind: 'port-empty' } } as WorkflowNode,
      ],
    }
    const flipped: WorkflowDefinition = {
      ...base,
      nodes: [
        script,
        {
          ...(inner as object),
          exitCondition: { kind: 'port-equals', value: 'never' },
        } as unknown as WorkflowNode,
      ],
    }
    expect(serializeScriptSensitiveProjectionV1(flipped)).not.toBe(
      serializeScriptSensitiveProjectionV1(withExit),
    )
  })

  test('a cyclic containment graph terminates instead of hanging', () => {
    const cyclic: WorkflowDefinition = {
      ...base,
      nodes: [
        script,
        { id: 'a', kind: 'wrapper-loop', nodeIds: ['s1', 'b'] } as WorkflowNode,
        { id: 'b', kind: 'wrapper-loop', nodeIds: ['a'] } as WorkflowNode,
      ],
    }
    expect(typeof serializeScriptSensitiveProjectionV1(cyclic)).toBe('string')
  })
})

// Implementation-gate 4.3: the runtime reserved table is the second line for
// variables that load code before the script's first statement. It had none.
describe('reserved env keys cover the pre-execution load surface', () => {
  test('dynamic loader families are refused at runtime, not only at save time', () => {
    for (const key of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES']) {
      expect(scriptReservedEnvKeyIssue(key)).not.toBeNull()
    }
  })

  test('shell startup files are refused', () => {
    expect(scriptReservedEnvKeyIssue('BASH_ENV')).not.toBeNull()
    expect(scriptReservedEnvKeyIssue('ENV')).not.toBeNull()
  })
})

// Implementation-gate Codex 7 (2026-08-04): "exact pin" accepted specs that pin
// nothing. AC-19b's whole argument is that a cold cache resolves at install
// time, so `requests==2.*` would install different bytes on different days
// while presenting as authorized.
describe('exact pins must actually be exact', () => {
  test('wildcard and partial versions are refused', () => {
    for (const [lang, spec] of [
      ['python', 'requests==2.*'],
      ['python', 'requests==2'],
      ['node', 'lodash@4'],
      ['node', 'lodash@4.17'],
    ] as const) {
      expect(scriptDependencyIssue(lang, spec)).not.toBeNull()
    }
  })

  test('full releases still pass, including pre-release and local suffixes', () => {
    expect(scriptDependencyIssue('python', 'requests==2.32.3')).toBeNull()
    expect(scriptDependencyIssue('python', 'torch==2.3.0+cpu')).toBeNull()
    expect(scriptDependencyIssue('node', 'lodash@4.17.21')).toBeNull()
    expect(scriptDependencyIssue('node', '@scope/pkg@1.2.3-beta.1')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// T43 — author snippets (AC-37…40).
//
// Why these exist: the Inspector's only output guidance used to be the literal
// text `<workflow-output nonce="$AW_ENVELOPE_NONCE">`. That is true for bash
// (the shell expands it) and FALSE for python / node — D5 says the platform
// substitutes nothing into a body, so the printed envelope carried a literal
// `$AW_ENVELOPE_NONCE`, missed the run's nonce, and the node burned its retries
// on `script-envelope-missing`. A user hit exactly that. These lock the shape
// that replaced it; `rfc253-script-snippets.test.ts` (backend) additionally
// RUNS each snippet and parses the result.
// ---------------------------------------------------------------------------

describe('T43 — envelope snippet', () => {
  test('single-port mode gets no snippet at all', () => {
    // Handing the stdout-mode author an envelope would teach a protocol they
    // must not speak — their whole stdout IS the port value.
    for (const lang of ['python', 'bash', 'node'] as const) {
      expect(buildScriptEnvelopeSnippet(lang, [])).toBe('')
      expect(buildScriptInputSnippet(lang, [])).toBe('')
    }
  })

  test('the nonce is read from the environment, never rendered as a literal', () => {
    expect(buildScriptEnvelopeSnippet('python', ['summary'])).toContain(
      "os.environ['AW_ENVELOPE_NONCE']",
    )
    expect(buildScriptEnvelopeSnippet('node', ['summary'])).toContain(
      'process.env.AW_ENVELOPE_NONCE',
    )
    // bash is the ONE language where the text form is correct — the shell
    // expands it inside an unquoted heredoc.
    expect(buildScriptEnvelopeSnippet('bash', ['summary'])).toContain(
      '<workflow-output nonce="$AW_ENVELOPE_NONCE">',
    )
    for (const lang of ['python', 'node'] as const) {
      expect(buildScriptEnvelopeSnippet(lang, ['summary'])).not.toContain('"$AW_ENVELOPE_NONCE"')
    }
  })

  test('every declared port gets its own line, in declaration order', () => {
    const snippet = buildScriptEnvelopeSnippet('python', ['summary', 'findings'])
    expect(snippet.indexOf('name="summary"')).toBeGreaterThan(-1)
    expect(snippet.indexOf('name="summary"')).toBeLessThan(snippet.indexOf('name="findings"'))
    expect(snippet).toContain('<port name="summary">TODO</port>')
  })

  test('bash escapes the three characters an unquoted heredoc still acts on', () => {
    const snippet = buildScriptEnvelopeSnippet('bash', ['cost$', 'tick`', 'back\\'])
    expect(snippet).toContain('name="cost\\$"')
    expect(snippet).toContain('name="tick\\`"')
    expect(snippet).toContain('name="back\\\\"')
    // …but NOT the nonce, which must survive as an expansion.
    expect(snippet).toContain('nonce="$AW_ENVELOPE_NONCE"')
  })

  test("a port name containing ' stays inside a valid python/node literal", () => {
    for (const lang of ['python', 'node'] as const) {
      const snippet = buildScriptEnvelopeSnippet(lang, ["it's"])
      expect(snippet).toContain('name="it\\\'s"')
    }
  })

  test('a port name containing " flips the attribute to single quotes', () => {
    // envelope.ts PORT_OPEN_RE accepts either quote; a name holding one of them
    // must be emitted with the other or the tag is unparseable.
    expect(buildScriptEnvelopeSnippet('bash', ['say"hi'])).toContain("name='say\"hi'")
    expect(buildScriptEnvelopeSnippet('python', ['say"hi'])).toContain("name=\\'say\"hi\\'")
  })

  test('a newline in a port name never breaks the literal', () => {
    // A raw newline inside a single-quoted python/JS literal is a syntax error.
    for (const lang of ['python', 'node'] as const) {
      const snippet = buildScriptEnvelopeSnippet(lang, ['two\nlines'])
      expect(snippet).toContain('two\\nlines')
      expect(snippet.split('\n').filter((l) => l.includes('two'))).toHaveLength(1)
    }
  })

  test('unquotable names are named as such (AC-40 discriminator)', () => {
    expect(scriptPortNameUnquotable(`both"and'`)).toBe(true)
    expect(scriptPortNameUnquotable(`only"`)).toBe(false)
    expect(scriptPortNameUnquotable(`only'`)).toBe(false)
    expect(scriptPortNameUnquotable('plain')).toBe(false)
  })
})

describe('T43 — input snippet', () => {
  test('the spill variable is checked BEFORE the inline one', () => {
    // The whole point: a value over the inline ceiling sets ONLY
    // AW_PORT_FILE_*, so an environment-only read succeeds on a small diff and
    // silently returns '' on a large one. The file branch must come first.
    const inlineMarker: Record<'python' | 'bash' | 'node', string> = {
      python: "os.environ.get('AW_PORT_' + suffix",
      bash: 'value_var="AW_PORT_$1"',
      node: "process.env['AW_PORT_' + suffix]",
    }
    for (const lang of ['python', 'bash', 'node'] as const) {
      const snippet = buildScriptInputSnippet(lang, ['report'])
      const file = snippet.indexOf('AW_PORT_FILE_')
      const inline = snippet.indexOf(inlineMarker[lang])
      expect(file).toBeGreaterThan(-1)
      expect(inline).toBeGreaterThan(-1)
      expect(file).toBeLessThan(inline)
    }
  })

  test('variable names come from the same folding the executor uses', () => {
    const snippet = buildScriptInputSnippet('python', ['git-diff'])
    expect(snippet).toContain(`GIT_DIFF = read_port('GIT_DIFF')`)
    expect(snippet).toContain('# port git-diff')
  })

  test('node uses ESM — the platform runs script.mjs, where require() is fatal', () => {
    const snippet = buildScriptInputSnippet('node', ['report'])
    expect(snippet).toContain("import { readFileSync } from 'node:fs'")
    expect(snippet).not.toContain('require(')
  })
})
