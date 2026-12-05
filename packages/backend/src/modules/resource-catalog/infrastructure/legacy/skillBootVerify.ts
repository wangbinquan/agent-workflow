import { skillRowPath } from '../databaseSkillTrees'
// RFC-170 §invariant④ / §10 (T-BOOT) — managed-skill snapshot integrity
// reverification + the SINGLE availability predicate.
//
// A managed skill's version snapshot (versions/v<contentVersion>/files) is the
// sole content authority (§6a/§13). But a durable `version_state='snapshot-
// authoritative'` only records that the FIRST adoption was trusted — it does NOT
// prove the snapshot is still intact THIS boot (G6-4: a snapshot could be
// corrupted offline; a permanently-authoritative flag would keep signing tokens
// over garbage and let a save mint the corruption as a new authoritative version).
//
// So: before opening HTTP the boot barrier ACTIVATES an empty availability set;
// after HTTP opens, a background pass re-hashes every managed
// snapshot against its recorded `content_hash`. Passing skills enter the session instance's verified set (RFC-652:
// one `SkillBootAvailability` per session, attached to its database handle; boot-epoch scoped, NOT persisted,
// managed only); failing ones
// are CAS'd to `version_state='quarantined'` (fail-closed). Quarantined rows stay
// in the boot rescan, so a later-restored snapshot (backup/re-sync) that matches
// the recorded hash again exits quarantine on the next boot. Every gate
// (detail/list/runtime/token-writer/scheduler) shares the instance's `isAvailable`.
//
// A handle with no instance attached is ungated (maintenance worker, CLI, unit tests); production attaches one per
// session before any module is composed and activates it before any consumer/HTTP can observe persisted rows.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { databaseStateKey, databaseStateOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { SkillSnapshotInspector } from '../../application/skills/lifecycleContentStore'
import { createFileSkillSnapshotInspector } from '../local/fileSkillSnapshotInspector'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('skill-boot-verify')

/** The minimal row shape the availability predicate needs. */
export interface SkillAvailabilityRow {
  id: string
  reservationState?: string | null
  versionState?: string | null
}

/**
 * RFC-652: one daemon session's skill boot availability (RFC-170 §invariant④). Bootstrap constructs it per session
 * and attaches it to the session's database; consumers read it from the handle they work on.
 */
export interface SkillBootAvailability {
  /** Production boot boundary: hide every persisted skill until this boot verifies it (clears, then activates). */
  activate(): void
  isActive(): boolean
  /** A just-written / freshly-verified managed snapshot is available immediately. */
  markVerified(skillId: string): void
  /** A committed generation is hidden until its exact live publish is proven. */
  unmarkVerified(skillId: string): void
  isVerified(skillId: string): boolean
  /**
   * The ONE availability predicate shared by every skill entry point. True (no gating) until activated. Once active
   * (RFC-178: skills are managed-only): reservation 'ready' + version_state 'snapshot-authoritative' + verified this
   * boot (content re-hash passed) — a durable authoritative flag alone is NOT enough (G6-4).
   */
  isAvailable(row: SkillAvailabilityRow): boolean
  /**
   * The RUNTIME injection variant, keyed only on (id, sourceKind): a managed skill must be verified this boot to be
   * staged into a spawn; a `project` skill is not a platform snapshot and is not gated. True until activated.
   */
  isInjectable(skill: { readonly id: string; readonly sourceKind: 'managed' | 'project' }): boolean
}

/** Marks that a reverify pass re-activates the gate without clearing (the boot step already cleared it). */
const keepVerified = Symbol('skill-boot-availability-keep-verified')
interface ReactivatableSkillBootAvailability extends SkillBootAvailability {
  readonly [keepVerified]: () => void
}

export function createSkillBootAvailability(): SkillBootAvailability {
  /** Managed skillIds whose CURRENT snapshot passed integrity re-hash THIS boot. */
  const verified = new Set<string>()
  /** The gate only restricts once activated (production boot). */
  let active = false
  const availability: ReactivatableSkillBootAvailability = {
    activate() {
      verified.clear()
      active = true
    },
    [keepVerified]() {
      active = true
    },
    isActive: () => active,
    markVerified(skillId) {
      verified.add(skillId)
    },
    unmarkVerified(skillId) {
      verified.delete(skillId)
    },
    isVerified: (skillId) => verified.has(skillId),
    isAvailable(row) {
      if (!active) return true
      return (
        (row.reservationState ?? 'ready') === 'ready' &&
        row.versionState === 'snapshot-authoritative' &&
        verified.has(row.id)
      )
    },
    isInjectable(skill) {
      if (!active) return true
      if (skill.sourceKind === 'managed') return verified.has(skill.id)
      return true
    },
  }
  return Object.freeze(availability)
}

/** A handle no session attached an instance to (maintenance worker, CLI, tests): never gated, marks ignored. */
const UNGATED: SkillBootAvailability = Object.freeze({
  activate() {
    throw new Error('skill-boot-availability-unattached')
  },
  isActive: () => false,
  markVerified: () => undefined,
  unmarkVerified: () => undefined,
  isVerified: () => false,
  isAvailable: () => true,
  isInjectable: () => true,
})

interface SkillBootAvailabilityState {
  availability: SkillBootAvailability
}
const skillBootAvailabilityState = databaseStateKey<SkillBootAvailabilityState>(() => ({
  availability: UNGATED,
}))

/**
 * Attach the session's instance to its own database (RFC-548 per-database state). Returns the detach, which restores
 * the ungated default only while this exact instance is still the attached one.
 */
export function attachSkillBootAvailability(
  db: object,
  availability: SkillBootAvailability,
): () => void {
  const state = databaseStateOf(db, skillBootAvailabilityState)
  state.availability = availability
  return () => {
    if (state.availability === availability) state.availability = UNGATED
  }
}

/** The instance attached to `handle`'s database (its transactions share it); the ungated default when none is. */
export function skillBootAvailabilityOf(handle: object): SkillBootAvailability {
  return databaseStateOf(handle, skillBootAvailabilityState).availability
}

function reactivate(availability: SkillBootAvailability): void {
  const reactivatable = availability as Partial<ReactivatableSkillBootAvailability>
  if (reactivatable[keepVerified] === undefined) availability.activate()
  else reactivatable[keepVerified]()
}

interface ReverifySkill {
  id: string
  name: string
  contentVersion: number
}

type VerifyOutcome = 'verified' | 'quarantined' | 'superseded'

interface BootVerifyOptions {
  appHome: string
  /** The session's instance; defaults to the one attached to the database handle. */
  availability?: SkillBootAvailability
  snapshotInspector?: SkillSnapshotInspector
  /** Test-only race seam, after filesystem inspection and before generation CAS. */
  __beforeFinalizeForTest?: (event: {
    skillId: string
    contentVersion: number
    verdict: 'verified' | 'quarantined'
  }) => void | Promise<void>
}

/**
 * Re-hash a managed skill's CURRENT snapshot against its recorded content_hash.
 * Every historical snapshot and the live tree must first pass a strict shape
 * proof (real directories + regular files only), then match its recorded hash.
 * Passing marks the skill boot-verified; failing CAS-quarantines it fail-closed.
 */
export async function verifyManagedSnapshot(
  db: PersistenceDb,
  opts: BootVerifyOptions,
  skill: ReverifySkill,
): Promise<VerifyOutcome> {
  const availability = opts.availability ?? skillBootAvailabilityOf(db)
  let inspected = skill
  // A concurrent legitimate commit may advance contentVersion while the old
  // generation is being inspected. Retry from the fresh row; never quarantine
  // or unverify the new authoritative generation on an old verdict.
  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await inspectManagedSnapshot(db, opts, inspected)
    await opts.__beforeFinalizeForTest?.({
      skillId: inspected.id,
      contentVersion: inspected.contentVersion,
      verdict: result.ok ? 'verified' : 'quarantined',
    })
    if (result.ok) {
      const finalized = await databaseSessionFor(db).transaction(async (tx) => {
        const { skills } = tablesOf(tx)
        const current = (
          await tx
            .select({
              contentVersion: skills.contentVersion,
              reservationState: skills.reservationState,
            })
            .from(skills)
            .where(eq(skills.id, inspected.id))
            .limit(1)
        )[0]
        if (
          current === undefined ||
          current.contentVersion !== inspected.contentVersion ||
          current.reservationState !== 'ready'
        ) {
          return false
        }
        await tx
          .update(skills)
          .set({ versionState: 'snapshot-authoritative' })
          .where(
            and(eq(skills.id, inspected.id), eq(skills.contentVersion, inspected.contentVersion)),
          )
        return true
      })
      if (finalized) {
        availability.markVerified(inspected.id)
        return 'verified'
      }
    } else {
      const quarantined = await databaseSessionFor(db).transaction(async (tx) => {
        const { skills } = tablesOf(tx)
        const current = (
          await tx
            .select({
              contentVersion: skills.contentVersion,
              reservationState: skills.reservationState,
            })
            .from(skills)
            .where(eq(skills.id, inspected.id))
            .limit(1)
        )[0]
        if (
          current === undefined ||
          current.contentVersion !== inspected.contentVersion ||
          current.reservationState !== 'ready'
        ) {
          return false
        }
        await tx
          .update(skills)
          .set({ versionState: 'quarantined' })
          .where(
            and(eq(skills.id, inspected.id), eq(skills.contentVersion, inspected.contentVersion)),
          )
        return true
      })
      if (quarantined) {
        availability.unmarkVerified(inspected.id)
        log.warn('managed skill snapshot quarantined this boot', {
          skillId: inspected.id,
          name: inspected.name,
          reason: result.reason,
        })
        return 'quarantined'
      }
    }

    const { skills } = tablesOf(db)
    const fresh = (
      await db
        .select({
          id: skills.id,
          name: skills.name,
          contentVersion: skills.contentVersion,
        })
        .from(skills)
        .where(eq(skills.id, inspected.id))
        .limit(1)
    )[0]
    if (fresh === undefined) return 'superseded'
    inspected = fresh
  }
  // Repeated generation churn is not corruption. Leave the newest writer's
  // verified-set decision untouched and let a later boot pass inspect it.
  log.warn('managed skill snapshot verification deferred after generation churn', {
    skillId: inspected.id,
  })
  return 'superseded'
}

async function inspectManagedSnapshot(
  db: PersistenceDb,
  opts: BootVerifyOptions,
  skill: ReverifySkill,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const reject = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })
  try {
    const { skillVersions } = tablesOf(db)
    const versions = (await db
      .select({
        versionIndex: skillVersions.versionIndex,
        contentRefJson: skillVersions.contentRefJson,
        contentInlineBytes: skillVersions.contentInlineBytes,
        contentHash: skillVersions.contentHash,
      })
      .from(skillVersions)
      .where(eq(skillVersions.skillId, skill.id))) as Array<{
      versionIndex: number
      contentRefJson: string
      contentInlineBytes: Uint8Array | null
      contentHash: string | null
    }>
    const current = versions.find((version) => version.versionIndex === skill.contentVersion)
    if (current === undefined || current.contentHash === null) {
      return reject('no current version row / hash')
    }
    const indices = versions.map((version) => version.versionIndex).sort((a, b) => a - b)
    if (
      indices.length !== skill.contentVersion ||
      indices.some((version, offset) => version !== offset + 1)
    ) {
      return reject('version history is not the complete 1..contentVersion sequence')
    }
    const selected: { version: number; reference: string; contentHash: string }[] = []
    for (const version of versions) {
      if (version.contentHash === null) {
        return reject(`version ${version.versionIndex} has no content hash`)
      }
      selected.push({
        version: version.versionIndex,
        reference: skillRowPath(version, skill.id, `version:${version.versionIndex}`)!,
        contentHash: version.contentHash,
      })
    }
    const inspector = opts.snapshotInspector ?? createFileSkillSnapshotInspector(opts.appHome, db)
    return await inspector.inspect({
      skillId: skill.id,
      currentVersion: skill.contentVersion,
      versions: selected,
    })
  } catch (err) {
    return reject(
      `snapshot verification I/O failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/**
 * RFC-170 §invariant④ — the post-HTTP background reverify. ACTIVATES the gate,
 * then re-verifies every managed snapshot (`snapshot-authoritative` recheck +
 * `snapshot-unverified` first-adoption deep verify + `quarantined` recovery
 * probe). Passing skills join the session instance's verified set; a passing non-authoritative
 * state is promoted to `snapshot-authoritative`. Rescanning quarantined rows
 * is what makes quarantine RECOVERABLE: a skill whose snapshot was
 * corrupted/lost and later restored (backup, re-sync) passes the same
 * content_hash check that granted trust originally and comes back on the next
 * boot — without this, quarantine was a one-way door with no UI surface and
 * DB surgery as the only exit. A still-corrupt snapshot re-fails the hash and
 * simply stays quarantined.
 *
 * The recovery probe is limited to reservationState='ready' rows (Codex P1):
 * op-recovery also quarantines rows in IMPOSSIBLE op states — e.g. a broken
 * reserve op whose row never reached 'ready' but whose v1 snapshot happens to
 * hash clean. A snapshot match proves content integrity only, not that the
 * create/reservation invariants hold, and `resolveSkills` gates injection on
 * the verified set alone — so lifting such a row's quarantine could stage a
 * never-published skill into a spawn. Those rows stay fail-closed.
 * No global barrier — a large legit tree is just "available later", never
 * quarantined for size.
 */
export async function runBootSnapshotReverify(
  db: PersistenceDb,
  opts: BootVerifyOptions,
): Promise<{ verified: number; quarantined: number }> {
  const availability = opts.availability ?? skillBootAvailabilityOf(db)
  reactivate(availability)
  const { skills } = tablesOf(db)
  const rows = (await db
    .select({
      id: skills.id,
      name: skills.name,
      contentVersion: skills.contentVersion,
      versionState: skills.versionState,
      reservationState: skills.reservationState,
    })
    .from(skills)
    .where(
      inArray(skills.versionState, [
        'snapshot-authoritative',
        'snapshot-unverified',
        'quarantined',
      ]),
    )
    .orderBy(skills.id)) as Array<
    ReverifySkill & { versionState: string; reservationState: string }
  >
  let verified = 0
  let quarantined = 0
  for (const r of rows) {
    if (r.versionState === 'quarantined' && r.reservationState !== 'ready') {
      quarantined++ // op-recovery fail-closed on a never-published row — not ours to lift
      continue
    }
    const outcome = await verifyManagedSnapshot(db, { ...opts, availability }, r)
    if (outcome === 'verified') {
      verified++
      if (r.versionState === 'quarantined') {
        log.info('quarantined skill snapshot verified again; restored', {
          skillId: r.id,
          name: r.name,
        })
      }
    } else if (outcome === 'quarantined') {
      quarantined++
    }
  }
  log.info('boot snapshot reverify complete', { verified, quarantined, scanned: rows.length })
  return { verified, quarantined }
}
