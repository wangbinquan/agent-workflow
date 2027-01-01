// RFC-075 — what the row of an automatic commit&push has stored of its outcome (`commit_push_json`). A row that was cut short
// or broke off without an outcome has stored nothing.
import { CommitPushMetaSchema, type CommitPushMeta } from '@agent-workflow/shared'

/** `null` when nothing is stored, or nothing that can be read. */
export function storedCommitPush(json: string | null): CommitPushMeta | null {
  if (json === null) return null
  try {
    return CommitPushMetaSchema.safeParse(JSON.parse(json)).data ?? null
  } catch {
    return null
  }
}
