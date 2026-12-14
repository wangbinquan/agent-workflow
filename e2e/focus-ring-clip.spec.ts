// RFC-206 T1/T2 — focus-ring clip audit in a REAL layout engine.
//
// WHAT THIS LOCKS: no focusable control's focus indicator may be clipped by an
// ancestor with `overflow != visible`.
//
// WHY IT EXISTS: `outline` (and any non-inset `box-shadow`) paints OUTSIDE the
// border box, while `overflow` clips descendants at the clipping ancestor's
// padding box. A `width: 100%` control is flush against its scroll container by
// construction, so the ring gets eaten. This shipped five times (dialog body
// top, split detail-body left/right, workgroup pane left/bottom, editor form
// grid, agent advanced tab) because:
//   * it is invisible when authoring — adding `overflow: auto` to a container
//     silently breaks rings three levels down;
//   * jsdom has NO layout engine, so every pre-existing test on this is a
//     source-TEXT assertion that can only lock a specific patch's literal —
//     none of them can detect an actual clip;
//   * the first fix patched the CONTAINER, which taught everyone an O(containers)
//     habit, and each patch only covered the one axis that was reported.
//
// See design/RFC-206-focus-ring-clip-elimination/design.md for the full model.

import { type Page, type CDPSession } from '@playwright/test'

import { expect, sharedBasicTest as test, type DaemonHandle } from './shared-basic-fixture'

let daemon: DaemonHandle

/** Seeded so the detail routes below actually render their TabBar + panels —
 *  an empty install shows only the "nothing selected" placeholder, which would
 *  leave `.tabs` (used by EVERY tabbed page) entirely unaudited. */
const SEEDED_AGENT = 'focus-ring-audit-agent'
let seededAgentId = ''

/** RFC-206 T5' — fixture-backed surfaces. The list/new routes render from an
 *  empty install, but the heaviest chrome in the app (workflow editor
 *  inspector + sidebar, task detail panes) only mounts with real data, so
 *  without these seeds those surfaces stay completely unaudited. */
let seededWorkflowId = ''
let seededTaskId = ''
/** node_run id of a task parked at awaiting_review — the /reviews/{id} page. */
let seededReviewId = ''
/** A workgroup task, so the chatroom pane (member cards, run log) renders. */
let seededWorkgroupTaskId = ''
let seededWorkgroupId = ''

interface FocusRingSeeds {
  readonly seededAgentId: string
  readonly seededWorkflowId: string
  readonly seededTaskId: string
  readonly seededReviewId: string
  readonly seededWorkgroupTaskId: string
  readonly seededWorkgroupId: string
}

const focusRingSeedsByDaemon = new WeakMap<DaemonHandle, Promise<FocusRingSeeds>>()

async function api(path: string, body: unknown): Promise<Response> {
  return fetch(`${daemon.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

async function ensureFocusRingSeeds(sharedDaemon: DaemonHandle): Promise<void> {
  daemon = sharedDaemon
  let pending = focusRingSeedsByDaemon.get(sharedDaemon)
  if (!pending) {
    pending = (async (): Promise<FocusRingSeeds> => {
      const res = await api('/api/agents', {
        name: SEEDED_AGENT,
        description: 'RFC-206 focus-ring clip audit fixture',
        outputs: ['answer'],
        // markdown kind is required by the review node's inputSource check, and it
        // also makes the task detail output pane render its rich (not raw) view.
        outputKinds: { answer: 'markdown' },
        readonly: true,
        bodyMd: '',
      })
      expect(res.ok, `failed to seed agent (${res.status})`).toBe(true)
      seededAgentId = ((await res.json()) as { id: string }).id

      // Parallelize independent workflow, review-workflow, and workgroup creation
      // followed by parallel launch + terminal/parked polling.
      const [wfRes, revWfRes, wgRes] = await Promise.all([
        api('/api/workflows', {
          name: 'focus-ring-audit-workflow',
          description: 'RFC-206 focus-ring clip audit fixture',
          definition: {
            $schema_version: 1,
            inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
            nodes: [
              { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
              {
                id: 'agent_1',
                kind: 'agent-single',
                agentId: seededAgentId,
                agentName: SEEDED_AGENT,
                promptTemplate: 'Explain {{topic}} briefly.',
                position: { x: 320, y: 0 },
              },
              {
                id: 'out_1',
                kind: 'output',
                ports: [{ name: 'answer', bind: { nodeId: 'agent_1', portName: 'answer' } }],
                position: { x: 640, y: 0 },
              },
            ],
            edges: [
              {
                id: 'e_in_agent',
                source: { nodeId: 'in_1', portName: 'topic' },
                target: { nodeId: 'agent_1', portName: 'topic' },
              },
              {
                id: 'e_agent_out',
                source: { nodeId: 'agent_1', portName: 'answer' },
                target: { nodeId: 'out_1', portName: 'answer' },
              },
            ],
          },
        }),
        api('/api/workflows', {
          name: 'focus-ring-audit-review-wf',
          description: 'RFC-206 review-surface fixture',
          definition: {
            $schema_version: 2,
            inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
            nodes: [
              { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
              {
                id: 'agent_1',
                kind: 'agent-single',
                agentId: seededAgentId,
                agentName: SEEDED_AGENT,
                promptTemplate: 'Write a design for {{topic}}.',
                position: { x: 320, y: 0 },
              },
              {
                id: 'review_1',
                kind: 'review',
                title: 'focus ring audit review',
                description: '',
                inputSource: { nodeId: 'agent_1', portName: 'answer' },
                rerunnableOnReject: [],
                rerunnableOnIterate: [],
                rollbackFilesOnReject: false,
                rollbackFilesOnIterate: false,
                position: { x: 640, y: 0 },
              },
              {
                id: 'out_1',
                kind: 'output',
                ports: [{ name: 'doc', bind: { nodeId: 'review_1', portName: 'approved_doc' } }],
                position: { x: 960, y: 0 },
              },
            ],
            edges: [
              {
                id: 'e1',
                source: { nodeId: 'in_1', portName: 'topic' },
                target: { nodeId: 'agent_1', portName: 'topic' },
              },
              {
                id: 'e2',
                source: { nodeId: 'agent_1', portName: 'answer' },
                target: { nodeId: 'review_1', portName: '__review_input__' },
              },
              {
                id: 'e3',
                source: { nodeId: 'review_1', portName: 'approved_doc' },
                target: { nodeId: 'out_1', portName: 'doc' },
              },
            ],
          },
        }),
        api('/api/workgroups', {
          name: 'focus-ring-audit-wg',
          description: '',
          instructions: '',
          mode: 'leader_worker',
          leaderDisplayName: 'Lead',
          maxRounds: 2,
          completionGate: false,
          members: [
            { memberType: 'agent', agentId: seededAgentId, displayName: 'Lead' },
            { memberType: 'agent', agentId: seededAgentId, displayName: 'Member' },
          ],
        }),
      ])

      expect(wfRes.ok, `failed to seed workflow (${wfRes.status})`).toBe(true)
      expect(revWfRes.ok, `failed to seed review workflow (${revWfRes.status})`).toBe(true)
      expect(wgRes.ok, `failed to seed workgroup (${wgRes.status})`).toBe(true)

      seededWorkflowId = ((await wfRes.json()) as { id: string }).id
      const revWfId = ((await revWfRes.json()) as { id: string }).id
      seededWorkgroupId = ((await wgRes.json()) as { id: string }).id

      const [taskRes, revTaskRes, wgTaskRes] = await Promise.all([
        api('/api/tasks', {
          workflowId: seededWorkflowId,
          name: 'Focus ring audit task',
          scratch: true,
          inputs: { topic: 'clipped focus rings' },
        }),
        api('/api/tasks', {
          workflowId: revWfId,
          name: 'Focus ring audit review task',
          scratch: true,
          inputs: { topic: 'focus rings' },
        }),
        api(`/api/workgroups/${seededWorkgroupId}/tasks`, {
          name: 'Focus ring audit workgroup task',
          goal: 'audit the focus rings',
          scratch: true,
        }),
      ])

      expect(taskRes.ok, `failed to seed task (${taskRes.status})`).toBe(true)
      expect(revTaskRes.ok, `failed to launch review task (${revTaskRes.status})`).toBe(true)
      expect(wgTaskRes.ok, `failed to launch workgroup task (${wgTaskRes.status})`).toBe(true)

      seededTaskId = ((await taskRes.json()) as { id: string }).id
      const revTaskId = ((await revTaskRes.json()) as { id: string }).id
      seededWorkgroupTaskId = ((await wgTaskRes.json()) as { id: string }).id

      await Promise.all([
        (async () => {
          const deadline = Date.now() + 60_000
          for (;;) {
            const r = await fetch(`${daemon.baseUrl}/api/tasks/${seededTaskId}`, {
              headers: { Authorization: `Bearer ${daemon.token}` },
            })
            if (r.ok) {
              const { status } = (await r.json()) as { status: string }
              if (['done', 'failed', 'canceled', 'interrupted'].includes(status)) break
            }
            expect(Date.now() < deadline, 'seeded task never reached a terminal state').toBe(true)
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
        })(),
        (async () => {
          const revDeadline = Date.now() + 60_000
          while (Date.now() < revDeadline) {
            const r = await fetch(`${daemon.baseUrl}/api/reviews?status=pending`, {
              headers: { Authorization: `Bearer ${daemon.token}` },
            })
            if (r.ok) {
              const rows = (await r.json()) as Array<{
                taskId: string
                nodeRunId: string
                awaitingReview: boolean
              }>
              const row = rows.find((x) => x.taskId === revTaskId && x.awaitingReview)
              if (row) {
                seededReviewId = row.nodeRunId
                break
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          expect(seededReviewId, 'review task never parked at awaiting_review').not.toBe('')
        })(),
        (async () => {
          const wgDeadline = Date.now() + 90_000
          while (Date.now() < wgDeadline) {
            const r = await fetch(`${daemon.baseUrl}/api/tasks/${seededWorkgroupTaskId}`, {
              headers: { Authorization: `Bearer ${daemon.token}` },
            })
            if (r.ok) {
              const { status } = (await r.json()) as { status: string }
              if (
                [
                  'done',
                  'failed',
                  'canceled',
                  'interrupted',
                  'awaiting_review',
                  'awaiting_human',
                ].includes(status)
              )
                break
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
        })(),
      ])
      return {
        seededAgentId,
        seededWorkflowId,
        seededTaskId,
        seededReviewId,
        seededWorkgroupTaskId,
        seededWorkgroupId,
      }
    })().catch((error) => {
      focusRingSeedsByDaemon.delete(sharedDaemon)
      throw error
    })
    focusRingSeedsByDaemon.set(sharedDaemon, pending)
  }
  const seeds = await pending
  seededAgentId = seeds.seededAgentId
  seededWorkflowId = seeds.seededWorkflowId
  seededTaskId = seeds.seededTaskId
  seededReviewId = seeds.seededReviewId
  seededWorkgroupTaskId = seeds.seededWorkgroupTaskId
  seededWorkgroupId = seeds.seededWorkgroupId
}

// CDP (`CSS.forcePseudoState`) is Chrome-only. The default PR-gating project is
// chromium; webkit is opt-in nightly (playwright.config.ts), so skipping there
// costs no coverage on the gating path.
test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'focus-ring geometry audit needs CDP CSS.forcePseudoState (chromium only)',
)

// ───────────────────────── in-page audit engine ─────────────────────────
//
// Serialized into the page by page.evaluate. Kept as one self-contained source
// string because Playwright cannot serialize closures over module scope.

const AUDIT_ENGINE = `
(() => {
  const SIDES = ['top', 'right', 'bottom', 'left'];

  // Split a comma-separated CSS value at TOP-LEVEL commas only. A naive
  // /,(?![^(]*\\))/ tears 'color-mix(in srgb, a, b)' apart — the lookahead
  // cannot see past a nested '('. Depth counting is the only correct way.
  function splitLayers(value) {
    const out = []; let depth = 0; let cur = '';
    for (const ch of value) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur.trim() !== '') out.push(cur);
    return out;
  }

  // Lengths of a box-shadow layer, with functional colors (rgb(), rgba(),
  // color-mix()) stripped first so their numeric args are not miscounted.
  function lengthsOf(layer) {
    const stripped = layer.replace(/[a-z-]+\\([^()]*(\\([^()]*\\)[^()]*)*\\)/gi, ' ');
    return (stripped.match(/-?(?:\\d*\\.)?\\d+px/g) || []).map(parseFloat);
  }

  // How far the focus indicator paints OUTSIDE the border box, per side.
  function inkOf(cs) {
    const ink = { top: 0, right: 0, bottom: 0, left: 0 };
    if (cs.outlineStyle !== 'none') {
      let v = (parseFloat(cs.outlineWidth) || 0) + (parseFloat(cs.outlineOffset) || 0);
      // outline-style:auto is Chrome's UA focus ring, and getComputedStyle
      // UNDER-REPORTS it: Chrome says auto/1px/offset-0 but actually paints
      // ~2px outside the border box. Measured by rendering the same focused
      // button inside clippers with padding 0..4 and magnifying: padding 0 and
      // 1 are visibly cut, 2 is clean. Trusting the reported 1px would let a
      // container with 1px of room pass while the ring is visibly clipped —
      // a false negative of exactly the kind this audit exists to prevent.
      // Locked by the 'UA auto ring' self-check below.
      if (cs.outlineStyle === 'auto') v = Math.max(v, 2);
      if (v > 0) for (const s of SIDES) ink[s] = Math.max(ink[s], v);
    }
    if (cs.boxShadow && cs.boxShadow !== 'none') {
      for (const layer of splitLayers(cs.boxShadow)) {
        if (/\\binset\\b/.test(layer)) continue;
        const n = lengthsOf(layer);
        if (n.length < 2) continue;
        const dx = n[0], dy = n[1], blur = n[2] || 0, spread = n[3] || 0;
        // blur counts: 'box-shadow: 0 0 4px c' has no spread but still bleeds.
        ink.left = Math.max(ink.left, spread + blur - dx);
        ink.right = Math.max(ink.right, spread + blur + dx);
        ink.top = Math.max(ink.top, spread + blur - dy);
        ink.bottom = Math.max(ink.bottom, spread + blur + dy);
      }
    }
    return ink;
  }

  function isClipper(cs) {
    return cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
  }

  // Clip box = padding box, widened by overflow-clip-margin (which only
  // applies to 'overflow: clip', never to auto/scroll).
  function clipBox(el, cs) {
    const r = el.getBoundingClientRect();
    const m = (cs.overflowX === 'clip' || cs.overflowY === 'clip')
      ? (parseFloat(cs.overflowClipMargin) || 0) : 0;
    return {
      top: r.top + (parseFloat(cs.borderTopWidth) || 0) - m,
      bottom: r.bottom - (parseFloat(cs.borderBottomWidth) || 0) + m,
      left: r.left + (parseFloat(cs.borderLeftWidth) || 0) - m,
      right: r.right - (parseFloat(cs.borderRightWidth) || 0) + m,
    };
  }

  function label(el) {
    const cls = (el.className && el.className.toString().trim().split(/\\s+/)[0]) || '';
    return cls ? '.' + cls : el.tagName.toLowerCase();
  }

  // Measure one rect (the element's own border box, or a stretch pseudo's box)
  // against every clipping ancestor. Returns violations.
  function measureRect(el, rect, ink, kind) {
    const out = [];
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (!isClipper(ps)) continue;
      const box = clipBox(p, ps);

      const room = {
        top: rect.top - box.top,
        bottom: box.bottom - rect.bottom,
        left: rect.left - box.left,
        right: box.right - rect.right,
      };
      for (const s of SIDES) {
        // Negative room means the element already extends PAST this edge —
        // either scrolled out of the scrollport, or deliberately overhanging
        // (e.g. .tabs__tab has margin-bottom:-1px to sit on the rail's border).
        // Either way this side is unjudgeable, so skip THIS SIDE ONLY.
        //
        // This used to be an all-or-nothing "is the element fully inside?"
        // gate, which was a silent false negative: .tabs__tab pokes 1px below
        // .tabs, so the gate discarded the clipper entirely and hid the REAL
        // top/left clips (ink 4 vs room 0). Locked by the overhang self-check.
        // Tolerance mirrors the violation threshold below. Using a hard < 0
        // meant a control pushed to -0.001 by flex/grid fractional widths lost
        // that entire side — and a width:100% element with negative inline
        // margins lost BOTH inline sides, i.e. the worst-clipped cases went
        // silent. Sub-pixel overhang is rounding, not an intentional overhang.
        if (room[s] < -0.5) continue;
        if (ink[s] > 0 && room[s] < ink[s] - 0.5) {
          out.push({
            kind, control: label(el), clipper: label(p), side: s,
            ink: Math.round(ink[s] * 10) / 10,
            room: Math.round(room[s] * 10) / 10,
            text: (el.textContent || '').trim().slice(0, 24),
            box: [Math.round(rect.left), Math.round(rect.top)],
          });
        }
      }
    }
    return out;
  }

  function auditOne(el) {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return [];
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [];
    // position:fixed escapes ancestor overflow clipping entirely.
    if (cs.position === 'fixed') return [];

    const found = [];
    const ink = inkOf(cs);
    if (SIDES.some((s) => ink[s] > 0)) found.push(...measureRect(el, rect, ink, 'self'));

    // :focus-within rings live on ANCESTORS that are usually not focusable
    // themselves, so they never appear in the candidate set and would never be
    // measured. This repo has exactly that shape — .user-picker
    // .chips-input__row:focus-within paints a ring on a plain <div> wrapper —
    // meaning a rule RFC-206 itself edited was geometrically unverifiable.
    // With :focus forced on the candidate, ancestors already match
    // :focus-within, so their computed style is live here: walk up and measure
    // any ancestor that is now painting a ring of its own.
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const as2 = getComputedStyle(a);
      const aInk = inkOf(as2);
      if (!SIDES.some((s) => aInk[s] > 0)) continue;
      const ar = a.getBoundingClientRect();
      if (!ar.width || !ar.height) continue;
      if (as2.position === 'fixed') continue;
      found.push(...measureRect(a, ar, aInk, 'focus-within'));
    }

    // Stretch-overlay pseudo rings (.workgroup-card__open::after,
    // .gallery-card__stretch::after): an absolutely positioned ::after with
    // all-zero insets. Its containing block is the nearest POSITIONED ancestor
    // (offsetParent), NOT the element itself — that is exactly why
    // .workgroup-card__open's ring is swallowed whole by .split-card.
    for (const pseudo of ['::before', '::after']) {
      const as = getComputedStyle(el, pseudo);
      if (as.content === 'none' || as.position !== 'absolute') continue;
      // OUTLINE only for pseudos. Counting box-shadow here produces false
      // positives from purely decorative pseudos — e.g. the switch thumb
      // (.form-switch > input::before) is an absolutely positioned dot with a
      // drop shadow and no focus semantics at all. Every real pseudo-hosted
      // focus ring in this codebase (.workgroup-card__open::after,
      // .gallery-card__stretch::after) uses outline.
      const pInk = { top: 0, right: 0, bottom: 0, left: 0 };
      if (as.outlineStyle !== 'none') {
        const pv = (parseFloat(as.outlineWidth) || 0) + (parseFloat(as.outlineOffset) || 0);
        if (pv > 0) for (const s of SIDES) pInk[s] = pv;
      }
      if (!SIDES.some((s) => pInk[s] > 0)) continue;
      const zeroInset = SIDES.every((s) => (parseFloat(as[s]) || 0) === 0);
      const host = el.offsetParent;
      if (!zeroInset || !host) {
        found.push({ kind: 'pseudo-unknown', control: label(el) + pseudo,
                     clipper: '?', side: '?', ink: -1, room: -1, text: '', box: [0, 0] });
        continue;
      }
      const hs = getComputedStyle(host);
      const hr = host.getBoundingClientRect();
      const pseudoRect = {
        top: hr.top + (parseFloat(hs.borderTopWidth) || 0),
        bottom: hr.bottom - (parseFloat(hs.borderBottomWidth) || 0),
        left: hr.left + (parseFloat(hs.borderLeftWidth) || 0),
        right: hr.right - (parseFloat(hs.borderRightWidth) || 0),
      };
      found.push(...measureRect(el, pseudoRect, pInk, 'pseudo'));
    }
    return found;
  }

  window.__frAudit = {
    // Focusability ORACLE, not a hand-written selector list. A list like
    // 'button, a[href], input, textarea, select, [tabindex]' silently omits
    // <summary> — natively keyboard-focusable, 29 of them in this frontend,
    // and the shared FormSection primitive IS a <details>/<summary>.
    tag(options) {
      const skipSidebar = Boolean(options && options.skipSidebar);
      const base = document.querySelectorAll(
        'button, a[href], input, textarea, select, summary, [contenteditable=""],' +
        '[contenteditable="true"], audio[controls], video[controls],' +
        '[tabindex]:not([tabindex="-1"])'
      );
      let i = 0;
      for (const el of base) {
        if (el.disabled) continue;
        if (skipSidebar && el.closest('.sidebar')) continue;
        if (el.closest('[inert]') || el.closest('[aria-hidden="true"]')) continue;
        if (el.tagName === 'SUMMARY' && !(el.parentElement && el.parentElement.tagName === 'DETAILS')) continue;
        el.setAttribute('data-fr-audit', String(i++));
      }
      return i;
    },
    // NOTE: measured ONE INSTANCE AT A TIME, on purpose. Never collapse
    // candidates by class+clipper before measuring: clipping depends on
    // POSITION. In a scroll list ten .btn share a class and a clipper, but only
    // the last one is flush with the bottom edge — a "representative" sample
    // would test a safe interior instance and pass the whole group while a real
    // ring is being cut. Dedup, if any, happens after measurement.
    measure(i) {
      const el = document.querySelector('[data-fr-audit="' + i + '"]');
      // Report whether the node still existed. tag() runs once, then each node
      // takes 3 cross-process round trips (querySelector -> forcePseudoState ->
      // evaluate); a React re-render inside that window makes the tagged node —
      // and its data-fr-audit — disappear. Returning a bare [] there is
      // indistinguishable from "measured it, found nothing", and the coverage
      // number (taken from tag()) would still count it as covered. That is the
      // exact假绿 this audit exists to prevent, so the count must come from
      // here, not from tag().
      if (el === null) return { alive: false, inMain: false, violations: [] };
      // Coverage must count only controls in the MAIN region. The shell nav
      // (.sidebar / mobile topbar) renders on every route, so a whole-document
      // count is >= 10 even when the surface itself rendered empty — the gate
      // would then only ever catch "the page did not load at all".
      const inMain = el.closest('.content') !== null && el.closest('.sidebar') === null;
      return { alive: true, inMain, violations: auditOne(el) };
    },
    untag() {
      for (const el of document.querySelectorAll('[data-fr-audit]')) el.removeAttribute('data-fr-audit');
    },
    // Diagnostics for a specific selector regardless of whether it violates —
    // used to VERIFY a "this is clipped" claim instead of trusting it.
    probe(i, selector) {
      const el = document.querySelector('[data-fr-audit="' + i + '"]');
      if (!el || !el.matches(selector)) return null;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const out = { control: label(el), ink: inkOf(cs),
                    outline: cs.outlineStyle + ' ' + cs.outlineWidth + ' off ' + cs.outlineOffset,
                    clippers: [] };
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (!isClipper(ps)) continue;
        const box = clipBox(p, ps);
        out.clippers.push({ clipper: label(p), padding: ps.padding,
          overflow: ps.overflowX + '/' + ps.overflowY,
          room: { top: +(rect.top - box.top).toFixed(1), bottom: +(box.bottom - rect.bottom).toFixed(1),
                  left: +(rect.left - box.left).toFixed(1), right: +(box.right - rect.right).toFixed(1) } });
      }
      return out;
    },
  };
})()
`

interface Violation {
  kind: string
  control: string
  clipper: string
  side: string
  ink: number
  room: number
  text: string
  box: [number, number]
}

declare global {
  interface Window {
    __frAudit: {
      tag(options?: { skipSidebar?: boolean }): number
      measure(i: number): { alive: boolean; inMain: boolean; violations: Violation[] }
      untag(): void
    }
  }
}

/**
 * Drive the audit over one page.
 *
 * ⚠️ The CDP force is the whole ballgame — see design.md §3.2. `:focus-visible`
 * matching depends on the browser's "was the last input keyboard or pointer"
 * heuristic, NOT on how focus was set. Measured four ways:
 *   fresh page + el.focus()            → matches,     ink 4
 *   after ONE real mouse click         → NO match,    ink 0   ← silent hole
 *   CDP forced                         → matches,     ink 4
 *   forced state cleared               → NO match,    ink 0
 * So any spec that clicks anything — i.e. every realistic flow — loses all
 * :focus-visible coverage from that point on. That is PARTIAL vacuity: the
 * total stays non-zero, so a naive "it found some violations, so it works"
 * sanity check still passes while most of the surface is dark.
 */
async function auditPage(
  page: Page,
  cdp: CDPSession,
  options: { skipSidebar?: boolean } = {},
): Promise<{ found: Violation[]; measured: number }> {
  const hasEngine = await page.evaluate(() => Boolean(window.__frAudit))
  if (!hasEngine) await page.evaluate(AUDIT_ENGINE)
  const count = await page.evaluate((opts) => window.__frAudit.tag(opts), options)

  // nodeIds are invalidated by navigation — always re-root per page.
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 })
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector: '[data-fr-audit]',
  })
  const nodeIdByIndex = new Map<number, number>()
  if (nodeIds.length === count) {
    for (let i = 0; i < count; i++) nodeIdByIndex.set(i, nodeIds[i]!)
  } else {
    // DOM churned between tag() and querySelectorAll: align each nodeId by its
    // exact `data-fr-audit` attribute so no off-by-one shift can occur.
    for (const nodeId of nodeIds) {
      try {
        const { attributes } = await cdp.send('DOM.getAttributes', { nodeId })
        for (let k = 0; k + 1 < attributes.length; k += 2) {
          if (attributes[k] === 'data-fr-audit') {
            const parsed = Number(attributes[k + 1])
            if (Number.isInteger(parsed) && parsed >= 0 && parsed < count) {
              nodeIdByIndex.set(parsed, nodeId)
            }
            break
          }
        }
      } catch {
        // Node disappeared between querySelectorAll and getAttributes; fallback below.
      }
    }
  }

  const found: Violation[] = []
  let measured = 0 // main-region only — see measure()'s inMain
  let alive = 0
  let prevNodeId = 0

  try {
    for (let i = 0; i < count; i++) {
      let nodeId = nodeIdByIndex.get(i) ?? 0
      if (!nodeId && nodeIds.length !== count) {
        const queried = await cdp.send('DOM.querySelector', {
          nodeId: root.nodeId,
          selector: `[data-fr-audit="${i}"]`,
        })
        nodeId = queried.nodeId
      }
      if (!nodeId) continue
      // RFC-634: pipeline clearing the previous node's forced state with forcing the next node so
      // each control takes 2 CDP round trips instead of 3 while still forcing only one node at a
      // time during `measure()`. Always clear the trailing forced node in `finally`.
      if (prevNodeId !== 0) {
        const toClear = prevNodeId
        prevNodeId = 0
        const [, forceResult] = await Promise.allSettled([
          cdp.send('CSS.forcePseudoState', { nodeId: toClear, forcedPseudoClasses: [] }),
          cdp.send('CSS.forcePseudoState', {
            nodeId,
            forcedPseudoClasses: ['focus', 'focus-visible'],
          }),
        ])
        if (forceResult.status === 'rejected') continue
        prevNodeId = nodeId
      } else {
        try {
          await cdp.send('CSS.forcePseudoState', {
            nodeId,
            forcedPseudoClasses: ['focus', 'focus-visible'],
          })
          prevNodeId = nodeId
        } catch {
          continue
        }
      }
      const r = (await page.evaluate((n) => window.__frAudit.measure(n), i)) as {
        alive: boolean
        inMain: boolean
        violations: Violation[]
      }
      if (r.alive) {
        alive += 1
        if (r.inMain) measured += 1
      }
      found.push(...r.violations)
    }
  } finally {
    if (prevNodeId !== 0) {
      await cdp
        .send('CSS.forcePseudoState', { nodeId: prevNodeId, forcedPseudoClasses: [] })
        .catch(() => {})
    }
  }

  await page.evaluate(() => window.__frAudit.untag())
  // `count` is what tag() SAW; `measured` is what actually got measured. They
  // differ whenever the DOM churned mid-audit — surface that rather than hide it.
  if (alive < count) {
    console.log(`[focus-ring] ${count - alive}/${count} tagged nodes vanished mid-audit`)
  }
  return { found, measured }
}

/** Assign a per-instance occurrence index so one waiver cannot cover a NEW
 *  clipped sibling of the same class (design.md §3.5). */
function keyed(route: string, violations: Violation[]): Array<{ key: string; v: Violation }> {
  const seen = new Map<string, number>()
  return violations.map((v) => {
    const stem = `${route}::${v.control}::${v.clipper}::${v.side}`
    const n = seen.get(stem) ?? 0
    seen.set(stem, n + 1)
    return { key: `${stem}::${n}`, v }
  })
}

function describe(v: Violation): string {
  return (
    `    [${v.kind}] ${v.control} inside ${v.clipper} — ${v.side} edge clipped: ` +
    `ring paints ${v.ink}px out, only ${v.room}px of room` +
    (v.text ? ` (text: "${v.text}")` : '') +
    ` @ (${v.box[0]},${v.box[1]})`
  )
}

// ───────────────────────── hard-failure mode ─────────────────────────
//
// RFC-206 impl-gate (Codex 2026-07-22): there is NO waiver allowlist. It opened
// at 37 entries (T2 baseline) from four root causes; T3/T4 cleared all of them,
// and the escape hatch (KNOWN_CLIPS + the record()-filter + the stale-waiver
// check) is now deleted entirely — a clipped focus ring is an unconditional hard
// failure. The only fixes are the two real ones:
//   * the control is flush by construction  -> give it the INSET ring
//                                              (var(--focus-ring-offset-inset))
//   * the container merely lacks room       -> give it var(--focus-ring-gutter)
// Re-introducing an allowlist requires an RFC-206 amendment, not a one-line add.

// ───────────────────────── engine self-checks ─────────────────────────
//
// These run FIRST and guard against the audit degrading into a green no-op.
// design.md §3.2.1 / §6.2 / §6.3.

test.describe('RFC-206 — audit engine self-checks', () => {
  test('CDP forcing is what makes :focus-visible measurable (4-scenario probe)', async ({
    page,
  }) => {
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>.b{display:block;width:120px;height:30px}
      .b:focus-visible{outline:2px solid #1f5fda;outline-offset:2px}</style>
      <button class="b" id="a">a</button><button class="b" id="b">b</button>`)
    const read = () =>
      page.$eval('#b', (el) => {
        const cs = getComputedStyle(el)
        return cs.outlineStyle === 'none'
          ? 0
          : parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset)
      })

    await page.$eval('#b', (el) => (el as HTMLElement).focus())
    expect(await read(), 'fresh page: programmatic focus does match :focus-visible').toBe(4)

    await page.click('#a') // one real pointer interaction
    await page.$eval('#b', (el) => {
      ;(el as HTMLElement).blur()
      ;(el as HTMLElement).focus()
    })
    expect(
      await read(),
      'after a real click, programmatic focus NO LONGER matches :focus-visible — ' +
        'this is the silent hole CDP forcing exists to close',
    ).toBe(0)

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 })
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '#b',
    })
    await cdp.send('CSS.forcePseudoState', {
      nodeId,
      forcedPseudoClasses: ['focus', 'focus-visible'],
    })
    expect(await read(), 'CDP forcing restores the ring regardless of interaction history').toBe(4)

    await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] })
    expect(await read(), 'clearing the forced state works (required for hygiene)').toBe(0)
    await cdp.detach()
  })

  test('detects a planted clip, a <summary>, and the LAST instance of a repeated control', async ({
    page,
  }) => {
    // The list is the important one: interior buttons are safe, only the last
    // is flush with the bottom edge. An audit that collapsed candidates by
    // class+clipper before measuring would sample a safe interior instance and
    // report the whole group green (design.md §6.2).
    // height 90px == exactly three 30px rows, so ONLY the third is flush with
    // the bottom clip edge. Interior rows have room on that side.
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>
        .clip{overflow:auto;width:220px;height:90px;padding:0;background:#eee}
        .btn{display:block;width:100%;height:30px;margin:0;border:0}
        .btn:focus-visible{outline:2px solid #1f5fda;outline-offset:2px}
        summary:focus-visible{outline:2px solid #1f5fda;outline-offset:2px}
      </style>
      <div class="clip" id="list">
        <button class="btn">one</button>
        <button class="btn">two</button>
        <button class="btn" id="last">three</button>
      </div>
      <div class="clip"><details><summary id="sum">more</summary><p>body</p></details></div>`)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { found } = await auditPage(page, cdp)
    await cdp.detach()

    expect(
      found.length,
      `expected planted clips, got:\n${found.map(describe).join('\n')}`,
    ).toBeGreaterThan(0)
    // Only the LAST button is flush with the scroll box's bottom edge. If the
    // audit ever collapses candidates by class+clipper before measuring, a safe
    // interior instance represents the group and this goes green while a real
    // ring is cut — so assert the bottom clip is reported AND that it belongs
    // to the third button specifically.
    const bottomClips = found.filter((v) => v.control === '.btn' && v.side === 'bottom')
    expect(
      bottomClips.map((v) => v.text),
      `expected exactly the LAST .btn to report a bottom clip — did something dedup ` +
        `before measuring?\n${found.map(describe).join('\n')}`,
    ).toEqual(['three'])
    // <summary> must be in the candidate set at all.
    expect(
      found.some((v) => v.control === 'summary' || v.control === '.clip'),
      `no <summary> finding — the focusability oracle is missing native focusables:\n${found.map(describe).join('\n')}`,
    ).toBe(true)
  })

  test('still judges the other sides when a control overhangs ONE edge', async ({ page }) => {
    // Regression: .tabs__tab carries margin-bottom:-1px so it sits on the tab
    // rail's border, i.e. it pokes 1px BELOW its overflow:auto parent. An
    // all-or-nothing "fully inside the scrollport?" gate discarded that clipper
    // outright and silently hid the real top/left clips (ink 4 vs room 0) —
    // the audit reported the app's most-used tab strip as clean. Sides must be
    // judged independently.
    // Mirrors the real geometry: .tabs has `border-bottom: 1px`, so its clip
    // box (= padding box) ends 1px above its border-box bottom, while the tab
    // stretches to the full border-box height. Net: room.bottom === -1.
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>
        .rail{overflow:auto;width:240px;height:30px;padding:0;
              border-bottom:1px solid #999;background:#eee}
        .tab{height:31px;border:0;background:none}
        .tab:focus-visible{outline:2px solid #1f5fda;outline-offset:2px}
      </style>
      <div class="rail"><button class="tab">one</button></div>`)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { found } = await auditPage(page, cdp)
    await cdp.detach()

    const sides = found
      .filter((v) => v.control === '.tab')
      .map((v) => v.side)
      .sort()
    expect(
      sides,
      `overhanging control must still be judged on its other edges, got:\n${found.map(describe).join('\n')}`,
    ).toEqual(['left', 'top'])
  })

  test('measures the UA `outline-style: auto` ring at its PAINTED width', async ({ page }) => {
    // getComputedStyle reports `auto 1px / offset 0`, but Chrome paints ~2px
    // outside. A clipper with exactly 1px of room therefore visibly cuts the
    // ring while a naive reading says it fits. Empirically verified by
    // magnified screenshots (padding 0 and 1 clipped, 2 clean).
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>
        .clip{overflow:hidden;display:inline-block;background:#eee}
        .btn{display:block;width:90px;height:22px}
      </style>
      <span class="clip" style="padding:1px"><button class="btn" id="tight">b</button></span>`)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { found } = await auditPage(page, cdp)
    await cdp.detach()
    expect(
      found.length,
      `a UA-focus-ring button with only 1px of room must be reported; got:\n${found.map(describe).join('\n')}`,
    ).toBeGreaterThan(0)
    expect(found.every((v) => v.ink >= 2)).toBe(true)
  })

  test('detects a :focus-within ring painted on a NON-focusable ancestor', async ({ page }) => {
    // The wrapper is a plain <div> with no tabindex, so it is never a candidate;
    // only walking up from the focused child finds its ring. This repo really
    // has this shape (.user-picker .chips-input__row:focus-within on a div),
    // and RFC-206 edited that very rule — without this path the edit would be
    // geometrically unverifiable.
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>
        .clip{overflow:auto;width:220px;height:60px;padding:0;background:#eee}
        .row{display:flex;width:100%;box-sizing:border-box;border:1px solid #999}
        .row:focus-within{outline:2px solid #1f5fda;outline-offset:2px}
        .row input{flex:1;border:0;min-width:0}
      </style>
      <div class="clip"><div class="row"><input id="i"></div></div>`)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { found } = await auditPage(page, cdp)
    await cdp.detach()
    expect(
      found.filter((v) => v.kind === 'focus-within' && v.control === '.row').length,
      `the wrapper's :focus-within ring must be measured; got:\n${found.map(describe).join('\n')}`,
    ).toBeGreaterThan(0)
  })

  test('does not report elements scrolled out of the scrollport', async ({ page }) => {
    await page.setContent(`<!doctype html><meta charset=utf-8>
      <style>
        .clip{overflow:auto;width:220px;height:60px;padding:8px;background:#eee}
        .btn{display:block;width:100%;height:30px}
        .btn:focus-visible{outline:2px solid #1f5fda;outline-offset:2px}
      </style>
      <div class="clip" id="s">${'<button class="btn">x</button>'.repeat(20)}</div>`)
    await page.$eval('#s', (el) => (el.scrollTop = 200))
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { found } = await auditPage(page, cdp)
    await cdp.detach()
    // 8px padding ≥ 4px ring, so nothing here is a real clip; the partially
    // scrolled-out rows must not be mistaken for one.
    expect(found.map(describe).join('\n')).toBe('')
  })
})

// ───────────────────────── route sweep ─────────────────────────

/** Routes re-swept at <=720px, where styles.css swaps in a different container
 *  regime. Kept to a representative subset so the extra pass stays cheap. */
const NARROW_ROUTES = ['/agents', '/tasks', '/workflows', '/settings', '/memory', '/clarify']

const ROUTES = [
  '/',
  '/agents',
  '/agents/new',
  '/workflows',
  '/tasks',
  '/observability',
  '/tasks/new',
  '/repos',
  '/skills',
  '/skills/new',
  '/mcps',
  '/mcps/new',
  '/plugins',
  '/plugins/new',
  '/memory',
  '/settings',
  '/reviews',
  '/clarify',
  '/scheduled',
  '/workgroups',
  '/users',
  '/account',
]

/**
 * ONE test sweeps everything, on purpose.
 *
 * The obvious shape — one test per route plus a final "no stale entries" test
 * reading a module-level Set — is BROKEN under Playwright: the runner tears
 * down and restarts the worker process after every failing test, so
 * module-level accumulation silently resets mid-run. The stale-entry check
 * would then see a partial picture and start reporting live waivers as stale
 * (or, once the allowlist is empty, quietly verify nothing). A guard that
 * misreports is worse than no guard, so the sweep and both assertions live in
 * a single test where the state cannot be lost.
 *
 * Per-route granularity is preserved in the failure message instead.
 */
const FOCUSABLE_IN_PAGE =
  'main :is(a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"], [role="tab"], [role="button"])'

const inFlightApiByPage = new WeakMap<Page, { count: number; waiters: Set<() => void> }>()

function attachApiSettleTracker(page: Page): void {
  if (inFlightApiByPage.has(page)) return
  const tracker = { count: 0, waiters: new Set<() => void>() }
  inFlightApiByPage.set(page, tracker)
  const isApiRequest = (url: string): boolean => {
    try {
      return new URL(url).pathname.startsWith('/api/')
    } catch {
      return false
    }
  }
  page.on('request', (req) => {
    if (isApiRequest(req.url())) tracker.count += 1
  })
  const settle = (url: string) => {
    if (!isApiRequest(url)) return
    tracker.count = Math.max(0, tracker.count - 1)
    if (tracker.count === 0) {
      for (const resolve of [...tracker.waiters]) resolve()
      tracker.waiters.clear()
    }
  }
  page.on('requestfinished', (req) => settle(req.url()))
  page.on('requestfailed', (req) => settle(req.url()))
}

async function waitForInFlightApi(page: Page, maxWaitMs = 1_500): Promise<void> {
  const tracker = inFlightApiByPage.get(page)
  if (!tracker || tracker.count === 0) return
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      tracker.waiters.delete(done)
      resolve()
    }
    const timer = setTimeout(done, maxWaitMs)
    tracker.waiters.add(done)
  })
}

async function waitForSettledPaint(page: Page): Promise<void> {
  await waitForInFlightApi(page)
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }),
  )
}

async function waitForRouteContent(page: Page): Promise<void> {
  await expect(page.locator('.app-shell, .page, main').first()).toBeVisible()
  // At <=720px the sidebar collapses, so `.app-shell` alone can become visible
  // before a lazy route chunk finishes mounting real focusable controls in `main`.
  await expect(page.locator(FOCUSABLE_IN_PAGE).first()).toBeVisible({ timeout: 10_000 })
  await waitForSettledPaint(page)
}

test('focus rings are not clipped anywhere', async ({ page, daemon: sharedDaemon }) => {
  test.setTimeout(240_000)
  await ensureFocusRingSeeds(sharedDaemon)
  const context = page.context()
  await context.addInitScript(
    ({ baseUrl, token }) => {
      try {
        window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
        window.localStorage.setItem('agent-workflow.token', token)
        window.localStorage.setItem('aw-language', 'en-US')
      } catch {
        /* ignore */
      }
    },
    { baseUrl: daemon.baseUrl, token: daemon.token },
  )
  await context.addInitScript(AUDIT_ENGINE)

  // RFC-632 / RFC-634 / RFC-691 T2b / RFC-704 T2d: split static ROUTES across concurrent pages
  // alongside the seeded-detail page and dialog/narrow page. Use 3 route workers on Linux (now
  // that `.sidebar` is audited once per viewport), keep 2 on macOS (3 vCPU), and 4 on Windows.
  const routeWorkerCount = process.platform === 'linux' ? 3 : process.platform === 'darwin' ? 2 : 4
  const extraPages = await Promise.all(
    Array.from({ length: routeWorkerCount + 1 }, () => context.newPage()),
  )
  const allPages = [page, ...extraPages]
  for (const p of allPages) attachApiSettleTracker(p)
  const cdps = await Promise.all(
    allPages.map(async (p) => {
      const cdp = await context.newCDPSession(p)
      await cdp.send('DOM.enable')
      await cdp.send('CSS.enable')
      return cdp
    }),
  )

  const blocking: Array<{ route: string; v: Violation }> = []

  // Which surfaces were actually reached, and how many controls each one
  // measured. A fixture that silently fails to render would otherwise show up
  // as "0 violations" — indistinguishable from "clean" — which is the exact
  // vacuity failure this whole RFC exists to prevent. Asserted at the end.
  const coverage = new Map<string, number>()

  const record = (route: string, result: { found: Violation[]; measured: number }) => {
    const { found, measured } = result
    coverage.set(route, (coverage.get(route) ?? 0) + measured)
    // RFC-206 impl-gate (Codex 2026-07-22): unconditional — the KNOWN_CLIPS waiver
    // channel is gone, so every clipped focus ring is a blocking failure. There is
    // no longer any way to silently pass a violation by adding an allowlist key.
    for (const { v } of keyed(route, found)) {
      blocking.push({ route, v })
    }
  }

  const routeBuckets: string[][] = Array.from({ length: routeWorkerCount }, () => [])
  ROUTES.forEach((route, index) => {
    routeBuckets[index % routeWorkerCount]!.push(route)
  })

  try {
    // Partition the independent read-only surfaces across 6 concurrent pages:
    // Pages 0..3: 22 static ROUTES sharded 4 ways (+ agent detail tabs on Page 0)
    // Page 4: workflow editor + task detail tabs + workgroup detail + review detail + chatroom
    // Page 5: secondary dialogs + batch-import dialog + narrow-viewport (@720) sweep
    await Promise.all([
      ...routeBuckets.map(async (bucket, bucketIndex) => {
        const p = allPages[bucketIndex]!
        const cdp = cdps[bucketIndex]!
        for (let routeIndex = 0; routeIndex < bucket.length; routeIndex++) {
          const route = bucket[routeIndex]!
          await p.goto(`${daemon.baseUrl}${route}`, { waitUntil: 'domcontentloaded' })
          await waitForRouteContent(p)
          // RFC-704 T2d: audit the shared `.sidebar` chrome once on the first desktop route;
          // subsequent desktop routes skip `.sidebar` (avoiding ~700 redundant CDP round trips)
          // while still auditing every control in `main` and modals.
          const skipSidebar = !(bucketIndex === 0 && routeIndex === 0)
          record(route, await auditPage(p, cdp, { skipSidebar }))
        }
        if (bucketIndex === 0) {
          // The canonical tabbed surface: mounts `.tabs` (TabBar, used by every tabbed
          // page) and five keep-mounted panels of which only the active one is laid
          // out — hidden panels are display:none and skipped, so visit each tab.
          await p.goto(`${daemon.baseUrl}/agents/${seededAgentId}`, {
            waitUntil: 'domcontentloaded',
          })
          await expect(p.locator('.agent-form')).toBeVisible()
          const tabs = p.locator('[role="tab"]')
          const tabCount = await tabs.count()
          expect(tabCount, 'agent detail should mount its TabBar').toBeGreaterThan(1)
          for (let i = 0; i < tabCount; i++) {
            await tabs.nth(i).click()
            await waitForSettledPaint(p)
            record('/agents/{id}(tabs)', await auditPage(p, cdp, { skipSidebar: true }))
          }
        }
      }),

      (async () => {
        const p = allPages[routeWorkerCount]!
        const cdp = cdps[routeWorkerCount]!

        // Workflow editor: canvas + right inspector + left node sidebar.
        await p.goto(`${daemon.baseUrl}/workflows/${seededWorkflowId}`, {
          waitUntil: 'domcontentloaded',
        })
        await expect(p.locator('.workflow-canvas, .canvas-frame').first()).toBeVisible()
        const node = p.locator('.react-flow__node').first()
        await expect(node).toBeVisible()
        await waitForSettledPaint(p)
        record('/workflows/{id}(editor)', await auditPage(p, cdp, { skipSidebar: true }))

        // …and again with a node selected, which is the only way the right-hand
        // inspector (its own scroll box, full-width form controls) ever mounts.
        await node.click()
        await waitForSettledPaint(p)
        record('/workflows/{id}(editor+inspector)', await auditPage(p, cdp, { skipSidebar: true }))

        // Task detail: .task-detail__pane is overflow:auto with NO padding of its
        // own — only `> .workgroup-room` was ever protected, so every other pane is
        // unguarded. Walk its real rendered TaskDetailTab SPA buttons.
        await p.goto(`${daemon.baseUrl}/tasks/${seededTaskId}`, { waitUntil: 'domcontentloaded' })
        await expect(p.locator('.page--task-detail, .task-detail__panes').first()).toBeVisible()
        await expect(p.locator('[data-task-detail-section-link="outputs"]')).toBeVisible()
        await waitForSettledPaint(p)
        record('/tasks/{id}', await auditPage(p, cdp, { skipSidebar: true }))

        const TASK_TABS = [
          'details',
          'node-runs',
          'outputs',
          'changes',
          'worktree-files',
          'task-questions',
          'feedback',
        ] as const
        for (const tab of TASK_TABS) {
          const btn = p.locator(`[data-task-detail-section-link="${tab}"]`)
          if ((await btn.count()) === 0) continue
          await btn.first().click()
          await expect(p.locator('.page--task-detail, .task-detail__panes').first()).toBeVisible()
          await waitForSettledPaint(p)
          record(`/tasks/{id}?tab=${tab}`, await auditPage(p, cdp, { skipSidebar: true }))
        }

        // Workgroup detail (the room's own page, distinct from the task chatroom pane).
        await p.goto(`${daemon.baseUrl}/workgroups/${seededWorkgroupId}`, {
          waitUntil: 'domcontentloaded',
        })
        await waitForRouteContent(p)
        record('/workgroups/{id}', await auditPage(p, cdp, { skipSidebar: true }))

        // Review detail: .review-detail__layout carries `padding-right: 14px` only
        // (added for a different clip report), so left/top/bottom had zero room.
        if (seededReviewId) {
          await p.goto(`${daemon.baseUrl}/reviews/${seededReviewId}`, {
            waitUntil: 'domcontentloaded',
          })
          await expect(
            p.locator('.page--review-detail, .review-detail__layout').first(),
          ).toBeVisible()
          await waitForSettledPaint(p)
          record('/reviews/{id}', await auditPage(p, cdp, { skipSidebar: true }))
        }

        // Workgroup room (chatroom pane): member cards + run log rows.
        if (seededWorkgroupTaskId) {
          await p.goto(`${daemon.baseUrl}/tasks/${seededWorkgroupTaskId}?tab=chatroom`, {
            waitUntil: 'domcontentloaded',
          })
          await expect(p.locator('.page--task-detail').first()).toBeVisible()
          await expect(p.locator('.workgroup-room, .task-detail__panes').first()).toBeVisible()
          await waitForSettledPaint(p)
          record('/tasks/{id}?tab=chatroom', await auditPage(p, cdp, { skipSidebar: true }))
        }
      })(),

      (async () => {
        const p = allPages[routeWorkerCount + 1]!
        const cdp = cdps[routeWorkerCount + 1]!

        // Secondary dialogs reachable from list pages. Each is a .dialog__body
        // scroll box holding form controls + buttons.
        const DIALOGS: Array<{
          route: string
          open: (dialogPage: Page) => Promise<void>
          label: string
        }> = [
          {
            route: '/workflows',
            open: async (dialogPage) => {
              await dialogPage.getByTestId('workflow-new-button').click()
              const createDialog = dialogPage
                .getByTestId('workflow-create-dialog')
                .getByRole('dialog')
              await expect(createDialog).toBeVisible()
              await waitForSettledPaint(dialogPage)
              record(
                '/workflows(create-dialog)',
                await auditPage(dialogPage, cdp, { skipSidebar: true }),
              )
              await createDialog.getByTestId('workflow-create-package').click()
            },
            label: '/workflows(import-dialog)',
          },
          {
            route: '/memory',
            open: async (dialogPage) => {
              await dialogPage
                .getByRole('button', { name: /new memory/i })
                .first()
                .click()
            },
            label: '/memory(new-dialog)',
          },
        ]
        for (const d of DIALOGS) {
          await p.goto(`${daemon.baseUrl}${d.route}`, { waitUntil: 'domcontentloaded' })
          await expect(p.locator('.app-shell, .page, main').first()).toBeVisible()
          await d.open(p)
          await expect(p.locator('.dialog__panel').first()).toBeVisible()
          await waitForSettledPaint(p)
          record(d.label, await auditPage(p, cdp, { skipSidebar: true }))
          await p.keyboard.press('Escape')
        }

        // The originally reported repro: the batch-import dialog's textarea lost the
        // top 2px of its ring because `.dialog__body` only ever got a HORIZONTAL inset.
        await p.goto(`${daemon.baseUrl}/repos`, { waitUntil: 'domcontentloaded' })
        await p.getByRole('button', { name: /batch import/i }).click()
        await expect(p.locator('.dialog__panel')).toBeVisible()
        await waitForSettledPaint(p)
        record('/repos(batch-import-dialog)', await auditPage(p, cdp, { skipSidebar: true }))

        // ── Narrow viewport (<=720px) ─────────────────────────────────────────
        await p.setViewportSize({ width: 720, height: 900 })
        for (let narrowIndex = 0; narrowIndex < NARROW_ROUTES.length; narrowIndex++) {
          const route = NARROW_ROUTES[narrowIndex]!
          await p.goto(`${daemon.baseUrl}${route}`, { waitUntil: 'domcontentloaded' })
          await waitForRouteContent(p)
          // Audit the narrow-viewport sidebar/shell once on the first `@720` route.
          record(`${route}@720`, await auditPage(p, cdp, { skipSidebar: narrowIndex > 0 }))
        }
        await p.goto(`${daemon.baseUrl}/tasks/${seededTaskId}`, { waitUntil: 'domcontentloaded' })
        await expect(p.locator('.page--task-detail').first()).toBeVisible()
        await waitForSettledPaint(p)
        record('/tasks/{id}@720', await auditPage(p, cdp, { skipSidebar: true }))
        await p.setViewportSize({ width: 1280, height: 800 })
      })(),
    ])
  } finally {
    await Promise.allSettled(cdps.map((cdp) => cdp.detach()))
    await Promise.allSettled(extraPages.map((p) => p.close()))
  }

  // Coverage gate. Every fixture-backed surface below is reached through a
  // conditional (`if (seededReviewId)`, `if (!(await btn.count())) continue`),
  // so a fixture that stopped rendering would quietly contribute nothing and
  // the run would still say "0 clipped" — green for the wrong reason. Require
  // each one to have actually measured controls.
  const REQUIRED_SURFACES = [
    '/agents/{id}(tabs)',
    '/workflows/{id}(editor)',
    '/workflows/{id}(editor+inspector)',
    '/tasks/{id}',
    '/tasks/{id}?tab=details',
    '/tasks/{id}?tab=node-runs',
    '/tasks/{id}?tab=outputs',
    '/tasks/{id}?tab=task-questions',
    '/tasks/{id}?tab=feedback',
    '/reviews/{id}',
    '/tasks/{id}?tab=chatroom',
    '/repos(batch-import-dialog)',
    '/workflows(create-dialog)',
    '/workflows(import-dialog)',
    '/memory(new-dialog)',
    '/agents@720',
    '/tasks/{id}@720',
  ]
  const uncovered = REQUIRED_SURFACES.filter((s) => (coverage.get(s) ?? 0) === 0)
  expect(
    uncovered,
    `these surfaces measured ZERO focusable controls — their fixture or navigation ` +
      `broke, so "no clips" here means "nothing was looked at":\n  ${uncovered.join('\n  ')}\n` +
      `\nCoverage actually observed:\n` +
      [...coverage].map(([k, n]) => `  ${k}: ${n}`).join('\n'),
  ).toEqual([])

  const byRoute = new Map<string, Violation[]>()
  for (const { route, v } of blocking) byRoute.set(route, [...(byRoute.get(route) ?? []), v])
  const report = [...byRoute]
    .map(([r, vs]) => `  ${r} — ${vs.length} clipped:\n${vs.map(describe).join('\n')}`)
    .join('\n')

  expect(
    { clipped: blocking.length },
    blocking.length === 0
      ? ''
      : `${blocking.length} clipped focus ring(s):\n${report}\n` +
          `\n  Fix the container (give it >= var(--focus-ring-gutter) of padding) or make the\n` +
          `  control's ring inset (var(--focus-ring-offset-inset)). There is NO waiver channel\n` +
          `  — a clipped ring is a hard failure (RFC-206 impl-gate).`,
  ).toEqual({ clipped: 0 })
})
