// The import of a skill archive: every skill in it is created, created under another name, put over an existing one, or
// left out, as the caller decided after the preview. Each is a write of its own: one that fails is reported and the
// rest goes on.

import {
  parseSkillZipEntries,
  SKILL_NAME_RE,
  type CommitSkillZipResponse,
  type SkillCandidate,
  type SkillZipCommitFailure,
  type SkillZipDecision,
  type SkillZipDecisionMap,
  type SkillZipError,
} from '@agent-workflow/shared'

import { DomainError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'

import { preserveSkillMarkdownBytes, renderSkillMarkdown } from '../../domain/skills/skillMarkdown'
import { decodeSkillToken, skillTokenFence } from '../../domain/skills/skillToken'
import {
  skillVersionCompositeDrifted,
  type SkillVersionCompositeExpectation,
} from '../../domain/skills/skillVersionCommit'
import { decodeZip } from '../../domain/zipArchive'
import type { SkillOperationContext } from '../../public/participants'
import type { SkillContentReader } from './contentReader'
import type { SkillAccessPort, SkillImportTarget, SkillRowReads, SkillWriteStore } from './ports'
import { skillContentReference } from './skillContentQueries'
import type { SkillWrites } from './skillWrites'
import { decodeSkillText, skillTextBytes } from './textView'

const log = createLogger('skill-zip')

export interface SkillZipCommitPorts {
  readonly rows: Pick<SkillRowReads, 'get' | 'importTarget' | 'importTargets'>
  readonly access: Pick<SkillAccessPort, 'canView' | 'canEdit'>
  readonly reader: SkillContentReader
  readonly writes: Pick<SkillWriteStore, 'advance'>
  readonly create: SkillWrites['createWith']
}

type Refusal = Pick<SkillZipCommitFailure, 'code' | 'message'>
type OverwriteDecision = Extract<SkillZipDecision, { action: 'overwrite' }>
type Destination =
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'new' }
  | {
      readonly kind: 'existing'
      readonly target: SkillImportTarget
      readonly fence: SkillVersionCompositeExpectation
    }

const refused = (code: Refusal['code'], message: string): Destination => ({
  kind: 'refused',
  refusal: { code, message },
})

/** What the overwrite was decided on, or `null` when the target is no longer that. The commit checks it once more. */
function previewedFence(
  candidate: SkillCandidate,
  decision: OverwriteDecision,
  target: SkillImportTarget,
): SkillVersionCompositeExpectation | null {
  const token = decodeSkillToken(decision.expectedToken)
  if (token === null || target.name !== candidate.name) return null
  const fence = {
    ...skillTokenFence(token),
    expectedOwnerUserId: decision.expectedOwnerUserId,
    expectedAclRevision: decision.expectedAclRevision,
    expectedVisibility: decision.expectedVisibility,
  }
  return skillVersionCompositeDrifted(target, fence) ? null : fence
}

function mainContent(candidate: SkillCandidate, name: string): string {
  return renderSkillMarkdown({
    name,
    description: candidate.description,
    bodyMd: candidate.bodyMd,
    frontmatterExtra: candidate.frontmatterExtra,
  })
}

export async function commitSkillZip(
  { rows, access, reader, writes, create }: SkillZipCommitPorts,
  authority: SkillOperationContext,
  archive: Uint8Array,
  decisions: SkillZipDecisionMap,
): Promise<CommitSkillZipResponse> {
  /** The very skill the preview showed, found by its id: a name may meanwhile belong to another. */
  async function previewedTarget(
    candidate: SkillCandidate,
    decision: OverwriteDecision,
  ): Promise<Destination> {
    const gone = refused(
      'resource-operation-stale',
      'the previewed overwrite target is no longer available; review the ZIP again',
    )
    const target = await rows.importTarget(decision.skillId)
    // One that is gone and one the caller may not see get the same answer.
    if (target === null || !(await access.canView(authority, target))) return gone
    if (!(await access.canEdit(authority, target))) {
      return refused(
        'skill-overwrite-forbidden',
        'you can no longer overwrite the previewed skill; review the ZIP again',
      )
    }
    if (!target.available) return gone
    const fence = previewedFence(candidate, decision, target)
    return fence === null
      ? refused(
          'resource-operation-stale',
          'the previewed overwrite target changed; review the ZIP again',
        )
      : { kind: 'existing', target, fence }
  }

  /** Names are taken per owner; one held by a skill nobody can use at the moment is taken as well. */
  async function newSkill(name: string): Promise<Destination> {
    const own = (await rows.importTargets([name])).filter(
      ({ ownerUserId }) => ownerUserId === authority.user.id,
    )
    if (own.length === 0) return { kind: 'new' }
    return refused(
      'skill-rename-conflict',
      own.some(({ available }) => available)
        ? `skill '${name}' already exists for this owner; pick a different name or choose Overwrite`
        : `target name '${name}' is held by an unavailable skill for this owner; pick a different name`,
    )
  }

  /** The bytes of the SKILL.md it replaces, where they say the same: importing what is there already adds no version. */
  async function overwritingMain(
    candidate: SkillCandidate,
    target: SkillImportTarget,
  ): Promise<string> {
    let previous: string | null = null
    try {
      previous = decodeSkillText(await reader.readMain(skillContentReference(target)))
    } catch {
      // Nothing of it is carried over, so an old file that cannot be read does not stand in the way.
    }
    return preserveSkillMarkdownBytes(previous, mainContent(candidate, candidate.name))
  }

  const { skills: candidates, errors } = parseSkillZipEntries(decodeZip(archive))
  const decisionOf = new Map(Object.entries(decisions))
  const written = new Set<string>()
  const outcome: CommitSkillZipResponse = { created: [], updated: [], skipped: [], failed: [] }

  for (const candidate of candidates) {
    const decision = decisionOf.get(candidate.name)
    if (decision === undefined || decision.action === 'skip') {
      outcome.skipped.push({
        name: candidate.name,
        reason: decision === undefined ? 'no decision in request' : 'skipped by user',
      })
      continue
    }
    const name = decision.action === 'rename' ? decision.newName : candidate.name
    const fail = (refusal: Refusal) => outcome.failed.push({ name: candidate.name, ...refusal })
    if (!SKILL_NAME_RE.test(name)) {
      fail({
        code: 'skill-name-invalid',
        message: `target name '${name}' is not a valid skill name`,
      })
      continue
    }
    if (written.has(name)) {
      fail({
        code: 'skill-rename-conflict',
        message: `target name '${name}' already taken by another candidate in this import`,
      })
      continue
    }
    const destination =
      decision.action === 'overwrite'
        ? await previewedTarget(candidate, decision)
        : await newSkill(name)
    if (destination.kind === 'refused') {
      fail(destination.refusal)
      continue
    }

    const files = candidate.files.map(({ relPath, bytes }) => ({ path: relPath, content: bytes }))
    try {
      if (destination.kind === 'new') {
        const created = await create(
          authority,
          { name, description: candidate.description },
          { kind: 'files', files, mainContent: skillTextBytes(mainContent(candidate, name)) },
        )
        outcome.created.push(created)
      } else {
        const { target, fence } = destination
        await writes.advance({
          skillId: target.id,
          change: {
            kind: 'replace-files',
            files,
            mainContent: skillTextBytes(await overwritingMain(candidate, target)),
          },
          description: candidate.description,
          authorUserId: authority.user.id,
          fence,
        })
        const updated = await rows.get(target.id)
        if (updated !== null) outcome.updated.push(updated)
      }
      written.add(name)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error('zip-commit: skill write failed', {
        candidate: candidate.name,
        target: name,
        error: message,
      })
      fail({ code: failureCode(error, destination.kind), message })
    }
  }

  for (const [name, decision] of decisionOf) {
    if (candidates.some((candidate) => candidate.name === name)) continue
    const refusal = decision.action === 'skip' ? undefined : previewRefusal(errors, name)
    if (refusal === undefined)
      outcome.skipped.push({ name, reason: 'no matching candidate in zip' })
    else outcome.failed.push({ name, ...refusal })
  }
  return outcome
}

/** A skill with a text or a file name that is not let in is no candidate. Asked for all the same, it fails as the preview said. */
function previewRefusal(errors: readonly SkillZipError[], skill: string): Refusal | undefined {
  for (const { path, code, message } of errors) {
    if (
      (code === 'text-nul-character' && path === skill) ||
      ((code === 'skill-file-path-invalid' || code === 'skill-file-path-conflict') &&
        path.startsWith(`${skill}/`))
    ) {
      return { code, message }
    }
  }
  return undefined
}

/** A write that lost to another between the checks above and its commit reads like the check that would have caught it. */
function failureCode(error: unknown, destination: 'new' | 'existing'): Refusal['code'] {
  const code = error instanceof DomainError ? error.code : undefined
  switch (code) {
    case 'skill-name-in-use':
      return 'skill-rename-conflict'
    case 'resource-operation-stale':
      return destination === 'existing' ? code : 'skill-write-failed'
    // The disk may refuse a name the rule lets in.
    case 'skill-file-path-invalid':
    case 'skill-file-path-conflict':
      return code
    default:
      return 'skill-write-failed'
  }
}
