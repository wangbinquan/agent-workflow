/** 目标合同只按 seq 排序；负数合法，NULL/ID 兼容只留在 oracle。 */
export function compareRunSequence(
  a: { readonly seq: number },
  b: { readonly seq: number },
): number {
  if (!Number.isSafeInteger(a.seq) || !Number.isSafeInteger(b.seq))
    throw new Error('run-sequence-required')
  return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0
}
