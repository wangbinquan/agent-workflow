// RFC-750 §8.5: for the cases that hold or fail the saves of a clarify page — what the page sends
// when it saves an answer, what becomes of that request, and what the browser still keeps of the
// round.
import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'

export interface DeferredGate {
  wait: Promise<void>
  release: () => void
}

export function deferredGate(): DeferredGate {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

/** What the cases look at in the body of `PUT /api/clarify/:nodeRunId/draft`. */
export interface DraftSave {
  questionId: string
  selectedOptionIndices: number[]
  customText: string
  ifUpdatedAt: number | null
}

/**
 * From now on `answer` decides what becomes of every save of this round; `nth` counts from 1. The
 * list it returns goes on growing.
 *
 * To let a save arrive without a reply, send its body from the case and answer with
 * `replyUnavailable`. `route.fetch()` throws when the page closes while it runs
 * (docs/dev-gotchas.md).
 */
export async function onDraftSave(
  target: Page | BrowserContext,
  nodeRunId: string,
  answer: (route: Route, nth: number) => Promise<void>,
): Promise<DraftSave[]> {
  const saves: DraftSave[] = []
  await target.route(`**/api/clarify/${nodeRunId}/draft`, async (route) => {
    saves.push(route.request().postDataJSON() as DraftSave)
    await answer(route, saves.length)
  })
  return saves
}

export function replyUnavailable(route: Route): Promise<void> {
  return route.fulfill({
    status: 503,
    json: { code: 'draft-sync-unavailable', message: 'draft sync unavailable' },
  })
}

/**
 * By the link in the header, so the tab goes on, and with it what the page had under way. Call it
 * once a save has gone out: that is half a second after the edit, and by then this browser holds
 * the answer, so nothing asks to stay.
 */
export async function leaveForTask(page: Page, taskId: string): Promise<void> {
  await page.getByTestId('clarify-detail-task-name').click()
  await expect(page).toHaveURL(new RegExp(`/tasks/${taskId}(?:[/?#]|$)`))
  await expect(page.getByTestId('clarify-detail-page')).toHaveCount(0)
}

/** An answer the server has not confirmed (`packages/frontend/src/lib/clarify/draftStore.ts`). */
export interface UnconfirmedAnswer {
  questionId: string
  answer: {
    selectedOptionIndices: number[]
    customText: string
    decision?: { rationale?: string }
    confirmedBasis?: string
  }
}

/**
 * What this browser keeps of the round. Only after the app has opened its database: this would
 * create it without the stores.
 */
export function unconfirmedAnswers(page: Page, nodeRunId: string): Promise<UnconfirmedAnswer[]> {
  return page.evaluate(
    (ofNodeRun) =>
      new Promise<UnconfirmedAnswer[]>((resolve, reject) => {
        const opening = indexedDB.open('agent-workflow-drafts')
        opening.onerror = () => reject(opening.error)
        opening.onsuccess = () => {
          const db = opening.result
          const tx = db.transaction('clarify-drafts', 'readonly')
          const store = tx.objectStore('clarify-drafts')
          const keys = store.getAllKeys()
          const values = store.getAll()
          tx.onabort = () => reject(tx.error)
          tx.oncomplete = () => {
            db.close()
            const kept = keys.result.flatMap((key, index) => {
              // clarify-unconfirmed:<task>:<node run>:<round>:<row>
              const [kind, , nodeRun] = String(key).split(':')
              return kind === 'clarify-unconfirmed' && nodeRun === ofNodeRun
                ? [JSON.parse(String(values.result[index])) as UnconfirmedAnswer]
                : []
            })
            resolve(kept)
          }
        }
      }),
    nodeRunId,
  )
}
