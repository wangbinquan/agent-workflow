// RFC-310 PR-3 T33 —— 已发布 adapter 的绑定解析：`id@revision` → 该 revision 冻结的 adapter 内容。
import {
  developmentAdapterContentSchema,
  type DevelopmentAdapterContent,
} from '@/modules/integration/domain/developmentAdapterDefinition'

/** A ref that names no published revision, or a revision whose content does not parse, is null. */
export function createAsyncDbAdapterBindingResolver(
  getRevision: (id: string, revision: number) => Promise<{ readonly contentJson: string } | null>,
): (adapterBindingRef: string) => Promise<DevelopmentAdapterContent | null> {
  return async (adapterBindingRef) => {
    const at = adapterBindingRef.lastIndexOf('@')
    if (at <= 0) return null
    const revision = Number(adapterBindingRef.slice(at + 1))
    if (!Number.isInteger(revision) || revision <= 0) return null
    const row = await getRevision(adapterBindingRef.slice(0, at), revision)
    if (row === null) return null
    const parsed = developmentAdapterContentSchema.safeParse(JSON.parse(row.contentJson))
    return parsed.success ? parsed.data : null
  }
}
