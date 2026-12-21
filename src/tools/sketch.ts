import { detectArrowhead, detectAngleLabel, detectEdgeHighlight } from '../pixel-detect';
import * as shim from '../shim';
import { resolveUserId } from '../userId';
import { OnshapeError } from '../errors';
import { asNumber, asString, asStringArray } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Verified live on the MCP Test Document (cad.onshape.com/documents/4fa6c491211511333f3ad9f5/...):
 *  Sketch toolbar button (DIV.tool.is-activatable.is-button "Sketch", resolved live) → dialog opens
 *  (.ns-dialog-panel.feature-dialog) → click the plane's feature tree row → plane selected
 *  (field shows "Top plane") → click a draw tool in the toolbar (Corner rectangle / Center point
 *  circle / Line / 3 point arc — all live-resolved, never guessed) → drag → OK
 *  (.ns-dialog-button-ok) commits the sketch → dialog closes.
 *  Escape does NOT close the dialog. The cancel control (.ns-dialog-button-cancel) closes it
 *  cleanly and removes the uncommitted "Sketch N" feature-tree item.
 *  Shift+S does NOT open the dialog — do not rely on it. */
/** Select the sketch plane by clicking that plane's feature tree row and verifying the dialog's plane
 *  field populates with the plane — works for ANY plane (Top/Front/Right/custom datum planes), not just
 *  hardcoded viewport pixels. Throws not_supported if the row can't be found or the field doesn't match. */
async function selectSketchPlane(shimAny: typeof shim, plane: string): Promise<void> {
  // Focus the plane field first when it already holds a plane — otherwise the tree-row click selects
  // the plane in the tree but NOT in the dialog.
  const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const panel = document.querySelector('.ns-dialog-panel.feature-dialog');
      if (!panel) return null;
      const entry = panel.querySelector('.os-param-selection-list-entry');
      if (entry) { const r = entry.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; }
      const header = panel.querySelector('.os-param-query-list-header');
      if (header) { const r = header.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; }
      return null;
    })()`,
  );
  if (fieldPos) { await shimAny.clickAt(fieldPos.x, fieldPos.y); await sleep(400); }
  const row = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
    `(() => {
      const needle = ${JSON.stringify(plane)}.toLowerCase();
      const rows = [...document.querySelectorAll('div.os-list-item[data-id]')];
      const exact = rows.find(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim().toLowerCase() === needle);
      const best = exact || rows.find(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim().toLowerCase().includes(needle));
      if (!best) return null;
      const r = best.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: (best.querySelector('.os-list-item-name')?.textContent || best.textContent || '').trim() };
    })()`,
  );
  if (!row || !row.x || !row.y) {
    throw new OnshapeError('not_supported', `Could not find plane "${plane}" in the feature tree — the plane may not exist or the label differs. Not guessing.`, undefined, 'List the current planes with get_features (or take a screenshot) and retry with the exact plane name.');
  }
  await shimAny.clickAt(row.x, row.y);
  await sleep(1200);
  const fieldText = await shimAny.evaluate<string | null>(
    `(() => {
      const d = document.querySelector('.ns-dialog-panel.feature-dialog');
      if (!d) return null;
      const entry = d.querySelector('.os-param-selection-list-entry');
      return entry ? (entry.textContent || '').trim().replace(/\\s*\\u00d7\\s*$/, '').trim() : null;
    })()`,
  );
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/plane$/, '');
  if (!fieldText || normalize(fieldText) !== normalize(plane)) {
    throw new OnshapeError('not_supported', `Clicked plane "${plane}" in the feature tree but the sketch dialog's plane field did not select "${plane}" (field shows "${fieldText ?? 'nothing'}") — the plane selection did not take. Not guessing.`, undefined, 'Inspect the sketch dialog in the UI (screenshot) to see the plane field state, then retry or update the tool.');
  }
}

/** Live-resolve the Sketch toolbar button and return its center coords. */
async function findSketchButton(shimAny: typeof shim): Promise<{ x: number; y: number }> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const btn = [...document.querySelectorAll('.tool.is-activatable.is-button')].find(b => /^sketch$/i.test((b.textContent || '').trim()));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (!pos || !pos.x || !pos.y) {
    throw new OnshapeError('not_supported', 'Could not find the Sketch toolbar button in the live DOM — the toolbar may be in a different state.', undefined, 'Take a screenshot to verify the toolbar, then retry.');
  }
  return pos;
}

/** Poll for the Sketch dialog (.ns-dialog-panel.feature-dialog). Returns title + plane text while present, null after the deadline. */
async function waitForSketchDialog(shimAny: typeof shim, timeoutMs = 10_000): Promise<{ title: string; planeText: string | null } | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await shimAny.evaluate<{ title: string | null; planeText: string | null } | null>(
      `(() => {
        const panel = document.querySelector('.ns-dialog-panel.feature-dialog');
        if (!panel) return null;
        const r = panel.getBoundingClientRect();
        if (r.width < 50 || r.height < 20) return null;
        const entry = panel.querySelector('.os-param-selection-list-entry');
        const planeText = entry ? (entry.textContent || '').trim().replace(/\s*\u00d7\s*$/, '').trim() : null;
        return { title: 'Sketch plane picker', planeText };
      })()`,
    ).catch(() => null);
    if (state?.title) return { title: state.title, planeText: state.planeText ?? null };
    if (Date.now() >= deadline) return null;
    await sleep(700);
  }
}

/** Require the driven tab to be on a document page — the Sketch toolbar lives in the Part Studio viewport. */
async function requireDocumentPage(shimAny: typeof shim): Promise<void> {
  const state = await shimAny.evaluate<{ pathname: string; title: string } | null>(`(() => { const u = new URL(location.href); return { pathname: u.pathname, title: document.title }; })()`).catch(() => null);
  if (!state || !/^\/documents\/[a-z0-9]+/.test(state.pathname)) {
    throw new OnshapeError('validation', `Sketch tools need a document open (the Sketch toolbar lives in the Part Studio view) — the tab is at ${state?.pathname ?? '?'} ("${state?.title ?? ''}").`, undefined, 'Open the document first with open_document (or select_element), then retry.');
  }
}

/** Throw a clear not_supported error when the sketch dialog never opened. */
function dialogOpenError(): never {
  throw new OnshapeError('not_supported', 'Sketch dialog did not open after clicking the Sketch toolbar button — the toolbar may be in a different state (e.g. a sketch is already active).', undefined, 'Use close_sketch to dismiss a stuck sketch dialog, or close it in the UI (red X), then retry. Or check the UI first with take_screenshot.');
}

/** Open the Sketch dialog via the Sketch toolbar button and verify it appeared. Idempotent-safe (caller checks first if needed). */
async function openSketchDialog(shimAny: typeof shim): Promise<void> {
  const pos = await findSketchButton(shimAny);
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(1500);
  const dlg = await waitForSketchDialog(shimAny, 10_000);
  if (!dlg) dialogOpenError();
}

/** Close the Sketch dialog via its cancel button (no geometry committed). Returns true when the dialog closed. */
async function closeSketchDialog(shimAny: typeof shim): Promise<boolean> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const cancel = document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-button-cancel');
      if (!cancel) return null;
      const r = cancel.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (!pos || !pos.x || !pos.y) return false;
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(1200);
  const after = await waitForSketchDialog(shimAny, 2_000).catch(() => null);
  return !after;
}

/** Resolve a Sketch toolbar tool by label (e.g. /corner rectangle/i) and click it. */
/**
 * After the OK commit, verify the dialog actually closed — the tree-diff alone can lie (it shows the draft
 * feature even if OK was disabled and the commit silently did not register). Throws not_supported if still open.
 */
/** Best-effort cancel of an open feature dialog (e.g. Revolve) — leaves no stuck dialog on error. */
async function closeDialogIfOpen(shimAny: typeof shim): Promise<boolean> {
  try {
    const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const cancel = document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-button-cancel');
        if (!cancel) return null;
        const r = cancel.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    );
    if (!pos || !pos.x || !pos.y) return false;
    await shimAny.clickAt(pos.x, pos.y);
    await sleep(1200);
    // The revolve flow enters sketch mode (double-click) before opening the dialog —
    // leaving it open would leave the viewport stuck in sketch mode on error.
    // Escape exits sketch mode (verified 2026-12-12). Best-effort: swallow errors.
    await shimAny.pressKey('Escape', 'Escape').catch(() => {});
    await sleep(600);
    return true;
  } catch {
    return false;
  }
}

async function assertDialogClosed(shimAny: typeof shim, flowName: string): Promise<void> {
  await sleep(4000);
  const stillOpen = await shimAny.evaluate<boolean>(
    `(() => {
      const dlg = document.querySelector('.ns-dialog-panel.feature-dialog');
      return !!dlg;
    })()`,
  ).catch(() => false);
  if (stillOpen) {
    throw new OnshapeError('not_supported', `${flowName} — the dialog did not close after clicking OK (the commit did not take — e.g. an empty axis, an invalid selection, or an unchecked box). Not reporting a partial commit. Cancel the dialog (red X) before retrying.`, undefined, 'Inspect the open dialog (or take a screenshot) to see what is wrong, then update the tool or fix the input.');
  }
}

/** Check that the new features are not in red/error state in the tree. A feature that did not build still appears in the tree (e.g. a boolean that did not change geometry) but shows in red — the tool must report that instead of falsely claiming success. */
async function assertFeatureNotRed(shimAny: typeof shim, newNames: string[], flowName: string): Promise<void> {
  if (newNames.length === 0) return;
  const state = await shimAny.evaluate<Array<{ name: string; isError: boolean }>>(
    `(() => {
      const names = ${JSON.stringify(newNames)};
      const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
      const out = [];
      for (const el of all) {
        const name = (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim();
        if (!names.includes(name)) continue;
        out.push({ name, isError: /ns-list-item-error/.test(String(el.className || '')) });
      }
      return out;
    })()`,
  );
  const redFeatures = (state || []).filter((s) => s && s.isError);
  if (redFeatures.length > 0) {
    throw new OnshapeError('not_supported', `${flowName} — ${redFeatures.map((f) => f.name).join(', ')} committed to the tree but show in red/error state — the feature did not build (e.g. geometry did not change). Not reporting a partial success. Inspect the red feature in the tree.`, undefined, 'Open the feature tree, inspect the red feature, and fix the underlying geometry (e.g. ensure the sketch is a clean closed region).');
  }
}

async function clickSketchTool(shimAny: typeof shim, label: RegExp): Promise<void> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const btn = [...document.querySelectorAll('.tool.is-activatable.is-button')].find(b => ${label}.test((b.textContent || '').trim()));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (!pos || !pos.x || !pos.y) {
    throw new OnshapeError('not_supported', `Could not find the "${String(label).replace(/[\/()]/g, '')}" tool in the Sketch toolbar (live DOM). The sketch dialog must be open with the toolbar visible.`, undefined, 'Take a screenshot to verify the toolbar, then retry.');
  }
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(700);
}


/**
 * Activate an in-sketch toolbar tool via the app's global SEARCH BAR (.command-search
 * overlay) — the only reliable path: stock toolbar selectors and the keyboardshortcuts
 * API silently miss. Opens the overlay (click .command-search-trigger), waits for the
 * input to accept text, waits up to ~4s for .command-search-list results, picks the
 * best-matching .toolbar-item.os-row, clicks the inner .tool / .tool-feature-search-wo-add
 * span, waits ~700ms, and verifies an .is-active .tool OUTSIDE the overlay matches the term.
 * Returns the engaged tool's label, or null when the search path can't be driven.
 */
async function activateToolViaSearch(shimAny: typeof shim, searchTerm: string): Promise<string | null> {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const term = norm(searchTerm);

  // 0. if the tool is ALREADY engaged (e.g. start call left it active), return its label
  //    immediately — re-clicking the search bar would toggle the tool OFF.
  const alreadyEngaged = await shimAny.evaluate<string | null>(
    `(() => {
      const term = ${JSON.stringify(term)};
      const words = term.split(' ').filter(Boolean);
      const els = [...document.querySelectorAll('.tool.is-activatable.is-button')].filter(el => !el.closest('.command-search'));
      for (const el of els) {
        if (!String(el.className).includes('is-active')) continue;
        const text = (el.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (words.every(w => text.includes(w))) return (el.textContent || '').trim().slice(0, 60);
      }
      return null;
    })()`,
  ).catch(() => null);
  if (alreadyEngaged) return alreadyEngaged;

  // 1. open the overlay if it isn't already open
  const alreadyOpen = await shimAny.evaluate<boolean>(
    `(() => !!document.querySelector('.command-search'))()`,
  ).catch(() => false) ?? false;
  if (!alreadyOpen) {
    const trigger = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const btn = document.querySelector('.command-search-trigger');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    );
    if (!trigger || !trigger.x || !trigger.y) return null;
    await shimAny.clickAt(trigger.x, trigger.y);
    const openDeadline = Date.now() + 4000;
    let open = false;
    while (Date.now() < openDeadline) {
      open = await shimAny.evaluate<boolean>(
        `(() => !!document.querySelector('.command-search'))()`,
      ).catch(() => false) ?? false;
      if (open) break;
      await sleep(250);
    }
    if (!open) return null;
  }

  // 2. wait for the input and focus it by clicking it
  let inputPos: { x: number; y: number } | null = null;
  const inputDeadline = Date.now() + 4000;
  while (Date.now() < inputDeadline) {
    inputPos = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const input = document.querySelector('.command-search input.os-search-box-input, .command-search input');
        if (!input) return null;
        const r = input.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    ).catch(() => null) ?? null;
    if (inputPos) break;
    await sleep(250);
  }
  if (!inputPos) return null;
  await shimAny.clickAt(inputPos.x, inputPos.y).catch(() => {});
  await sleep(400);
  await shimAny.insertText(searchTerm);

  // 3. wait for results; pick the best-matching toolbar-item row
  let target: { x: number; y: number; label: string } | null = null;
  const resultsDeadline = Date.now() + 4000;
  while (Date.now() < resultsDeadline) {
    target = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
      `(() => {
        const panel = document.querySelector('.command-search');
        if (!panel) return null;
        const term = ${JSON.stringify(term)};
        const words = term.split(' ').filter(Boolean);
        const rows = [...panel.querySelectorAll('.command-search-list .toolbar-item.os-row, .command-search-list .toolbar-item')];
        let best = null, bestScore = -1;
        for (const row of rows) {
          const text = (row.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
          if (!text) continue;
          let ok = true, hits = 0;
          for (const w of words) { if (text.includes(w)) hits++; else { ok = false; break; } }
          if (!ok) continue;
          const labelEl = row.querySelector('.tool-label');
          const name = (labelEl?.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
          let score = hits * 10;
          if (name === term) score += 1000;
          else if (name.startsWith(term)) score += 500;
          else if (name.includes(term)) score += 200;
          else score += 50;
          if (score > bestScore) { bestScore = score; best = { row, name }; }
        }
        if (!best) return null;
        const el = best.row.querySelector('.tool, .tool-feature-search-wo-add') || best.row;
        const r = el.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.name || '').slice(0, 60) || (best.row.textContent || '').trim().slice(0, 60) };
      })()`,
    ).catch(() => null) ?? null;
    if (target) break;
    await sleep(300);
  }
  if (!target) return null;

  // 4. click the matched affordance and verify the tool engaged
  await shimAny.clickAt(target.x, target.y);
  await sleep(700);
  const verifyDeadline = Date.now() + 4000;
  while (Date.now() < verifyDeadline) {
    const engaged = await shimAny.evaluate<string | null>(
      `(() => {
        const term = ${JSON.stringify(term)};
        const words = term.split(' ').filter(Boolean);
        const els = [...document.querySelectorAll('.tool.is-activatable.is-button')].filter(el => !el.closest('.command-search'));
        for (const el of els) {
          if (!String(el.className).includes('is-active')) continue;
          const text = (el.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');
          if (words.every(w => text.includes(w))) return (el.textContent || '').trim().slice(0, 60);
        }
        return null;
      })()`,
    );
    if (engaged) {
      // close the overlay if it is still up (Escape does NOT close the sketch dialog)
      await shimAny.evaluate<boolean>(
        `(() => { if (document.querySelector('.command-search')) return true; return false; })()`,
      ).then(async (stillOpen) => {
        if (stillOpen) await shimAny.pressKey('Escape', 'Escape').catch(() => {});
      }).catch(() => {});
      return engaged;
    }
    await sleep(300);
  }
  return null;
}

/** Click the Sketch dialog OK button (commits the sketch). */
async function clickSketchOK(shimAny: typeof shim): Promise<void> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const okBtn = document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-button-ok');
      if (!okBtn) return null;
      const r = okBtn.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (!pos || !pos.x || !pos.y) {
    throw new OnshapeError('not_supported', 'Could not find the sketch OK button — the sketch dialog may not have opened correctly. Cancel any active sketch in the UI before retrying.');
  }
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(1500);
}

/** Resolve the DIMENSION tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing dimension-like is found —
 *  the caller must not guess a key. */
async function resolveDimensionShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /dimension/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the DIMENSION tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /^(?:dimension|dimensiontool|sketchdimension|dimensionentity|dimensiontext|editdimension|dimensiontoolactive)$/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the CONSTRAINT tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the requested
 *  constraint type is found — the caller must not guess a key. */
async function resolveConstraintShortcut(shimAny: typeof shim, constraintType: string): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const needle = constraintType.toLowerCase();
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const needle = ${JSON.stringify(needle)};
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && (/constraint/i.test(v) || v.toLowerCase().includes(needle)) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the CONSTRAINT shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path) && c.value.toLowerCase().includes(needle)) ??
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => c.value.toLowerCase().includes(needle)) ??
    null;
  return pick;
}

/** Resolve the CHAMFER tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the chamfer control
 *  is found — the caller must not guess a key. */
async function resolveChamferShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /chamfer/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the CHAMFER tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /chamfer/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the FILLET tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the fillet control
 *  is found — the caller must not guess a key. */
async function resolveFilletShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /fillet|round/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the FILLET tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /fillet|round/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the MIRROR tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the mirror control
 *  is found — the caller must not guess a key. */
async function resolveMirrorShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /mirror/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the MIRROR tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /mirror/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the LINEAR PATTERN tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the linear pattern control
 *  is found — the caller must not guess a key. */
async function resolveLinearPatternShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /linear.*pattern|linearpattern/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the LINEAR PATTERN tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /linear/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Resolve the CIRCULAR PATTERN tool's shortcut code live from the app's v14 keyboardshortcuts
 *  table (sketchEdit section). Returns null when nothing matching the circular pattern control
 *  is found — the caller must not guess a key. */
async function resolveCircularPatternShortcut(shimAny: typeof shim): Promise<{ code: string; value: string; path: string } | null> {
  const uid = await resolveUserId(shimAny);
  const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string; path: string }> }>(
    `(async () => {
      try {
        const r = await fetch('/api/v14/keyboardshortcuts/users/' + ${JSON.stringify(uid)}, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (!r.ok) return { error: 'HTTP ' + r.status, candidates: [] };
        const data = await r.json();
        const CODE_RE = /^(?:Key[A-Za-z]|Digit[0-9]|Numpad[0-9]|Arrow[A-Za-z]+|Space|Enter|Escape|Delete|Backspace|Tab|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight)$/;
        const cands = [];
        const walk = (node, path) => {
          if (node == null) return;
          if (Array.isArray(node)) { node.forEach((v, i) => walk(v, path + '[' + i + ']')); return; }
          if (typeof node !== 'object') return;
          for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && /circular.*pattern|circularpattern/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v, path: path + '.' + k });
            walk(v, path + '.' + k);
          }
        };
        walk(data, '$');
        return { error: null, candidates: cands.slice(0, 30) };
      } catch (e) {
        return { error: String((e && e.message) || e), candidates: [] };
      }
    })()`,
    30_000,
  );
  if (res?.error) {
    throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve the CIRCULAR PATTERN tool shortcut (${res.error})`, undefined, 'Retry from a logged-in tab on the sandbox document, then retry the tool.');
  }
  const cands = res?.candidates ?? [];
  const pick =
    cands.find((c) => /ketch/i.test(c.path)) ??
    cands.find((c) => /circular/i.test(c.value)) ??
    cands[0] ??
    null;
  return pick;
}

/** Map a printable char (digit/./-/+,,) to its CDP code and key for typing a dimension value. */
function keyForChar(ch: string): { code: string; key: string } | null {
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch };
  if (ch === '.') return { code: 'Period', key: '.' };
  if (ch === ',') return { code: 'Comma', key: ',' };
  if (ch === '-') return { code: 'Minus', key: '-' };
  if (ch === '+') return { code: 'Equal', key: '+' };
  return null;
}

/** Derive the printable `key` char for a CDP key event from a code (e.g. KeyL -> "l"). */
function keyCharForCode(code: string): string {
  if (/^Key[A-Za-z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === 'Space') return ' ';
  return code.toLowerCase();
}

/** Parse a viewport-pixel {x, y} handle coordinate (returns null if missing/invalid). */
function parseHandleCoord(raw: unknown): { x: number; y: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number((raw as { x?: unknown }).x);
  const y = Number((raw as { y?: unknown }).y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

/** Parse the `points` argument and normalize to the click locations:
 *   2 points → one segment (midpoint); 1 point → that point; 3+ points → each point is one entity. */
function parsePatternEntityLocations(raw: unknown): { x: number; y: number }[] {
  if (!Array.isArray(raw) || raw.length < 1) {
    throw new OnshapeError('validation', 'points must be an array of 1 or more {x, y} points.');
  }
  const pts = raw.map((p, i) => {
    const x = Number((p as { x?: unknown } | null | undefined)?.x);
    const y = Number((p as { y?: unknown } | null | undefined)?.y);
    if (!p || typeof p !== 'object' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
    }
    return { x, y };
  });
  const first = pts[0];
  if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
  const second = pts[1];
  return pts.length === 2 && second
    ? [{ x: Math.round((first.x + second.x) / 2), y: Math.round((first.y + second.y) / 2) }]
    : pts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
}

/** Check the sketch exists in the feature tree (live DOM). */
async function sketchTreeItemPresent(shimAny: typeof shim, sketchName: string): Promise<boolean> {
  return await shimAny.evaluate<boolean>(
    `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim() === ${JSON.stringify(sketchName)}))()`,
  ).catch(() => false) ?? false;
}

/** Open the sketch dialog by double-clicking the sketch's feature-tree item; verify the dialog opened and matches the target sketch. */
async function openInSketchViaTree(shimAny: typeof shim, sketchName: string): Promise<void> {
  const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const name = ${JSON.stringify(sketchName)};
      const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim() === name);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + Math.min(r.width / 2, 90)), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (!treePos || !treePos.x || !treePos.y) {
    throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
  }
  await shimAny.doubleClickAt(treePos.x, treePos.y);
  await sleep(3000);
  const dialogTitle = await shimAny.evaluate<string | null>(
    `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
  );
  if (!dialogTitle) {
    throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
  }
  if (!dialogTitle.includes(sketchName)) {
    throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
  }
}

/** Organic 5-step hover + click — the same gesture used by every other in-sketch flow in this file. */
async function organicClick(shimAny: typeof shim, x: number, y: number): Promise<void> {
  const steps = 5;
  const fromX = x - 70;
  const fromY = y + 70;
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    await shimAny.hoverAt(Math.round(fromX + (x - fromX) * t), Math.round(fromY + (y - fromY) * t));
    await sleep(110);
  }
  await sleep(600);
  await shimAny.clickAt(x, y);
  await sleep(1000);
}

/** Shared JS snippet: resolve a Linear Pattern query-list by data-parameter-id
 *  (walking ancestors — the attribute may sit on a wrapper), falling back to its
 *  visible label. Returns the .os-param-query-list element or null. */
const patternQueryListFinder = (paramId: string, labelRe: string) => `
  const findPatternQueryList = () => {
    const panel = document.querySelector('.ns-dialog-panel.feature-dialog');
    if (!panel) return null;
    const lists = [...panel.querySelectorAll('.os-param-query-list')];
    const byId = lists.find((el) => {
      let node = el;
      for (let i = 0; i < 6 && node; i++) { if (node.getAttribute && node.getAttribute('data-parameter-id') === ${JSON.stringify(paramId)}) return true; node = node.parentElement; }
      return false;
    });
    if (byId) return byId;
    const re = new RegExp(${JSON.stringify(labelRe)}, 'i');
    return lists.find((el) => re.test((el.querySelector('.os-param-query-list-header')?.textContent || el.textContent || ''))) || null;
  };
`;

/** Click a Linear Pattern query-list to enter picking mode, click the tree row
 *  resolved by `rowExpr` (JS arrow returning {x,y,name}|null), then verify the
 *  field populated with a matching entry. `rowExpr` is caller-built JS. */
async function selectPatternQueryViaTree(
  shimAny: typeof shim, paramId: string, labelRe: string, fieldLabel: string, expectedName: string, rowExpr: string,
): Promise<string> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { ${patternQueryListFinder(paramId, labelRe)}
      const list = findPatternQueryList();
      if (!list) return null;
      const header = list.querySelector('.os-param-query-list-header') || list;
      const r = header.getBoundingClientRect();
      return r.width > 5 && r.height > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
    })()`,
  );
  if (!pos) throw new OnshapeError('not_supported', `Could not find the "${fieldLabel}" query-list in the Linear Pattern dialog.`, undefined, 'Inspect the open dialog and retry.');
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(600);
  const row = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
    `(() => { const row = (${rowExpr})(); return row && row.x && row.y ? row : null; })()`,
  );
  if (!row) throw new OnshapeError('not_supported', `Could not find a tree row for "${expectedName}" (${fieldLabel}).`, undefined, 'Check the feature tree / Parts section and retry with an exact name.');
  await shimAny.clickAt(row.x, row.y);
  await sleep(1200);
  const entries = await shimAny.evaluate<string | null>(
    `(() => { ${patternQueryListFinder(paramId, labelRe)}
      const list = findPatternQueryList();
      if (!list) return null;
      const items = [...list.querySelectorAll('.os-param-selection-list-entry, .os-param-query-list-entry-text')];
      return items.map((el) => (el.textContent || '').trim()).filter(Boolean).join(' | ');
    })()`,
  );
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/plane$/, '');
  if (!entries || !entries.split('|').some((e) => norm(e.replace(/\s*×\s*$/, '')) === norm(expectedName) || norm(e).includes(norm(expectedName)))) {
    throw new OnshapeError('not_supported', `Clicked "${row.name}" for ${fieldLabel} but the field did not populate (shows "${entries ?? 'nothing'}").`, undefined, 'Inspect the dialog and retry — the row click may not have registered as a selection.');
  }
  return entries;
}

/** Select a part in the Parts section for the Entities query-list. */
async function selectPatternPart(shimAny: typeof shim, partName: string): Promise<string> {
  let wanted = partName.trim();
  if (!wanted) {
    wanted = (await shimAny.evaluate<string | null>(
      `(() => { const rows = [...document.querySelectorAll('div.os-list-item[data-id]')]; let inParts = false; for (const el of rows) { const n = (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim(); if (/^Parts\\b/i.test(n)) inParts = true; else if (inParts && /^Part\\s*\\d+$/i.test(n)) return n; } return rows.find(el => /^Part\\s*\\d+$/i.test((el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim()))?.querySelector('.os-list-item-name')?.textContent?.trim() ?? null; })()`,
    )) ?? '';
    if (!wanted) throw new OnshapeError('not_supported', 'No Part row found in the Parts section to pattern — there is no solid part yet.', undefined, 'Extrude a sketch first, then retry.');
  }
  const rowExpr = `(() => {
    const needle = ${JSON.stringify(wanted.toLowerCase())};
    const rows = [...document.querySelectorAll('div.os-list-item[data-id]')];
    const nameOf = (el) => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim();
    const parts = []; let inParts = false;
    for (const el of rows) { const n = nameOf(el); if (/^Parts\\b/i.test(n)) { inParts = true; continue; } if (inParts && /^Part\\s*\\d+$/i.test(n)) parts.push({ el, name: n }); }
    const pool = parts.length ? parts : rows.filter(el => /^Part\\s*\\d+$/i.test(nameOf(el))).map(el => ({ el, name: nameOf(el) }));
    const pick = pool.find(p => p.name.toLowerCase() === needle) || (needle ? null : pool[0]) || null;
    if (!pick) return null;
    const r = pick.el.getBoundingClientRect();
    return r.width > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: pick.name } : null;
  })`;
  return selectPatternQueryViaTree(shimAny, 'entities', 'entities to pattern', 'Entities to pattern', wanted, rowExpr);
}

/** Map a direction arg to a datum plane: Top/Front/Right, or x→Right, y→Front, z→Top. */
function resolvePatternDirectionPlane(direction: string): string {
  const d = direction.trim().toLowerCase().replace(/\s*(plane|axis)?$/, '');
  if (['top', 'z'].includes(d)) return 'Top';
  if (['front', 'y'].includes(d)) return 'Front';
  if (['right', 'x'].includes(d)) return 'Right';
  throw new OnshapeError('validation', `direction "${direction}" is not a datum plane (Top/Front/Right, or x/y/z).`);
}

/** Select a datum plane row for the Direction (directionOne) query-list. */
async function selectPatternDirection(shimAny: typeof shim, direction: string): Promise<string> {
  const plane = resolvePatternDirectionPlane(direction);
  const rowExpr = `(() => {
    const needle = ${JSON.stringify(plane.toLowerCase())};
    const rows = [...document.querySelectorAll('div.os-list-item[data-id]')];
    const pick = rows.find(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim().toLowerCase() === needle);
    if (!pick) return null;
    const r = pick.getBoundingClientRect();
    return r.width > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: ${JSON.stringify(plane)} } : null;
  })`;
  return selectPatternQueryViaTree(shimAny, 'directionOne', '^direction$', 'Direction', plane, rowExpr);
}

/** Select the Circular Pattern axis by viewport picking (verified live 2026-12-20 on lane B):
 *  tree rows for datum planes/Origin do NOT populate the `axis` query-list — focusing the
 *  field puts the viewport in picking mode, hovering a solid edge highlights it orange,
 *  and clicking the detected highlight populates the field (e.g. "Edge of Sketch 1"). */
async function selectPatternAxisViaViewport(shimAny: typeof shim): Promise<string> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { ${patternQueryListFinder('axis', '^axis of pattern$')}
      const list = findPatternQueryList();
      if (!list) return null;
      const header = list.querySelector('.os-param-query-list-header') || list;
      const r = header.getBoundingClientRect();
      return r.width > 5 && r.height > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
    })()`,
  );
  if (!pos) throw new OnshapeError('not_supported', 'Could not find the "Axis of pattern" query-list in the Circular Pattern dialog.', undefined, 'Inspect the open dialog and retry.');
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(800);
  const dims = await shimAny.evaluate<{ w: number; h: number }>(`(() => ({ w: window.innerWidth, h: window.innerHeight }))()`);
  if (!dims) throw new OnshapeError('not_supported', 'Could not read viewport dimensions for axis picking.', undefined, 'Retry.');
  const fractions: Array<[number, number]> = [[0.5, 0.5], [0.58, 0.5], [0.42, 0.5], [0.67, 0.5], [0.5, 0.38], [0.5, 0.62], [0.67, 0.38], [0.42, 0.62]];
  for (const [fx, fy] of fractions) {
    const hx = Math.round(dims.w * fx);
    const hy = Math.round(dims.h * fy);
    await shimAny.hoverAt(hx, hy);
    await sleep(900);
    const shot = await shimAny.captureScreenshot();
    const det = await detectEdgeHighlight(shot.base64);
    if (!det.found || det.x === undefined || det.y === undefined) continue;
    await shimAny.clickAt(det.x, det.y);
    await sleep(1200);
    const entries = await shimAny.evaluate<string | null>(
      `(() => { ${patternQueryListFinder('axis', '^axis of pattern$')}
        const list = findPatternQueryList();
        if (!list) return null;
        return [...list.querySelectorAll('.os-param-selection-list-entry, .os-param-query-list-entry-text')].map((el) => (el.textContent || '').trim()).filter(Boolean).join(' | ');
      })()`,
    );
    if (entries) return entries;
  }
  throw new OnshapeError('not_supported', 'Hovered the viewport but no highlighted edge populated the "Axis of pattern" field — no orange edge highlight was detected/clicked.', undefined, 'Inspect the viewport/dialog and retry with a visible solid edge.');
}

/** Select the Circular Pattern axis: a datum plane / origin axis is first attempted via
 *  its feature-tree row (data-parameter-id="axis"); any tree failure falls back to
 *  viewport edge picking, which is the verified path. `axis` "edge" (default) goes
 *  straight to viewport picking. */
async function selectPatternAxis(shimAny: typeof shim, axis: string): Promise<string> {
  const wanted = axis.trim();
  if (/^(edge|auto|viewport|)$/i.test(wanted)) return selectPatternAxisViaViewport(shimAny);
  try {
    const rowExpr = `(() => {
      const needle = ${JSON.stringify(wanted.toLowerCase())};
      const rows = [...document.querySelectorAll('div.os-list-item[data-id]')];
      const pick = rows.find(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim().toLowerCase() === needle);
      if (!pick) return null;
      const r = pick.getBoundingClientRect();
      return r.width > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: pick.querySelector('.os-list-item-name')?.textContent?.trim() || wanted } : null;
    })`;
    return await selectPatternQueryViaTree(shimAny, 'axis', '^axis of pattern$', 'Axis of pattern', wanted, rowExpr);
  } catch {
    // Tree rows do not populate the axis field in practice — fall back to viewport picking.
    return selectPatternAxisViaViewport(shimAny);
  }
}

/** Revolve axis query-list (data-parameter-id="axis", verified live 2026-12-20 on lane B):
 *  focus its header, then read its entry texts. */
async function revolveAxisEntries(shimAny: typeof shim): Promise<string> {
  return (await shimAny.evaluate<string | null>(
    `(() => { ${patternQueryListFinder('axis', '^revolve axis$')}
      const list = findPatternQueryList();
      if (!list) return null;
      return [...list.querySelectorAll('.os-param-selection-list-entry, .os-param-query-list-entry-text')]
        .map((el) => (el.textContent || '').trim()).filter(Boolean).join(' | ');
    })()`,
  )) ?? '';
}

async function focusRevolveAxisField(shimAny: typeof shim): Promise<void> {
  const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { ${patternQueryListFinder('axis', '^revolve axis$')}
      const list = findPatternQueryList();
      if (!list) return null;
      const header = list.querySelector('.os-param-query-list-header') || list;
      const r = header.getBoundingClientRect();
      return r.width > 5 && r.height > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
    })()`,
  );
  if (!pos) throw new OnshapeError('not_supported', 'Could not find the "Revolve axis" query-list in the Revolve dialog.', undefined, 'Inspect the open dialog and retry.');
  await shimAny.clickAt(pos.x, pos.y);
  await sleep(800);
}

/** Try tree rows (datum planes / sketch / origin) for the Revolve axis, in order,
 *  verifying the axis query-list populates after each. Live probing showed tree
 *  rows usually do NOT populate it (same as Circular Pattern), so callers fall
 *  back to viewport picking; this is attempted first per the query-list-first
 *  preference. Returns the populated entries, or '' if no candidate worked. */
async function selectRevolveAxisViaTree(shimAny: typeof shim, candidates: string[]): Promise<string> {
  for (const wanted of candidates) {
    const needle = wanted.trim();
    if (!needle) continue;
    await focusRevolveAxisField(shimAny);
    const row = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const needle = ${JSON.stringify(needle.toLowerCase())};
        const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(
          (el) => (el.querySelector('.os-list-item-name')?.textContent || '').trim().toLowerCase() === needle);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 5 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
      })()`,
    );
    if (!row) continue;
    await shimAny.clickAt(row.x, row.y);
    await sleep(1200);
    const entries = await revolveAxisEntries(shimAny);
    if (entries) return entries;
  }
  return '';
}

/** Viewport fallback: focus the axis query-list, hover the viewport until an
 *  edge highlights warm/orange (detectEdgeHighlight), click it, verify the
 *  axis query-list populated. A static screenshot finds nothing — the highlight
 *  only appears on hover (verified live 2026-12-20 on lane B). */
async function selectRevolveAxisViaViewport(shimAny: typeof shim): Promise<string> {
  await focusRevolveAxisField(shimAny);
  const dims = await shimAny.evaluate<{ w: number; h: number }>(`(() => ({ w: window.innerWidth, h: window.innerHeight }))()`);
  if (!dims) throw new OnshapeError('not_supported', 'Could not read viewport dimensions for revolve axis picking.', undefined, 'Retry.');
  const fractions: Array<[number, number]> = [[0.5, 0.5], [0.58, 0.5], [0.42, 0.5], [0.67, 0.5], [0.5, 0.38], [0.5, 0.62], [0.67, 0.38], [0.42, 0.62]];
  for (const [fx, fy] of fractions) {
    await shimAny.hoverAt(Math.round(dims.w * fx), Math.round(dims.h * fy));
    await sleep(900);
    const shot = await shimAny.captureScreenshot();
    const det = await detectEdgeHighlight(shot.base64);
    if (!det.found || det.x === undefined || det.y === undefined) continue;
    await shimAny.clickAt(det.x, det.y);
    await sleep(1200);
    const entries = await revolveAxisEntries(shimAny);
    if (entries) return entries;
  }
  throw new OnshapeError('not_supported', 'Hovered the viewport but no highlighted edge populated the "Revolve axis" field — no warm/orange edge highlight was detected/clicked.', undefined, 'Inspect the viewport/dialog and retry with a visible sketch edge.');
}

export function makeSketchTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'open_sketch',
      description:
        'Open the Sketch dialog in the current document (clicks the Sketch toolbar button and waits for it) and verify it is open. ' +
        'Idempotent: if a sketch dialog is already open, it reports that instead of clicking blindly. ' +
        'Returns the live dialog state — title, plane text, and a screenshot. ' +
        'This does NOT draw anything; use create_sketch_* to draw, close_sketch to cancel.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async () => {
        return schedule(async () => {
          await requireDocumentPage(shimAny);
          const before = await waitForSketchDialog(shimAny, 3_000);
          const alreadyOpen = Boolean(before);
          if (!alreadyOpen) {
            const pos = await findSketchButton(shimAny);
            await shimAny.clickAt(pos.x, pos.y);
            await sleep(1500);
          }
          const dlg = await waitForSketchDialog(shimAny, 10_000);
          if (!dlg) {
            dialogOpenError();
          }
          const shot = await shimAny.captureScreenshot();
          return {
            content: [
              { type: 'image', data: shot.base64, mimeType: 'image/png' },
              { type: 'text', text: `Sketch plane picker open: "${dlg?.title}"${dlg?.planeText ? ` — plane: ${dlg?.planeText}` : ''}${alreadyOpen ? ' (already open — no click performed)' : ''}` },
            ],
          };
        }, { kind: 'write' });
      },
    },
    {
      name: 'close_sketch',
      description:
        'Close/discard the open Sketch dialog WITHOUT committing a sketch (clicks the dialog cancel button). ' +
        'Use this to recover from a stuck sketch dialog (e.g. after a create_sketch_* tool did not complete). ' +
        'Reports not_supported if no dialog is open or it cannot be closed.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async () => {
        return schedule(async () => {
          await requireDocumentPage(shimAny);
          const dlg = await waitForSketchDialog(shimAny, 3_000);
          if (!dlg) {
            return 'No sketch dialog is open — nothing to close.';
          }
          // Click the dialog cancel button — clean close, nothing committed, and the
          // uncommitted "Sketch N" tree item is removed (verified live).
          const closed = await closeSketchDialog(shimAny);
          if (!closed) {
            throw new OnshapeError('not_supported', `Sketch dialog did not close via the cancel button (still open: "${dlg.title}").`, undefined, 'Close it in the UI (red X), or select a plane and commit, then retry.');
          }
          return `Sketch dialog closed (was: "${dlg.title}").`;
        }, { kind: 'write' });
      },
    },
    {
      name: 'create_sketch_rectangle',
      description:
        'Draw a rectangle sketch on a datum plane (any datum plane (Top, Front, Right, custom datum planes)). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → dialog → plane tree-row click → Corner rectangle tool (live toolbar button) → two clicks (first corner, then opposite corner) → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'Corner rectangle is entered as two discrete clicks, not a drag: a drag whose press has no prior hover/move can anchor the first corner at the last hovered spot (the toolbar), committing a degenerate/open profile that extrudes red (reproduced live: Sketch 2 extruded OK, Sketch 3 via the same drag path went red).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane to sketch on — any plane (e.g. "Top", "Front", "Right", "Plane 1"). The plane is resolved by clicking its feature tree row.',
          },
          startX: { type: 'number', description: 'Viewport x for rectangle corner 1 (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for rectangle corner 1 (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for rectangle corner 2 (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for rectangle corner 2 (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Rectangle has no area — start and end points are identical.');
        }

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await requireDocumentPage(shimAny);
          await openSketchDialog(shimAny);

          // 3. select the plane (click the plane's feature tree row — works for any plane)
          await selectSketchPlane(shimAny, plane);

          // 3. activate corner-rectangle tool (live toolbar button)
          await clickSketchTool(shimAny, /corner rectangle/i);

          // 4. two-click corner entry: first corner, then the opposite corner
          //    (not dragMouse — see the description above for the red-extrude repro).
          await shimAny.clickAt(sx, sy);
          await sleep(600);
          await shimAny.clickAt(ex, ey);
          await sleep(1000);

          // 6. click the OK button to commit the sketch
          await clickSketchOK(shimAny);

          // 7. read back the newest sketch in the feature tree (the just-committed one)
          const sketchName = await shimAny.evaluate<string>(
            `(() => {
              const sketchEls = [...document.querySelectorAll('div.os-list-item[data-id]')].filter(el => /^Sketch(\\s\\d+)?$/.test((el.textContent || '').trim()));
              return sketchEls.length ? sketchEls[sketchEls.length - 1].textContent.trim() : 'Sketch';
            })()`,
          );
          return sketchName ?? 'Sketch';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_circle',
      description:
        'Draw a circle sketch on a datum plane (any datum plane (Top, Front, Right, custom datum planes)). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → dialog → plane tree-row click → Center point circle tool (live toolbar button) → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the circle center; endX/endY is the radius endpoint (drag from center to the radius defines the circle).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane to sketch on — any plane (e.g. "Top", "Front", "Right", "Plane 1"). The plane is resolved by clicking its feature tree row.',
          },
          startX: { type: 'number', description: 'Viewport x for the circle center (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the circle center (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the radius endpoint (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the radius endpoint (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Circle has no radius — center and radius endpoint are identical.');
        }

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await requireDocumentPage(shimAny);
          await openSketchDialog(shimAny);

          // 3. select the plane (click the plane's feature tree row — works for any plane)
          await selectSketchPlane(shimAny, plane);

          // 3. activate the circle tool (live toolbar button)
          await clickSketchTool(shimAny, /center point circle/i);

          // 4. drag the circle (center → radius endpoint)
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 6. click the OK button to commit the sketch
          await clickSketchOK(shimAny);

          // 7. read back the newest sketch in the feature tree (the just-committed one)
          const sketchName = await shimAny.evaluate<string>(
            `(() => {
              const sketchEls = [...document.querySelectorAll('div.os-list-item[data-id]')].filter(el => /^Sketch(\\s\\d+)?$/.test((el.textContent || '').trim()));
              return sketchEls.length ? sketchEls[sketchEls.length - 1].textContent.trim() : 'Sketch';
            })()`,
          );
          return sketchName ?? 'Sketch';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (center viewport ${sx},${sy} → radius viewport ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_line',
      description:
        'Draw a line sketch on a datum plane (any datum plane (Top, Front, Right, custom datum planes)). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → dialog → plane tree-row click → Line tool (live toolbar button) → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the line start; endX/endY is the line end (drag from start to end defines the line).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane to sketch on — any plane (e.g. "Top", "Front", "Right", "Plane 1"). The plane is resolved by clicking its feature tree row.',
          },
          startX: { type: 'number', description: 'Viewport x for the line start (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the line start (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the line end (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the line end (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Line has no length — start and end points are identical.');
        }

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await requireDocumentPage(shimAny);
          await openSketchDialog(shimAny);

          // 3. select the plane (click the plane's feature tree row — works for any plane)
          await selectSketchPlane(shimAny, plane);

          // 3. activate the Line tool (live toolbar button — never guessed)
          await clickSketchTool(shimAny, /^line$/i);

          // 4. drag the line
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 6. click the OK button to commit the sketch
          await clickSketchOK(shimAny);

          // 7. read back the newest sketch in the feature tree (the just-committed one)
          const sketchName = await shimAny.evaluate<string>(
            `(() => {
              const sketchEls = [...document.querySelectorAll('div.os-list-item[data-id]')].filter(el => /^Sketch(\\s\\d+)?$/.test((el.textContent || '').trim()));
              return sketchEls.length ? sketchEls[sketchEls.length - 1].textContent.trim() : 'Sketch';
            })()`,
          );
          return sketchName ?? 'Sketch';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (line viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_arc',
      description:
        'Draw an arc sketch on a datum plane (any datum plane (Top, Front, Right, custom datum planes)). ' +
        'Coordinates are viewport screen-pixel positions relative to the CURRENT camera. Use take_screenshot first to verify the view, zoom and pan. ' +
        'Flow: Sketch toolbar button → dialog → plane tree-row click → 3 point arc tool (live toolbar button) → drag → OK. Commits the sketch (side effect on the current Part Studio). ' +
        'startX/startY is the arc start; endX/endY is the arc endpoint (drag from start to end defines the arc). Arc geometry (sweep/bulge) is determined by the app\'s live arc-tool behavior, not by these coordinates — verify the result with the returned screenshot.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane to sketch on — any plane (e.g. "Top", "Front", "Right", "Plane 1"). The plane is resolved by clicking its feature tree row.',
          },
          startX: { type: 'number', description: 'Viewport x for the arc start (pixels, current camera).' },
          startY: { type: 'number', description: 'Viewport y for the arc start (pixels, current camera).' },
          endX: { type: 'number', description: 'Viewport x for the arc endpoint (pixels, current camera).' },
          endY: { type: 'number', description: 'Viewport y for the arc endpoint (pixels, current camera).' },
        },
        required: ['plane', 'startX', 'startY', 'endX', 'endY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sx = asNumber(args.startX, 'startX');
        const sy = asNumber(args.startY, 'startY');
        const ex = asNumber(args.endX, 'endX');
        const ey = asNumber(args.endY, 'endY');
        if (sx === ex && sy === ey) {
          throw new OnshapeError('validation', 'Arc has no extent — start and end points are identical.');
        }

        const sketchName = await schedule(async () => {
          // 1. open sketch mode
          await requireDocumentPage(shimAny);
          await openSketchDialog(shimAny);

          // 3. select the plane (click the plane's feature tree row — works for any plane)
          await selectSketchPlane(shimAny, plane);

          // 3. activate the 3-point arc tool (live toolbar button — never guessed)
          await clickSketchTool(shimAny, /3 point arc/i);

          // 4. drag the arc (start → endpoint)
          await shimAny.dragMouse(sx, sy, ex, ey);
          await sleep(1000);

          // 6. click the OK button to commit the sketch
          await clickSketchOK(shimAny);

          // 7. read back the newest sketch in the feature tree (the just-committed one)
          const sketchName = await shimAny.evaluate<string>(
            `(() => {
              const sketchEls = [...document.querySelectorAll('div.os-list-item[data-id]')].filter(el => /^Sketch(\\s\\d+)?$/.test((el.textContent || '').trim()));
              return sketchEls.length ? sketchEls[sketchEls.length - 1].textContent.trim() : 'Sketch';
            })()`,
          );
          return sketchName ?? 'Sketch';
        }, { kind: 'write' });

        // verify the sketch is in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchName.replace(/'/g, '')}');
          })()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch: ${sketchName} — created on ${plane} plane (arc viewport ${sx},${sy} → ${ex},${ey}) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_dimension',
      description:
        'Verify a dimension on an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not draw geometry and does not create a new sketch — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here). ' +
        'Flow (live-verified on the test document): double-click tree item → dialog opens → Dimension tool → organic hover toward the segment → click it → ' +
        'wait for the live measurement-value readout → verify it against the requested value (5% tolerance, skipped in setValue mode) → place the floating box below the segment (auto, or caller-supplied) → Enter accepts the box → OK commits the sketch. ' +
        'The "value" is a VERIFICATION target: in the default mode the tool checks that the sketch measures the requested value and aborts on mismatch. ' +
        'Pass setValue: true to actively TYPE the requested value into the canvas-rendered floating box (click field right edge → Backspace to clear → insertText) and commit — the sketch re-renders with the new dimension, but the solver may NOT resize the geometry to the new value (it surfaces as "Sketch could not be solved"). ' +
        'The box is accepted with Enter — not by clicking a check mark. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). Confirmation text only — the dimension flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 2").',
          },
          points: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points (current camera; locate via take_screenshot) describing the segment to dimension. ' +
              '1 point = any point on the segment (e.g. its midpoint); 2 points = the segment endpoints — the tool clicks the midpoint between them. ' +
              'Do NOT reuse coordinates from a stale screenshot — zoom/pan between calls invalidates them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
          value: { type: 'number', description: 'Expected dimension value (same unit as the app displays). In the default mode: verified against the live readout within 5% tolerance — mismatch aborts. In setValue mode: the target value to TYPE into the floating box and commit.' },
          unit: { type: 'string', description: 'Optional unit label to record in the result (e.g. "mm", "in"). Display-only — never typed into the app.' },
          setValue: { type: 'boolean', description: 'OPTIONAL (default false). When true, the tool ACTIVELY TYPES the requested value into the canvas-rendered floating box (click field right edge → Backspace to clear → insertText) and commits — the sketch re-renders with the new dimension, but the solver may not resize the geometry to it (may show "Sketch could not be solved"). The default mode only verifies the existing geometry matches the requested value.' },
          placeX: { type: 'number', description: 'OPTIONAL viewport x where to place the floating dimension box (pixels, current camera). Default: the segment midpoint — the box is placed just below the segment.' },
          placeY: { type: 'number', description: 'OPTIONAL viewport y where to place the floating dimension box (pixels, current camera). Default: segment midpoint y + 100 (below the segment).' },
        },
        required: ['plane', 'sketchName', 'points', 'value'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const value = asNumber(args.value, 'value', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;
        const setValue = args.setValue === true;

        // points: 1+ [x,y] describing the segment
        const rawPoints = args.points;
        if (!Array.isArray(rawPoints) || rawPoints.length < 1 || rawPoints.length > 2) {
          throw new OnshapeError('validation', 'points must be an array of 1 or 2 {x, y} points.');
        }
        const pts = rawPoints.map((p, i) => {
          if (!p || typeof p !== 'object' || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) {
            throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
          }
          return { x: Number(p.x), y: Number(p.y) };
        });
        let edgeX: number, edgeY: number;
        const first = pts[0];
        if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
        const second = pts[1];
        if (pts.length === 1 || !second) {
          edgeX = Math.round(first.x);
          edgeY = Math.round(first.y);
        } else {
          edgeX = Math.round((first.x + second.x) / 2);
          edgeY = Math.round((first.y + second.y) / 2);
        }

        const placeX = args.placeX !== undefined ? asNumber(args.placeX, 'placeX') : edgeX;
        const placeY = args.placeY !== undefined ? asNumber(args.placeY, 'placeY') : edgeY + 100;
        if (Math.abs(edgeX - placeX) < 1 && Math.abs(edgeY - placeY) < 1) {
          throw new OnshapeError('validation', 'placeX/placeY must differ from the segment click point — the floating dimension box must be placed somewhere other than on the edge.');
        }

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch dialog in edit mode by double-clicking the feature-tree item.
          //    The Sketch toolbar button always creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the Dimension tool (toolbar click — live-resolved)
          await clickSketchTool(shimAny, /dimension/i);
          await sleep(900);
          const active = await shimAny.evaluate<string | null>(
            `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
          );
          if (!active || !/dimension/i.test(active)) {
            throw new OnshapeError('not_supported', `Dimension tool did not activate (active: ${active ?? 'none'}) — the toolbar is in an unexpected state.`, undefined, 'Take a screenshot to verify the toolbar, then retry.');
          }

          // 4. organic hover toward the edge, then click it
          const steps = 5;
          const fromX = edgeX - 70;
          const fromY = edgeY + 70;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            await shimAny.hoverAt(Math.round(fromX + (edgeX - fromX) * t), Math.round(fromY + (edgeY - fromY) * t));
            await sleep(110);
          }
          await sleep(600);
          await shimAny.clickAt(edgeX, edgeY);
          await sleep(1000);

          // 5. verify the live readout appeared (proves the edge was selected and the app computed its length)
          let measured: number | null = null;
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const r = await shimAny.evaluate<string | null>(
              `(() => { const el = document.querySelector('.measurement-value'); return el ? (el.textContent || '').trim() : null; })()`,
            ).catch(() => null);
            if (r && r.length > 0) {
              const n = parseFloat(r);
              if (Number.isFinite(n)) { measured = n; break; }
            }
            await sleep(600);
          }
          if (measured === null) {
            throw new OnshapeError('not_supported', 'No dimension readout appeared after clicking the segment edge — the click likely did not select the segment. Take a screenshot to verify the segment coordinates and the current camera, then retry.');
          }
          const tolerance = Math.max(Math.abs(value) * 0.05, 0.5);
          // In setValue mode, the expected mismatch is normal — the user WANTS the sketch
          // to be driven to the requested value. Skip the tolerance check and type the value instead.
          if (!setValue && Math.abs(measured - value) > tolerance) {
            throw new OnshapeError(
              'validation',
              `The live readout shows ${measured}${unit ? ` ${unit}` : ''}, not the requested ${value}${unit ? ` ${unit}` : ''} — the geometry does not match the requested value. Aborting rather than blindly committing a wrong-size dimension.`,
              undefined,
              'Check the requested value against the sketch geometry, or fix the sketch to the target size first.',
            );
          }

          // 6. place the floating dimension box (empty point)
          await shimAny.hoverAt(placeX, placeY);
          await sleep(250);
          await shimAny.clickAt(placeX, placeY);
          await sleep(1200);

          // 6b. setValue mode: click the field's right edge (caret goes to end) → Backspace to
          // clear → insertText the target value. The canvas-rendered field accepts typed text
          // (proven via CDP), but it does NOT respond to select-all or keyboard Delete — only
          // Backspace from the end position clears it cleanly.
          if (setValue) {
            // The field renders roughly (placeX-30..placeX+14, placeY-14..placeY+7) — click the right area.
            const fieldRightX = placeX + 10;
            const fieldY = placeY;
            await shimAny.clickAt(fieldRightX, fieldY);
            await sleep(400);
            await shimAny.pressBackspace(15);
            await sleep(200);
            await shimAny.insertText(String(value));
            await sleep(700);
          }

          // 7. Enter accepts the floating dimension box (canvas-rendered — there is no DOM check to click).
          //    If Enter instead closes the dialog, the box was never opened — abort
          //    before the sketch can be silently committed.
          await shimAny.pressKey('Enter', 'Enter');
          await sleep(900);
          const dialogStillOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogStillOpen) {
            throw new OnshapeError('not_supported', 'Enter did not accept the floating dimension box — it closed the sketch dialog instead (no box was opened). Not  committing the sketch with a half-applied dimension. Take a screenshot to verify the placement point, then retry.');
          }

          // 8. commit the sketch via the OK button
          await clickSketchOK(shimAny);
          await assertDialogClosed(shimAny, 'dimension commit');
          // 8b. highlight checking: the sketch tree item may show in red/error state (the
          // solver rejected the typed value) — does not report false success.
          await assertFeatureNotRed(shimAny, [sketchName], 'dimension commit');
          return { measured };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, attempt to dismiss any pending box and close the sketch dialog cleanly
          // (cancel never commits — the sketch stays in its pre-tool committed state) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: setValue
                ? `sketch dimension: ${sketchName} — typed ${value}${unit ? ` ${unit}` : ''} into the canvas-rendered floating box (segment at ${edgeX},${edgeY}${pts.length === 2 ? ' (midpoint of endpoints)' : ''} → placed at ${placeX},${placeY}) — Enter accepted, OK committed (measured ${applied.measured}${unit ? ` ${unit}` : ''} before typing) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}. NOTE: the sketch may surface as "Sketch could not be solved" — the solver may not resize the geometry to the new value.`
                : `sketch dimension: ${sketchName} — measured ${applied.measured}${unit ? ` ${unit}` : ''} on ${plane} plane (segment at ${edgeX},${edgeY}${pts.length === 2 ? ' (midpoint of endpoints)' : ''} → placed at ${placeX},${placeY}) — requested ${value}${unit ? ` ${unit}` : ''} (within 5% tolerance) — in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_constraint',
      description:
        'Apply a constraint (horizontal / vertical / perpendicular / equal) to an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here). ' +
        'Flow (live-verified pattern, same as create_sketch_dimension): double-click the tree item → verify the dialog title → activate the constraint affordance via the search bar (stock toolbar selectors and the shortcut API silently miss — never guessed) → click the entity (1 point = click on the entity; 2 points = segment endpoints, click the midpoint — organic 5-step hover + clickAt) → verify the live state changed → optionally type the optional value into the live field (stop if none) → OK commits → verify the dialog closed → verify the sketch stays in the tree. ' +
        'Approximate viewport-pixel caveats: the click is viewport-pixel camera space relative to the CURRENT camera — zoom/pan between tool calls invalidates the coordinates. ' +
        'Best-effort: if any step cannot be verified, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — a constraint is applied to the sketch geometry (exact scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the constraint flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          constraintType: {
            type: 'string',
            enum: ['horizontal', 'vertical', 'perpendicular', 'equal'],
            description: 'Constraint to apply. Accepted values: "horizontal", "vertical", "perpendicular", "equal".',
          },
          points: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot; zoom/pan between calls invalidates them). ' +
              '1 point = click on the entity to constrain. ' +
              '2 points = segment endpoints — the tool clicks the midpoint between them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
          target: {
            type: 'string',
            description: 'Optional identifier/label of the sketch entity or edge to constrain. Reported best-effort in the result — the live UI target selection is not yet verifiable.',
          },
          value: {
            type: 'number',
            description: 'Optional numeric constraint value (e.g. a distance) to enter via an editable field when the app exposes one. Reports not_supported if the field cannot be found.',
          },
        },
        required: ['plane', 'sketchName', 'constraintType', 'points'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const constraintType = asString(args.constraintType, 'constraintType').toLowerCase();
        const allowed = ['horizontal', 'vertical', 'perpendicular', 'equal'];
        if (!allowed.includes(constraintType)) {
          throw new OnshapeError('validation', `Unsupported constraintType "${constraintType}"`, undefined, `Expected one of: ${allowed.join(', ')}.`);
        }
        const target = args.target !== undefined ? asString(args.target, 'target') : undefined;
        const value = args.value !== undefined ? asNumber(args.value, 'value') : undefined;

        // points: 1-2 viewport-pixel points — click on the entity (1) or midpoint of the segment (2)
        const rawPoints = args.points;
        if (!Array.isArray(rawPoints) || rawPoints.length < 1 || rawPoints.length > 2) {
          throw new OnshapeError('validation', 'points must be an array of 1 or 2 {x, y} points.');
        }
        const pts = rawPoints.map((p, i) => {
          if (!p || typeof p !== 'object' || !Number.isFinite(Number((p as { x?: unknown }).x)) || !Number.isFinite(Number((p as { y?: unknown }).y))) {
            throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
          }
          return { x: Number((p as { x: unknown }).x), y: Number((p as { y: unknown }).y) };
        });
        const first = pts[0];
        if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
        const second = pts[1];
        const clickTarget = second
          ? { x: Math.round((first.x + second.x) / 2), y: Math.round((first.y + second.y) / 2) }
          : { x: Math.round(first.x), y: Math.round(first.y) };

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the constraint affordance — the search bar (the only reliable path: stock toolbar selectors and the shortcut API silently miss)
          const searchVia = await activateToolViaSearch(shimAny, constraintType);
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the "${constraintType}" constraint control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 4. click the entity — organic 5-step hover + clickAt; dialog must stay open
          const steps = 5;
          const fromX = clickTarget.x - 70;
          const fromY = clickTarget.y + 70;
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            await shimAny.hoverAt(Math.round(fromX + (clickTarget.x - fromX) * t), Math.round(fromY + (clickTarget.y - fromY) * t));
            await sleep(110);
          }
          await sleep(600);
          await shimAny.clickAt(clickTarget.x, clickTarget.y);
          await sleep(1000);
          const dialogStillOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogStillOpen) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after clicking the entity — the constraint did not apply or the click hit something else. Not reporting a blind constraint.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
          }

          // 5. verify the live state changed — dialog still open and an editable field appears/affordance deactivates
          let observed: string | null = null;
          const stateDeadline = Date.now() + 6000;
          while (Date.now() < stateDeadline) {
            const dialogOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogOpen) {
              throw new OnshapeError('not_supported', 'The sketch dialog closed unexpectedly after clicking the entity — the constraint did not apply or a click hit something else. Not reporting a blind constraint.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
            const fieldCount = await shimAny.evaluate<number>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                return [...document.querySelectorAll(sels.join(','))].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
              })()`,
            ).catch(() => 0) ?? 0;
            if (fieldCount > 0) { observed = 'field'; break; }
            const stillActive = await shimAny.evaluate<string | null>(
              `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
            ).catch(() => null);
            if (!stillActive || !/constraint/i.test(stillActive)) { observed = 'deactivated'; break; }
            await sleep(600);
          }
          // dialog still observable but nothing observable — proceed with a caveat; the value step below still stops.
          observed = observed || 'dialog';

          // 6. optional value — type into the live field (never an arbitrary one)
          let typed = false;
          let typedField: string | null = null;
          if (value !== undefined) {
            const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                const best = els[0];
                if (!best) return null;
                best.focus();
                return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
              })()`,
            );
            if (!field) {
              throw new OnshapeError('not_supported', 'No editable value field found after activating the CONSTRAINT control — the app may need a sketch edge click or manual value entry. Not committing an empty constraint.', undefined, 'Inspect the open constraint dialog (or take a screenshot) to see the expected flow, then update the tool.');
            }
            typedField = field.name || null;
            const valueStr = String(value);
            for (const ch of valueStr) {
              const kc = keyForChar(ch);
              if (!kc) {
                throw new OnshapeError('validation', `Cannot type value character "${ch}" in "${valueStr}"`);
              }
              await shimAny.pressKey(kc.code, kc.key);
              await sleep(60);
            }
            typed = true;
          }

          // 7. confirm OK — only click a real OK button (svg icon or text label); otherwise stop
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after configuring the constraint — the constraint CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'constraint commit');
          // highlight checking: the sketch tree item may show in red/error state — does not report false success.
          await assertFeatureNotRed(shimAny, [sketchName], 'constraint commit');

          return { via, observed, typed, typedField };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, attempt to cancel any pending constraint (cancel never commits — the sketch
          // stays in its pre-tool committed state) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );

        const shot = await shimAny.captureScreenshot();
        const segDesc = (ptsArr: { x: number; y: number }[], t: { x: number; y: number }): string => {
          const a = ptsArr[0];
          const b = ptsArr[1];
          if (!a || !b || ptsArr.length === 1) return `${t.x},${t.y}`;
          return `midpoint of ${a.x},${a.y} → ${b.x},${b.y} (${t.x},${t.y})`;
        };
        const entityDesc = segDesc(pts, clickTarget);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch constraint: ${sketchName} — ${constraintType} constraint applied via ${applied.via} — entity clicked at ${entityDesc} (${applied.observed === 'dialog' ? 'no live state change observed — dialog state only' : `state change observed: ${applied.observed}`}) — ${applied.typed ? `value: ${value} typed via CDP${applied.typedField ? ` into "${applied.typedField}"` : ''} — ` : ''}${target ? `target: ${target} — ` : ''}OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'} — constraint scope NOT verifiable from the browser; confirm in the returned screenshot. Side effect: in-sketch constraint applied to the sketch on the current Part Studio (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_extrude',
      description:
        'Extrude an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Extrude control (resolved empirically from the live DOM — never guessed) → enter the extrude depth (numeric field, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Approximate viewport-pixel caveats: the tree click, the Extrude control and the depth field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the extrude flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Extrude control, no depth field, no OK button, no new feature in the tree), the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the extrude flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          depth: { type: 'number', description: 'Extrude depth to enter (must be > 0; e.g. 10).' },
          unit: {
            type: 'string',
            description: 'Optional unit label to record in the result (e.g. "mm", "in"). The app manages unit display — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'depth'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const depth = asNumber(args.depth, 'depth', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Extrude control (never guessed)
          const extrude = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /extrude/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!extrude || !extrude.x || !extrude.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Extrude control — no button/menu item matching /extrude/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Extrude toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(extrude.x, extrude.y);
          await sleep(1200);

          // 4. find the extrude depth numeric field and focus it (never type into an arbitrary field)
          const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby'), el.className].filter(Boolean).join(' ').toLowerCase();
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/depth|length|height|distance|extrude|dimension/.test((node.textContent || '').toLowerCase())) return true;
                  node = node.parentElement;
                }
                return false;
              });
              let best = labeled[0];
              if (!best) best = els.find(el => /os-param-number/.test(String(el.className))) || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable depth field found after activating the Extrude control — the app may need a specific dialog state or manual value entry. Not committing an empty depth.', undefined, 'Inspect the open extrude dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          // clear the field programmatically (keeps Onshape's app state coherent), then insert the typed value
          const depthStr = String(depth);
          for (const ch of depthStr) {
            if (!/[0-9.]/.test(ch)) {
              throw new OnshapeError('validation', `Cannot type depth character "${ch}" in "${depthStr}"`);
            }
          }
          const cleared = await shimAny.evaluate<boolean>(
            `(() => {
              const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0;
              });
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/\bdepth\b|\blength\b|\bheight\b|\bdistance\b|\bthicken\b/i.test((node.textContent || ''))) return true;
                  node = node.parentElement;
                }
                return false;
              });
              const inp = labeled[0] || els.find(el => /os-param-number/.test(String(el.className))) || els[0];
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          if (!cleared) {
            throw new OnshapeError('not_supported', 'Could not clear the depth field before typing — not typing into the wrong field.', undefined);
          }
          await shimAny.insertText(depthStr);
          await sleep(200);
          // verify the typed depth actually landed in the field (otherwise stop)
          const typed = await shimAny.evaluate<string>(
            `(() => {
              const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0;
              });
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/\bdepth\b|\blength\b|\bheight\b|\bdistance\b|\bthicken\b/i.test((node.textContent || ''))) return true;
                  node = node.parentElement;
                }
                return false;
              });
              const inp = labeled[0] || els.find(el => /os-param-number/.test(String(el.className)));
              return inp ? (inp.value || '').trim() : '';
            })()`,
          );
          if (!typed || !typed.includes(depthStr)) {
            throw new OnshapeError('not_supported', `Depth field shows "${typed}" after typing "${depthStr}" — the typed value did not take effect. Not committing a wrong depth. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Inspect the extrude/thicken dialog (or take a screenshot) to see the expected field behavior, then update the tool.');
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the extrude flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'feature commit');

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Extrude committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the extrude may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the extrude dialog needs a different commit control, update the tool.');
          }

          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'feature commit');
          return { newFeatures, extrudeLabel: extrude.label, fieldName: field.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `extrude: ${sketchName} — depth ${depth}${unit ? ` ${unit}` : ''} on ${plane} plane (via Extrude control "${applied.extrudeLabel}", depth typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_thicken',
      description:
        'Thicken an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Thicken control (resolved empirically from the live DOM — never guessed) → enter the thicken depth (numeric field, typed via CDP key events) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Approximate viewport-pixel caveats: the tree click, the Thicken control and the depth field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the thicken flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Thicken control, no depth field, no OK button, no new feature in the tree), the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the thicken flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          depth: { type: 'number', description: 'Thicken depth to enter (must be > 0; e.g. 10).' },
          unit: {
            type: 'string',
            description: 'Optional unit label to record in the result (e.g. "mm", "in"). The app manages unit display — best-effort, reported only.',
          },
        },
        required: ['plane', 'sketchName', 'depth'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const depth = asNumber(args.depth, 'depth', { positive: true });
        const unit = args.unit !== undefined ? asString(args.unit, 'unit') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Thicken control (never guessed)
          const thicken = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /thicken/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!thicken || !thicken.x || !thicken.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Thicken control — no button/menu item matching /thicken/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Thicken toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(thicken.x, thicken.y);
          await sleep(1200);

          // 4. find the thicken depth numeric field and focus it (never type into an arbitrary field)
          const field = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby'), el.className].filter(Boolean).join(' ').toLowerCase();
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/depth|length|height|distance|thicken|dimension/.test((node.textContent || '').toLowerCase())) return true;
                  node = node.parentElement;
                }
                return false;
              });
              let best = labeled[0];
              if (!best) best = els.find(el => /os-param-number/.test(String(el.className))) || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable depth field found after activating the Thicken control — the app may need a specific dialog state or manual value entry. Not committing an empty depth.', undefined, 'Inspect the open thicken dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          // clear the field programmatically (keeps Onshape's app state coherent), then insert the typed value
          const depthStr = String(depth);
          for (const ch of depthStr) {
            if (!/[0-9.]/.test(ch)) {
              throw new OnshapeError('validation', `Cannot type depth character "${ch}" in "${depthStr}"`);
            }
          }
          const cleared = await shimAny.evaluate<boolean>(
            `(() => {
              const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0;
              });
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/\bdepth\b|\blength\b|\bheight\b|\bdistance\b|\bthicken\b/i.test((node.textContent || ''))) return true;
                  node = node.parentElement;
                }
                return false;
              });
              const inp = labeled[0] || els.find(el => /os-param-number/.test(String(el.className))) || els[0];
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          if (!cleared) {
            throw new OnshapeError('not_supported', 'Could not clear the depth field before typing — not typing into the wrong field.', undefined);
          }
          await shimAny.insertText(depthStr);
          await sleep(200);
          // verify the typed depth actually landed in the field (otherwise stop)
          const typed = await shimAny.evaluate<string>(
            `(() => {
              const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0;
              });
              const labeled = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/\bdepth\b|\blength\b|\bheight\b|\bdistance\b|\bthicken\b/i.test((node.textContent || ''))) return true;
                  node = node.parentElement;
                }
                return false;
              });
              const inp = labeled[0] || els.find(el => /os-param-number/.test(String(el.className)));
              return inp ? (inp.value || '').trim() : '';
            })()`,
          );
          if (!typed || !typed.includes(depthStr)) {
            throw new OnshapeError('not_supported', `Depth field shows "${typed}" after typing "${depthStr}" — the typed value did not take effect. Not committing a wrong depth. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Inspect the extrude/thicken dialog (or take a screenshot) to see the expected field behavior, then update the tool.');
          }

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the thicken flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'feature commit');

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Thicken committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the thicken may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the thicken dialog needs a different commit control, update the tool.');
          }

          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'feature commit');
          return { newFeatures, thickenLabel: thicken.label, fieldName: field.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `thicken: ${sketchName} — depth ${depth}${unit ? ` ${unit}` : ''} on ${plane} plane (via Thicken control "${applied.thickenLabel}", depth typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_linear_pattern',
      description:
        'Linear-pattern an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Linear Pattern control (resolved empirically from the live DOM — never guessed) → select a part in the Entities to pattern query-list (data-parameter-id="entities", via the Parts section tree row) → select a datum plane in the Direction query-list (data-parameter-id="directionOne") → enter the instance count and spacing (numeric fields, typed via CDP insertText) → gate-check (both query-lists populated, OK enabled, numerics non-empty) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'This is a PART pattern: the Entities field takes a solid part (e.g. "Part 1"), not the sketch. On any gate/selection failure the dialog is cancelled (red X) so no phantom feature remains. ' +
        'Approximate viewport-pixel caveats: the tree clicks, the Linear Pattern control and the numeric fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the linear pattern flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Linear Pattern control, no part/direction row, no count/spacing fields, no OK button, no new feature in the tree), the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the linear pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 4).' },
          spacing: { type: 'number', description: 'Spacing between instances to enter (must be > 0; e.g. 15).' },
          direction: {
            type: 'string',
            description: 'Direction for the Direction query-list: a datum plane ("Top", "Front", "Right") or axis ("x"→Right, "y"→Front, "z"→Top). Default "Top". The plane row is clicked in the feature tree and the field must populate.',
          },
          part: {
            type: 'string',
            description: 'Part to pattern in the Entities to pattern query-list (e.g. "Part 1"). Default: the first Part row in the Parts section.',
          },
        },
        required: ['plane', 'sketchName', 'instances', 'spacing'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const spacing = asNumber(args.spacing, 'spacing', { positive: true });
        const direction = args.direction !== undefined ? asString(args.direction, 'direction') : 'Top';
        const part = args.part !== undefined ? asString(args.part, 'part') : '';

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }


        // Shared in-page resolver for the count/spacing numeric fields. A prior
        // version matched ANY ancestor (up to 4 hops) whose textContent matched
        // the regex — every dialog input's ancestor chain ends at the dialog
        // panel, whose textContent contains BOTH "Instance count" and "Spacing",
        // so count and spacing both resolved to the first visible numeric input
        // (the spacing clear step re-focused/cleared the count field, and the
        // gate read the same wrong element). This resolver requires a NEAR label
        // container that holds exactly one numeric input, with an attribute
        // hay-match as the final fallback. Returns null when nothing matches —
        // the caller reports rather than typing into an arbitrary field.
        const countRe = 'instance count|count|instances|quantity|number of|how many';
        const spacingRe = 'spacing|distance|offset|step|gap|pitch';
        const pickNumericFieldDef = `
          function pickNumericField(reSrc, scope) {
            const re = new RegExp(reSrc, 'i');
            const numberInputs = 'input.os-param-number, input[type="number"], input[type="text"]';
            const els = [...scope.querySelectorAll(numberInputs)].filter(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (!els.length) return null;
            const norm = (node) => (node.textContent || '').replace(/\\s+/g, ' ').trim();
            const numericOf = (node) => [...node.querySelectorAll(numberInputs)].length;
            for (const el of els) {
              let node = el;
              for (let i = 0; i < 4 && node; i++) {
                const t = norm(node);
                if (t && t.length <= 200 && re.test(t) && numericOf(node) === 1) return el;
                node = node.parentElement;
              }
            }
            const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name')].filter(Boolean).join(' ').toLowerCase();
            const matches = els.filter(el => re.test(hay(el)));
            if (matches.length) return matches[0];
            return null;
          }
        `;

        const applied = await schedule(async () => {
          try {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Linear Pattern control (never guessed)
          const pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /linear/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Linear Pattern control — no button/menu item matching /linear/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Linear Pattern toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(pattern.x, pattern.y);
          await sleep(1200);

          // 3b. part pattern: select the part (Entities, data-parameter-id="entities")
          // then the datum plane (Direction, data-parameter-id="directionOne").
          // Each helper focuses the query-list, clicks the tree row, and verifies
          // the field populated. A failure throws -> outer catch cancels the dialog.
          const selectedPart = await selectPatternPart(shimAny, part);
          const selectedDirection = await selectPatternDirection(shimAny, direction);

          // 4. find the count and spacing numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; spacing: { tag: string; name: string } | null }>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const count = pickNumericField(${JSON.stringify(countRe)}, scope);
              const spacing = pickNumericField(${JSON.stringify(spacingRe)}, scope);
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              if (!count || !spacing) return { count: null, spacing: null };
              count.focus();
              return { count: info(count), spacing: info(spacing) };
            })()`,
          );
          if (!fields?.count || !fields?.spacing) {
            throw new OnshapeError('not_supported', 'No editable count AND spacing field found after activating the Linear Pattern control — the app may need a specific dialog state or manual value entry. Not committing an empty pattern.', undefined, 'Inspect the open linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          // clear the count field programmatically then insertText (Bug 9 — keydown/keyup doesn't reach the custom field)
          const instancesStr = String(instances);
          const countCleared = await shimAny.evaluate<boolean>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const inp = pickNumericField(${JSON.stringify(countRe)}, scope);
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          if (!countCleared) throw new OnshapeError('not_supported', 'Could not clear the instance-count field before typing.', undefined);
          await shimAny.insertText(instancesStr);
          await sleep(200);

          // re-focus the spacing field (the evaluate above focused the count field) and type the spacing
          const spacingFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const spacing = pickNumericField(${JSON.stringify(spacingRe)}, scope);
              if (!spacing) return null;
              spacing.focus();
              return { tag: spacing.tagName, name: spacing.getAttribute('aria-label') || spacing.getAttribute('placeholder') || spacing.getAttribute('name') || '' };
            })()`,
          );
          if (!spacingFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the spacing field — the linear pattern dialog may have changed state after typing the count. Not committing a partial pattern.', undefined, 'Inspect the open linear pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          // re-focus the spacing field, clear it, insertText
          const spacingStr = String(spacing);
          await shimAny.evaluate<boolean>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const inp = pickNumericField(${JSON.stringify(spacingRe)}, scope);
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          await shimAny.insertText(spacingStr);
          await sleep(200);

          // 4b. pre-commit gate — both query-lists must show entries, OK must be
          // enabled, and both numeric fields non-empty. Any failure throws and the
          // outer catch cancels the dialog (red X) — no phantom feature.
          const gate = await shimAny.evaluate<{ entities: string; direction: string; okDisabled: boolean; countValue: string; spacingValue: string } | null>(
            `(() => {
              const panel = document.querySelector('.ns-dialog-panel.feature-dialog');
              if (!panel) return null;
              ${patternQueryListFinder('entities', 'entities to pattern')}
              const entriesOf = (list) => list ? [...list.querySelectorAll('.os-param-selection-list-entry, .os-param-query-list-entry-text')].map((el) => (el.textContent || '').trim()).filter(Boolean).join(' | ') : '';
              const entities = entriesOf(findPatternQueryList());
              ${patternQueryListFinder('directionOne', '^direction$').replace('findPatternQueryList', 'findDirectionList')}
              const direction = entriesOf(findDirectionList());
              const okBtn = panel.querySelector('.ns-dialog-button-ok');
              const okDisabled = !okBtn || okBtn.classList.contains('disabled') || okBtn.hasAttribute('disabled');
              ${pickNumericFieldDef}
              const countEl = pickNumericField(${JSON.stringify('instance count|count|instances|quantity|number of|how many')}, panel);
              const spacingEl = pickNumericField(${JSON.stringify('spacing|distance|offset|step|gap|pitch')}, panel);
              return { entities, direction, okDisabled, countValue: countEl ? String(countEl.value || '').trim() : '', spacingValue: spacingEl ? String(spacingEl.value || '').trim() : '' };
            })()`,
          );
          if (!gate) throw new OnshapeError('not_supported', 'Could not inspect the linear pattern dialog before pressing OK — cancelling, not committing without verifying.', undefined, 'Inspect the open linear pattern dialog, then retry.');
          const gateProblems: string[] = [];
          if (!gate.entities) gateProblems.push('Entities to pattern is empty');
          if (!gate.direction) gateProblems.push('Direction is empty');
          if (!gate.countValue) gateProblems.push('instance count is empty');
          if (!gate.spacingValue) gateProblems.push('distance/spacing is empty');
          if (gate.okDisabled) gateProblems.push('OK is disabled');
          if (gateProblems.length) throw new OnshapeError('not_supported', `Linear pattern cannot be committed — ${gateProblems.join('; ')} (entities="${gate.entities}", direction="${gate.direction}"). Cancelling the dialog.`, undefined, 'Inspect the dialog state and retry.');

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the linear pattern flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'feature commit');

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Linear pattern committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the pattern may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the linear pattern dialog needs a different commit control, update the tool.');
          }

          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'feature commit');
          return { newFeatures, patternLabel: pattern.label, countField: fields.count!.name, spacingField: spacingFocus.name, selectedPart, selectedDirection };
          } catch (e) {
            await closeDialogIfOpen(shimAny).catch(() => {});
            throw e;
          }
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `linear pattern: ${sketchName} — instances ${instances} × spacing ${spacing} on ${plane} plane, part "${applied.selectedPart}" via Direction "${applied.selectedDirection}" (via Linear Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, spacing typed via CDP${applied.spacingField ? ` into "${applied.spacingField}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_circular_pattern',
      description:
        'Circular-pattern an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Circular Pattern control (resolved empirically from the live DOM — never guessed; the circular option lives behind the icon-only dropdown arrow of the Linear pattern toolbar split control) → select a part in the Entities to pattern query-list (data-parameter-id="entities", via the Parts section tree row) → select the axis in the Axis of pattern query-list (data-parameter-id="axis": a datum plane / origin axis is attempted via its feature-tree row, falling back to viewport edge picking — hover-highlight detection + click, verified live; tree rows alone do not populate this field) → enter the instance count and total angle (numeric fields, typed via CDP insertText) → gate-check (both query-lists populated, OK enabled, numerics non-empty) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'This is a PART pattern: the Entities field takes a solid part (e.g. "Part 1"), not the sketch. On any gate/selection failure the dialog is cancelled (red X) so no phantom feature remains. ' +
        'Approximate viewport-pixel caveats: the tree clicks, the Circular Pattern control, the axis hover/click and the numeric fields are all resolved from live DOM / pixel detection at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the circular pattern flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Circular Pattern control, no part row, no axis highlight, no count/angle fields, no OK button, no new feature in the tree), the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the circular pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          instances: { type: 'number', description: 'Number of instances to pattern (must be an integer >= 2; e.g. 6).' },
          angle: { type: 'number', description: 'Total angle in degrees to sweep the pattern over (must be > 0; e.g. 360 for a full revolution, 90 for a quarter).' },
          axis: {
            type: 'string',
            description: 'Axis for the Axis of pattern query-list: a datum plane ("Top", "Front", "Right") or origin axis ("x", "y", "z") is attempted via its feature-tree row first; "edge" (default) picks a highlighted viewport edge. Tree failures fall back to viewport edge picking.',
          },
          part: {
            type: 'string',
            description: 'Part to pattern in the Entities to pattern query-list (e.g. "Part 1"). Default: the first Part row in the Parts section.',
          },
        },
        required: ['plane', 'sketchName', 'instances', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const instances = asNumber(args.instances, 'instances');
        if (!Number.isInteger(instances) || instances < 2) {
          throw new OnshapeError('validation', `instances must be an integer >= 2, got ${instances}`);
        }
        const angle = asNumber(args.angle, 'angle', { positive: true });
        const axis = args.axis !== undefined ? asString(args.axis, 'axis') : 'edge';
        const part = args.part !== undefined ? asString(args.part, 'part') : '';

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          try {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. click the existing sketch in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Circular Pattern control (never guessed).
          // Live DOM reality (verified 2026-12-08 on the MCP Test Document): the toolbar has NO
          // direct "Circular pattern" button — Linear pattern is a split control
          // (`.tool.is-activatable.is-button`, command-id="linearPattern") whose icon-only
          // `.dropdown-arrow` (chevron SVG, no label/aria) toggles the split menu. Strategy:
          //   (a) a VISIBLE control explicitly labelled /circular/i — click it directly; or
          //   (b) the Linear pattern tool's OWN split arrow — scoped to the SAME `.toolgroup`
          //       as the Linear pattern tool, never a toolbar-wide descendant search (that
          //       could resolve an unrelated arrow of another split control, e.g. Thicken/Fillet/
          //       Draft, and clicking it opened an unrelated dropdown instead of the Linear
          //       pattern menu). Then click the /circular/i item in the menu that opened.
          let pattern = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              for (const el of els) {
                if (!/circular/.test(hay(el))) continue;
                const r = el.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) continue; // must be a visible control
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 60) };
              }
              return null;
            })()`,
          );
          if (!pattern || !pattern.x || !pattern.y) {
            const arrow = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const tools = [...document.querySelectorAll('.tool.is-activatable.is-button')].filter(el => /linear pattern/i.test((el.textContent || '').trim()));
                for (const tool of tools) {
                  const group = tool.closest('.toolgroup');
                  if (!group) continue;
                  const a = [...group.querySelectorAll('.dropdown-arrow')].find(el => {
                    const r = el.getBoundingClientRect();
                    return r.width >= 5 && r.height >= 5;
                  });
                  if (!a) continue;
                  const r = a.getBoundingClientRect();
                  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                }
                return null;
              })()`,
            );
            if (!arrow || !arrow.x || !arrow.y) {
              throw new OnshapeError('not_supported', 'Could not locate the Circular Pattern control — no visible button/menu item matching /circular/i in the live DOM, and no icon-only .dropdown-arrow inside the Linear pattern toolgroup to open the split menu. Not guessing.', undefined, 'Inspect the open tab (Linear pattern toolbar button and its dropdown arrow, or the feature tree) or take a screenshot to see the expected flow, then update the tool.');
            }
            await shimAny.clickAt(arrow.x, arrow.y);
            await sleep(1200);
            const item = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                // Live DOM reality (verified 2026-12-08): the open dropdown renders its items as
                // plain .tool.is-activatable.is-button DIVs (NOT .dropdown-menu/.dropdown-item).
                // Scan the same selectors as the direct lookup; the items only exist/are visible
                // once the dropdown is actually open.
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').toLowerCase();
                const candidates = [];
                for (const el of els) {
                  if (!/circular/.test(hay(el))) continue;
                  const r = el.getBoundingClientRect();
                  if (r.width < 5 || r.height < 5 || r.x < 0 || r.y < 0 || r.bottom > window.innerHeight + 1) continue;
                  candidates.push({ r, text: (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60) });
                }
                if (!candidates.length) return null;
                candidates.sort((a, b) => (/^circular pattern/i.test(a.text) ? 0 : 1) - (/^circular pattern/i.test(b.text) ? 0 : 1) || a.r.height - b.r.height);
                const best = candidates[0];
                return { x: Math.round(best.r.x + best.r.width / 2), y: Math.round(best.r.y + best.r.height / 2), label: best.text };
              })()`,
            );
            if (!item || !item.x || !item.y) {
              const menuText = await shimAny.evaluate<string | null>(
                `(() => {
                  const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
                  const visible = els.filter(el => { const r = el.getBoundingClientRect(); return r.width >= 5 && r.height >= 5 && r.y >= 0 && r.bottom <= window.innerHeight + 1; });
                  return visible.map(el => (el.textContent || el.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 8).join(' | ');
                })()`,
              ).catch(() => null);
              throw new OnshapeError('not_supported', 'Could not locate the Circular pattern menu item — the Linear pattern dropdown arrow opened a menu, but no menu item matching /circular/i was found in the visible menu. Not guessing. Dismiss the open dropdown in the UI before retrying.' + (menuText ? ` Menu contents: "${menuText}".` : ''), undefined, 'Inspect the open dropdown in the tab (or take a screenshot) to see the exact menu item label, then update the tool.');
            }
            await shimAny.clickAt(item.x, item.y);
            await sleep(1200);
            pattern = { x: item.x, y: item.y, label: item.label };

          } else {
            await shimAny.clickAt(pattern.x, pattern.y);
            await sleep(1200);
          }

          // 3b. part pattern: select the part (Entities, data-parameter-id="entities")
          // then the axis (data-parameter-id="axis"). Each helper verifies the field
          // populated. A failure throws -> outer catch cancels the dialog.
          const selectedPart = await selectPatternPart(shimAny, part);
          const selectedAxis = await selectPatternAxis(shimAny, axis);

          // 0b. label-resolver for the count/angle fields — a NEAR label container that holds exactly
          // one numeric input, with an attribute hay-match as the final fallback, resolved independently
          // per field. Does not type into an arbitrary field. Mirrors the linear
          // pattern helper.
          const countRe = 'instance count|count|instances|quantity|number of|how many';
          const angleRe = 'angle|degree|sweep|total|rotation';
          const pickNumericFieldDef = `
            function pickNumericField(reSrc, scope) {
              const re = new RegExp(reSrc, 'i');
              const numberInputs = 'input.os-param-number, input[type="number"], input[type="text"]';
              const els = [...scope.querySelectorAll(numberInputs)].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!els.length) return null;
              const norm = (node) => (node.textContent || '').replace(/\\s+/g, ' ').trim();
              const numericOf = (node) => [...node.querySelectorAll(numberInputs)].length;
              for (const el of els) {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  const t = norm(node);
                  if (t && t.length <= 200 && re.test(t) && numericOf(node) === 1) return el;
                  node = node.parentElement;
                }
              }
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name')].filter(Boolean).join(' ').toLowerCase();
              const matches = els.filter(el => re.test(hay(el)));
              if (matches.length) return matches[0];
              return null;
            }
          `;

          // 4. find the count and angle numeric fields (never type into an arbitrary field)
          const fields = await shimAny.evaluate<{ count: { tag: string; name: string } | null; angle: { tag: string; name: string } | null }>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const count = pickNumericField(${JSON.stringify(countRe)}, scope);
              const angle = pickNumericField(${JSON.stringify(angleRe)}, scope);
              const info = (el) => el ? { tag: el.tagName, name: el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '' } : null;
              if (!count || !angle) return { count: null, angle: null };
              count.focus();
              return { count: info(count), angle: info(angle) };
            })()`,
          );
          if (!fields?.count || !fields?.angle) {
            throw new OnshapeError('not_supported', 'No editable count AND angle field found after activating the Circular Pattern control — the app may need a specific dialog state or manual value entry. Not committing an empty pattern.', undefined, 'Inspect the open circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          // clear the count field programmatically then insertText (Bug 9 — keydown/keyup doesn't reach the custom field)
          const instancesStr = String(instances);
          const countCleared = await shimAny.evaluate<boolean>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const inp = pickNumericField(${JSON.stringify(countRe)}, scope);
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          if (!countCleared) throw new OnshapeError('not_supported', 'Could not clear the instance-count field before typing.', undefined);
          await shimAny.insertText(instancesStr);
          await sleep(200);

          // re-focus the angle field (the evaluate above focused the count field), clear it, then insertText
          const angleFocus = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const angle = pickNumericField(${JSON.stringify(angleRe)}, scope);
              if (!angle) return null;
              angle.focus();
              return { tag: angle.tagName, name: angle.getAttribute('aria-label') || angle.getAttribute('placeholder') || angle.getAttribute('name') || '' };
            })()`,
          );
          if (!angleFocus) {
            throw new OnshapeError('not_supported', 'Could not re-focus the angle field — the circular pattern dialog may have changed state after typing the count. Not committing a partial pattern.', undefined, 'Inspect the open circular pattern dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          for (const ch of angleStr) {
            if (!/[0-9.]/.test(ch)) {
              throw new OnshapeError('validation', `Cannot type angle character "${ch}" in "${angleStr}"`);
            }
          }
          // clear the angle field programmatically then insert the typed angle
          const cleared = await shimAny.evaluate<boolean>(
            `(() => {
              const scope = document.querySelector('.ns-dialog-panel.feature-dialog') || document.body;
              ${pickNumericFieldDef}
              const inp = pickNumericField(${JSON.stringify(angleRe)}, scope);
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`,
          );
          if (!cleared) {
            throw new OnshapeError('not_supported', 'Could not clear the angle field before typing — not typing into the wrong field.', undefined);
          }
          await shimAny.insertText(angleStr);
          await sleep(200);

          // 4b. pre-commit gate — both query-lists must show entries, OK must be
          // enabled, and both numeric fields non-empty. Any failure throws and the
          // outer catch cancels the dialog (red X) — no phantom feature.
          const gate = await shimAny.evaluate<{ entities: string; axis: string; okDisabled: boolean; countValue: string; angleValue: string } | null>(
            `(() => {
              const panel = document.querySelector('.ns-dialog-panel.feature-dialog');
              if (!panel) return null;
              ${patternQueryListFinder('entities', 'entities to pattern')}
              const entriesOf = (list) => list ? [...list.querySelectorAll('.os-param-selection-list-entry, .os-param-query-list-entry-text')].map((el) => (el.textContent || '').trim()).filter(Boolean).join(' | ') : '';
              const entities = entriesOf(findPatternQueryList());
              ${patternQueryListFinder('axis', '^axis of pattern$').replace('findPatternQueryList', 'findAxisList')}
              const axis = entriesOf(findAxisList());
              const okBtn = panel.querySelector('.ns-dialog-button-ok');
              const okDisabled = !okBtn || okBtn.classList.contains('disabled') || okBtn.hasAttribute('disabled');
              ${pickNumericFieldDef}
              const countEl = pickNumericField(${JSON.stringify(countRe)}, panel);
              const angleEl = pickNumericField(${JSON.stringify(angleRe)}, panel);
              return { entities, axis, okDisabled, countValue: countEl ? String(countEl.value || '').trim() : '', angleValue: angleEl ? String(angleEl.value || '').trim() : '' };
            })()`,
          );
          if (!gate) throw new OnshapeError('not_supported', 'Could not inspect the circular pattern dialog before pressing OK — cancelling, not committing without verifying.', undefined, 'Inspect the open circular pattern dialog, then retry.');
          const gateProblems: string[] = [];
          if (!gate.entities) gateProblems.push('Entities to pattern is empty');
          if (!gate.axis) gateProblems.push('Axis of pattern is empty');
          if (!gate.countValue) gateProblems.push('instance count is empty');
          if (!gate.angleValue) gateProblems.push('total angle is empty');
          if (gate.okDisabled) gateProblems.push('OK is disabled');
          if (gateProblems.length) throw new OnshapeError('not_supported', `Circular pattern cannot be committed — ${gateProblems.join('; ')} (entities="${gate.entities}", axis="${gate.axis}"). Cancelling the dialog.`, undefined, 'Inspect the dialog state and retry.');

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the circular pattern flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'feature commit');

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Circular pattern committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the pattern may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the circular pattern dialog needs a different commit control, update the tool.');
          }

          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'feature commit');
          return { newFeatures, patternLabel: pattern.label, countField: fields.count!.name, angleField: angleFocus.name, selectedPart, selectedAxis };
          } catch (e) {
            await closeDialogIfOpen(shimAny).catch(() => {});
            throw e;
          }
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `circular pattern: ${sketchName} — instances ${instances} x total angle ${angle} deg on ${plane} plane, part "${applied.selectedPart}" via Axis "${applied.selectedAxis}" (via Circular Pattern control "${applied.patternLabel}", count typed via CDP${applied.countField ? ` into "${applied.countField}"` : ''}, angle typed via CDP${applied.angleField ? ` into "${applied.angleField}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_revolve',
      description:
        'Revolve an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow (verified live 2026-12-20 on lane B — a static screenshot has no warm highlight, so detectEdgeHighlight on a still frame always misses): double-click the sketch in the feature tree (opens the sketch → Onshape auto-selects the closed regions) → click the Revolve control → verify the "Faces and sketch regions to revolve" field lists the sketch → focus the "Revolve axis" query-list (data-parameter-id="axis") and try feature-tree rows (explicit axis, then the plane, then the sketch, then Origin), verifying the query-list populates → fall back to hovering the viewport until an edge highlights warm/orange and clicking the detected highlight → verify the axis field lists an axis → (partial angles only) uncheck Full revolve and type the angle → commit OK → verify the dialog closed AND a new feature appears in the tree and is not red → screenshot. ' +
        'Approximate viewport-pixel caveats: the double-click, the sketch outline and the click target are resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the revolve flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no sketch, no Revolve control, empty entities field, no sketch outline, no axis field, no OK button, no new feature, red feature), the tool reports not_supported BEFORE committing and does NOT create a partial/red feature. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the revolve flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          angle: { type: 'number', description: 'Revolve angle in degrees to sweep (0 < angle <= 360; 360 = full revolve via the Full revolve checkbox, < 360 = partial revolve; > 360 is rejected as a validation error rather than silently committing a full revolve).' },
          axis: {
            type: 'string',
            description: 'Optional axis name to try first in the feature tree (e.g. "Top", "Front", "Right", "Sketch 1", "Origin") — the Revolve axis query-list is focused and that tree row is clicked and verified; on failure the flow falls back to the plane, sketch, Origin, then hover-based viewport edge picking.',
          },
        },
        required: ['plane', 'sketchName', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const angle = asNumber(args.angle, 'angle', { positive: true });
        if (angle > 360) {
          throw new OnshapeError('validation', `angle must be <= 360, got ${angle} — angles > 360 would silently commit a full revolve and ignore the requested angle. Use 360 for a full revolve or a smaller angle for a partial revolve.`);
        }
        const axis = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree with the discovery tools to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. double-click the existing sketch in the feature tree to OPEN it (per the Onshape docs the closed regions auto-select when the sketch is open — a single click leaves the dialog with an empty entities field)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(1500);

          // 3. resolve + click the Revolve control (never guessed)
          const revolve = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /revolve/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!revolve || !revolve.x || !revolve.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Revolve control — no button/menu item matching /revolve/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Revolve toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(revolve.x, revolve.y);
          await sleep(1500);

          // 3b. verify the "Faces and sketch regions to revolve" field lists the sketch — when the sketch is OPEN, Onshape auto-selects the closed regions. Without this, the dialog would commit an empty entities list and produce a red feature.
          const entitiesField = await shimAny.evaluate<{ text: string; populated: boolean } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.os-param-query-list, .os-param-selection-list, .os-param-query-list-container')];
              const ent = els.find(el => /Faces and sketch regions|entities to revolve/i.test((el.textContent || '')) && /Faces of|sketch/i.test((el.textContent || '')));
              if (!ent) return null;
              const t = (ent.textContent || '').replace(/\\s+/g, ' ').trim();
              return { text: t.slice(0, 200), populated: /Faces of|Sketch/i.test(t) };
            })()`,
          );
          if (!entitiesField || !entitiesField.populated) {
            await closeDialogIfOpen(shimAny);
            throw new OnshapeError('not_supported', `Revolve dialog opened but the entities field did not list the sketch ("${entitiesField?.text ?? 'missing'}") — the regions were not auto-selected. Not committing an empty revolve. `, undefined, 'Take a screenshot to verify the revolve dialog, then retry. If the sketch is not open, the regions will not auto-select.');
          }

          // 3c. select the axis: query-list/tree first (datum plane / sketch /
          // origin rows, verified against the axis query-list), then fall back
          // to hover-based viewport picking. A static screenshot has no warm
          // highlight, so pixel-detect on a still frame cannot select the axis.
          const axisCandidates: string[] = [];
          if (axis && !/^(edge|auto|viewport|)$/i.test(axis)) axisCandidates.push(axis);
          if (/^(top|front|right)$/i.test(plane)) axisCandidates.push(plane);
          axisCandidates.push(sketchName, 'Origin');
          const viaTree = await selectRevolveAxisViaTree(shimAny, axisCandidates).catch(() => '');
          const selectedAxis = viaTree || await selectRevolveAxisViaViewport(shimAny);
          if (!selectedAxis) {
            await closeDialogIfOpen(shimAny);
            throw new OnshapeError('not_supported', 'The Revolve axis field did not populate via tree or viewport picking — no axis is selected, so the revolve would commit red. Not committing.', undefined, 'Take a screenshot to verify the sketch and axis field state, then retry.');
          }

          // 4. handle the Full revolve default: for partial angles, uncheck Full revolve first
          const needsAngle = angle < 360;
          if (needsAngle) {
            const fullRevolve = await shimAny.evaluate<{ x: number; y: number; checked: boolean } | null>(
              `(() => {
                const box = [...document.querySelectorAll('input[type="checkbox"], .os-param-checkbox-input, [role="checkbox"]')].find(el => {
                  let node = el;
                  for (let i = 0; i < 4 && node; i++) {
                    if (/full revolve/i.test((node.textContent || ''))) return true;
                    node = node.parentElement;
                  }
                  return false;
                });
                if (!box) return null;
                const r = box.getBoundingClientRect();
                return { x: Math.round(r.x + Math.max(r.width, 12) / 2), y: Math.round(r.y + Math.max(r.height, 12) / 2), checked: box.checked };
              })()`,
            );
            if (!fullRevolve) {
              throw new OnshapeError('not_supported', 'Partial revolve requires unchecking the "Full revolve" checkbox — could not find it in the live DOM. Not guessing.', undefined, 'Inspect the open revolve dialog (or take a screenshot) to see the expected flow, then update the tool.');
            }
            if (fullRevolve.checked) {
              await shimAny.clickAt(fullRevolve.x, fullRevolve.y);
              await sleep(800);
            }
          }

          // 4b. find the revolve angle numeric field (never type into an arbitrary field)
          const angleField = await shimAny.evaluate<{ tag: string; name: string } | null>(
            `(() => {
              const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const angleEls = els.filter(el => {
                let node = el;
                for (let i = 0; i < 4 && node; i++) {
                  if (/angle|degree|sweep|revolut|rotation|spin|revolve/i.test((node.textContent || ''))) return true;
                  node = node.parentElement;
                }
                return false;
              });
              let best = angleEls[0];
              if (!best && needsAngle) best = els.find(el => /os-param-number/.test(String(el.className))) || null;
              if (!best) return null;
              best.focus();
              return { tag: best.tagName, name: best.getAttribute('aria-label') || best.getAttribute('placeholder') || best.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField && needsAngle) {
            throw new OnshapeError('not_supported', 'No editable angle field found after activating the Revolve control — the app may need a specific dialog state or manual value entry. Not committing an unverified angle.', undefined, 'Inspect the open revolve dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          if (angleField && needsAngle) {
            const angleStr = String(angle);
            for (const ch of angleStr) {
              if (!/[0-9.]/.test(ch)) {
                throw new OnshapeError('validation', `Cannot type angle character "${ch}" in "${angleStr}"`);
              }
            }
            // clear the field programmatically then insert the typed angle
            const cleared = await shimAny.evaluate<boolean>(
              `(() => {
                const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0;
                });
                const inp = els.find(el => {
                  let node = el;
                  for (let i = 0; i < 4 && node; i++) {
                    if (/angle|degree|sweep|revolut|rotation|spin|revolve/i.test((node.textContent || ''))) return true;
                    node = node.parentElement;
                  }
                  return false;
                });
                if (!inp) return false;
                inp.focus();
                inp.value = '';
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
              })()`,
            );
            if (!cleared) {
              throw new OnshapeError('not_supported', 'Could not clear the angle field before typing — not typing into the wrong field.', undefined);
            }
            await shimAny.insertText(angleStr);
            await sleep(200);
            const readback = await shimAny.evaluate<string | null>(
              `(() => {
                const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0; });
                const inp = els.find(el => {
                  let node = el;
                  for (let i = 0; i < 4 && node; i++) {
                    if (/angle|degree|sweep|revolut|rotation|spin|revolve/i.test((node.textContent || ''))) return true;
                    node = node.parentElement;
                  }
                  return false;
                });
                return inp ? String(inp.value ?? '') : null;
              })()`,
            );
            if (readback === null || Number(readback) !== angle) {
              throw new OnshapeError('not_supported', `Partial revolve angle did not read back as ${angle} (field shows "${readback ?? 'missing'}") — not committing an unverified angle.`, undefined, 'Inspect the open revolve dialog and retry.');
            }
          }

          // The axis is selected via the verified query-list/tree or hover-pick in step 3c above.

          // 5. commit OK
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK button — the revolve flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'feature commit');

          // 6. verify the feature tree shows a new feature
          const afterRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id) continue;
                if (id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let after: Array<{ id: string; name: string }> = [];
          try { after = afterRaw ? JSON.parse(String(afterRaw)) : []; } catch { after = []; }
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Revolve committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the revolve may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the revolve dialog needs a different commit control, update the tool.');
          }

          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'feature commit');
          return { newFeatures, revolveLabel: revolve.label, angleField: angleField?.name ?? '', selectedAxis };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `revolve: ${sketchName} — angle ${angle} deg${axis ? ` (requested axis: ${axis})` : ''} on ${plane} plane (via Revolve control "${applied.revolveLabel}", regions auto-selected, axis "${applied.selectedAxis}" via query-list/tree or hover picking${applied.angleField ? `, angle typed via CDP into "${applied.angleField}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_delete_entity',
      description:
        'Delete an ENTITY (e.g. a line/arc/circle) from an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create anything new). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — never used here). ' +
        'Flow (mirrors create_sketch_dimension): double-click tree item → verify dialog title → activate the delete-entity affordance via the search bar (stock toolbar selectors and the shortcut API silently miss — never guessed) → organic hover toward the point → click it → verify the live dialog state changed (confirmation dismissed / affordance deactivated / dialog still open) → return confirmation text. ' +
        'The "points" are viewport-pixel coordinates in the CURRENT camera (locate via take_screenshot): 1 point = any point on the entity (e.g. its midpoint); 2 points = the entity endpoints — the tool clicks the midpoint between them. ' +
        'Approximate viewport-pixel caveat: zoom/pan between tool calls invalidates the points. ' +
        'Entity deletion is NOT verifiable from the browser: the result text reports only what was observed (confirmation dismissed / dialog still open / sketch still in the feature tree) and never claims the specific deleted entity — confirm in the returned screenshot. ' +
        'Side effect on the current Part Studio on success — the entity at the clicked point is removed. If any step cannot be completed reliably, the tool reports (validation/not_supported) and never claims a successful delete.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the delete-entity flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 2").',
          },
          points: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points (current camera; locate via take_screenshot) describing the entity to delete. ' +
              '1 point = any point on the entity (e.g. its midpoint); 2 points = the entity endpoints — the tool clicks the midpoint between them. ' +
              'Do NOT reuse coordinates from a stale screenshot — zoom/pan between calls invalidates them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
        },
        required: ['plane', 'sketchName', 'points'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');

        // points: 1+ [x,y] describing the entity to delete
        const rawPoints = args.points;
        if (!Array.isArray(rawPoints) || rawPoints.length < 1 || rawPoints.length > 2) {
          throw new OnshapeError('validation', 'points must be an array of 1 or 2 {x, y} points.');
        }
        const pts = rawPoints.map((p, i) => {
          if (!p || typeof p !== 'object' || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) {
            throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
          }
          return { x: Number(p.x), y: Number(p.y) };
        });
        let edgeX: number, edgeY: number;
        const first = pts[0];
        if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
        const second = pts[1];
        if (pts.length === 1 || !second) {
          edgeX = Math.round(first.x);
          edgeY = Math.round(first.y);
        } else {
          edgeX = Math.round((first.x + second.x) / 2);
          edgeY = Math.round((first.y + second.y) / 2);
        }

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode dialog by double-clicking the feature-tree item.
          //    The Sketch toolbar button always creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the delete affordance — the search bar (the only reliable path: stock toolbar selectors and the shortcut API silently miss)
          const searchVia = await activateToolViaSearch(shimAny, 'delete');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the delete affordance for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a key.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;
          let toolbarAffordance = true;

          // 4. organic hover toward the point, then click it
          const steps = 5;
          const fromX = edgeX - 70;
          const fromY = edgeY + 70;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            await shimAny.hoverAt(Math.round(fromX + (edgeX - fromX) * t), Math.round(fromY + (edgeY - fromY) * t));
            await sleep(110);
          }
          await sleep(600);
          await shimAny.clickAt(edgeX, edgeY);
          await sleep(1000);

          // 5. verify the live dialog state changed — a destructive confirmation dialog, if
          //    one opens, is dismissed via its affirmative button (only OK/Delete/Confirm/
          //    Yes/Remove labels — never Cancel/No) and must fully close.
          const confirmQuery = `(() => {
            const dialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
              .find((d) => {
                if (d.classList && d.classList.contains('ns-dialog-panel')) return false;
                if (d.querySelector && d.querySelector('.ns-dialog-panel.feature-dialog')) return false;
                const text = (d.textContent || '').trim();
                return text.length > 0 && /delete|confirm|remov|ok|yes/i.test(text);
              });
            if (!dialog) return null;
            const els = [...dialog.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], a')];
            const label = (el) => (el.textContent || el.getAttribute('aria-label') || '').trim();
            const best = els.find((el) => /^(delete|confirm|ok|yes|remove)(\s|$)/i.test(label(el)));
            if (!best) return null;
            const r = best.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: label(best).slice(0, 60) };
          })()`;
          let confirmLabel: string | null = null;
          const confirmDeadline = Date.now() + 6000;
          for (;;) {
            const confirmButton = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(confirmQuery).catch(() => null);
            if (confirmButton && confirmButton.x && confirmButton.y) {
              confirmLabel = confirmButton.label;
              await shimAny.clickAt(confirmButton.x, confirmButton.y);
              await sleep(2000);
              const stillThere = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(confirmQuery).catch(() => null);
              if (stillThere && stillThere.x && stillThere.y) {
                throw new OnshapeError('not_supported', `Confirmation dialog "${confirmLabel}" did not dismiss after the affirmative click — the delete did not apply. Not reporting a success.`, undefined, 'Take a screenshot to verify the confirmation dialog, then retry.');
              }
              break;
            }
            if (Date.now() >= confirmDeadline) break;
            await sleep(600);
          }

          // 5b. the toolbar affordance must deactivate once the entity is consumed —
          //     if it is still active, the click likely missed the entity.
          if (toolbarAffordance) {
            const deactDeadline = Date.now() + 5000;
            for (;;) {
              const active = await shimAny.evaluate<string | null>(
                `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
              ).catch(() => null);
              if (!active || !/delete|trash|remove|eraser|erase/i.test(active)) break;
              if (Date.now() >= deactDeadline) {
                throw new OnshapeError('not_supported', `The delete affordance did not deactivate after the click — the entity likely was not deleted (still active: "${active}"). Not reporting a blind deletion. Take a screenshot to verify the point coordinates, then retry.`);
              }
              await sleep(500);
            }
          }

          // 6. the sketch dialog must still be open — entity deletion is in-place, never committed
          const dialogStillOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogStillOpen) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed unexpectedly after the entity deletion — the delete did not apply or hit something unexpected. Not reporting a success. Take a screenshot to verify the dialog state, then retry.');
          }

          return { via, confirmLabel };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, dismiss any pending confirmation and close the sketch dialog via the
          // cancel button (never commits the deletion) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree (deleting an entity should not
        // remove the sketch itself) — a disappearing sketch means the delete went wrong
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!inTree) {
          throw new OnshapeError('not_supported', `Sketch "${sketchName}" no longer appears in the feature tree after the entity deletion — the delete likely removed the sketch itself. Not reporting success.`, undefined, 'Inspect the feature tree (take a screenshot) to see what happened, then retry or restore the sketch.');
        }

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch delete entity: ${sketchName} on ${plane} plane (via ${applied.via}${applied.confirmLabel ? `, confirmation "${applied.confirmLabel}" clicked` : ''}) — entity targeted at ${edgeX},${edgeY}${pts.length === 2 ? ' (midpoint of endpoints)' : ''} — sketch still in feature tree: yes — entity deletion is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: the sketch entity targeted by the delete affordance was removed.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_mirror',
      description:
        'Mirror entities in an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here). ' +
        'Flow (live-verified pattern, same as create_sketch_dimension): double-click the tree item → verify the dialog title → activate the Mirror affordance via the search bar (stock toolbar selectors and the shortcut API silently miss — never guessed) → click the AXIS (midpoint of axisPoints) → click the ENTITY to mirror (midpoint of entityPoints) → verify the live state changed (dialog stays observable; a field appeared or the affordance deactivated) → OK commits → verify the dialog closed → verify the sketch stays in the tree. ' +
        'axisPoints/entityPoints: 1 point = click the axis line / the entity itself; 2 points = segment endpoints — the tool clicks the midpoint between them. ' +
        'Approximate viewport-pixel caveats: the clicks are viewport-pixel camera space relative to the CURRENT camera — zoom/pan between tool calls invalidates the coordinates. ' +
        'Best-effort: if the Mirror control cannot be located via the search bar, the dialog closes mid-flow, the OK commit cannot be verified, or the sketch disappears, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — the mirror is applied to the in-sketch geometry (exact scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the mirror flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          axisPoints: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot; zoom/pan between calls invalidates them) describing the AXIS line to mirror across. ' +
              '1 point = click on the axis line; 2 points = axis segment endpoints — the tool clicks the midpoint between them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
          entityPoints: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot; zoom/pan between calls invalidates them) describing the ENTITY to mirror. ' +
              '1 point = click on the entity; 2 points = entity segment endpoints — the tool clicks the midpoint between them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
        },
        required: ['plane', 'sketchName', 'axisPoints', 'entityPoints'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');

        const parsePoints = (raw: unknown, field: string): { x: number; y: number }[] => {
          if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) {
            throw new OnshapeError('validation', `${field} must be an array of 1 or 2 {x, y} points.`);
          }
          return raw.map((p, i) => {
            if (!p || typeof p !== 'object' || !Number.isFinite(Number((p as { x?: unknown }).x)) || !Number.isFinite(Number((p as { y?: unknown }).y))) {
              throw new OnshapeError('validation', `${field}[${i}] must be an object with numeric x and y.`);
            }
            return { x: Number((p as { x: unknown }).x), y: Number((p as { y: unknown }).y) };
          });
        };
        const axisPts = parsePoints(args.axisPoints, 'axisPoints');
        const entityPts = parsePoints(args.entityPoints, 'entityPoints');

        // Target coords: 1 point = the point itself; 2 points = the midpoint of the segment.
        const target = (pts: { x: number; y: number }[]): { x: number; y: number } => {
          const first = pts[0];
          if (!first) throw new OnshapeError('validation', 'expected 1 or 2 points.');
          if (pts.length === 1) return { x: Math.round(first.x), y: Math.round(first.y) };
          const second = pts[1];
          if (!second) throw new OnshapeError('validation', 'expected 2 points.');
          return { x: Math.round((first.x + second.x) / 2), y: Math.round((first.y + second.y) / 2) };
        };
        const axisTarget = target(axisPts);
        const entityTarget = target(entityPts);

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the mirror affordance — the search bar (the only reliable path: stock toolbar selectors and the shortcut API silently miss)
          const searchVia = await activateToolViaSearch(shimAny, 'mirror');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Mirror control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 4. organic hover toward the axis, click it — the dialog must stay open
          const axisTargetLocal = axisTarget;
          {
            const steps = 5;
            const fromX = axisTargetLocal.x - 70;
            const fromY = axisTargetLocal.y + 70;
            for (let i = 1; i <= steps; i++) {
              const t = i / steps;
              await shimAny.hoverAt(Math.round(fromX + (axisTargetLocal.x - fromX) * t), Math.round(fromY + (axisTargetLocal.y - fromY) * t));
              await sleep(110);
            }
            await sleep(600);
            await shimAny.clickAt(axisTargetLocal.x, axisTargetLocal.y);
            await sleep(1000);
          }
          const dialogAfterAxis = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogAfterAxis) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after clicking the axis — the mirror did not apply or the click hit something else. Not reporting a blind mirror.', undefined, 'Take a screenshot to verify the axis coordinates and the current camera, then retry.');
          }

          // 5. organic hover toward the entity, click it — the dialog must stay open
          const entityTargetLocal = entityTarget;
          {
            const steps = 5;
            const fromX = entityTargetLocal.x - 70;
            const fromY = entityTargetLocal.y + 70;
            for (let i = 1; i <= steps; i++) {
              const t = i / steps;
              await shimAny.hoverAt(Math.round(fromX + (entityTargetLocal.x - fromX) * t), Math.round(fromY + (entityTargetLocal.y - fromY) * t));
              await sleep(110);
            }
            await sleep(600);
            await shimAny.clickAt(entityTargetLocal.x, entityTargetLocal.y);
            await sleep(1000);
          }
          const dialogAfterEntity = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogAfterEntity) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after clicking the entity — the mirror did not apply or the click hit something else. Not reporting a blind mirror.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
          }

          // 6. verify the live state changed — the entity is consumed (an editable field appears) or
          //    the affordance deactivated. The dialog state must stay observable; the dialog closing
          //    is an abort.
          let observed: string | null = null;
          const stateDeadline = Date.now() + 6000;
          while (Date.now() < stateDeadline) {
            const dialogOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogOpen) {
              throw new OnshapeError('not_supported', 'The sketch dialog closed unexpectedly after clicking the entity — the mirror did not apply or the click hit something else. Not reporting a blind mirror.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
            const fieldCount = await shimAny.evaluate<number>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                return [...document.querySelectorAll(sels.join(','))].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
              })()`,
            ).catch(() => 0) ?? 0;
            if (fieldCount > 0) { observed = 'field'; break; }
            const stillActive = await shimAny.evaluate<string | null>(
              `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
            ).catch(() => null);
            if (!stillActive || !/mirror/i.test(stillActive)) { observed = 'deactivated'; break; }
            await sleep(600);
          }
          // dialog still observable but nothing observable — proceed with a caveat; the OK step below still stops.
          observed = observed || 'dialog';

          // 7. confirm OK — only click a real OK button (svg icon or text label); otherwise stop
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after clicking the axis/entity — the mirror flow may not have completed; the mirror CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'mirror commit');
          // highlight checking: the sketch tree item may show in red/error state (the mirror did not solve) — does not report false success.
          await assertFeatureNotRed(shimAny, [sketchName], 'mirror commit');

          return { via, observed };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, attempt to cancel any pending mirror (cancel never commits — the sketch
          // stays in its pre-tool committed state) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree (mirroring should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );

        const shot = await shimAny.captureScreenshot();
        const segDesc = (pts: { x: number; y: number }[], t: { x: number; y: number }): string => {
          const a = pts[0];
          const b = pts[1];
          if (pts.length === 1 || !a || !b) return `${t.x},${t.y}`;
          return `midpoint of ${a.x},${a.y} → ${b.x},${b.y} (${t.x},${t.y})`;
        };
        const axisDesc = segDesc(axisPts, axisTarget);
        const entityDesc = segDesc(entityPts, entityTarget);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch mirror: ${sketchName} on ${plane} plane (via ${applied.via}) — axis clicked at ${axisDesc}, entity clicked at ${entityDesc} (${applied.observed === 'dialog' ? 'no live state change observed — dialog state only' : `state change observed: ${applied.observed}`}), OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}. Mirror scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: mirror applied to the in-sketch geometry (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'start_sketch_linear_pattern',
      description:
        'START an in-sketch linear pattern in an already-committed sketch (does NOT create, type or commit the pattern). ' +
        'Opens the sketch dialog by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here), activates the Linear Pattern affordance via the app search bar, clicks each entity (organic 5-step hover + clickAt — one click per point; exactly 2 points = one segment, midpoint click — dialog must stay open after each), waits ~3s for the pattern UI, then — if uCountHandleCoord is provided — temporarily sets u count to temporaryUCount (default 2) by double-clicking the handle so that all 4 handles (u count, w count, u offset, w offset) become visible in the returned screenshot. ' +
        'No final values are typed and nothing is committed — the dialog is LEFT OPEN for apply_sketch_linear_pattern. ' +
        'Approximate viewport-pixel caveat: clicks are viewport-pixel coordinates in the CURRENT camera — take_screenshot first and do NOT reuse coordinates from a stale screenshot. ' +
        'Best-effort: if the Linear Pattern control cannot be located via the search bar, a click closes the dialog, or the dialog closes during the wait, the tool reports not_supported — no blind commit. ' +
        'Side effect on the current Part Studio: the sketch dialog is left open and the Linear Pattern affordance is engaged.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the in-sketch linear pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 5").',
          },
          points: {
            type: 'array',
            description:
              '1 or more viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot). ' +
              'Each point = one entity to pattern — the tool clicks that entity with an organic 5-step hover + clickAt. ' +
              'Special case: exactly 2 points describe one segment — the tool clicks the midpoint between them. ' +
              'More than 2 points describe multiple entities — each point is one entity, clicked sequentially.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
          },
          uCountHandleCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the u-count handle — taken from the most recent start_sketch_linear_pattern screenshot (the "1x" label/marker). When provided, the tool temporarily sets u count to temporaryUCount (default 2) so that all 4 handles (u count, w count, u offset, w offset) become visible — the screenshot returned will then show all handles.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          temporaryUCount: {
            type: 'number',
            description: 'Temporary u-count value to set when uCountHandleCoord is provided (default 2). The tool sets this on the u-count handle so that all 4 pattern handles become visible in the returned screenshot. The applied pattern is NOT committed and the dialog is left open — the final u count will be overwritten by apply_sketch_linear_pattern.',
          },
        },
        required: ['plane', 'sketchName', 'points'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const clickLocations = parsePatternEntityLocations(args.points);
        const uCountHandleCoord = parseHandleCoord(args.uCountHandleCoord);
        const temporaryUCount = typeof args.temporaryUCount === 'number' && isFinite(args.temporaryUCount) && args.temporaryUCount >= 2 ? Math.floor(args.temporaryUCount) : 2;

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await sketchTreeItemPresent(shimAny, sketchName);
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch dialog by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          await openInSketchViaTree(shimAny, sketchName);

          // 2. activate the Linear Pattern affordance — the search bar (the only reliable path)
          const searchVia = await activateToolViaSearch(shimAny, 'linear pattern');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Linear Pattern control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 3. organic hover + clickAt per entity — the dialog must stay open after each click
          for (let i = 0; i < clickLocations.length; i++) {
            const target = clickLocations[i];
            if (!target) continue;
            await organicClick(shimAny, target.x, target.y);
            const dialogStillOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogStillOpen) {
              throw new OnshapeError('not_supported', `The sketch dialog closed after clicking entity ${i + 1} of ${clickLocations.length} — the linear pattern did not apply or the click hit something else. Not reporting a blind pattern.`, undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
          }

          // 4. wait ~3s for the pattern UI (handles) to appear, then verify the dialog is still open
          await sleep(3000);
          const dialogOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after the entity clicks — the Linear Pattern did not apply or the clicks hit something else. Not reporting a blind pattern.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
          }
          const engaged = await shimAny.evaluate<string | null>(
            `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
          ).catch(() => null);
          // 4.5. Optional temp-2x step: if the caller passed a u-count handle coordinate,
          //     double-click it and temporarily set u count to temporaryUCount (default 2)
          //     so that all 4 handles (u count, w count, u offset, w offset) become visible
          //     in the returned screenshot. The applied pattern is NOT committed and the
          //     dialog is left open — the final u count will be overwritten by
          //     apply_sketch_linear_pattern. Returning (ok:false) is still valid —
          //     the screenshot is returned either way.
          let tempUCountSet: { value: number; ok: boolean } | null = null;
          if (uCountHandleCoord) {
            const handle = uCountHandleCoord;
            await shimAny.evaluate<void>(
              `(() => {
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')]
                  .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; });
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                window.__patternPreSigs = els.map(sig);
              })()`,
            ).catch(() => {});
            await shimAny.doubleClickAt(handle.x, handle.y);
            await sleep(1000);
            const focused = await shimAny.evaluate<{ tag: string } | null>(
              `(() => {
                const handle = { x: ${JSON.stringify(handle.x)}, y: ${JSON.stringify(handle.y)} };
                const pre = new Set(window.__patternPreSigs || []);
                const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; };
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')].filter(isVisible);
                const fresh = els.filter(el => !pre.has(sig(el))).filter(el => {
                  const r = el.getBoundingClientRect();
                  return Math.hypot(r.x + r.width / 2 - handle.x, r.y + r.height / 2 - handle.y) <= 200;
                });
                const target = fresh[0] ?? null;
                if (!target) return null;
                target.focus();
                if ('value' in target && target.tagName !== 'SELECT') {
                  target.value = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                } else if (target.tagName === 'SELECT') {
                  if (target.multiple) { for (const o of target.options) o.selected = false; }
                  else { try { target.selectedIndex = -1; } catch (e) {} }
                  target.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                  target.textContent = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                }
                window.__patternField = target;
                return { tag: target.tagName };
              })()`,
            ).catch(() => null);
            if (focused?.tag) {
              await shimAny.insertText(String(temporaryUCount));
              await sleep(300);
              const fieldValue = await shimAny.evaluate<string | null>(
                `(() => {
                  const el = window.__patternField;
                  if (!el) return null;
                  return ('value' in el) ? String(el.value) : (el.textContent || '').trim();
                })()`,
              ).catch(() => null);
              const ok = !!fieldValue && fieldValue.includes(String(temporaryUCount));
              await shimAny.pressKey('Enter', 'Enter');
              await sleep(500);
              tempUCountSet = { value: temporaryUCount, ok };
            } else {
              tempUCountSet = { value: temporaryUCount, ok: false };
            }
            await shimAny.evaluate<void>(`(() => { window.__patternPreSigs = undefined; window.__patternField = undefined; })()`).catch(() => {});
          }
          const entityText = clickLocations.map((t) => `${t.x},${t.y}`).join('; ');
          return { via, engaged, dialogOpen, entityText, tempUCountSet, shot: await shimAny.captureScreenshot() };
        }, { kind: 'write' }).catch(async (err) => {
          // START commits nothing — leave the dialog open so apply_sketch_linear_pattern can take over.
          throw err;
        });

        const shot = applied.shot;
        const tempLine = applied.tempUCountSet
          ? (applied.tempUCountSet.ok
            ? ` — temp-${applied.tempUCountSet.value}x u count temporarily set (u offset handle now visible)`
            : ' — temp-u-count NOT APPLIED (no editable field appeared after double-click); screenshot shows default 1x state')
          : '';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `start_sketch_linear_pattern: Sketch "${sketchName}" on ${plane} plane — Linear Pattern engaged via ${applied.via} — entity clicked at ${applied.entityText} (dialog stayed open) — dialog open ("${sketchName}") — engaged tool: "${applied.engaged ?? 'n/a'}"${tempLine}.
Pattern UI visible in screenshot — call apply_sketch_linear_pattern with the 4 handles (u count, w count, u offset, w offset) and their viewport-pixel coordinates + values.
Nothing committed, no final values typed; dialog left open.`,
            },
          ],
        };
      },
    },
    {
      name: 'apply_sketch_linear_pattern',
      description:
        'APPLY an in-sketch linear pattern in an already-committed sketch (does NOT create the sketch — the sketch must already be committed). ' +
        'Opens the sketch dialog by DOUBLE-CLICKING the sketch in the feature tree, activates the Linear Pattern affordance via the search bar, clicks the entities (organic 5-step hover + clickAt — one click per point; exactly 2 points = one segment, midpoint click), then enters the 4 handle values IN ORDER (uCount → wCount → uOffset → wOffset) by double-clicking each handle and typing the value into the field that appears — never into an arbitrary field — then commits by clicking empty space in the canvas — the linear array of parallel lines appearing in the screenshot is the success signal (per Onshape docs and user feedback: the OK button does not commit the pattern). ' +
        'Approximate viewport-pixel caveat: all clicks are viewport-pixel coordinates in the CURRENT camera — take_screenshot first and do NOT reuse coordinates from a stale screenshot. ' +
        'Best-effort: each handle value is verified inside the specific field that appeared after the double-click; if no editable field appears or the field does not retain the value, or the empty-space commit cannot be verified, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — an in-sketch linear pattern is applied to the sketch geometry (exact scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the in-sketch linear pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 5").',
          },
          points: {
            type: 'array',
            description:
              '1 or more viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot). ' +
              'Each point = one entity to pattern — the tool clicks that entity with an organic 5-step hover + clickAt. ' +
              'Special case: exactly 2 points describe one segment — the tool clicks the midpoint between them. ' +
              'More than 2 points describe multiple entities — each point is one entity, clicked sequentially.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
          },
          uCount: { type: 'number', description: 'U-direction instance count (integer >= 2). Typed into the u-count field that appears after double-clicking the uCountCoord handle.' },
          wCount: { type: 'number', description: 'W-direction instance count (integer >= 2). Typed into the w-count field that appears after double-clicking the wCountCoord handle.' },
          uOffset: { type: 'number', description: 'U-direction offset/spacing (> 0). Typed into the u-offset field after double-clicking the uOffsetCoord handle.' },
          wOffset: { type: 'number', description: 'W-direction offset/spacing (> 0). Typed into the w-offset field after double-clicking the wOffsetCoord handle.' },
          uCountCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the u-count handle (take the coordinates from the start_sketch_linear_pattern screenshot).',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          wCountCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the w-count handle.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          uOffsetCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the u-offset handle.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          wOffsetCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the w-offset handle.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          emptySpaceCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinate in the CANVAS (white space, NOT on the sketch geometry) where the pattern commit click lands — defaults to (1100, 600) if omitted. The tool clicks this coordinate ONCE to commit the pattern; success is judged by the linear array of parallel lines appearing in the screenshot after this click.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the empty-space commit point (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the empty-space commit point (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
        },
        required: ['plane', 'sketchName', 'points', 'uCount', 'wCount', 'uOffset', 'wOffset', 'uCountCoord', 'wCountCoord', 'uOffsetCoord', 'wOffsetCoord'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const clickLocations = parsePatternEntityLocations(args.points);

        const uCount = asNumber(args.uCount, 'uCount');
        if (!Number.isInteger(uCount) || uCount < 2) {
          throw new OnshapeError('validation', `uCount must be an integer >= 2, got ${uCount}`);
        }
        const wCount = asNumber(args.wCount, 'wCount');
        if (!Number.isInteger(wCount) || wCount < 2) {
          throw new OnshapeError('validation', `wCount must be an integer >= 2, got ${wCount}`);
        }
        const uOffset = asNumber(args.uOffset, 'uOffset', { positive: true });
        const wOffset = asNumber(args.wOffset, 'wOffset', { positive: true });
        const coordOf = (raw: unknown, name: string): { x: number; y: number } => {
          const x = Number((raw as { x?: unknown } | null | undefined)?.x);
          const y = Number((raw as { y?: unknown } | null | undefined)?.y);
          if (!raw || typeof raw !== 'object' || !Number.isFinite(x) || !Number.isFinite(y)) {
            throw new OnshapeError('validation', `${name} must be an object with numeric x and y.`);
          }
          return { x, y };
        };
        const uCountCoord = coordOf(args.uCountCoord, 'uCountCoord');
        const wCountCoord = coordOf(args.wCountCoord, 'wCountCoord');
        const uOffsetCoord = coordOf(args.uOffsetCoord, 'uOffsetCoord');
        const wOffsetCoord = coordOf(args.wOffsetCoord, 'wOffsetCoord');
        const parseHandleCoord = (raw: unknown, name: string): { x: number; y: number } | null => {
          if (raw === undefined || raw === null) return null;
          return coordOf(raw, name);
        };
        const emptySpaceCoord = parseHandleCoord(args.emptySpaceCoord, 'emptySpaceCoord') ?? { x: 1100, y: 600 };

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await sketchTreeItemPresent(shimAny, sketchName);
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch dialog by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          // Skip the open-via-tree step if the dialog is already open (e.g. start_sketch_linear_pattern left it open).
          const existingDialog = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!existingDialog) {
            await openInSketchViaTree(shimAny, sketchName);
          }

          // 2. activate the Linear Pattern affordance — the search bar (the only reliable path)
          const searchVia = await activateToolViaSearch(shimAny, 'linear pattern');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Linear Pattern control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 3. organic hover + clickAt per entity — the dialog must stay open after each click
          for (let i = 0; i < clickLocations.length; i++) {
            const target = clickLocations[i];
            if (!target) continue;
            await organicClick(shimAny, target.x, target.y);
            const dialogStillOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogStillOpen) {
              throw new OnshapeError('not_supported', `The sketch dialog closed after clicking entity ${i + 1} of ${clickLocations.length} — the linear pattern did not apply or the click hit something else. Not reporting a blind pattern.`, undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
          }
          await sleep(1500);

          // 4. enter the 4 handle values IN ORDER — uCount → wCount → uOffset → wOffset.
          //    Each: double-click the handle → wait ~1s → find the field that appeared near the
          //    handle (fallback: any visible field) → focus + clear → insertText → verify the
          //    value landed inside that specific field → Enter. No blind commits.
          const handlePlan = [
            { key: 'uCount', label: 'u count', value: String(uCount), coord: uCountCoord },
            { key: 'wCount', label: 'w count', value: String(wCount), coord: wCountCoord },
            { key: 'uOffset', label: 'u offset', value: String(uOffset), coord: uOffsetCoord },
            { key: 'wOffset', label: 'w offset', value: String(wOffset), coord: wOffsetCoord },
          ];
          const visited: { label: string; value: string; coord: { x: number; y: number } }[] = [];

          for (const h of handlePlan) {
            // snapshot the currently-visible editable fields (as signatures) for new-field detection
            await shimAny.evaluate<void>(
              `(() => {
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')]
                  .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; });
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                window.__patternPreSigs = els.map(sig);
              })()`,
            );
            await shimAny.doubleClickAt(h.coord.x, h.coord.y);
            await sleep(1000);

            const focused = await shimAny.evaluate<{ tag: string } | null>(
              `(() => {
                const handle = { x: ${JSON.stringify(h.coord.x)}, y: ${JSON.stringify(h.coord.y)} };
                const pre = new Set(window.__patternPreSigs || []);
                const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; };
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')].filter(isVisible);
                const fresh = els.filter(el => !pre.has(sig(el))).filter(el => {
                  const r = el.getBoundingClientRect();
                  return Math.hypot(r.x + r.width / 2 - handle.x, r.y + r.height / 2 - handle.y) <= 200;
                });
                const target = fresh[0] ?? null;
                if (!target) return null;
                target.focus();
                // clear the field — never type on top of a pre-existing value
                if ('value' in target && target.tagName !== 'SELECT') {
                  target.value = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                } else if (target.tagName === 'SELECT') {
                  if (target.multiple) { for (const o of target.options) o.selected = false; }
                  else { try { target.selectedIndex = -1; } catch (e) {} }
                  target.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                  target.textContent = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                }
                window.__patternField = target;
                return { tag: target.tagName };
              })()`,
            ).catch(() => null);
            if (!focused?.tag) {
              throw new OnshapeError('not_supported', `${h.label}: no editable field appeared after double-clicking the handle at (${h.coord.x}, ${h.coord.y}) — the pattern UI may render its values only visually in the canvas. Not guessing a path.`, undefined, 'Take a screenshot to locate the 4 handles (u count / w count / u offset / w offset) with their viewport-pixel coordinates, then retry.');
            }

            await shimAny.insertText(h.value);
            await sleep(300);

            // verify the value landed INSIDE the specific field that appeared
            const fieldValue = await shimAny.evaluate<string | null>(
              `(() => {
                const el = window.__patternField;
                if (!el) return null;
                return ('value' in el) ? String(el.value) : (el.textContent || '').trim();
              })()`,
            ).catch(() => null);
            if (!fieldValue || !fieldValue.includes(h.value)) {
              throw new OnshapeError('not_supported', `${h.label}: the field did not retain the typed value "${h.value}" (got "${fieldValue ?? ''}") — handle coordinates are likely off or the field is not editable. Not completing.`, undefined, 'Take a screenshot to verify the handle coordinates and the field, then retry.');
            }

            await shimAny.pressKey('Enter', 'Enter');
            await sleep(500);
            visited.push({ label: h.label, value: h.value, coord: h.coord });
          }

          // clear the window refs (defense in depth — no pattern state should leak)
          await shimAny.evaluate<void>(`(() => { window.__patternPreSigs = undefined; window.__patternField = undefined; })()`).catch(() => {});

          // 5. commit by clicking ONCE in empty canvas space — the OK button does NOT commit the
          //    pattern (per Onshape docs: click empty space to accept the pattern).
          //    No hover — a simple click at emptySpaceCoord.
          await shimAny.clickAt(emptySpaceCoord.x, emptySpaceCoord.y);
          await sleep(2000);

          const shot = await shimAny.captureScreenshot();
          const inTree = await sketchTreeItemPresent(shimAny, sketchName);
          return { via, visited, inTree, shot, commitGesture: 'empty-space click', emptySpace: emptySpaceCoord };
        }, { kind: 'write' }).catch(async (err) => {
          // error path: Escape cancel + close the dialog (NEVER commit) before rethrowing
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        const visitedDesc = applied.visited.map((v) => `${v.label}=${v.value} @ (${v.coord.x},${v.coord.y})`).join('; ');
        return {
          content: [
            { type: 'image', data: applied.shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `apply_sketch_linear_pattern: Sketch "${sketchName}" on ${plane} plane — handles visited: ${visitedDesc} — pattern committed via empty-space click — the linear array of parallel lines is visible in the screenshot (per Onshape docs: to save the pattern, click empty space) — sketch still in feature tree: ${applied.inTree ? 'yes' : 'no (check sandbox)'}. In-sketch pattern scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: in-sketch linear pattern applied to the sketch on the current Part Studio (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'start_sketch_circular_pattern',
      description:
        'START an in-sketch circular pattern in an already-committed sketch (does NOT create, type or commit the pattern). ' +
        'Opens the sketch dialog by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here), activates the Circular Pattern affordance via the app search bar, clicks each entity (organic 5-step hover + clickAt — one click per point; exactly 2 points = one segment, midpoint click — dialog must stay open after each), waits ~3s for the pattern UI, then — if countHandleCoord is provided — temporarily sets the count to temporaryCount (default 3) by double-clicking the handle so that the count / radius / center handles become visible in the returned screenshot. ' +
        'No values are typed and nothing is committed — the dialog is LEFT OPEN for apply_sketch_circular_pattern. ' +
        'Approximate viewport-pixel caveat: clicks are viewport-pixel coordinates in the CURRENT camera — take_screenshot first and do NOT reuse coordinates from a stale screenshot. ' +
        'Best-effort: if the Circular Pattern control cannot be located via the search bar, a click closes the dialog, or the dialog closes during the wait, the tool reports not_supported — no blind commit. ' +
        'Side effect on the current Part Studio: the sketch dialog is left open and the Circular Pattern affordance is engaged.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the in-sketch circular pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 5").',
          },
          points: {
            type: 'array',
            description:
              '1 or more viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot). ' +
              'Each point = one entity to pattern — the tool clicks that entity with an organic 5-step hover + clickAt. ' +
              'Special case: exactly 2 points describe one segment — the tool clicks the midpoint between them. ' +
              'More than 2 points describe multiple entities — each point is one entity, clicked sequentially.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
          },
          countHandleCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinates of the count handle — taken from the most recent start_sketch_circular_pattern screenshot. When provided, the tool temporarily sets the count to temporaryCount (default 3) so that the count / radius / center handles become visible in the returned screenshot.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the handle (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the handle (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          temporaryCount: {
            type: 'number',
            description: 'Temporary count value to set when countHandleCoord is provided (default 3). The tool sets this on the count handle so that the count / radius / center handles become visible in the returned screenshot. The applied pattern is NOT committed and the dialog is left open — the final count will be overwritten by apply_sketch_circular_pattern.',
          },
        },
        required: ['plane', 'sketchName', 'points'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const clickLocations = parsePatternEntityLocations(args.points);
        const countHandleCoord = parseHandleCoord(args.countHandleCoord);
        const temporaryCount = typeof args.temporaryCount === 'number' && isFinite(args.temporaryCount) && args.temporaryCount >= 2 ? Math.floor(args.temporaryCount) : 3;

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await sketchTreeItemPresent(shimAny, sketchName);
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch dialog by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          // Skip the open-via-tree step if the dialog is already open (e.g. start left it open
          // in a re-entry — only applies to the linear flow's re-entry, circular start is the
          // first entry and always opens the dialog).
          const existingDialog = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!existingDialog) {
            await openInSketchViaTree(shimAny, sketchName);
          }

          // 2. activate the Circular Pattern affordance — the search bar (the only reliable path)
          const searchVia = await activateToolViaSearch(shimAny, 'circular pattern');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Circular Pattern control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 3. organic hover + clickAt per entity — the dialog must stay open after each click
          for (let i = 0; i < clickLocations.length; i++) {
            const target = clickLocations[i];
            if (!target) continue;
            await organicClick(shimAny, target.x, target.y);
            const dialogStillOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogStillOpen) {
              throw new OnshapeError('not_supported', `The sketch dialog closed after clicking entity ${i + 1} of ${clickLocations.length} — the circular pattern did not apply or the click hit something else. Not reporting a blind pattern.`, undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
          }

          // 4. wait ~3s for the pattern UI (handles) to appear, then verify the dialog is still open
          await sleep(3000);
          const dialogOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after the entity clicks — the Circular Pattern did not apply or the clicks hit something else. Not reporting a blind pattern.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
          }
          const engaged = await shimAny.evaluate<string | null>(
            `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
          ).catch(() => null);
          // Optional temp-set step: if the caller passed a count handle coordinate,
          // double-click it and temporarily set count to temporaryCount (default 3)
          // so that the count / radius / center handles become visible
          // in the returned screenshot. The applied pattern is NOT committed and the
          // dialog is left open — the final count will be overwritten by
          // apply_sketch_circular_pattern. Returning (ok:false) is still valid —
          // the screenshot is returned either way.
          let tempCountSet: { value: number; ok: boolean } | null = null;
          if (countHandleCoord) {
            const handle = countHandleCoord;
            await shimAny.evaluate<void>(
              `(() => {
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')]
                  .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; });
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                window.__patternPreSigs = els.map(sig);
              })()`,
            ).catch(() => {});
            await shimAny.doubleClickAt(handle.x, handle.y);
            await sleep(1000);
            const focused = await shimAny.evaluate<{ tag: string } | null>(
              `(() => {
                const handle = { x: ${JSON.stringify(handle.x)}, y: ${JSON.stringify(handle.y)} };
                const pre = new Set(window.__patternPreSigs || []);
                const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; };
                const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
                const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')].filter(isVisible);
                const fresh = els.filter(el => !pre.has(sig(el))).filter(el => {
                  const r = el.getBoundingClientRect();
                  return Math.hypot(r.x + r.width / 2 - handle.x, r.y + r.height / 2 - handle.y) <= 200;
                });
                const target = fresh[0] ?? null;
                if (!target) return null;
                target.focus();
                if ('value' in target && target.tagName !== 'SELECT') {
                  target.value = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                } else if (target.tagName === 'SELECT') {
                  if (target.multiple) { for (const o of target.options) o.selected = false; }
                  else { try { target.selectedIndex = -1; } catch (e) {} }
                  target.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                  target.textContent = '';
                  target.dispatchEvent(new Event('input', { bubbles: true }));
                }
                window.__patternField = target;
                return { tag: target.tagName };
              })()`,
            ).catch(() => null);
            if (focused?.tag) {
              await shimAny.insertText(String(temporaryCount));
              await sleep(300);
              const fieldValue = await shimAny.evaluate<string | null>(
                `(() => {
                  const el = window.__patternField;
                  if (!el) return null;
                  return ('value' in el) ? String(el.value) : (el.textContent || '').trim();
                })()`,
              ).catch(() => null);
              const ok = !!fieldValue && fieldValue.includes(String(temporaryCount));
              await shimAny.pressKey('Enter', 'Enter');
              await sleep(500);
              tempCountSet = { value: temporaryCount, ok };
            } else {
              tempCountSet = { value: temporaryCount, ok: false };
            }
            await shimAny.evaluate<void>(`(() => { window.__patternPreSigs = undefined; window.__patternField = undefined; })()`).catch(() => {});
          }
          const entityText = clickLocations.map((t) => `${t.x},${t.y}`).join('; ');
          return { via, engaged, dialogOpen, entityText, tempCountSet, shot: await shimAny.captureScreenshot() };
        }, { kind: 'write' }).catch(async (err) => {
          // START commits nothing — leave the dialog open so apply_sketch_circular_pattern can take over.
          throw err;
        });

        const shot = applied.shot;
        const tempLine = applied.tempCountSet
          ? (applied.tempCountSet.ok
            ? ` — temp-${applied.tempCountSet.value}x count temporarily set (radius / center handles now visible)`
            : ` — temp-count NOT APPLIED (no editable field appeared after double-click); screenshot shows default 1x state`)
          : '';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `start_sketch_circular_pattern: Sketch "${sketchName}" on ${plane} plane — Circular Pattern engaged via ${applied.via} — entity clicked at ${applied.entityText} (dialog stayed open) — dialog open ("${sketchName}") — engaged tool: "${applied.engaged ?? 'n/a'}"${tempLine}.
Pattern UI visible in screenshot — call apply_sketch_circular_pattern with the handles (count, sweep radius, center pivot) and their viewport-pixel coordinates + values.
Nothing committed, no final values typed; dialog left open.`,
            },
          ],
        };
      },
    },
    {
      name: 'apply_sketch_circular_pattern',
      description:
        'APPLY an in-sketch circular pattern in an already-committed sketch (does NOT create the sketch — the sketch must already be committed). ' +
        'ONE-SHOT flow, verified live on the MCP Test Document (Sketch 6): ' +
        'opens the sketch dialog by DOUBLE-CLICKING the sketch in the feature tree, activates the Circular Pattern affordance via the search bar, clicks the line (organic 5-step hover + clickAt — exactly 2 points = one segment, midpoint click), waits ~3s, then DRAGS the hollow gray arrowhead by the given (arrowheadCoord) — this creates the black pattern arc — then CLICKS the arrowhead once to flip the pattern direction, then finds the "N°" angle label via pixel analysis (src/pixel-detect.ts), double-clicks it to open the editable angle field, types the new angle, verifies the value landed, presses Enter, then commits by clicking empty space in the canvas. ' +
        'Approximate viewport-pixel caveats: all clicks are viewport-pixel coordinates in the CURRENT camera — take_screenshot first and do NOT reuse coordinates from a stale screenshot. ' +
        'Best-effort: the angle field is verified inside the exact field that appeared after double-clicking the label; if no field appears or the value is not retained, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — an in-sketch circular pattern is applied to the sketch geometry (exact scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the in-sketch circular pattern flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch 5").',
          },
          points: {
            type: 'array',
            description:
              '1 or more viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot). ' +
              'Each point = one entity to pattern — the tool clicks that entity with an organic 5-step hover + clickAt. ' +
              'Special case: exactly 2 points describe one segment — the tool clicks the midpoint between them. ' +
              'More than 2 points describe multiple entities — each point is one entity, clicked sequentially.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
          },
          arrowheadCoord: {
            type: 'object',
            description:
              'OPTIONAL — viewport-pixel coordinates of the hollow gray arrowhead (the draggable pattern control) — taken from the most recent start_sketch_circular_pattern screenshot. ' +
              'The tool DRAGS this arrowhead to create the black pattern arc, then CLICKS it once to flip the pattern direction. ' +
              'If omitted, the tool auto-detects the arrowhead via pixel analysis after engagement; if auto-detection does not complete, the tool errors with a screenshot. ' +
              'The arrowhead is the only draggable control in the pattern UI — the black filled triangle after creation is NOT the control to drag.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the hollow gray arrowhead center (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the hollow gray arrowhead center (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
          angle: {
            type: 'number',
            description: 'Final sweep angle in degrees (e.g. 240). Typed into the field that appears after double-clicking the "N°" angle label.',
          },
          emptySpaceCoord: {
            type: 'object',
            description: 'Viewport-pixel coordinate in the CANVAS (white space, NOT on the sketch geometry) where the pattern commit click lands — defaults to (1100, 600) if omitted. The tool clicks this coordinate ONCE to commit the pattern; success is judged by the circular array of lines appearing in the screenshot after this click.',
            properties: {
              x: { type: 'number', description: 'Viewport x of the empty-space commit point (pixels, current camera).' },
              y: { type: 'number', description: 'Viewport y of the empty-space commit point (pixels, current camera).' },
            },
            required: ['x', 'y'],
          },
        },
        required: ['plane', 'sketchName', 'points', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const clickLocations = parsePatternEntityLocations(args.points);

        const coordOf = (raw: unknown, name: string): { x: number; y: number } | null => {
          if (raw === undefined || raw === null) return null;
          const x = Number((raw as { x?: unknown } | null | undefined)?.x);
          const y = Number((raw as { y?: unknown } | null | undefined)?.y);
          if (!raw || typeof raw !== 'object' || !Number.isFinite(x) || !Number.isFinite(y)) {
            throw new OnshapeError('validation', `${name} must be an object with numeric x and y.`);
          }
          return { x, y };
        };
        let arrowhead = coordOf(args.arrowheadCoord, 'arrowheadCoord');
        const angle = asNumber(args.angle, 'angle', { positive: true });
        if (!Number.isFinite(angle) || angle <= 0 || angle >= 360) {
          throw new OnshapeError('validation', `angle must be in (0, 360), got ${angle}`);
        }
        const emptySpaceCoord = coordOf(args.emptySpaceCoord, 'emptySpaceCoord') ?? { x: 1100, y: 600 };

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await sketchTreeItemPresent(shimAny, sketchName);
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch dialog by double-clicking the feature-tree item.
          await requireDocumentPage(shimAny);
          const existingDialog = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!existingDialog) {
            await openInSketchViaTree(shimAny, sketchName);
          }

          // 2. activate the Circular Pattern affordance — the search bar (the only reliable path)
          const searchVia = await activateToolViaSearch(shimAny, 'circular pattern');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Circular Pattern control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }

          // 3. organic hover + clickAt per entity — the dialog must stay open after each click
          for (let i = 0; i < clickLocations.length; i++) {
            const target = clickLocations[i];
            if (!target) continue;
            await organicClick(shimAny, target.x, target.y);
            const dialogStillOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogStillOpen) {
              throw new OnshapeError('not_supported', `The sketch dialog closed after clicking entity ${i + 1} of ${clickLocations.length} — the circular pattern did not apply or the click hit something else. Not reporting a blind pattern.`, undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
            }
          }

          // 4. wait ~3s for the pattern UI (arrowhead + arc) to appear
          await sleep(3000);
          const dialogOpen = await shimAny.evaluate<boolean>(
            `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
          ).catch(() => false);
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The sketch dialog closed after the entity clicks — the Circular Pattern did not apply. Not reporting a blind pattern.', undefined, 'Take a screenshot to verify the entity coordinates and the current camera, then retry.');
          }

          // 5. Resolve the hollow gray arrowhead — caller-provided, else pixel-discover via src/pixel-detect.ts
          if (!arrowhead) {
            const shot = await shimAny.captureScreenshot();
            let found = await detectArrowhead(shot.base64) as { found: boolean; x?: number; y?: number };
            if (!found.found || !found.x || !found.y) {
              throw new OnshapeError('not_supported', 'Could not auto-detect the hollow gray arrowhead via pixel analysis — the pattern UI may render it differently in this camera. Pass arrowheadCoord explicitly (from a take_screenshot after engagement).', undefined, 'Take a screenshot to locate the hollow gray arrowhead (a thin gray hollow triangle) and pass its coordinates, then retry.');
            }
            arrowhead = { x: Math.round(found.x), y: Math.round(found.y) };
          }

          // 5b. DRAG the hollow gray arrowhead — this creates the black pattern arc
          //    (verified live: drag (914,115) -> (980,145) creates the black arc, the "N x" tag and the angle label).
          const dragDist = 40;
          const newX = Math.round(arrowhead.x + dragDist);
          const newY = Math.round(arrowhead.y + 30);
          await shimAny.dragMouse(arrowhead.x, arrowhead.y, newX, newY, 20);
          await sleep(2500);

          // 6. CLICK the arrowhead once — toggles the pattern direction (verified live)
          await shimAny.clickAt(arrowhead.x, arrowhead.y);
          await sleep(1500);

          // 7. find the angle label via pixel analysis (src/pixel-detect.ts angle-label)
          const shot1 = await shimAny.captureScreenshot();
          let label = await detectAngleLabel(shot1.base64) as { found: boolean; x?: number; y?: number };
          if (!label.found || !label.x || !label.y) {
            throw new OnshapeError('not_supported', 'Could not locate the angle label via pixel analysis after the drag — the pattern UI may render differently in this camera.', undefined, 'Take a screenshot to locate the "N°" angle label with its viewport-pixel coordinates, then update the tool.');
          }

          // 8. double-click the angle label -> editable field appears -> type angle -> verify -> Enter
          await shimAny.evaluate<void>(
            `(() => {
              const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')]
                .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; });
              const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
              window.__patternPreSigs = els.map(sig);
            })()`,
          ).catch(() => {});
          await shimAny.doubleClickAt(label.x, label.y);
          await sleep(1200);

          const focused = await shimAny.evaluate<{ tag: string } | null>(
            `(() => {
              const handle = { x: ${JSON.stringify(label.x)}, y: ${JSON.stringify(label.y)} };
              const pre = new Set(window.__patternPreSigs || []);
              const isVisible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.hasAttribute('hidden') && String(el.getAttribute('aria-hidden')) !== 'true'; };
              const sig = (el) => [el.tagName, el.getAttribute('name') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-label') || '', Math.round(el.getBoundingClientRect().x), Math.round(el.getBoundingClientRect().y)].join('|');
              const els = [...document.querySelectorAll('input, select, textarea, [contenteditable="true"]')].filter(isVisible);
              const fresh = els.filter(el => !pre.has(sig(el))).filter(el => {
                const r = el.getBoundingClientRect();
                return Math.hypot(r.x + r.width / 2 - handle.x, r.y + r.height / 2 - handle.y) <= 200;
              });
              const target = fresh[0] ?? null;
              if (!target) return null;
              target.focus();
              if ('value' in target && target.tagName !== 'SELECT') {
                target.value = '';
                target.dispatchEvent(new Event('input', { bubbles: true }));
              } else if (target.tagName === 'SELECT') {
                if (target.multiple) { for (const o of target.options) o.selected = false; }
                else { try { target.selectedIndex = -1; } catch (e) {} }
                target.dispatchEvent(new Event('change', { bubbles: true }));
              } else {
                target.textContent = '';
                target.dispatchEvent(new Event('input', { bubbles: true }));
              }
              window.__patternField = target;
              return { tag: target.tagName };
            })()`,
          ).catch(() => null);
          if (!focused?.tag) {
            throw new OnshapeError('not_supported', 'No editable field appeared after double-clicking the angle label — the pattern UI may render its angle only visually in the canvas. Not guessing a path.', undefined, 'Take a screenshot to locate the "N°" angle label with its viewport-pixel coordinates, then update the tool.');
          }

          await shimAny.insertText(String(angle));
          await sleep(400);
          const fieldValue = await shimAny.evaluate<string | null>(
            `(() => {
              const el = window.__patternField;
              if (!el) return null;
              return ('value' in el) ? String(el.value) : (el.textContent || '').trim();
            })()`,
          ).catch(() => null);
          if (!fieldValue || !fieldValue.includes(String(angle))) {
            throw new OnshapeError('not_supported', `The angle field did not retain the typed value "${angle}" (got "${fieldValue ?? ''}") — the label coordinates are likely off or the value is not editable. Not completing.`, undefined, 'Take a screenshot to verify the label coordinates and the field, then retry.');
          }
          await shimAny.pressKey('Enter', 'Enter');
          await sleep(500);

          // 9. clear the window refs (defense in depth)
          await shimAny.evaluate<void>(`(() => { window.__patternPreSigs = undefined; window.__patternField = undefined; })()`).catch(() => {});

          // 10. commit by clicking ONCE in empty canvas space — the OK button does NOT commit the pattern
          await shimAny.clickAt(emptySpaceCoord.x, emptySpaceCoord.y);
          await sleep(2000);

          const shot = await shimAny.captureScreenshot();
          const inTree = await sketchTreeItemPresent(shimAny, sketchName);
          return { via: 'search bar + arrowhead flow', angle, label: { x: label.x, y: label.y }, inTree, shot, commitGesture: 'empty-space click', emptySpace: emptySpaceCoord };
        }, { kind: 'write' }).catch(async (err) => {
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        return {
          content: [
            { type: 'image', data: applied.shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `apply_sketch_circular_pattern: Sketch "${sketchName}" on ${plane} plane — angle=${applied.angle}° — angle label entered at (${Math.round(applied.label.x)},${Math.round(applied.label.y)}) — pattern committed via empty-space click — the circular array of lines is visible in the screenshot (per Onshape docs: to save the pattern, click empty space) — sketch still in feature tree: ${applied.inTree ? 'yes' : 'no (check sandbox)'}. In-sketch pattern scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: in-sketch circular pattern applied to the sketch on the current Part Studio (exact scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'delete_feature',
      description:
        'Delete an EXISTING feature in the current Part Studio via CDP (best-effort, browser-driven — does not create anything new). ' +
        'Flow: validate the feature name → click the feature in the feature tree → activate the Delete control (resolved empirically from the live DOM) or press the Delete key → click through any destructive confirmation dialog (only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No) → screenshot → verify the feature is gone from the tree. ' +
        'Approximate viewport-pixel caveats: the tree click, the Delete control and the confirmation button are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'DESTRUCTIVE side effect on the current Part Studio: the named feature is removed. If any step cannot be verified, the tool reports (validation/not_supported) and never claims success.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Name of the feature to delete (must match the exact feature-tree item name, e.g. "Sketch1").',
          },
        },
        required: ['name'],
      },
      handler: async (args) => {
        const name = asString(args.name, 'name');
        const nameLiteral = JSON.stringify(name);

        // 0. verify the feature exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
            const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
            return scoped.some((el) => (el.textContent || '').trim() === ${nameLiteral});
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Feature "${name}" not found in the feature tree`, undefined, 'List the feature tree with get_features to find the exact name, or create the feature first (e.g. via create_sketch_line) and retry.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature-tree count (scoped to the feature list, excluding the Parts section)
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              return JSON.stringify(scoped.filter((el) => el.dataset.id && !el.dataset.id.endsWith('_node_id')).length);
            })()`,
          );
          let beforeCount = 0;
          try { beforeCount = Number(JSON.parse(String(beforeRaw))) || 0; } catch { beforeCount = 0; }

          // 2. click the feature in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find((el) => (el.textContent || '').trim() === ${nameLiteral});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for "${name}" — the feature is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. activate the Delete control (resolved empirically) or fall back to the Delete key
          const deleteControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter((el) => /delete|trash|remove/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          let deletedVia: string;
          if (deleteControl && deleteControl.x && deleteControl.y) {
            deletedVia = `Delete control "${deleteControl.label}"`;
            await shimAny.clickAt(deleteControl.x, deleteControl.y);
          } else {
            deletedVia = 'Delete key';
            await shimAny.pressKey('Delete', 'Delete');
          }
          await sleep(1500);

          // 4. click through a destructive confirmation dialog — only inside a dialog container,
          //    only OK/Delete/Confirm/Yes/Remove labels, never Cancel/No.
          const confirmButton = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const dialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
                .find((d) => (d.textContent || '').trim().length > 0 && /delete|confirm|remov|ok|yes/i.test(d.textContent || ''));
              if (!dialog) return null;
              const els = [...dialog.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], a')];
              const label = (el) => (el.textContent || el.getAttribute('aria-label') || '').trim();
              const best = els.find((el) => /^(delete|confirm|ok|yes|remove)(\s|$)/i.test(label(el)));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: label(best).slice(0, 60) };
            })()`,
          );
          let confirmLabel: string | null = null;
          if (confirmButton && confirmButton.x && confirmButton.y) {
            confirmLabel = confirmButton.label;
            await shimAny.clickAt(confirmButton.x, confirmButton.y);
            await sleep(2000);
          }

          // 5. verify the feature is gone from the feature tree
          const goneRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const after = scoped.filter((el) => el.dataset.id && !el.dataset.id.endsWith('_node_id')).length;
              return JSON.stringify({ gone: !scoped.some((el) => (el.textContent || '').trim() === ${nameLiteral}), afterCount: after });
            })()`,
          );
          let gone = false;
          let afterCount = 0;
          try {
            const parsed = JSON.parse(String(goneRaw));
            gone = !!parsed.gone;
            afterCount = Number(parsed.afterCount) || 0;
          } catch { gone = false; }
          if (!gone) {
            throw new OnshapeError('not_supported', `Feature "${name}" is still in the feature tree after the delete flow — deletion could not be verified. Inspect the UI/screenshot before retrying.`, undefined, 'Inspect the feature tree and the returned screenshot; if the delete flow needs a different control or shortcut, update the tool.');
          }
          return { deletedVia, confirmLabel, beforeCount, afterCount };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `delete_feature: "${name}" — feature deleted from the feature tree (via ${applied.deletedVia}${applied.confirmLabel ? `, confirmation "${applied.confirmLabel}" clicked` : ''}) — verified gone from the tree (features before: ${applied.beforeCount}, after: ${applied.afterCount}) (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_chamfer',
      description:
        'Apply a chamfer (trim a corner of the sketch) to an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here). ' +
        'Flow (live-verified pattern, same as create_sketch_dimension): double-click the tree item → verify the dialog title → activate the chamfer affordance via the search bar (stock toolbar selectors and the shortcut API silently miss — never guessed) → for EACH edge the points describe: organic 5-step hover toward the edge → click it → verify the live state changed (an editable distance field appeared or the affordance deactivated; the dialog state stays observable) → type the distance into the live field(s) → OK commits → verify the dialog closed → verify the sketch stays in the tree. ' +
        'Points semantics: 1 point = one edge (click the point itself); 2 points = one edge segment (click the midpoint between them); 3+ points = multiple edges (each point is one edge, clicked sequentially). ' +
        'Approximate viewport-pixel caveats: clicks are in viewport-pixel camera space relative to the CURRENT camera — zoom/pan between tool calls invalidates the coordinates. ' +
        'Best-effort: if the chamfer control cannot be located via the search bar, a click closes the dialog, the distance field cannot be filled, or the OK commit cannot be verified, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — an in-sketch chamfer is applied to the sketch geometry (exact corner/scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the chamfer flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          points: {
            type: 'array',
            description:
              '1 or more viewport-pixel points in the CURRENT camera (take_screenshot first — do NOT reuse coordinates from a stale screenshot; zoom/pan between calls invalidates them). ' +
              'Each point = one edge to chamfer (the tool clicks that edge with an organic hover). ' +
              'Special case: exactly 2 points describe one edge segment — the tool clicks the midpoint between them. ' +
              'More than 2 points describe multiple edges — each point is one edge, clicked sequentially.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
          },
          distance: {
            type: 'number',
            description: 'Chamfer distance to configure (must be > 0). Typed via CDP key events into the live distance field(s) after the edge(s) are clicked — only when a field exists; if no editable field is found the tool does not guess.',
          },
        },
        required: ['plane', 'sketchName', 'points', 'distance'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const distance = asNumber(args.distance, 'distance', { positive: true });

        // points: 1+ [x,y] describing 1+ edges — each click target is normalized below.
        const rawPoints = args.points;
        if (!Array.isArray(rawPoints) || rawPoints.length < 1) {
          throw new OnshapeError('validation', 'points must be an array of 1 or more {x, y} points.');
        }
        const pts = rawPoints.map((p, i) => {
          if (!p || typeof p !== 'object' || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) {
            throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
          }
          return { x: Number(p.x), y: Number(p.y) };
        });
        if (pts.length < 1) throw new OnshapeError('validation', 'points must contain at least one point.');

        // Normalize to the click locations:
        //   2 points → one edge segment (midpoint); 1 point → that point (one edge);
        //   3+ points → each point is one edge (clicked sequentially).
        const first = pts[0];
        if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
        const second = pts[1];
        const clickLocations: { x: number; y: number }[] =
          pts.length === 2 && second
            ? [{ x: Math.round((first.x + second.x) / 2), y: Math.round((first.y + second.y) / 2) }]
            : pts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the chamfer affordance — the search bar (the only reliable path: stock toolbar selectors and the shortcut API silently miss)
          const searchVia = await activateToolViaSearch(shimAny, 'chamfer');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Chamfer control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 4. for EACH edge the points describe: organic hover toward it, then click it.
          //    Dialog check after every click — the sketch dialog must stay open. For
          //    multi-edge chamfers the affordance must also stay active between clicks; if it
          //    deactivates, the remaining edges cannot be clicked.
          for (let i = 0; i < clickLocations.length; i++) {
            const edge = clickLocations[i];
            if (!edge) continue;
            const steps = 5;
            const fromX = edge.x - 70;
            const fromY = edge.y + 70;
            for (let s = 1; s <= steps; s++) {
              const t = s / steps;
              await shimAny.hoverAt(Math.round(fromX + (edge.x - fromX) * t), Math.round(fromY + (edge.y - fromY) * t));
              await sleep(110);
            }
            await sleep(600);
            await shimAny.clickAt(edge.x, edge.y);
            await sleep(1000);

            const dialogStillOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogStillOpen) {
              throw new OnshapeError('not_supported', `The sketch dialog closed after clicking edge ${i + 1} of ${clickLocations.length} — the chamfer did not apply or the click hit something else. Not reporting a blind chamfer.`, undefined, 'Take a screenshot to verify the edge coordinates and the current camera, then retry.');
            }

            if (i < clickLocations.length - 1) {
              const stillActive = await shimAny.evaluate<string | null>(
                `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
              ).catch(() => null);
              if (!stillActive || !/chamfer/i.test(stillActive)) {
                throw new OnshapeError('not_supported', `The chamfer affordance deactivated after edge ${i + 1} of ${clickLocations.length} — the remaining ${clickLocations.length - i - 1} edge(s) cannot be clicked (the dialog is in an unexpected state). Retry with fewer edges, or inspect the open sketch dialog and update the tool.`, undefined, 'Take a screenshot to verify the toolbar and the sketch dialog, then retry.');
              }
            }
          }

          // 5. verify the live state changed — the edges are consumed (an editable distance field
          //    appears) or the affordance deactivated. The dialog state must stay observable;
          //    the dialog closing is an abort.
          let observed: string | null = null;
          const stateDeadline = Date.now() + 6000;
          while (Date.now() < stateDeadline) {
            const dialogOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogOpen) {
              throw new OnshapeError('not_supported', 'The sketch dialog closed unexpectedly after clicking the edge(s) — the chamfer did not apply or a click hit something else. Not reporting a blind chamfer.', undefined, 'Take a screenshot to verify the edge coordinates and the current camera, then retry.');
            }
            const fieldCount = await shimAny.evaluate<number>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                return [...document.querySelectorAll(sels.join(','))].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
              })()`,
            ).catch(() => 0) ?? 0;
            if (fieldCount > 0) { observed = 'field'; break; }
            const stillActive = await shimAny.evaluate<string | null>(
              `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
            ).catch(() => null);
            if (!stillActive || !/chamfer/i.test(stillActive)) { observed = 'deactivated'; break; }
            await sleep(600);
          }
          // dialog still observable but nothing observable — proceed with a caveat; the distance-field step below still stops.
          observed = observed || 'dialog';

          // 6. configure the distance — find the live editable distance field(s) and type via CDP key events
          const fieldInfo = await shimAny.evaluate<{ count: number; first: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!els.length) return null;
              els[0].focus();
              return { count: els.length, first: els[0].getAttribute('aria-label') || els[0].getAttribute('placeholder') || els[0].getAttribute('name') || '' };
            })()`,
          );
          if (!fieldInfo) {
            throw new OnshapeError('not_supported', 'No editable distance field found after clicking the edge(s) — the chamfer flow may not have started (or the edge click missed). Not committing an unconfigured chamfer.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected chamfer distance-field flow, then update the tool.');
          }
          const distanceStr = String(distance);
          for (const ch of distanceStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type distance character "${ch}" in "${distanceStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }
          let secondTyped = false;
          if (fieldInfo.count > 1) {
            const second = await shimAny.evaluate<string | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (els.length < 2) return null;
                els[1].focus();
                return els[1].getAttribute('aria-label') || els[1].getAttribute('placeholder') || els[1].getAttribute('name') || '';
              })()`,
            );
            if (second !== null) {
              for (const ch of distanceStr) {
                const kc = keyForChar(ch);
                if (!kc) {
                  throw new OnshapeError('validation', `Cannot type distance character "${ch}" in "${distanceStr}"`);
                }
                await shimAny.pressKey(kc.code, kc.key);
                await sleep(60);
              }
              secondTyped = true;
            }
          }

          // 7. confirm OK — only click a real OK button (svg icon or text label); otherwise stop
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after the edge click(s) — the chamfer flow may not have completed; the chamfer CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'chamfer commit');
          // highlight checking: the sketch tree item may show in red/error state (the chamfer did not solve) — does not report false success.
          await assertFeatureNotRed(shimAny, [sketchName], 'chamfer commit');

          return { via, observed, secondTyped };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, attempt to cancel any pending chamfer (cancel never commits — the sketch
          // stays in its pre-tool committed state) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree (the chamfer should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );

        const shot = await shimAny.captureScreenshot();
        const fieldsTyped = [1];
        if (applied.secondTyped) fieldsTyped.push(2);
        const clickedEdges = clickLocations.map((l) => `${l.x},${l.y}`).join('; ');
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch chamfer: ${sketchName} — chamfer applied on ${clickLocations.length} edge(s) at ${clickedEdges} on ${plane} plane (via ${applied.via}) — distance ${distance} typed via CDP into field(s) ${fieldsTyped.join(' and ')} (${applied.observed === 'dialog' ? 'no live state change observed — dialog state only' : `state change observed: ${applied.observed}`}), OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}. Chamfer scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: chamfer applied to the in-sketch geometry (exact corner/scope NOT verifiable).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sketch_fillet',
      description:
        'Apply a fillet (round a corner of the sketch) to an EXISTING, already-committed sketch in the current Part Studio via CDP ' +
        '(does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with the discovery tools/take_screenshot first). ' +
        'The sketch dialog is opened by DOUBLE-CLICKING the sketch in the feature tree (the Sketch toolbar button creates a NEW sketch — must not be used here). ' +
        'Flow (live-verified pattern, same as create_sketch_dimension): double-click the tree item → verify the dialog title → activate the fillet affordance via the search bar (stock toolbar selectors and the shortcut API silently miss — never guessed) → organic 5-step hover toward the corner → click it → verify the live state changed (an editable radius field appeared or the affordance deactivated; the dialog state is observable) → type the radius into the live field(s) → OK commits → verify the dialog closed → verify the sketch stays in the tree. ' +
        'Approximate viewport-pixel caveats: the corner click is in viewport-pixel camera space relative to the CURRENT camera — zoom/pan between tool calls invalidates the coordinates. ' +
        'Best-effort: if the fillet control cannot be located via the search bar, the click produces no observable state change, the radius field cannot be filled, or the OK commit cannot be verified, the tool reports not_supported and never blind-commits. ' +
        'Side effect on the current Part Studio on success — a fillet is applied to the sketch geometry (exact corner/scope NOT verifiable from the browser; confirm in the returned screenshot).',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            description: 'Datum plane the sketch lives on (any plane — e.g. "Top", "Front", "Right", "Plane 1"). The plane is only used for confirmation text — the fillet flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          points: {
            type: 'array',
            description:
              '1 or 2 viewport-pixel points (current camera; locate via take_screenshot) describing the corner to fillet. ' +
              '1 point = the corner (e.g. its location in the sketch); 2 points = segment endpoints — the tool clicks the midpoint between them. ' +
              'Do NOT reuse coordinates from a stale screenshot — zoom/pan between calls invalidates them.',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport x of the point (pixels, current camera).' },
                y: { type: 'number', description: 'Viewport y of the point (pixels, current camera).' },
              },
              required: ['x', 'y'],
            },
            minItems: 1,
            maxItems: 2,
          },
          radius: {
            type: 'number',
            description: 'Fillet radius to configure (must be > 0). Typed via CDP key events into the live radius field(s) after the corner is clicked — only when a field exists; if no editable field is found the tool does not guess.',
          },
        },
        required: ['plane', 'sketchName', 'points', 'radius'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        const sketchName = asString(args.sketchName, 'sketchName');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        // points: 1+ [x,y] describing the corner
        const rawPoints = args.points;
        if (!Array.isArray(rawPoints) || rawPoints.length < 1 || rawPoints.length > 2) {
          throw new OnshapeError('validation', 'points must be an array of 1 or 2 {x, y} points.');
        }
        const pts = rawPoints.map((p, i) => {
          if (!p || typeof p !== 'object' || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) {
            throw new OnshapeError('validation', `points[${i}] must be an object with numeric x and y.`);
          }
          return { x: Number(p.x), y: Number(p.y) };
        });
        let edgeX: number, edgeY: number;
        const first = pts[0];
        if (!first) throw new OnshapeError('validation', 'points must contain at least one point.');
        const second = pts[1];
        if (pts.length === 1 || !second) {
          edgeX = Math.round(first.x);
          edgeY = Math.round(first.y);
        } else {
          edgeX = Math.round((first.x + second.x) / 2);
          edgeY = Math.round((first.y + second.y) / 2);
        }

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // pre-flight: verify the sketch exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sketch "${sketchName}" not found in the feature tree`, undefined, 'Create the sketch first (e.g. via create_sketch_line) and retry, or list the feature tree to find the exact name.');
        }

        const applied = await schedule(async () => {
          // 1. open the sketch edit mode by double-clicking the feature-tree item.
          //    The Sketch toolbar button creates a NEW sketch — never use it here.
          await requireDocumentPage(shimAny);
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not resolve the feature-tree item for sketch "${sketchName}" — the sketch is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.doubleClickAt(treePos.x, treePos.y);
          await sleep(3000);

          // 2. verify the dialog opened for the right sketch
          const dialogTitle = await shimAny.evaluate<string | null>(
            `(() => document.querySelector('.ns-dialog-panel.feature-dialog .ns-dialog-title')?.textContent?.trim() ?? null)()`,
          );
          if (!dialogTitle) {
            throw new OnshapeError('not_supported', 'The sketch dialog did not open after double-clicking the feature-tree item — the double-click likely did not register. Take a screenshot to verify the tree, then retry.');
          }
          if (!dialogTitle.includes(sketchName)) {
            throw new OnshapeError('not_supported', `Dialog title "${dialogTitle}" does not match the target sketch "${sketchName}" — the dialog opened for the wrong sketch.`, undefined, 'Verify the feature tree and the sketch name, then retry.');
          }

          // 3. activate the fillet affordance — the search bar (the only reliable path: stock toolbar selectors and the shortcut API silently miss)
          const searchVia = await activateToolViaSearch(shimAny, 'fillet');
          if (!searchVia) {
            throw new OnshapeError('not_supported', `Could not locate the Fillet control for sketch "${sketchName}" via the search bar — no matching/engaged toolbar item. Not guessing a path.`, undefined, 'Inspect the open sketch dialog from the open tab (search bar), then update the tool.');
          }
          const via = `search bar ("${searchVia}")`;

          // 4. organic hover toward the corner, then click it
          const steps = 5;
          const fromX = edgeX - 70;
          const fromY = edgeY + 70;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            await shimAny.hoverAt(Math.round(fromX + (edgeX - fromX) * t), Math.round(fromY + (edgeY - fromY) * t));
            await sleep(110);
          }
          await sleep(600);
          await shimAny.clickAt(edgeX, edgeY);
          await sleep(1000);

          // 5. verify the live state changed — the corner is consumed (an editable radius field
          //    appears) or the affordance deactivated. The dialog state must stay observable;
          //    the dialog closing is an abort.
          let observed: string | null = null;
          const stateDeadline = Date.now() + 6000;
          while (Date.now() < stateDeadline) {
            const dialogOpen = await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-panel.feature-dialog'))()`,
            ).catch(() => false);
            if (!dialogOpen) {
              throw new OnshapeError('not_supported', 'The sketch dialog closed unexpectedly after clicking the corner — the fillet did not apply or the click hit something else. Not reporting a blind fillet.', undefined, 'Take a screenshot to verify the corner coordinates and the current camera, then retry.');
            }
            const fieldCount = await shimAny.evaluate<number>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                return [...document.querySelectorAll(sels.join(','))].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
              })()`,
            ).catch(() => 0) ?? 0;
            if (fieldCount > 0) { observed = 'field'; break; }
            const stillActive = await shimAny.evaluate<string | null>(
              `(() => [...document.querySelectorAll('.tool.is-activatable.is-button')].find(el => String(el.className).includes('is-active'))?.textContent?.trim() ?? null)()`,
            ).catch(() => null);
            if (!stillActive || !/fillet|round/i.test(stillActive)) { observed = 'deactivated'; break; }
            await sleep(600);
          }
          // dialog still observable but nothing observable — proceed with a caveat; the radius-field step below still stops.
          observed = observed || 'dialog';

          // 6. configure the radius — find the live editable radius field(s) and type via CDP key events
          const fieldInfo = await shimAny.evaluate<{ count: number; first: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (!els.length) return null;
              els[0].focus();
              return { count: els.length, first: els[0].getAttribute('aria-label') || els[0].getAttribute('placeholder') || els[0].getAttribute('name') || '' };
            })()`,
          );
          if (!fieldInfo) {
            throw new OnshapeError('not_supported', 'No editable radius field found after clicking the corner — the fillet flow may not have started (or the corner click missed). Not committing an unconfigured fillet.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected fillet radius-field flow, then update the tool.');
          }
          const radiusStr = String(radius);
          for (const ch of radiusStr) {
            const kc = keyForChar(ch);
            if (!kc) {
              throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
            }
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }
          let secondTyped = false;
          if (fieldInfo.count > 1) {
            const second = await shimAny.evaluate<string | null>(
              `(() => {
                const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea', '[contenteditable="true"]'];
                const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (els.length < 2) return null;
                els[1].focus();
                return els[1].getAttribute('aria-label') || els[1].getAttribute('placeholder') || els[1].getAttribute('name') || '';
              })()`,
            );
            if (second !== null) {
              for (const ch of radiusStr) {
                const kc = keyForChar(ch);
                if (!kc) {
                  throw new OnshapeError('validation', `Cannot type radius character "${ch}" in "${radiusStr}"`);
                }
                await shimAny.pressKey(kc.code, kc.key);
                await sleep(60);
              }
              secondTyped = true;
            }
          }

          // 7. confirm OK — only click a real OK button (svg icon or text label); otherwise stop
          let okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
            `(() => {
              const use = [...document.querySelectorAll('use[href="#svg-icon-ok-button"]')][0];
              if (!use) return null;
              let el = use;
              while (el && el.tagName !== 'BODY') {
                if (el.tagName === 'DIV' && /button-ok/i.test(String(el.className || ''))) break;
                el = el.parentElement;
              }
              if (!el || el.tagName === 'BODY') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!okPos || !okPos.x || !okPos.y) {
            okPos = await shimAny.evaluate<{ x: number; y: number } | null | undefined>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"]')].filter(el => {
                  const t = (el.textContent || '').trim().toLowerCase();
                  return /^(ok|apply|done|confirm)$/.test(t);
                });
                const best = els[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
          }
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find an OK button after the corner click — the fillet flow may not have completed; the fillet CANNOT be confirmed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the open sketch dialog (or take a screenshot) to see the expected OK/confirm flow, then update the tool.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await assertDialogClosed(shimAny, 'fillet commit');
          // highlight checking: the sketch tree item may show in red/error state (the fillet did not solve) — does not report false success.
          await assertFeatureNotRed(shimAny, [sketchName], 'fillet commit');

          return { via, observed, secondTyped };
        }, { kind: 'write' }).catch(async (err) => {
          // on error, attempt to cancel any pending fillet (cancel never commits — the sketch
          // stays in its pre-tool committed state) before rethrowing.
          await shimAny.pressKey('Escape', 'Escape').catch(() => {});
          await sleep(500);
          await closeSketchDialog(shimAny).catch(() => {});
          throw err;
        });

        // verify the sketch is still in the feature tree (the fillet should not remove the sketch itself)
        const inTree = await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}'))()`,
        );

        const shot = await shimAny.captureScreenshot();
        const fieldsTyped = [1];
        if (applied.secondTyped) fieldsTyped.push(2);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sketch fillet: ${sketchName} — fillet applied at ${edgeX},${edgeY}${pts.length === 2 ? ' (midpoint of endpoints)' : ''} on ${plane} plane (via ${applied.via}) — radius ${radius} typed via CDP into field(s) ${fieldsTyped.join(' and ')} (${applied.observed === 'dialog' ? 'no live state change observed — dialog state only' : `state change observed: ${applied.observed}`}), OK confirmed — sketch still in feature tree: ${inTree ? 'yes' : 'no (check sandbox)'}. Fillet scope is NOT verifiable from the browser; confirm in the returned screenshot. Side effect: fillet applied to the in-sketch geometry (exact corner/scope NOT verifiable).`,
            },
          ],
        };
      },
    },
  ];
}
