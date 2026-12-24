// The live files of a skill, put back from its current version when they are gone (a boot step).

import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillContentBinding } from '../../application/ports/skillContentBinding'

/**
 * Startup self-heal: for every managed skill, restore live files/ from the
 * current version snapshot ONLY when live is lost entirely (files/SKILL.md
 * missing — e.g. deleted out-of-band). Idempotent; safe to call repeatedly.
 *
 * Deliberately does NOT clobber an existing-but-differing live files/ from the
 * snapshot (Codex P1): an out-of-band writer (manual edits under ~/.agent-workflow;
 * every platform write path — editor, fusion, restore, and both ZIP import
 * branches — goes through the skill write scene now) may have legitimately changed live,
 * and overwriting it with the recorded snapshot would silently lose that write.
 * A write that crashed between its commit and its publication is not this
 * step's business: the recovery of its record publishes it.
 */
export async function reconcileSkillLiveFiles(
  db: PersistenceDb,
  { lifecycleContent }: Pick<SkillContentBinding, 'lifecycleContent'>,
): Promise<void> {
  const { skills } = tablesOf(db)
  for (const skill of await db.select().from(skills)) {
    try {
      const [fresh] = await db.select().from(skills).where(eq(skills.id, skill.id))
      if (fresh === undefined) continue
      await lifecycleContent.restoreLiveIfMissing(skill.id, fresh.contentVersion)
    } catch {
      // best-effort per skill; never block startup
    }
  }
}
