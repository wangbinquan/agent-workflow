import {
  EvaluationDimensionSchema,
  type EvaluationBlocker,
  type EvaluationTrialEvidence,
  type EvaluationCase,
  type EvaluationDimension,
  type EvaluationFrozenVariant,
  type EvaluationOracle,
  type EvaluationPreview,
  type EvaluationAnswerConflict,
  type EvaluationPrice,
  type EvaluationSample,
  type EvaluationSpec,
  type EvaluationVariant,
  type EvaluationVariantKey,
  type ReviewCheckContent,
  type ReviewCheckSource,
  type ReviewSample,
  type ReviewTarget,
} from '@agent-workflow/shared'
import { reviewDigest, type FrozenReviewMethod, type ReviewAgentFacts } from './reviewExperiment'

export interface EvaluationMaterial {
  trial?: EvaluationTrialEvidence
  content: ReviewCheckContent
  source: ReviewCheckSource
  sources: ReviewCheckSource[]
  digest: string
}
export interface EvaluationInputs {
  methods: {
    variant: EvaluationVariant
    selected: FrozenReviewMethod
    experience?: EvaluationMaterial
    prices: EvaluationPrice[]
  }[]
  cases: {
    item: EvaluationCase
    target: ReviewTarget
    files: ReviewSample['files']
    check?: EvaluationMaterial
  }[]
}
export interface EvaluationPackage {
  methods: { key: EvaluationVariantKey; selected: FrozenReviewMethod }[]
  samples: { key: string; files: ReviewSample['files'] }[]
}
export interface EvaluationSeries {
  datasetId: string
  datasetRevision: number
  datasetDigest: string
  families: { keys: string[]; developmentOnly: boolean }[]
}
type Problem = (code: string, field: string, detail?: string) => void
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
// Short Chinese diagnoses are often a complete answer. For short Latin
// tokens, match whole words so "no" does not flag "notification".
function answerMatcher(values: string[]) {
  const phrases = new Set<string>()
  const words = new Set<string>()
  for (const value of values) {
    const s = normalize(value)
    if (!s) continue
    if (s.length < 6 && /^[a-z0-9]+$/iu.test(value.normalize('NFKC').trim())) words.add(s)
    else phrases.add(s)
  }
  return (visible: string) => {
    const text = normalize(visible)
    for (const term of phrases) if (text.includes(term)) return true
    if (!words.size) return false
    return visible
      .normalize('NFKC')
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .some((w) => words.has(w))
  }
}

export function differentDimensions(left: EvaluationFrozenVariant, right: EvaluationFrozenVariant) {
  return EvaluationDimensionSchema.options.filter(
    (d) => left.method.dimensions[d] !== right.method.dimensions[d],
  )
}
function validateDesign(
  spec: EvaluationSpec,
  variants: EvaluationFrozenVariant[],
  fail: Problem,
  warn: Problem,
) {
  const keys = spec.variants.map((v) => v.key).join('')
  const legal = { change: ['AB'], upgrade: ['ABC', 'ABCD'], combined: ['AC'] }
  if (!legal[spec.template].includes(keys)) fail('variant-shape', 'variants', keys)
  const [a, b, c, d] = variants
  if (!a || !b) return
  if (
    a.key !== 'A' ||
    spec.variants[0]!.experience ||
    spec.variants[0]!.add ||
    spec.variants[0]!.remove
  )
    fail('baseline-edited', 'A')
  const changed = new Set<EvaluationDimension>()
  for (const v of variants.slice(1)) {
    v.changes = differentDimensions(a, v)
    for (const dimension of v.changes) {
      changed.add(dimension)
      if (!spec.declared.includes(dimension)) fail('undeclared-dimension', v.key, dimension)
    }
    if (!v.changes.length) fail('unchanged-variant', v.key)
  }
  for (const dimension of spec.declared)
    if (!changed.has(dimension)) warn('unused-dimension', 'declared', dimension)
  if (spec.template === 'combined') warn('combined-only', 'variants')
  if (spec.template === 'change' && changed.size > 1) warn('multiple-changes', 'variants')
  if (changed.has('environment')) warn('environment-change', 'variants')
  if (spec.template !== 'upgrade' || !c) return
  const bc = differentDimensions(b, c)
  if (b.changes.join() !== 'model') fail('model-only', 'B', b.changes.join())
  // A pure prompt addition or a longer route cannot establish a simplification.
  // Allow a merged step to carry a longer prompt and ignore whitespace-only cuts.
  const promptSize = (v: EvaluationFrozenVariant) =>
    v.steps.reduce((total, step) => total + normalize(step.prompt).length, 0)
  const reduced =
    c.steps.length < b.steps.length ||
    (c.steps.length === b.steps.length && promptSize(c) < promptSize(b))
  if (!reduced || !bc.length || bc.some((key) => key !== 'steps' && key !== 'prompt'))
    fail('simplification-only', 'C', bc.join())
  if (
    d &&
    (differentDimensions(d, c).join() !== 'model' ||
      differentDimensions(a, d).join() !== bc.join() ||
      d.method.dimensions.model !== a.method.dimensions.model)
  )
    fail('incomplete-square', 'D')
}

function editVariant(
  row: EvaluationInputs['methods'][number],
  spec: EvaluationSpec,
  fail: Problem,
  warn: Problem,
) {
  const { variant, experience, prices } = row
  const selected = structuredClone(row.selected)
  const { method, workflow } = selected
  const { key, add, remove } = variant
  const agentNodes = workflow.definition.nodes.filter((n) => n.kind === 'agent-single')
  for (const reason of method.limitations) fail('method-unavailable', key, reason)
  const end = workflow.definition.nodes.find((n) => n.kind === 'output')
  const output = workflow.definition.edges.find(
    (e) => e.target.nodeId === end?.id && e.target.portName === 'reviewResult',
  )
  const node = agentNodes.find((n) => n.id === output?.source.nodeId)
  if (!node) fail('result-node-missing', key)
  else if (add || remove || experience) {
    let template = String(node.promptTemplate ?? '')
    if (remove) {
      if (template.split(remove).length !== 2 || remove.includes('{{'))
        fail('remove-exactly-once', key, remove)
      else template = template.replace(remove, '')
    }
    if (add.trim()) template += '\n' + add.trim()
    // Identify a deliberate memory variable separately. Neither an expected
    // answer nor a patch or a source comment enters the execution package.
    node.promptTemplate = template
    const prompts = agentNodes.map((n) => [
      (n.reviewFrozenAgent as ReviewAgentFacts | undefined)?.bodyMd ?? '',
      String(n.promptTemplate ?? ''),
    ])
    method.dimensions.prompt = reviewDigest(prompts)
    if (experience) {
      const { constraint, applies, exceptions } = experience.content
      node.promptTemplate += '\n' + [constraint, applies, exceptions].join('\n')
      method.dimensions.memory = reviewDigest([
        variant.experience,
        experience.digest,
        constraint,
        applies,
        exceptions,
      ])
    }
    method.digest = reviewDigest(workflow)
  }
  const steps = agentNodes.map((n, i) => {
    const agent = n.reviewFrozenAgent as ReviewAgentFacts | undefined
    const template = String(n.promptTemplate ?? '')
    const prompt = [agent?.bodyMd ?? '', template]
    if (method.agents[i]) method.agents[i]!.promptDigest = reviewDigest(prompt)
    return {
      id: n.id,
      agent: agent?.id ?? '',
      prompt: prompt.join('\n'),
      model: method.agents[i]?.model ?? '',
    }
  })
  if (!steps.some((s) => /\{\{\s*reviewSample\s*\}\}/u.test(s.prompt)))
    fail('input-not-rendered', key)
  for (const must of spec.policy.requiredSteps) {
    if (!steps.some((s) => s.id === must || s.prompt.includes(must)))
      fail('required-step-removed', key, must)
  }
  const priced = prices.length > 0 && prices.every((p) => p.maxRate !== null)
  if (!priced) warn('price-unknown', key)
  const maxCost = priced
    ? Math.max(...prices.map((p) => p.maxRate!)) * spec.policy.budget.maxTotalTokens
    : null
  const view: EvaluationFrozenVariant = {
    key,
    method,
    prices,
    maxCost,
    steps,
    changes: [],
    ...(variant.experience ? { experience: variant.experience } : {}),
  }
  return { view, selected }
}

function lineage(target: ReviewTarget) {
  return [
    ...[target.taskId, ...target.ancestry].map((id) => 'task/' + id),
    ...(target.sourceRef ? ['ref/' + target.sourceRef] : []),
    ...(target.family ? ['root/' + target.family] : []),
    ...([null, {}, ''].some((x) => reviewDigest(x) === target.inputDigest)
      ? []
      : ['input/' + target.inputDigest]),
  ]
}
function caseKeys(row: EvaluationInputs['cases'][number]) {
  const { item, target, check, files } = row
  return [
    ...new Set([
      ...lineage(target),
      'content/' + reviewDigest([normalize(item.input), files.map((f) => f.digest).sort()]),
      ...(item.family.trim() ? ['family/' + normalize(item.family)] : []),
      ...(check && item.checkRef
        ? [
            'check/' + item.checkRef.id,
            ...check.sources.flatMap((source) => [
              'source/' + source.commentId,
              ...lineage(source.target),
            ]),
          ]
        : []),
    ]),
  ].sort()
}

// Use transitive families, including known historical bridges, instead of
// testing only each pair against the first case in a group.
function families(rows: EvaluationInputs['cases'], history: EvaluationSeries[]) {
  const keys = rows.map(caseKeys)
  const previous = history.flatMap((item) => item.families)
  const index = new Map<string, Set<string>>()
  for (const links of [...previous.map((p) => p.keys), ...keys]) {
    const merged = new Set(links.flatMap((k) => [...(index.get(k) ?? []), k]))
    for (const key of merged) index.set(key, merged)
  }
  const dirty = new Set(previous.filter((p) => p.developmentOnly).flatMap((p) => p.keys))
  return keys.map((links, i) => {
    const all = [...index.get(links[0]!)!].sort()
    const current = rows.filter((_, j) => index.get(keys[j]![0]!) === index.get(keys[i]![0]!))
    return {
      keys: links,
      all,
      id: reviewDigest(current.flatMap(caseKeys).sort()),
      partitions: new Set(current.map((c) => c.item.partition)),
      developmentOnly: all.some((k) => dirty.has(k)) || current.some((c) => c.item.usedForTuning),
    }
  })
}
function answers(oracle: EvaluationOracle, check?: EvaluationMaterial) {
  return [
    oracle.basis,
    ...oracle.issues.map((i) => i.description),
    ...(check
      ? [
          ...(check.trial
            ? [
                check.trial.observedFailure,
                check.trial.independentExpectation,
                check.trial.explanation,
              ]
            : []),
          check.content.repair,
          check.content.observed,
          check.content.expected,
          ...check.sources.map((s) => s.comment.commentText),
        ]
      : []),
  ]
}
function inMethod(matches: (text: string) => boolean, variant: EvaluationFrozenVariant) {
  return matches(variant.steps.map((s) => s.prompt).join('\n'))
}
function inputConflicts(
  matches: (text: string) => boolean,
  input: string,
  files: ReviewSample['files'],
  paths: { path: string }[],
) {
  const codes: EvaluationAnswerConflict['code'][] = []
  if (matches([input, ...files.map((f) => f.content)].join('\n'))) codes.push('answer-in-input')
  if (paths.some((f) => matches(f.path))) codes.push('answer-in-path')
  return codes
}

// Corrections apply to an already executed batch. Preserve its evidence and
// return coordinates only, never answer text or reviewer material.
export function correctedAnswerConflicts(
  caseKey: string,
  oracle: EvaluationOracle,
  preview: EvaluationPreview,
  pkg?: EvaluationPackage,
) {
  const matches = answerMatcher(answers(oracle))
  const conflicts: EvaluationAnswerConflict[] = []
  for (const variant of preview.variants)
    if (inMethod(matches, variant))
      conflicts.push({ caseKey, field: variant.key, code: 'answer-in-method' })
  const materials = new Map(pkg?.samples.map((s) => [s.key, s.files]))
  for (const sample of preview.samples) {
    const files = materials.get(sample.key)
    const field = sample.key
    for (const code of inputConflicts(
      matches,
      sample.input,
      files ?? [],
      files ?? sample.snapshot.files,
    ))
      conflicts.push({ caseKey, field, code })
    if (!files && sample.snapshot.files.length)
      conflicts.push({ caseKey, field, code: 'material-unavailable' })
  }
  return conflicts
}
export function buildEvaluationPreview(
  spec: EvaluationSpec,
  inputs: EvaluationInputs,
  history: EvaluationSeries[],
  problems: EvaluationBlocker[] = [],
) {
  const blockers = [...problems],
    warnings: EvaluationBlocker[] = []
  const emit =
    (sink: EvaluationBlocker[]): Problem =>
    (code, field, detail) => {
      sink.push({ code, field, ...(detail ? { detail } : {}) })
    }
  const fail = emit(blockers),
    warn = emit(warnings)
  const edits = inputs.methods.map((v) => editVariant(v, spec, fail, warn))
  const variants = edits.map((v) => v.view)
  validateDesign(spec, variants, fail, warn)
  const groups = families(inputs.cases, history)
  // Theme evidence is part of the development material, even when a user
  // changes the label, chooses a descendant or relaunches with new inputs.
  const origins = new Set(
    spec.origin?.unitIds.flatMap((id) => ['task/' + id, 'ref/' + reviewDigest(id)]),
  )
  const unique = new Set<string>()
  const sampleData: EvaluationPackage['samples'] = []
  const containsAnswer = answerMatcher(inputs.cases.flatMap((c) => answers(c.item.oracle, c.check)))
  for (const variant of variants)
    if (inMethod(containsAnswer, variant)) fail('answer-in-method', variant.key)
  const samples = inputs.cases.map(({ item, target, files, check }, i): EvaluationSample => {
    const field = item.key,
      g = groups[i]!
    if (unique.has(field)) fail('case-duplicate', field)
    unique.add(field)
    for (const limitation of target.limitations) fail('snapshot-unavailable', field, limitation)
    if (!item.preFixVerified || !files.length || !target.candidate || !target.baseline)
      fail('pre-fix-required', field)
    if (g.partitions.size > 1) fail('family-split', field, g.id)
    if (g.developmentOnly && item.partition !== 'development') fail('used-for-tuning', field)
    if (
      ((!target.family && !item.family.trim()) || item.relation === 'unknown') &&
      item.partition !== 'exploratory'
    )
      fail('unknown-origin', field)
    if (item.partition === 'holdout' && item.relation !== 'new') fail('holdout-relation', field)
    if (
      g.all.some((k) => origins.has(k)) &&
      (item.partition === 'holdout' || item.relation === 'new')
    )
      fail('theme-related', field)
    const ref = item.checkRef?.trial
    if (ref) {
      if (
        !check?.trial ||
        ref.id !== check.trial.id ||
        ref.sequence !== check.trial.sequence ||
        ref.digest !== check.trial.digest ||
        target.digest !== ref.digest ||
        item.input !== check.content.counterexample
      )
        fail('trial-changed', field)
      if (item.partition !== 'development') fail('used-for-tuning', field)
    }
    if (check) {
      for (const source of check.sources) {
        const same = source.taskId === item.target.taskId
        const related = lineage(source.target).some((k) => lineage(target).includes(k))
        if ((same && item.relation !== 'original') || (related && item.relation === 'new'))
          fail('check-related', field, source.taskId)
        if (item.target.repoId !== source.repoId) fail('check-repository', field)
      }
    }
    for (const source of inputs.methods) {
      if (!source.experience) continue
      const keys = source.experience.sources.flatMap((origin) => lineage(origin.target))
      if (item.partition !== 'development' && g.all.some((k) => keys.includes(k)))
        fail('experience-contamination', field, source.variant.key)
    }
    // File names travel with their contents in the frozen reviewSample.
    if (inputConflicts(containsAnswer, item.input, files, files).length)
      fail('answer-in-input', field)
    sampleData.push({ key: field, files })
    const materialsDigest = reviewDigest([target.digest, files.map((f) => [f.path, f.digest])])
    return {
      ...item,
      familyKey: g.id,
      snapshot: target,
      materialsDigest,
      inputDigest: reviewDigest([item.input, materialsDigest]),
      oracleDigest: reviewDigest(item.oracle),
      ...(check ? { checkDigest: check.digest } : {}),
      ...(ref && check?.trial ? { trialEvidence: check.trial } : {}),
    }
  })
  for (const { experience, variant } of inputs.methods)
    if (
      experience &&
      !inputs.cases.some(
        (c) =>
          c.item.partition === 'development' &&
          c.item.checkRef?.id === variant.experience?.id &&
          c.check?.digest === experience.digest,
      )
    )
      fail('experience-needs-development', variant.key)
  const datasetDigest = reviewDigest(
    samples.map(({ key, inputDigest, familyKey, partition, relation, scenario, checkDigest }) => [
      key,
      inputDigest,
      familyKey,
      partition,
      relation,
      scenario,
      checkDigest ?? null,
    ]),
  )
  const oracleDigest = reviewDigest(samples.map((s) => [s.key, s.oracleDigest]))
  const series: EvaluationSeries = {
    datasetId: spec.datasetId,
    datasetRevision: spec.datasetRevision,
    datasetDigest,
    families: groups.map((g, i) => ({
      keys: g.keys,
      developmentOnly: g.developmentOnly || samples[i]!.partition === 'development',
    })),
  }
  for (const prior of history)
    if (
      prior.datasetId === spec.datasetId &&
      prior.datasetRevision === spec.datasetRevision &&
      prior.datasetDigest !== datasetDigest
    ) {
      fail('dataset-revision-conflict', 'datasetRevision')
      break
    }
  const { budget, retries, repeats, totalTokens, totalDurationMs, minHoldout, minPairs } =
    spec.policy
  const cells = spec.cases.length * spec.variants.length * repeats,
    maxAttempts = cells * (1 + retries)
  const reservationTokens = maxAttempts * budget.maxTotalTokens,
    reservationMs = maxAttempts * budget.maxDurationMs
  const holdoutFamilies = new Set(
    samples.filter((s) => s.partition === 'holdout').map((s) => s.familyKey),
  ).size
  if (holdoutFamilies < minHoldout || !holdoutFamilies) warn('holdout-short', 'minHoldout')
  if (minPairs > samples.length * repeats) warn('pairs-short', 'minPairs')
  if (totalTokens < budget.maxTotalTokens || totalDurationMs < budget.maxDurationMs)
    fail('budget-too-small', 'budget')
  else if (totalTokens < reservationTokens || totalDurationMs < reservationMs)
    warn('budget-partial', 'budget')
  const maxCost =
    variants.every((v) => v.maxCost !== null) && variants.length === spec.variants.length
      ? Math.min(
          maxAttempts,
          Math.floor(totalTokens / budget.maxTotalTokens),
          Math.floor(totalDurationMs / budget.maxDurationMs),
        ) * Math.max(...variants.map((v) => v.maxCost!))
      : null
  const view = {
    datasetDigest,
    oracleDigest,
    variants,
    samples,
    blockers,
    warnings,
    cells,
    maxAttempts,
    maxCost,
    reservationTokens,
    reservationMs,
    holdoutFamilies,
    seedControl: 'unsupported' as const,
  }
  const preview: EvaluationPreview = { ...view, digest: reviewDigest([spec, view]) }
  const packages: EvaluationPackage = {
    samples: sampleData,
    methods: edits.map((v) => ({ key: v.view.key, selected: v.selected })),
  }
  return { preview, packages, series }
}
