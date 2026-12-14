// happy-dom 21 puts nodeName on each concrete subclass, while its Node
// getter returns ''. DOMPurify 3.4.17 invokes that base getter like a browser
// does, so dispatch to the concrete prototype getter in this test DOM only.
const nodeNameDescriptor = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName')
if (nodeNameDescriptor?.get?.call(document.createElement('div')) === '') {
  Object.defineProperty(Node.prototype, 'nodeName', {
    ...nodeNameDescriptor,
    get(this: Node): string {
      if (this.nodeType === Node.DOCUMENT_FRAGMENT_NODE) return '#document-fragment'
      let prototype: object | null = Object.getPrototypeOf(this)
      while (prototype !== null && prototype !== Node.prototype) {
        const getter = Object.getOwnPropertyDescriptor(prototype, 'nodeName')?.get
        if (getter !== undefined) return getter.call(this) as string
        prototype = Object.getPrototypeOf(prototype)
      }
      return nodeNameDescriptor.get!.call(this) as string
    },
  })
}

// vitest setup — runs once before the suite.
//
// Node 22+ ships a native `localStorage` global, but vitest invokes Node with
// `--localstorage-file` lacking a path, so the resulting Storage is a no-op
// `{}` shim with none of the Storage methods. Happy-dom doesn't shadow it
// either. Install a minimal in-memory shim so component code that uses
// `localStorage.getItem/setItem/clear` works under test.

class MemoryStorage implements Storage {
  private store = new Map<string, string>()
  get length(): number {
    return this.store.size
  }
  clear(): void {
    this.store.clear()
  }
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value))
  }
  removeItem(key: string): void {
    this.store.delete(key)
  }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null
  }
}

const shim = new MemoryStorage()
Object.defineProperty(globalThis, 'localStorage', { value: shim, configurable: true })
if (typeof globalThis.window !== 'undefined') {
  Object.defineProperty(globalThis.window, 'localStorage', { value: shim, configurable: true })
}
if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = () => {}
}
if (typeof Element !== 'undefined' && typeof Element.prototype.getAnimations !== 'function') {
  Element.prototype.getAnimations = () => []
}
if (typeof document !== 'undefined' && typeof document.execCommand !== 'function') {
  Object.defineProperty(document, 'execCommand', {
    value: () => false,
    writable: true,
    configurable: true,
  })
}

type StorageSnapshot = Array<[string, string]>
type AttributeSnapshot = Array<[string, string]>

interface BrowserShellSnapshot {
  href: string
  historyState: unknown
  title: string
  htmlAttributes: AttributeSnapshot
  bodyAttributes: AttributeSnapshot
}

function snapshotStorage(storage: Storage): StorageSnapshot {
  const snapshot: StorageSnapshot = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key === null) continue
    const value = storage.getItem(key)
    if (value !== null) snapshot.push([key, value])
  }
  return snapshot
}

function restoreStorage(storage: Storage, snapshot: StorageSnapshot): void {
  storage.clear()
  for (const [key, value] of snapshot) storage.setItem(key, value)
}

function snapshotAttributes(element: Element): AttributeSnapshot {
  return element.getAttributeNames().map((name) => [name, element.getAttribute(name) ?? ''])
}

function restoreAttributes(element: Element, snapshot: AttributeSnapshot): void {
  for (const name of element.getAttributeNames()) element.removeAttribute(name)
  for (const [name, value] of snapshot) element.setAttribute(name, value)
}

function snapshotBrowserShell(): BrowserShellSnapshot {
  return {
    href: window.location.href,
    historyState: window.history.state,
    title: document.title,
    htmlAttributes: snapshotAttributes(document.documentElement),
    bodyAttributes: snapshotAttributes(document.body),
  }
}

function restoreBrowserShell(snapshot: BrowserShellSnapshot): void {
  window.history.replaceState(snapshot.historyState, '', snapshot.href)
  document.title = snapshot.title
  restoreAttributes(document.documentElement, snapshot.htmlAttributes)
  restoreAttributes(document.body, snapshot.bodyAttributes)
}

// React 19's concurrent scheduler defers some render work to `setImmediate`.
// When a test renders async-side-effect components (e.g. `<Prose>` lazy-loading
// shiki / mermaid / plantuml), the work can be queued just as the test ends,
// then fires after happy-dom has torn `window` down — producing "ReferenceError:
// window is not defined" inside react-dom's scheduler. Draining one
// macrotask + microtask cycle after each test gives React a chance to finish.
import { afterAll, afterEach, beforeEach, vi } from 'vitest'
import { act, cleanup, configure } from '@testing-library/react'
import { createRoot } from 'react-dom/client'

// RFC-254: Testing Library's `findBy*` / `waitFor` default to a 1000ms retry
// window. On the windows-latest CI runner an async fetch → re-render (e.g. a
// child-page auto-expand, a Select popover opening) legitimately outlasts that,
// so `findByTestId`/`findByRole` throw "Unable to find element" even though the
// element does appear a beat later (tasks-list-children + mcps-split-page hit
// this). This is the retry CEILING, not the expected latency: a correct query
// still resolves on the first poll everywhere, and a query for a truly-absent
// element still fails — just after a longer wait. Kept well under the 20000ms
// testTimeout so an exhausted findBy reports as itself, not as a test timeout.
configure({ asyncUtilTimeout: 5000 })
import {
  installUnexpectedNetworkGuard,
  resetUnexpectedNetworkRequests,
  takeUnexpectedNetworkRequests,
} from './unexpectedNetwork'
import { resetDeploymentModeForTest } from '../src/stores/deployment'
import { setInboxOpen } from '../src/stores/inbox'

// Lazy test-reset registry: hook/store modules that tests may mock via hoisted `vi.mock(...)`
// (such as `useWebSocket`, `usePresence`, and `stores/auth`) MUST NOT be statically imported
// from setupFiles, or Vitest evaluates them and binds unmocked transitive dependencies
// (e.g. `useActor`) before the test file's hoisted mocks take effect. Instead, those modules
// register their reset callbacks here only if/when actually loaded.
const TEST_MODULE_RESETS_KEY = Symbol.for('agent-workflow.vitest.moduleResets')
const testModuleResets: Set<() => void> = (() => {
  const holder = globalThis as Record<PropertyKey, unknown>
  let registry = holder[TEST_MODULE_RESETS_KEY] as Set<() => void> | undefined
  if (registry === undefined) {
    registry = new Set<() => void>()
    holder[TEST_MODULE_RESETS_KEY] = registry
  }
  return registry
})()

function runTestModuleResets(): void {
  for (const reset of testModuleResets) reset()
}

// Install immediately so test modules that capture the current fetch as their
// restore target capture the guard, not Node's real network implementation.
installUnexpectedNetworkGuard()

// react-dom keeps "a mouse button is down" in a module variable of its select-event plugin: a
// `mousedown` sets it, only a `mouseup` / `contextmenu` / `dragend` clears it, and while it is
// set React makes no `onSelect` (react-dom 19.2.6, `react-dom-client.development.js:3707` and
// `:19661-19667`). A test that ends on `fireEvent.mouseDown(...)` — 73 files have one with no
// release — leaves it set. Under `dom-shared` (`isolate: false`) the files of a worker share that
// module, so whether a later `fireEvent.select` assertion passes depended on the shuffle seed:
// tests/form.test.tsx failed that way in CI run 46883743793 (seed 1796215362728) on a commit that
// touched none of it. React only hears events inside one of its roots; the release is dispatched
// on the container of a root kept for this purpose, one per worker, never attached to the page.
const REACT_POINTER_RELEASE_KEY = Symbol.for('agent-workflow.vitest.reactPointerRelease')

function releaseReactPointerState(): void {
  const holder = globalThis as Record<PropertyKey, unknown>
  let host = holder[REACT_POINTER_RELEASE_KEY] as HTMLElement | undefined
  if (host === undefined) {
    host = document.createElement('div')
    // Creating the root is what attaches React's listeners to the container; nothing is rendered.
    act(() => {
      createRoot(host as HTMLElement)
    })
    holder[REACT_POINTER_RELEASE_KEY] = host
  }
  host.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
}

let languageAtTestStart: string | undefined
let localStorageAtTestStart: StorageSnapshot = []
let sessionStorageAtTestStart: StorageSnapshot = []
let browserShellAtTestStart: BrowserShellSnapshot | undefined

beforeEach(() => {
  // i18next is a process-global singleton. Preserve each test's inherited
  // baseline (including a suite-level beforeAll locale) so a case that changes
  // language cannot leak that mutation to its shuffled neighbour.
  languageAtTestStart = i18n.resolvedLanguage ?? i18n.language
  // Browser storage is process-global inside a Vitest worker. Preserve a
  // suite-level beforeAll baseline while preventing an individual test from
  // leaking auth, draft, theme, or viewed-state keys into a shuffled neighbor.
  localStorageAtTestStart = snapshotStorage(localStorage)
  sessionStorageAtTestStart = snapshotStorage(sessionStorage)
  browserShellAtTestStart = snapshotBrowserShell()
  resetUnexpectedNetworkRequests()
  installUnexpectedNetworkGuard()
})

afterEach(async () => {
  // A forgotten fake clock would also fake the macrotask drain below, hanging
  // the shared hook and poisoning every shuffled neighbor in this worker.
  if (vi.isFakeTimers()) vi.useRealTimers()
  cleanup()
  releaseReactPointerState()
  await new Promise((resolve) => setImmediate(resolve))
  const unexpected = takeUnexpectedNetworkRequests()
  const restoreLanguage = languageAtTestStart
  languageAtTestStart = undefined
  if (restoreLanguage !== undefined && i18n.resolvedLanguage !== restoreLanguage) {
    await i18n.changeLanguage(restoreLanguage)
  }
  restoreStorage(localStorage, localStorageAtTestStart)
  restoreStorage(sessionStorage, sessionStorageAtTestStart)
  localStorageAtTestStart = []
  sessionStorageAtTestStart = []
  const restoreShell = browserShellAtTestStart
  browserShellAtTestStart = undefined
  if (restoreShell !== undefined) restoreBrowserShell(restoreShell)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  installUnexpectedNetworkGuard()
  runTestModuleResets()
  resetDeploymentModeForTest()
  setInboxOpen(false)
  if (unexpected.length > 0) {
    throw new Error(
      `Unexpected network request(s) escaped test mocks:\n${unexpected.map((r) => `- ${r}`).join('\n')}`,
    )
  }
})

// Boot i18next so components that call useTranslation() get real strings.
// Without this they render raw keys (e.g. 'onboarding.title'), which makes
// queryByText selectors fragile in render tests.
//
// MUST be top-level-awaited — a fire-and-forget dynamic import was racing
// with the first render() on slower CI runners (e.g. ubuntu-latest), where
// the test would query for translated text (`Add`, `Other (custom)…`) while
// the rendered DOM still carried raw keys (`enumPicker.add`,
// `enumPicker.otherPlaceholder`). vitest setup is an ES module, so
// top-level await is supported here.
const { default: i18n } = await import('../src/i18n')

interface WorkerBaseline {
  readonly language: string | undefined
  readonly browserShell: BrowserShellSnapshot
}

const WORKER_BASELINE_KEY = Symbol.for('agent-workflow.vitest.workerBaseline')

function getOrCaptureWorkerBaseline(): WorkerBaseline {
  const holder = globalThis as Record<PropertyKey, unknown>
  const existing = holder[WORKER_BASELINE_KEY] as WorkerBaseline | undefined
  if (existing !== undefined) return existing
  const captured: WorkerBaseline = {
    language: i18n.resolvedLanguage ?? i18n.language,
    browserShell: snapshotBrowserShell(),
  }
  holder[WORKER_BASELINE_KEY] = captured
  return captured
}

const isFreshWorker =
  (globalThis as Record<PropertyKey, unknown>)[WORKER_BASELINE_KEY] === undefined
const workerBaseline = getOrCaptureWorkerBaseline()

async function restoreWorkerBaseline(options?: {
  readonly skipPointerRelease?: boolean
}): Promise<void> {
  if (vi.isFakeTimers()) vi.useRealTimers()
  cleanup()
  // Clear raw `document.body.appendChild(...)` nodes left behind by non-RTL tests (e.g. anchor.test.ts)
  // AFTER `cleanup()` has safely unmounted all React roots and portals.
  document.body.replaceChildren()
  if (!options?.skipPointerRelease) {
    releaseReactPointerState()
  }
  localStorage.clear()
  sessionStorage.clear()
  if (
    workerBaseline.language !== undefined &&
    (i18n.resolvedLanguage ?? i18n.language) !== workerBaseline.language
  ) {
    await i18n.changeLanguage(workerBaseline.language)
    // i18next-browser-languagedetector caches the active locale into localStorage on changeLanguage.
    localStorage.clear()
  }
  restoreBrowserShell(workerBaseline.browserShell)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  runTestModuleResets()
  resetDeploymentModeForTest()
  setInboxOpen(false)
  resetUnexpectedNetworkRequests()
  installUnexpectedNetworkGuard()
}

// RFC-634 / RFC-696 T4b: under `dom-shared` (`isolate: false`), files share module singletons
// (such as `i18n` and stores). Skip the top-level restore ONLY on a brand-new worker (`isFreshWorker`
// — covering every `dom-isolated` VM and the first file of each `dom-shared` worker); restore
// unconditionally before every subsequent file in a reused `dom-shared` worker and in `afterAll`
// (skipping redundant pointer release in `afterAll` since `afterEach` already released it).
if (!isFreshWorker) {
  await restoreWorkerBaseline()
}

afterAll(async () => {
  await restoreWorkerBaseline({ skipPointerRelease: true })
})

export {}
