// RFC-072 — download a worktree output file (a path<ext> / markdown_file port's
// value is a worktree-relative path, not its content).
//
// RFC-286 F2：bare fetch 收敛——下载走 api.getBlob（auth + 结构化错误解码 +
// 显式大预算），存盘走 lib/download 的 saveBlobAs 单点；本文件不再自带
// `http-<status>` 压平的第二 decoder（后端 code 原样进 ApiError）。

import { api, ApiError } from '@/api/client'
import { DOWNLOAD_DEADLINE_MS, saveBlobAs } from '@/lib/download'

/**
 * Path of the raw-bytes download endpoint (RFC-005
 * `GET /api/worktree-files/:taskId/*`) for one worktree file; the request adds
 * the daemon's address. Unlike the JSON
 * preview endpoint this one has no 2 MiB cap, so oversized files download in
 * full. Each path segment is encodeURIComponent'd then rejoined with a literal
 * '/', which round-trips correctly through the endpoint's single
 * decodeURIComponent — spaces / '#' / '?' / '%' in names are all safe.
 */
export function worktreeFilePath(taskId: string, relPath: string): string {
  const segments = relPath
    .split('/')
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
  return `/api/worktree-files/${encodeURIComponent(taskId)}/${segments.join('/')}`
}

/** The basename a download should be saved as; '/'-only or empty → 'download'. */
export function downloadBaseName(relPath: string): string {
  const segments = relPath.split('/').filter((s) => s.length > 0)
  return segments.length > 0 ? (segments[segments.length - 1] as string) : 'download'
}

/** Fetch `relPath` from the task worktree and trigger a browser download named
 *  after the path's basename. Throws ApiError on a non-2xx response. */
export async function downloadWorktreeFile(
  taskId: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const blob = await api.getBlob(worktreeFilePath(taskId, relPath), undefined, {
    deadlineMs: DOWNLOAD_DEADLINE_MS,
    ...(signal !== undefined ? { signal } : {}),
  })
  saveBlobAs(blob, downloadBaseName(relPath))
}

/** RFC-193 §4.7 — the port-artifacts item path (emit-time archive read). */
export function portArtifactItemPath(
  taskId: string,
  runId: string,
  port: string,
  item = 0,
): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/port-artifacts/${encodeURIComponent(
    runId,
  )}/${encodeURIComponent(port)}?item=${item}`
}

/** Full-URL variant——tasks.preview 用带 Authorization 头的原生 fetch 读文本，
 *  绕过 api 客户端故需绝对地址（不是 <img src>，img 带不了鉴权头——实现门路 2
 *  P3-3 勘误）。 */
export function portArtifactItemUrl(
  base: string,
  taskId: string,
  runId: string,
  port: string,
  item = 0,
): string {
  return new URL(portArtifactItemPath(taskId, runId, port, item), base).toString()
}

/**
 * RFC-193 — download a path port's file via the emit-time archive (immune to
 * wrapper scoping / worktree GC), falling back to the worktree-files route on
 * 404 (legacy rows without an archive). Any other failure propagates.
 * RFC-286 F2：api.getBlob 对 !ok 一律 throw，回退链改写为 catch ApiError 404。
 */
export async function downloadPortArtifact(
  taskId: string,
  runId: string,
  port: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<void> {
  let blob: Blob
  try {
    blob = await api.getBlob(portArtifactItemPath(taskId, runId, port), undefined, {
      deadlineMs: DOWNLOAD_DEADLINE_MS,
      ...(signal !== undefined ? { signal } : {}),
    })
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return downloadWorktreeFile(taskId, relPath, signal)
    }
    throw error
  }
  saveBlobAs(blob, downloadBaseName(relPath))
}
