// RFC-201 T3.2 — controlled Skill file editor adapter.
//
// This component owns selection and read queries only.  Create/update/delete
// are staged into route-owned edit scopes; it never sends a persistence request.

import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { FileNode } from '@agent-workflow/shared'
import { api, type ApiError } from '@/api/client'
import { resolveApiError } from '@/i18n/errors'
import type { EditScopeState } from '@/lib/edit-scope'
import {
  newSkillFileName,
  undoDeleteConflict,
  type SkillFileDraft,
  type SkillFileScopes,
} from '@/lib/skill-composite-draft'
import { EmptyState } from './EmptyState'
import { ErrorBanner } from './ErrorBanner'
import { TextArea, TextInput } from './Form'
import { LoadingState } from './LoadingState'
import { NoticeBanner } from './NoticeBanner'

const NOT_LOADED: readonly FileNode[] = []

export interface SkillFileTreeProps {
  skillId: string
  readonly?: boolean
  readonlyPaths?: readonly string[]
  selected: string | null
  onSelectedChange: (path: string | null) => void
  newPath: string
  onNewPathChange: (path: string) => void
  fileScopes: SkillFileScopes
  onFileLoaded: (path: string, content: string, issuedEpoch: number) => void
  onFileChange: (path: string, content: string) => void
  onStageCreate: (path: string) => void
  onStageDelete: (path: string) => void
  onUndo: (path: string) => void
  busy?: boolean
}

export function SkillFileTree({
  skillId,
  readonly = false,
  readonlyPaths = [],
  selected,
  onSelectedChange,
  newPath,
  onNewPathChange,
  fileScopes,
  onFileLoaded,
  onFileChange,
  onStageCreate,
  onStageDelete,
  onUndo,
  busy = false,
}: SkillFileTreeProps) {
  const { t } = useTranslation()
  const treeKey = ['skill-files', skillId]
  const [newRefusal, setNewRefusal] = useState<string | ApiError | null>(null)
  const newErrorId = useId()
  const readEpochRef = useRef(0)
  const onFileLoadedRef = useRef(onFileLoaded)

  useEffect(() => {
    onFileLoadedRef.current = onFileLoaded
  }, [onFileLoaded])

  const tree = useQuery<FileNode[]>({
    queryKey: treeKey,
    queryFn: ({ signal }) =>
      api.get(`/api/skills/${encodeURIComponent(skillId)}/files`, undefined, signal),
  })

  const selectedScope = selected === null ? undefined : fileScopes[selected]
  const shouldReadSelected =
    selected !== null && (selectedScope === undefined || selectedScope.baseline.exists)
  const file = useQuery<{ content: string }>({
    queryKey:
      selected === null ? ['skill-file', skillId, '__none__'] : ['skill-file', skillId, selected],
    enabled: shouldReadSelected,
    queryFn: ({ signal }) =>
      api.get(`/api/skills/${encodeURIComponent(skillId)}/file`, { path: selected ?? '' }, signal),
  })

  useEffect(() => {
    if (selected === null || file.data === undefined || file.dataUpdatedAt === 0) return
    readEpochRef.current += 1
    onFileLoadedRef.current(selected, file.data.content, readEpochRef.current)
  }, [file.data, file.dataUpdatedAt, selected])

  const nodes = tree.data ?? NOT_LOADED
  const rows = useMemo(() => {
    const files = new Set(nodes.filter(({ type }) => type === 'file').map(({ path }) => path))
    const added = Object.entries(fileScopes)
      .filter(([path, { draft }]) => draft.exists && !files.has(path))
      .map(([path]): FileNode => ({ path, type: 'file' }))
    // An older release could store a file and a folder of one name: each has its row, the file first.
    return [...nodes, ...added].sort(
      (left, right) => left.path.localeCompare(right.path) || right.type.localeCompare(left.type),
    )
  }, [fileScopes, nodes])

  const undoRefusal =
    selected !== null && selectedScope?.draft.exists === false
      ? undoDeleteConflict(nodes, fileScopes, selected)
      : null

  const name = newSkillFileName(nodes, fileScopes, newPath)

  function handleAdd() {
    if (!name.ok) {
      setNewRefusal(name.refusal)
      return
    }
    setNewRefusal(null)
    onStageCreate(name.path)
    onSelectedChange(name.path)
  }

  const newError =
    newRefusal === null
      ? null
      : typeof newRefusal === 'string'
        ? { title: t(newRefusal), hint: undefined }
        : resolveApiError(newRefusal)
  const newPathNote =
    newError !== null
      ? newError.hint
      : name.ok && name.path !== newPath
        ? t('skills.fileNewPathStoredAs', { path: name.path })
        : undefined

  const pendingLabel = (scope: EditScopeState<SkillFileDraft> | undefined): string | null => {
    if (scope === undefined || !scope.dirty) return null
    if (!scope.baseline.exists && scope.draft.exists) return t('skills.filePendingCreate')
    if (scope.baseline.exists && !scope.draft.exists) return t('skills.filePendingDelete')
    return t('skills.filePendingUpdate')
  }

  return (
    <div className="file-tree" tabIndex={-1}>
      <div className="file-tree__sidebar">
        <div className="file-tree__header">{t('skills.fileTreeHeader')}</div>
        {tree.isLoading && <LoadingState size="compact" />}
        {tree.error !== null && tree.error !== undefined && (
          <ErrorBanner error={tree.error} onRetry={() => void tree.refetch()} />
        )}
        {tree.data !== undefined && rows.length === 0 && (
          <EmptyState title={t('skills.fileTreeEmpty')} size="compact" />
        )}
        <ul className="file-tree__list">
          {rows.map((fileNode) => {
            const isFile = fileNode.type === 'file'
            const status = isFile ? pendingLabel(fileScopes[fileNode.path]) : null
            return (
              <li key={`${fileNode.type}:${fileNode.path}`}>
                <button
                  type="button"
                  className={`file-tree__item ${isFile && selected === fileNode.path ? 'file-tree__item--active' : ''}`}
                  onClick={() => onSelectedChange(fileNode.path)}
                  disabled={!isFile}
                >
                  <span className="file-tree__icon">{isFile ? '·' : '▸'}</span>
                  <span className="file-tree__path">{fileNode.path}</span>
                  {status !== null && <span className="chip chip--tight">{status}</span>}
                </button>
              </li>
            )
          })}
        </ul>
        {!readonly && (
          <div className="file-tree__new">
            <div className="file-tree__add">
              <TextInput
                value={newPath}
                onChange={(value) => {
                  onNewPathChange(value)
                  setNewRefusal(null)
                }}
                placeholder={t('skills.fileNewPathPlaceholder')}
                data-testid="skill-new-path"
                disabled={busy}
                {...(newError !== null && { 'aria-invalid': true, 'aria-describedby': newErrorId })}
              />
              <button type="button" className="btn btn--sm" onClick={handleAdd} disabled={busy}>
                {t('skills.fileStageAddButton')}
              </button>
            </div>
            {newError !== null && (
              <span id={newErrorId} className="form-field__error" role="alert">
                {newError.title}
              </span>
            )}
            {newPathNote !== undefined && <span className="form-field__hint">{newPathNote}</span>}
          </div>
        )}
      </div>

      <div className="file-tree__editor">
        {selected === null ? (
          <EmptyState title={t('skills.fileEditorEmpty')} size="compact" />
        ) : selectedScope === undefined && file.isLoading ? (
          <LoadingState label={t('skills.fileLoadingNamed', { name: selected })} size="compact" />
        ) : file.error !== null && file.error !== undefined && selectedScope === undefined ? (
          <ErrorBanner error={file.error} onRetry={() => void file.refetch()} />
        ) : selectedScope === undefined ? (
          <LoadingState label={t('skills.fileLoadingNamed', { name: selected })} size="compact" />
        ) : !selectedScope.draft.exists ? (
          <>
            <EmptyState
              title={t('skills.fileDeleteStagedTitle', { path: selected })}
              description={t('skills.fileDeleteStagedDescription')}
              size="compact"
              action={
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => onUndo(selected)}
                  disabled={busy || selectedScope.inFlight !== undefined || undoRefusal !== null}
                >
                  {t('skills.fileUndoPending')}
                </button>
              }
            />
            {undoRefusal !== null && <ErrorBanner error={undoRefusal} />}
          </>
        ) : (
          <>
            <div className="file-tree__path-bar">
              <code>{selected}</code>
              <div className="file-tree__actions">
                {pendingLabel(selectedScope) !== null && (
                  <span className="chip chip--tight">{pendingLabel(selectedScope)}</span>
                )}
                {selectedScope.dirty && (
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => {
                      const cancelsCreate = !selectedScope.baseline.exists
                      onUndo(selected)
                      if (cancelsCreate) onSelectedChange(null)
                    }}
                    disabled={
                      busy ||
                      selectedScope.inFlight !== undefined ||
                      selectedScope.ambiguousSubmit !== undefined
                    }
                  >
                    {t('skills.fileUndoPending')}
                  </button>
                )}
                {!readonly &&
                  !readonlyPaths.includes(selected) &&
                  selectedScope.baseline.exists && (
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      onClick={() => onStageDelete(selected)}
                      disabled={busy || selectedScope.inFlight !== undefined}
                    >
                      {t('skills.fileStageDeleteButton')}
                    </button>
                  )}
              </div>
            </div>
            {selectedScope.staleRemote !== undefined && (
              <NoticeBanner tone="warning" size="compact">
                {t('skills.fileStaleWarning')}
              </NoticeBanner>
            )}
            <TextArea
              value={selectedScope.draft.content}
              onChange={(value) => onFileChange(selected, value)}
              rows={20}
              monospace
              disabled={busy || readonly || readonlyPaths.includes(selected)}
            />
          </>
        )}
      </div>
    </div>
  )
}
