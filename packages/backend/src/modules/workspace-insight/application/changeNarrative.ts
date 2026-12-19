// RFC-239 §3.2 — the AI change narrative ("变更导读"): manually triggered,
// generated once by a read-only system agent from the change-group statistics,
// persisted next to the structural-diff artifact, then served from disk to
// every viewer. The STATIC grouping must render fine without it — this layer
// only adds the plain-language story.
//
// Production wiring forwards the selected runtime's binary, model and config
// directory, including custom Claude forks. Focused tests replace only runFn.
//
// RFC-370 §10 V16 — the narrative is stored in the selected code-review
// artifact store and its input is read through the selected revision content.

import {
  canonicalRepoKeys,
  isSingleRootRepository,
  buildChangeGroups,
  changeNarrativeSchema,
  classifyFileKind,
  severityCounts,
  type ChangeGroup,
  type ChangeGroupEntry,
  type ChangeNarrative,
  type ChangeNarrativeStatus,
  type StructuralDiff,
  type Task,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { DomainError } from '@/platform/errors/domainErrors'
import { databaseMaintenanceError } from '@/platform/errors/databaseMaintenance'
import type { Logger } from '@/platform/logging/logger'
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { SystemAgentRunFamily } from '@/modules/task-execution/public/participants'
import { workspaceRefFromStored } from '@/modules/source-control/public/types'
import {
  codeReviewReads,
  getTaskStructuralDiff,
  type CodeReviewReads,
} from './structuralDiff/taskStructuralDiff'
import { ecosystemForManifest } from '../domain/structuralDiff/deps/manifests'
import type { CodeReviewArtifactStore } from './ports/codeReviewArtifacts'

/** A failed generation stays reportable this long, then decays to the 404
 *  button state (the browser that triggered it has long shown the error). */
const FAILURE_TTL_MS = 60_000
const PROMPT_MAX_CHARS = 30_000
const TOP_SYMBOLS_PER_GROUP = 12

export const NARRATIVE_AGENT_NAME = 'change-narrative'

// ---------------------------------------------------------------------------
// in-memory generation state (single-flight per task; daemon-local by design —
// a restart drops it and GET falls back to the button state)
// ---------------------------------------------------------------------------

interface GeneratingState {
  startedAt: number
  promise: Promise<void>
}
/** RFC-547: the in-memory generation state of one composed workspace-insight (the daemon composes it once). */
export interface ChangeNarrativeState {
  readonly generating: Map<string, GeneratingState>
  readonly failures: Map<string, { message: string; at: number }>
  /** Trigger-phase single-flight: concurrent POSTs during the (async) input
   *  validation window await the SAME promise and get the same startedAt. */
  readonly inflightTrigger: Map<string, Promise<{ status: 'generating'; startedAt: number }>>
}

export function createChangeNarrativeState(): ChangeNarrativeState {
  return { generating: new Map(), failures: new Map(), inflightTrigger: new Map() }
}

// ---------------------------------------------------------------------------
// input assembly (shared change-group model — the groups the model narrates
// are EXACTLY the groups the sidebar renders)
// ---------------------------------------------------------------------------

export interface NarrativeInput {
  groups: ChangeGroup[]
  digest: string
  diff: StructuralDiff
}

export async function buildNarrativeInput(
  input: CodeReviewReads,
  task: Task,
): Promise<NarrativeInput> {
  const reads = codeReviewReads(input)
  const diff = await getTaskStructuralDiff(reads, task.id, 'task')
  const multiRepo = !isSingleRootRepository(task.repos.map((repo) => repo.mountPath))

  // The FILE universe is the git enumeration, NOT diff.files — the structural
  // artifact only carries code + manifest files, but the groups must cover
  // docs/config/assets exactly like the frontend join does (same-groups
  // contract). Structural data joins in per path for symbol counts/severity.
  const structuralByPath = new Map(diff.files.map((f) => [f.filePath, f]))
  const manifestPaths = new Set(
    diff.dependencyChanges.flatMap((d) => (d.manifestPath === undefined ? [] : [d.manifestPath])),
  )

  // RFC-726: the route's task detail carries the stored references as strings; decoded once here (`null` is unbound).
  const repos = multiRepo
    ? task.repos.map((r) => ({
        workspace: workspaceRefFromStored(r.worktreePath),
        base: r.baseCommit,
      }))
    : [{ workspace: workspaceRefFromStored(task.worktreePath), base: task.baseCommit }]
  // Same canonical labels the structural service prefixed files with — ONE
  // function on both sides, so `label/rel` keys line up by construction.
  const labels = multiRepo ? canonicalRepoKeys(task.repos) : [undefined]

  const entries: ChangeGroupEntry[] = []
  for (const [i, repo] of repos.entries()) {
    if (repo.base === null || repo.base === '') continue
    const label = labels[i]
    const key = (rel: string): string => (label === undefined ? rel : `${label}/${rel}`)
    let changed
    let lineStats: ReadonlyMap<string, { added: number; removed: number }> = new Map()
    try {
      const changes = await reads.content
        .bind(repo.workspace)
        .changes({ from: repo.base, lineStats: true })
      changed = changes.entries
      lineStats = changes.lineStats ?? lineStats
    } catch {
      continue // a broken repo shard degrades that repo, not the whole input
    }
    for (const entry of changed) {
      const f = structuralByPath.get(key(entry.path))
      const sev = f === undefined ? { breaking: 0, risky: 0, safe: 0 } : severityCounts([f])
      const counts = { added: 0, modified: 0, removed: 0, renamed: 0 }
      for (const c of f?.changes ?? []) {
        if (c.changeType === 'renamed' || c.changeType === 'moved') counts.renamed += 1
        else counts[c.changeType] += 1
      }
      const lines = lineStats.get(entry.path)
      const noLineChange = lines !== undefined && lines.added + lines.removed === 0
      entries.push({
        filePath: entry.path,
        ...(label === undefined ? {} : { repoLabel: label }),
        kind: classifyFileKind(entry.path, {
          isCode: f !== undefined && f.lang !== 'unknown',
          isManifest:
            manifestPaths.has(key(entry.path)) || ecosystemForManifest(entry.path) !== null,
          isBinary: f?.status === 'skipped-binary' || (entry.status !== 'D' && lines === undefined),
        }),
        ...(entry.oldPath === undefined ? {} : { renamedFrom: entry.oldPath }),
        // pure move: git says R and neither the symbol diff nor the line stats
        // saw content change (non-code files judge by lines alone).
        pureMove: entry.status === 'R' && (f !== undefined ? f.changes.length === 0 : noLineChange),
        ...(lines === undefined ? {} : { textStats: lines }),
        symbolCounts: counts,
        severity: { breaking: sev.breaking, risky: sev.risky },
      })
    }
  }
  const digest = diff.contentDigest ?? ''
  return { groups: buildChangeGroups(entries), digest, diff }
}

// ---------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------

interface WorkflowNodeIntent {
  nodeId: string
  agentName?: string
  promptHead?: string
}

function nodeIntents(task: Task): WorkflowNodeIntent[] {
  try {
    // `workflowSnapshot` is already-parsed unknown JSON on the Task shape.
    const snap = (
      typeof task.workflowSnapshot === 'string'
        ? JSON.parse(task.workflowSnapshot)
        : task.workflowSnapshot
    ) as {
      nodes?: Array<{ id?: string; agentName?: string; prompt?: string; title?: string }>
    }
    return (snap?.nodes ?? []).flatMap((n) => {
      if (typeof n.id !== 'string') return []
      const head = typeof n.prompt === 'string' ? (n.prompt.split('\n')[0] ?? '') : undefined
      return [
        {
          nodeId: n.id,
          ...(typeof n.agentName === 'string' ? { agentName: n.agentName } : {}),
          ...(head !== undefined && head !== '' ? { promptHead: head.slice(0, 200) } : {}),
        },
      ]
    })
  } catch {
    return []
  }
}

/** Pure prompt builder (unit-tested): task title + node intents + the group
 *  stats and top symbol names. NO code bodies, NO user identities — the
 *  disclosure surface equals the structural diff's (rfc099 prompt isolation). */
export function buildNarrativePrompt(task: Task, input: NarrativeInput): string {
  const lines: string[] = []
  // Display name only — never fall back to the id (RFC-223 identity guard:
  // ids are not prose, and the prompt gains nothing from a ULID).
  lines.push(`# Task`, `name: ${task.name ?? '(unnamed)'}`, '')
  const intents = nodeIntents(task)
  if (intents.length > 0) {
    lines.push(`# Workflow nodes (agent intents)`)
    for (const it of intents) {
      lines.push(
        `- ${it.nodeId}${it.agentName === undefined ? '' : ` (agent: ${it.agentName})`}${it.promptHead === undefined ? '' : `: ${it.promptHead}`}`,
      )
    }
    lines.push('')
  }
  lines.push(`# Change groups`)
  for (const g of input.groups) {
    const s = g.stats
    lines.push(
      `## ${g.key}`,
      `files: ${s.files}; lines: +${s.lines.added} −${s.lines.removed}; symbols: +${s.symbolCounts.added} ~${s.symbolCounts.modified} −${s.symbolCounts.removed} →${s.symbolCounts.renamed}; breaking: ${s.severity.breaking}; risky: ${s.severity.risky}`,
    )
    const names = g.files.slice(0, TOP_SYMBOLS_PER_GROUP).map((f) => f.filePath)
    lines.push(`files sample: ${names.join(', ')}`, '')
  }
  lines.push(
    `# Output`,
    `Respond with ONE JSON object and nothing else (no markdown fences):`,
    `{"overview": "1-3 sentences describing what this change accomplishes as a whole",`,
    ` "groups": [{"key": "<one of the group keys above>", "summary": "one plain-language sentence for that group"}],`,
    ` "readingOrder": [{"ref": "<group key or file path>", "why": "why to read it at this position"}]}`,
    `Write the prose in the same language as the task name / node intents (Chinese task → Chinese prose).`,
  )
  const text = lines.join('\n')
  return text.length > PROMPT_MAX_CHARS ? text.slice(0, PROMPT_MAX_CHARS) : text
}

const NARRATIVE_SYSTEM_PROMPT = `You are a senior code-review guide. You receive statistics about a code change (grouped files, symbol counts, risk counts, agent intents) and produce a short narrative that helps a human reviewer understand the change quickly. You never see or need the code itself. Output STRICT JSON only — one object, no surrounding text.`

// ---------------------------------------------------------------------------
// output parsing
// ---------------------------------------------------------------------------

/** Extract the last complete top-level JSON object from model text (tolerates
 *  \`\`\`json fences and chatter around it). Exported for unit tests. */
export function extractJsonObject(text: string): unknown | null {
  const stripped = text.replace(/```(?:json)?/g, '')
  // Consume balanced top-level objects left to right, remembering the LAST one
  // that parses. A successful parse advances past the whole object so inner
  // braces are never re-tried as candidates (that returned the innermost
  // nested object instead of the document).
  let result: unknown | null = null
  let cursor = 0
  while (cursor < stripped.length) {
    const start = stripped.indexOf('{', cursor)
    if (start < 0) break
    let depth = 0
    let inStr = false
    let esc = false
    let end = -1
    for (let i = start; i < stripped.length; i++) {
      const ch = stripped[i]
      if (esc) {
        esc = false
        continue
      }
      if (ch === '\\') {
        esc = true
        continue
      }
      if (ch === '"') inStr = !inStr
      if (inStr) continue
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end < 0) break // unbalanced tail — nothing more to consume
    try {
      result = JSON.parse(stripped.slice(start, end + 1))
      cursor = end + 1
    } catch {
      cursor = start + 1
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

export interface ChangeNarrativeDeps {
  /** RFC-547: the composed module's generation state (single-flight and failure memory). */
  state: ChangeNarrativeState
  /** The code-review reads the narrative input and its artifact are computed / stored with. */
  workspace: CodeReviewReads
  /** Provider-neutral runtime profile resolved by the runtime-registry owner. */
  resolveRuntime(input: {
    readonly runtimeName: string | null
    readonly defaultRuntime: string | null
  }): Promise<{
    readonly protocol: Parameters<SystemAgentRunFamily['run']>[0]['protocol']
    readonly runtimeBinding: Parameters<SystemAgentRunFamily['run']>[0]['runtimeBinding']
    readonly observationIdentity?: Parameters<
      SystemAgentRunFamily['run']
    >[0]['runtimeObservationIdentity']
    readonly configDir: { readonly env: string; readonly name: string }
    readonly model: string | null
    readonly isSandbox: boolean
  }>
  /** RFC-239 — per-feature runtime selection (config.changeNarrativeRuntime);
   *  unset falls through defaultRuntime → opencode (RFC-117 chain). */
  runtimeName?: string | null
  defaultRuntime?: string | null
  readonly systemAgents: SystemAgentRunFamily
  /**
   * RFC-713: the application's work admission. A generation runs as its abortable work: a provider switch's freeze
   * aborts the run (it fails, the user generates again) and waits for it; a closed admission refuses a new one (503).
   */
  readonly work: ApplicationWork
  now?: () => number
  log?: Logger
}

/** RFC-713: the application work admission's kind for one narrative generation. */
export const CHANGE_NARRATIVE_WORK_KIND = 'change-narrative'

export async function getChangeNarrativeStatus(
  state: ChangeNarrativeState,
  taskId: string,
  artifacts: CodeReviewArtifactStore,
): Promise<ChangeNarrativeStatus | null> {
  const gen = state.generating.get(taskId)
  if (gen !== undefined) return { status: 'generating', startedAt: gen.startedAt }
  const stored = await artifacts.readNarrative(taskId)
  if (stored !== null) return { status: 'ready', narrative: stored }
  const failed = state.failures.get(taskId)
  if (failed !== undefined && Date.now() - failed.at < FAILURE_TTL_MS) {
    return { status: 'failed', message: failed.message }
  }
  return null
}

/**
 * Member-gated trigger (owner / collaborator / admin — the task membership gate's
 * exact semantics; RFC-453: the tasks route runs that gate right before this
 * call, where this function's first statement used to). Validation is synchronous
 * (409 when there is nothing to narrate), generation is async and single-flighted
 * per task; a re-trigger while running returns the SAME generating state.
 */
export async function triggerChangeNarrative(
  deps: ChangeNarrativeDeps,
  task: Task,
): Promise<{ status: 'generating'; startedAt: number }> {
  const existing = deps.state.generating.get(task.id)
  if (existing !== undefined) return { status: 'generating', startedAt: existing.startedAt }
  const inflight = deps.state.inflightTrigger.get(task.id)
  if (inflight !== undefined) return inflight

  const trigger = (async () => {
    // Synchronous-to-the-caller validation: base-commit / emptiness produce a
    // 4xx on the POST itself, not a background failure the user has to poll
    // for. Reuses the structural-diff computation (409/410 pass through).
    const input = await buildNarrativeInput(deps.workspace, task)
    if (input.groups.length === 0) {
      throw new DomainError(
        'narrative-nothing-to-narrate',
        'this task changed no files',
        'conflict',
      )
    }
    const startedAt = (deps.now ?? Date.now)()
    // Each trigger is its own attempt, so a regeneration after a failure runs
    // again: a hosted execution is durable per attempt identity, and with the
    // content digest alone the first attempt's recorded failure came back.
    const attempt = `${input.digest}:${ulid()}`
    const launched = deps.work.launch(
      CHANGE_NARRATIVE_WORK_KIND,
      (signal) => runGeneration(deps, task, input, attempt, signal),
      { abortOnClose: true },
    )
    if (!launched.admitted) throw databaseMaintenanceError()
    const promise = launched.settled
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        deps.state.failures.set(task.id, { message, at: Date.now() })
        deps.log?.warn('change-narrative generation failed', { taskId: task.id, message })
      })
      .finally(() => {
        deps.state.generating.delete(task.id)
      })
    deps.state.generating.set(task.id, { startedAt, promise })
    deps.state.failures.delete(task.id)
    return { status: 'generating' as const, startedAt }
  })()
  deps.state.inflightTrigger.set(task.id, trigger)
  trigger.finally(() => deps.state.inflightTrigger.delete(task.id)).catch(() => {})
  return trigger
}

async function runGeneration(
  deps: ChangeNarrativeDeps,
  task: Task,
  input: NarrativeInput,
  attempt: string,
  /** RFC-713: the admission's signal — aborted by a provider switch's freeze. */
  signal: AbortSignal,
): Promise<void> {
  const runtime = await deps.resolveRuntime({
    runtimeName: deps.runtimeName ?? null,
    defaultRuntime: deps.defaultRuntime ?? null,
  })
  const systemAgents = deps.systemAgents
  let forgetRetainedContents: (() => void) | undefined
  try {
    const retainedContents = systemAgents.retainedContents
    const forget = retainedContents.forget
    const result = await systemAgents.run({
      feature: 'change-narrative',
      observationDemand: {
        kind: 'change-narrative',
        originalId: task.id,
        originalAttempt: attempt,
        name: '变更叙述',
        parentTaskId: task.id,
        purpose: 'system',
      },
      ...(runtime.observationIdentity
        ? { runtimeObservationIdentity: runtime.observationIdentity }
        : {}),
      agentName: NARRATIVE_AGENT_NAME,
      systemPrompt: NARRATIVE_SYSTEM_PROMPT,
      prompt: buildNarrativePrompt(task, input),
      protocol: runtime.protocol,
      runtimeBinding: runtime.runtimeBinding,
      configDirEnv: runtime.configDir.env,
      configDirName: runtime.configDir.name,
      model: runtime.model,
      isSandbox: runtime.isSandbox,
      workspaceScope: systemAgents.workspaces.capture({ namespace: 'shared' }),
      // No budget of its own: generation runs in the background, so it takes
      // the system agents' default like intent turns and clarify follow-ups.
      // A 120 s budget cancelled every hosted narrative, whose Agent container
      // takes about three minutes per turn on a busy cluster (RFC-370).
      abortSignal: signal,
      log: deps.log,
    })
    const retainedRef = result.retainedRef
    forgetRetainedContents = () => forget.call(retainedContents, { retainedRef })
    if (result.status !== 'ok') {
      throw new Error(
        `narrative agent run failed: ${result.status}${result.resultError === undefined ? '' : ` (${result.resultError})`}`,
      )
    }
    const raw = extractJsonObject(result.eventText)
    if (raw === null || typeof raw !== 'object') {
      throw new Error('narrative agent produced no parsable JSON object')
    }
    const candidate = raw as Record<string, unknown>
    const narrative = changeNarrativeSchema.parse({
      version: 1,
      overview: candidate.overview,
      groups: candidate.groups ?? [],
      readingOrder: candidate.readingOrder ?? [],
      generatedAt: (deps.now ?? Date.now)(),
      inputDigest: input.digest === '' ? 'unknown' : input.digest,
    })
    // Drop group sentences whose key no longer exists (schema is lenient; key
    // drift between generation and render is expected across regenerations).
    const validKeys = new Set(input.groups.map((g) => g.key))
    const pruned: ChangeNarrative = {
      ...narrative,
      groups: narrative.groups.filter((g) => validKeys.has(g.key)),
    }

    // Deletion race (design §3.2-5): the task may be deleted while the agent
    // runs. Check before writing (skip entirely) and after (remove what we just
    // wrote so the deletion chain's removal stays final).
    const reads = codeReviewReads(deps.workspace)
    if ((await reads.workspace.findTask(task.id)) === null) return
    try {
      await reads.artifacts.writeNarrative(task.id, pruned)
    } catch {
      return // best-effort persistence; the trigger's browser still got 'generating'
    }
    if ((await reads.workspace.findTask(task.id)) === null) {
      await reads.artifacts.removeTask(task.id).catch(() => {})
    }
  } finally {
    try {
      forgetRetainedContents?.()
    } catch (error) {
      try {
        deps.log?.warn('narrative-retained-reference-forget-failed', {
          taskId: task.id,
          err: error instanceof Error ? error.message : String(error),
        })
      } catch {
        // Reference retirement diagnostics must not replace the generation outcome.
      }
    }
  }
}
