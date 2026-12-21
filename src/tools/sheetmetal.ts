import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { detectEdgeHighlight } from '../pixel-detect';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PLANE_CLICK_POINTS: Record<string, { x: number; y: number }> = {
  top: { x: 760, y: 480 },
};

/** Find the editable input field whose nearest .os-param label matches `labelRegex` (the label-sibling
 *  pattern used by the dialogs). Focuses the field. Never guesses — returns null when no label match is found. */
async function findLabeledField(shimAny: typeof shim, labelRegex: string): Promise<{ tag: string; name: string; x: number; y: number } | null> {
  const result = await shimAny.evaluate<{ tag: string; name: string; x: number; y: number } | null>(
    `(() => {
      const re = new RegExp(${JSON.stringify(labelRegex)}, 'i');
      const labels = [...document.querySelectorAll('label, .os-param-label, [class*="param-label"]')];
      const label = labels.find(l => re.test((l.textContent || '').trim().replace(/\\s+/g, ' ')));
      if (!label) return null;
      const item = label.closest('.os-param-form-item, [class*="param-form"], .os-param-wrapper, .os-row, [class*="param-container"]') || label.parentElement;
      const field = item ? item.querySelector('input.os-param-number, input[type="number"], input[type="text"], input:not([type])') : null;
      if (!field) return null;
      const r = field.getBoundingClientRect();
      if (r.width < 10 || r.height < 5) return null;
      field.focus();
      return { tag: field.tagName, name: (label.textContent || '').trim().slice(0, 60), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  return result ?? null;
}
/** Clear the labeled field (same label-sibling match as findLabeledField) via real key events and verify it is empty.
 *  React-controlled Onshape inputs ignore programmatic `field.value = ''` assignment, so focus + select-all first,
 *  then delete the selection with real Backspace key events; return false unless a read-back shows an empty value. */
async function clearLabeledField(shimAny: typeof shim, labelRegex: string): Promise<boolean> {
  const focused = (await shimAny.evaluate<boolean>(
    `(() => {
      const re = new RegExp(${JSON.stringify(labelRegex)}, 'i');
      const labels = [...document.querySelectorAll('label, .os-param-label, [class*="param-label"]')];
      const label = labels.find(l => re.test((l.textContent || '').trim().replace(/\\s+/g, ' ')));
      if (!label) return false;
      const item = label.closest('.os-param-form-item, [class*="param-form"], .os-param-wrapper, .os-row, [class*="param-container"]') || label.parentElement;
      const field = item ? item.querySelector('input.os-param-number, input[type="number"], input[type="text"], input:not([type])') : null;
      if (!field) return false;
      field.focus();
      if (typeof field.select === 'function') field.select();
      return true;
    })()`,
  )) ?? false;
  if (!focused) return false;
  // One Backspace deletes the selection; extra presses on an empty field are no-ops and cover a missed select().
  await shimAny.pressBackspace(15);
  await sleep(200);
  const remaining = await readLabeledFieldValue(shimAny, labelRegex);
  return remaining === '';
}
/** Read the current text value of the labeled field (post-typing verification). */
async function readLabeledFieldValue(shimAny: typeof shim, labelRegex: string): Promise<string> {
  return (await shimAny.evaluate<string>(
    `(() => {
      const re = new RegExp(${JSON.stringify(labelRegex)}, 'i');
      const labels = [...document.querySelectorAll('label, .os-param-label, [class*="param-label"]')];
      const label = labels.find(l => re.test((l.textContent || '').trim().replace(/\\s+/g, ' ')));
      if (!label) return '';
      const item = label.closest('.os-param-form-item, [class*="param-form"], .os-param-wrapper, .os-row, [class*="param-container"]') || label.parentElement;
      const field = item ? item.querySelector('input.os-param-number, input[type="number"], input[type="text"], input:not([type])') : null;
      return field ? String(field.value || '').trim() : '';
    })()`,
  )) ?? '';
}

/** Check that newly created features are not in red/error state in the tree. A feature that did not build still appears in the tree but shows in red — stop instead of falsely claiming success. */
async function assertFeatureNotRed(shimAny: typeof shim, newNames: string[], flowName: string): Promise<void> {
  if (newNames.length === 0) return;
  const namesJson = JSON.stringify(newNames);
  // Retry a few times — Onshape can show a brief red/error state during the commit
  // before the feature settles green. Don't throw on a stale error check.
  for (let attempt = 0; attempt < 6; attempt++) {
    const state = await shimAny.evaluate<Array<{ name: string; isError: boolean }>>(
      `(() => {
        const names = ${namesJson};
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
    if (redFeatures.length === 0) return;
    if (attempt < 5) await sleep(1500);
  }
  // All retry attempts saw the feature in red — stop
  throw new OnshapeError('not_supported', `${flowName} — ${newNames.join(', ')} committed to the tree but show in red/error state — the feature did not build (e.g. the geometry cannot be unfolded into sheet metal). Not reporting a partial success. Inspect the red feature in the tree.`, undefined, 'Open the feature tree, inspect the red feature, and fix the geometry/selection before retrying.');
}

/** Dismiss an open feature dialog without committing. Escape closes regen-error
 *  dialogs that ignore clicks on the cancel (X) button (probe-verified); fall back
 *  to a cancel-button click, then Escape again. */
async function dismissDialog(shimAny: typeof shim): Promise<void> {
  const pressEscape = async () => {
    await shimAny.pressKey('Escape', 'Escape');
    await sleep(600);
  };
  await pressEscape();
  const stillOpen = (await shimAny.evaluate<boolean>(
    `(() => !!document.querySelector('.ns-dialog-button-cancel'))()`,
  )) ?? false;
  if (!stillOpen) return;
  const cancelPos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { const el = document.querySelector('.ns-dialog-button-cancel'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
  );
  if (cancelPos) { await shimAny.clickAt(cancelPos.x, cancelPos.y); await sleep(600); }
  await pressEscape();
}

/** Focus + select the input inside `[data-parameter-id="<id>"]` (probe-verified selector;
 *  label search can match the wrong row). Returns false when no visible input exists. */
async function focusParamInput(shimAny: typeof shim, paramId: string): Promise<boolean> {
  return (await shimAny.evaluate<boolean>(
    `(() => {
      const inp = document.querySelector('[data-parameter-id="${paramId}"] input');
      if (!inp) return false;
      const r = inp.getBoundingClientRect();
      if (r.width < 10 || r.height < 5) return false;
      inp.focus();
      if (typeof inp.select === 'function') inp.select();
      return true;
    })()`,
  )) ?? false;
}

/** Read the current text value of `[data-parameter-id="<id>"] input`. */
async function readParamValue(shimAny: typeof shim, paramId: string): Promise<string> {
  return (await shimAny.evaluate<string>(
    `(() => { const inp = document.querySelector('[data-parameter-id="${paramId}"] input'); return inp ? String(inp.value || '').trim() : ''; })()`,
  )) ?? '';
}

/** Set a numeric parameter by its data-parameter-id: focus + select-all, clear with real
 *  Backspace key events (React-controlled inputs ignore programmatic assignment), type,
 *  then verify with a STRICT numeric read-back — the parsed value (trailing unit stripped)
 *  must equal the requested number exactly, so "2.02" never passes for 2. */
async function setNumericParam(shimAny: typeof shim, paramId: string, value: number, flowName: string): Promise<void> {
  const valueStr = String(value);
  if (!/^-?[0-9]*\.?[0-9]+$/.test(valueStr)) {
    throw new OnshapeError('validation', `Cannot type non-numeric value "${valueStr}" in the ${paramId} field.`, undefined);
  }
  let focused = false;
  for (let attempt = 0; attempt < 24 && !focused; attempt++) {
    focused = await focusParamInput(shimAny, paramId);
    if (!focused) await sleep(500);
  }
  if (!focused) {
    throw new OnshapeError('not_supported', `No editable ${paramId} field found in the ${flowName} dialog — not committing.`, undefined, 'Inspect the open dialog, then retry.');
  }
  await shimAny.pressBackspace(15);
  await sleep(200);
  await shimAny.insertText(valueStr);
  await sleep(250);
  const typedValue = await readParamValue(shimAny, paramId);
  const parsed = Number(typedValue.trim().replace(/[a-zA-Z]+$/, '').trim());
  if (!Number.isFinite(parsed) || parsed !== value) {
    throw new OnshapeError('not_supported', `${flowName} ${paramId} field reads "${typedValue}" after typing "${valueStr}" — the typed value did not take effect. Not committing a wrong value.`, undefined, 'Inspect the open dialog, then retry.');
  }
}

/** Resolve + click a sheet-metal tool by command-id. In the default toolbar the tools live
 *  in the sheetMetalStart dropdown (its `.dropdown-arrow`); once a sheet-metal feature
 *  exists the current tool becomes a direct toolbar button. Never guessed: the exact
 *  command-id must be present in the live DOM. Waits for the feature dialog. */
async function openSheetMetalTool(shimAny: typeof shim, commandId: string, flowName: string): Promise<string> {
  const direct = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const el = document.querySelector('.tool.is-activatable.is-button[command-id="${commandId}"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`,
  );
  if (direct) {
    await shimAny.clickAt(direct.x, direct.y);
  } else {
    const anchor = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const btn = document.querySelector('.tool.is-activatable.is-button[command-id="sheetMetalStart"], .tool.is-activatable.is-button[command-id="sheetMetalFlange"], .tool.is-activatable.is-button[command-id="sheetMetalBend"]');
        if (!btn) return null;
        const br = btn.getBoundingClientRect();
        const arrow = [...document.querySelectorAll('.dropdown-arrow')].find(a => { const r = a.getBoundingClientRect(); return Math.abs(r.y - br.y) < 10 && r.x > br.x; });
        if (!arrow) return null;
        const r = arrow.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    );
    if (!anchor) {
      throw new OnshapeError('not_supported', `Could not locate the ${flowName} control — no ${commandId} tool and no sheet-metal dropdown in the live DOM. Not guessing.`, undefined, 'Inspect the toolbar, then retry.');
    }
    await shimAny.clickAt(anchor.x, anchor.y);
    await sleep(1000);
    let item: { x: number; y: number } | null = null;
    for (let attempt = 0; attempt < 12 && !item; attempt++) {
      item = (await shimAny.evaluate<{ x: number; y: number } | null>(
        `(() => {
          const el = document.querySelector('.tool.is-activatable.is-button[command-id="${commandId}"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width < 5 || r.height < 5) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`,
      )) ?? null;
      if (!item) await sleep(500);
    }
    if (!item) {
      throw new OnshapeError('not_supported', `The sheet-metal dropdown opened but no ${commandId} item is present — ${flowName} is not available in this UI state. Not guessing.`, undefined, 'Check the sheet-metal toolbar state, then retry.');
    }
    await shimAny.clickAt(item.x, item.y);
  }
  let dialogOpen = false;
  for (let attempt = 0; attempt < 24 && !dialogOpen; attempt++) {
    await sleep(500);
    dialogOpen = (await shimAny.evaluate<boolean>(`(() => !!document.querySelector('.ns-dialog-button-ok'))()`)) ?? false;
  }
  if (!dialogOpen) {
    throw new OnshapeError('not_supported', `${flowName} dialog did not open after activating the ${commandId} control — not committing anything.`, undefined, 'Check the UI for a stuck dialog, dismiss it, then retry.');
  }
  return commandId;
}

/** Count entries in `[data-parameter-id="<id>"] .os-param-selection-list-entry` and read regen state. */
async function queryState(shimAny: typeof shim, paramId: string): Promise<{ entries: number; regen: boolean }> {
  const s = await shimAny.evaluate<{ entries: number; regen: boolean }>(
    `(() => ({
      entries: [...document.querySelectorAll('[data-parameter-id="${paramId}"] .os-param-selection-list-entry')].length,
      regen: /has-regen-error/.test(document.querySelector('.ns-dialog-title')?.className || ''),
    }))()`,
  );
  return s ?? { entries: 0, regen: false };
}

/** Populate a query field by viewport picking: focus the query list, then scan the canvas
 *  area right of the dialog (x >= 580, so dialog controls are never hit) until an entry
 *  appears. View-dependent by necessity — a tree-row click does not populate edge/face
 *  query fields (probe-verified). Returns true when an entry was picked. */
async function pickViewportEntry(shimAny: typeof shim, paramId: string): Promise<boolean> {
  const queryPos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const el = document.querySelector('[data-parameter-id="${paramId}"] .os-param-query-list');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 10) };
    })()`,
  );
  if (!queryPos) return false;
  await shimAny.clickAt(queryPos.x, queryPos.y);
  await sleep(800);
  for (let y = 140; y <= 680; y += 40) {
    for (let x = 580; x <= 1240; x += 40) {
      await shimAny.clickAt(x, y);
      await sleep(650);
      if ((await queryState(shimAny, paramId)).entries >= 1) return true;
    }
  }
  return false;
}

/** Locate the dialog OK button (probe-verified icon walk, text fallback). */
async function findOkButton(shimAny: typeof shim): Promise<{ x: number; y: number } | null> {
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
  return okPos && okPos.x && okPos.y ? okPos : null;
}

/** Snapshot the feature tree (scoped before the Parts section) as {id, name} pairs. */
async function snapshotTree(shimAny: typeof shim): Promise<Array<{ id: string; name: string }>> {
  const raw = await shimAny.evaluate<string>(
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
  try { return raw ? JSON.parse(String(raw)) : []; } catch { return []; }
}

/** Dismiss a leftover feature dialog (e.g. from a prior run) before touching the tree.
 *  A no-op when no dialog is open, so callers can invoke it unconditionally. */
async function dismissDialogIfOpen(shimAny: typeof shim): Promise<void> {
  const open = (await shimAny.evaluate<boolean>(
    `(() => !!document.querySelector('.ns-dialog-button-ok'))()`,
  )) ?? false;
  if (open) await dismissDialog(shimAny);
}

/** Click a feature-tree row by exact `.os-list-item-name` match and verify it is active.
 *
 *  Live probe (Chrome 151 / this Onshape build, text-only CDP dump): a click TOGGLES
 *  selection — re-clicking an already-selected row deselects it, and clicking another
 *  row does not clear the first — so an unconditional retry loop can end unselected.
 *  Rows expose no `aria-selected` and focus stays on BODY; the signals are the row's
 *  `selected` class and the `.os-list-item-background` computed background
 *  `rgb(178, 221, 246)` (vs `rgb(222, 241, 251)` on hover / transparent when idle).
 *  This helper therefore checks first (no click when already active), clicks the
 *  name element, then polls the signals instead of hard-failing on one stale
 *  class check, retrying at most 3 clicks. */
async function selectTreeRow(shimAny: typeof shim, name: string): Promise<void> {
  await dismissDialogIfOpen(shimAny);
  const nameJson = JSON.stringify(name);
  const probe = async (): Promise<{ found: boolean; active: boolean; x: number; y: number } | null> => {
    return (await shimAny.evaluate<{ found: boolean; active: boolean; x: number; y: number } | null>(
      `(() => {
        const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === ${nameJson});
        if (!el) return null;
        const bg = el.querySelector('.os-list-item-background');
        const visiblyActive = !!bg && getComputedStyle(bg).backgroundColor === 'rgb(178, 221, 246)';
        const active = /\\bselected\\b/.test(String(el.className || ''))
          || el.getAttribute('aria-selected') === 'true'
          || el.contains(document.activeElement)
          || visiblyActive;
        const target = el.querySelector('.os-list-item-name') || el;
        const r = target.getBoundingClientRect();
        return { found: true, active, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    )) ?? null;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await probe();
    if (!before) break;
    if (before.active) return;
    if (before.x < 5 || before.y < 5) break;
    await shimAny.clickAt(before.x, before.y);
    // Poll for up to ~2s: the selected class can lag the click, and a single
    // stale read must not fail a click that actually took effect.
    for (let poll = 0; poll < 10; poll++) {
      await sleep(200);
      const state = await probe();
      if (state?.active) return;
    }
  }
  throw new OnshapeError('not_supported', `Could not select the feature-tree item for "${name}" (row never showed the selected/visibly-active state after up to 3 clicks).`, undefined, 'Check the feature tree in the UI, then retry.');
}

/** Pre-OK regen guard: never commit a dialog that is already in regen-error state. */
async function assertNoRegenError(shimAny: typeof shim, flowName: string): Promise<void> {
  const regenError = await shimAny.evaluate<string | null>(
    `(() => {
      const bubble = document.querySelector('.osx-message-bubble');
      const bubbleText = bubble ? (bubble.textContent || '').trim() : '';
      const titleBad = /has-regen-error/.test(String(document.querySelector('.ns-dialog-title')?.className || ''));
      return bubbleText || (titleBad ? 'dialog title has-regen-error' : null);
    })()`,
  );
  if (regenError) {
    await dismissDialog(shimAny);
    throw new OnshapeError('not_supported', `${flowName} dialog reports a regen error before commit (${regenError}) — dialog cancelled; nothing committed.`, undefined, 'Fix the selection/geometry in the dialog and retry.');
  }
}

/** Activate the Flange tool exactly as recorded in the human trace
 *  (.scratch/face-flange-recording-b.jsonl): click the Search tool trigger,
 *  type 'flange' into input[placeholder="Search tools"], press Enter on the
 *  keyboard. Waits for the feature dialog (OK button). Never uses the toolbar
 *  dropdown / command-id path. */
async function openFlangeViaSearch(shimAny: typeof shim, flowName: string): Promise<void> {
  const trigger = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { const el = document.querySelector('.command-search-trigger'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
  );
  if (!trigger) {
    throw new OnshapeError('not_supported', `Could not locate the Search tool trigger (.command-search-trigger) to activate Flange — not guessing.`, undefined, 'Inspect the toolbar, then retry.');
  }
  const alreadyOpen = (await shimAny.evaluate<boolean>(
    `(() => /close search/i.test(document.querySelector('.command-search-trigger')?.textContent || ''))()`,
  )) ?? false;
  if (!alreadyOpen) {
    await shimAny.clickAt(trigger.x, trigger.y);
  }
  let focused = false;
  for (let attempt = 0; attempt < 20 && !focused; attempt++) {
    // Only the palette input: the tree Filter input shares .os-search-box-input
    // and appears first in DOM order, so the class alone is not sufficient.
    focused = (await shimAny.evaluate<boolean>(
      `(() => { const inp = document.querySelector('input[placeholder="Search tools"]'); if (!inp) return false; const r = inp.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return false; inp.focus(); return true; })()`,
    )) ?? false;
    if (!focused) await sleep(400);
  }
  if (!focused) {
    throw new OnshapeError('not_supported', `Search tools input did not appear after clicking the Search tool trigger — ${flowName} not activated.`, undefined, 'Inspect the UI, then retry.');
  }
  await shimAny.insertText('flange');
  await sleep(300);
  await shimAny.pressKey('Enter', 'Enter');
  let dialogOpen = false;
  for (let attempt = 0; attempt < 24 && !dialogOpen; attempt++) {
    await sleep(500);
    dialogOpen = (await shimAny.evaluate<boolean>(`(() => !!document.querySelector('.ns-dialog-button-ok'))()`)) ?? false;
  }
  if (!dialogOpen) {
    throw new OnshapeError('not_supported', `${flowName} dialog did not open after Search-tools Enter for 'flange' — not committing anything.`, undefined, 'Check the UI for a stuck dialog, dismiss it, then retry.');
  }
}

/** Read the current `edges` query entries ("Edges or side faces to flange"). */
async function readEdgesEntries(shimAny: typeof shim): Promise<string[]> {
  const state = await shimAny.evaluate<string[]>(
    `(() => [...document.querySelectorAll('[data-parameter-id="edges"] .os-param-selection-list-entry')].map(e => (e.textContent || '').trim().replace(/\\s+/g, ' ')))()`,
  );
  return state ?? [];
}

/** Whether the open dialog currently reports a regen error (title class or
 *  message bubble). Non-throwing counterpart of assertNoRegenError, used to
 *  decide whether a picked edge is usable before trying the next candidate. */
async function hasRegenError(shimAny: typeof shim): Promise<boolean> {
  return (await shimAny.evaluate<boolean>(
    `(() => {
      const bubble = document.querySelector('.osx-message-bubble');
      if (bubble && (bubble.textContent || '').trim()) return true;
      return /has-regen-error/.test(String(document.querySelector('.ns-dialog-title')?.className || ''));
    })()`,
  )) ?? false;
}

/** Pick an EDGE in the Flange `edges` query with a SINGLE hover-verified
 *  click at the default-view edge point (606, 347): hover, screenshot and
 *  require a warm edge-highlight strip under the cursor, click ONCE and
 *  require an EDGE entry in the query. No FACE entry is required.
 *  If the hover is not verified or the click yields no EDGE entry, throw —
 *  no sweep, spiral, zoom, or retry-click (a second click could toggle the
 *  selection off). The caller cancels the dialog. */
async function pickEdgeHoverVerified(shimAny: typeof shim, flowName: string): Promise<{ entry: string; x: number; y: number }> {
  const existing = await readEdgesEntries(shimAny);
  const existingEdge = existing.find((e) => /edge/i.test(e));
  if (existingEdge) return { entry: existingEdge, x: -1, y: -1 };
  const x = 606;
  const y = 347;
  await shimAny.hoverAt(x, y);
  await sleep(450);
  const shot = await shimAny.captureScreenshot();
  const det = (await detectEdgeHighlight(shot.base64)) as { found: boolean; bbox?: [number, number, number, number] };
  if (!det.found || !det.bbox) {
    throw new OnshapeError('not_supported', `${flowName} — no warm edge-highlight strip at the default-view edge point (${x}, ${y}); no canvas click was committed.`, undefined, 'Use the default view so the base feature edge is visible at (606, 347), then retry.');
  }
  const [x0, y0, x1, y1] = det.bbox;
  if (x < x0 - 12 || x > x1 + 12 || y < y0 - 12 || y > y1 + 12) {
    throw new OnshapeError('not_supported', `${flowName} — warm highlight detected (bbox ${x0},${y0},${x1},${y1}) but the cursor (${x}, ${y}) is not on it; no canvas click was committed.`, undefined, 'Use the default view so the base feature edge is visible at (606, 347), then retry.');
  }
  await shimAny.clickAt(x, y);
  await sleep(900);
  const entries = await readEdgesEntries(shimAny);
  const edge = entries.find((e) => /edge/i.test(e));
  if (edge) return { entry: edge, x, y };
  throw new OnshapeError('not_supported', `${flowName} — hover-verified click at (${x}, ${y}) produced no EDGE entry in the edges query (entries: ${entries.join(' | ') || 'none'}). Not re-clicking (toggle risk) and not committing.`, undefined, 'Use the default view so the base feature edge is visible at (606, 347), then retry.');
}

/** Fine column scan for a query field that the coarse viewport grid misses:
 *  a bend line is a 1-2px edge, so a 40px grid steps over it. Focus the query
 *  list, then click down columns (step 4px in y) until an entry appears.
 *  Returns true when an entry was picked. */
async function pickViewportEntryFine(shimAny: typeof shim, paramId: string): Promise<boolean> {
  const queryPos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const el = document.querySelector('[data-parameter-id="${paramId}"] .os-param-query-list');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 10) };
    })()`,
  );
  if (!queryPos) return false;
  await shimAny.clickAt(queryPos.x, queryPos.y);
  await sleep(800);
  for (const x of [700, 580, 900]) {
    for (let y = 140; y <= 680; y += 4) {
      await shimAny.clickAt(x, y);
      await sleep(450);
      if ((await queryState(shimAny, paramId)).entries >= 1) return true;
    }
  }
  return false;
}

/** Entry texts currently populated in a Bend query field. */
async function readQueryEntries(shimAny: typeof shim, paramId: string): Promise<string[]> {
  const state = await shimAny.evaluate<string[]>(
    `(() => [...document.querySelectorAll('[data-parameter-id="${paramId}"] .os-param-selection-list-entry')].map(e => (e.textContent || '').trim().replace(/\\s+/g, ' ')))()`,
  );
  return state ?? [];
}

/** Remove the populated entry from a query field via its delete affordance. */
async function clearQueryEntry(shimAny: typeof shim, paramId: string): Promise<void> {
  const del = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => { const d = document.querySelector('[data-parameter-id="${paramId}"] .os-param-selection-list-entry-delete'); if (!d) return null; const r = d.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
  );
  if (del) { await shimAny.clickAt(del.x, del.y); await sleep(400); }
}

/** Focus a query list so subsequent canvas clicks populate it. */
async function focusQueryList(shimAny: typeof shim, paramId: string): Promise<boolean> {
  const queryPos = await shimAny.evaluate<{ x: number; y: number } | null>(
    `(() => {
      const el = document.querySelector('[data-parameter-id="${paramId}"] .os-param-query-list');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 10) };
    })()`,
  );
  if (!queryPos) return false;
  await shimAny.clickAt(queryPos.x, queryPos.y);
  await sleep(600);
  return true;
}

/** Collect viewport points that populate a Bend query field with an entry owned by
 *  `ownerName` (e.g. "Edge of Sheet metal model 1"). Any-entry acceptance is not
 *  enough: the first canvas hit can be a sketch edge or an unrelated face, and
 *  entries are indistinguishable by text alone, so candidates are kept as points
 *  and the caller pair-tests them against the live regen state. Coarse grid first,
 *  then fine columns for thin bend-line edges. Returns up to `maxCandidates`
 *  distinct hit points, leaving the field empty. */
async function scanQueryCandidates(shimAny: typeof shim, paramId: string, ownerName: string, maxCandidates: number): Promise<Array<{ x: number; y: number }>> {
  const candidates: Array<{ x: number; y: number }> = [];
  const seen = new Set<string>();
  const probe = async (x: number, y: number): Promise<void> => {
    if (candidates.length >= maxCandidates) return;
    await shimAny.clickAt(x, y);
    await sleep(450);
    const entries = await readQueryEntries(shimAny, paramId);
    if (entries.length === 0) return;
    if (entries.some((e) => e.includes(ownerName)) && !seen.has(`${x},${y}`)) {
      seen.add(`${x},${y}`);
      candidates.push({ x, y });
    }
    await clearQueryEntry(shimAny, paramId);
  };
  if (!(await focusQueryList(shimAny, paramId))) return candidates;
  for (let y = 140; y <= 680 && candidates.length < maxCandidates; y += 40) {
    for (let x = 580; x <= 1240 && candidates.length < maxCandidates; x += 40) {
      await probe(x, y);
    }
  }
  if (candidates.length < maxCandidates && (await focusQueryList(shimAny, paramId))) {
    for (const x of [900, 700, 580]) {
      for (let y = 140; y <= 680 && candidates.length < maxCandidates; y += 4) {
        await probe(x, y);
      }
    }
  }
  await clearQueryEntry(shimAny, paramId);
  return candidates;
}

export function makeSheetMetalTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'create_sheet_metal_base_feature',
      description:
        'Sheet-metal-ify an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'The sketch must be an OPEN chain of edges (straight lines / arcs forming the sheet path, e.g. a single line or an L-shaped pair) — a CLOSED loop (rectangle, circle) cannot be unfolded and regen-errors "Sheet metal model cannot be unfolded." even though it extrudes green as a plain solid. ' +
        'Flow: click the sketch in the feature tree → click the Sheet Metal Base Feature control (resolved empirically from the live DOM — never guessed) → select the EXTRUDE process tab FIRST → click the sketchCurves query field → select the sketch via its tree-row icon (populates the grouped "Edges of Sketch N" entry) → verify no regen error → enter the thickness (numeric field, typed via CDP) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
        'Sheet-metal features are distinct from plain extrudes (thickness/direction) — do NOT use this flow if you just need an extrusion; use create_extrude. ' +
        'Approximate viewport-pixel caveats: the tree click, the Sheet Metal Base Feature control and the thickness field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The plane is only used for confirmation text — the sheet-metal flow does not re-create the sketch. ' +
        'Best-effort: if any step cannot be verified (no Sheet Metal Base Feature control, no thickness field, no OK button, no new feature in the tree) the tool reports not_supported and does NOT commit. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sketch lives on (only "top" verified so far). The plane is only used for confirmation text — the sheet-metal flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the already-committed sketch in the feature tree (e.g. "Sketch1").',
          },
          thickness: {
            type: 'number',
            description: 'Sheet-metal thickness to enter (must be > 0; e.g. 2).',
          },
        },
        required: ['plane', 'sketchName', 'thickness'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and the sketch on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });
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

          // 2. click the existing sketch in the feature tree and VERIFY it got `selected`
          // (a missed row click leaves a previous feature selected and the dialog opens
          // in Convert mode against that feature instead of Extrude-from-sketch).
          let sketchSelected = false;
          for (let attempt = 0; attempt < 3 && !sketchSelected; attempt++) {
            const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
            if (!treePos || !treePos.x || !treePos.y) break;
            await shimAny.clickAt(treePos.x, treePos.y);
            await sleep(800);
            sketchSelected = (await shimAny.evaluate<boolean>(
              `(() => {
                const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
                return !!el && /\\bselected\\b/.test(String(el.className || ''));
              })()`,
            )) ?? false;
          }
          if (!sketchSelected) {
            throw new OnshapeError('not_supported', `Could not select the feature-tree item for sketch "${sketchName}" (row never showed the selected state) — not opening the sheet-metal dialog against the wrong selection.`, undefined, 'Check the feature tree in the UI, then retry.');
          }

          // 3. resolve + click the Sheet Metal Base Feature control (command-id first, never guessed).
          //    When the toolbar shows only the Flange button, sheetMetalStart lives
          //    in its dropdown — open the dropdown arrow and click the item there.
          const sheetMetalItemPos = async (): Promise<{ x: number; y: number; label: string } | null> =>
            (await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const el = document.querySelector('.tool.is-activatable.is-button[command-id="sheetMetalStart"]');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (el.textContent || el.getAttribute('aria-label') || 'Sheet metal model').trim().slice(0, 60) };
              })()`,
            )) ?? null;
          let base = await sheetMetalItemPos();
          if (!base) {
            const anchor = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const btn = document.querySelector('.tool.is-activatable.is-button[command-id="sheetMetalFlange"], .tool.is-activatable.is-button[command-id="sheetMetalBend"]');
                if (!btn) return null;
                const br = btn.getBoundingClientRect();
                const arrow = [...document.querySelectorAll('.dropdown-arrow')].find(a => { const r = a.getBoundingClientRect(); return Math.abs(r.y - br.y) < 10 && r.x > br.x; });
                if (!arrow) return null;
                const r = arrow.getBoundingClientRect();
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
            if (anchor) {
              await shimAny.clickAt(anchor.x, anchor.y);
              await sleep(1000);
              for (let attempt = 0; attempt < 12 && !base; attempt++) {
                base = await sheetMetalItemPos();
                if (!base) await sleep(500);
              }
            }
          }
          if (!base || !base.x || !base.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Sheet Metal Base Feature control — no sheetMetalStart tool and no sheet-metal dropdown in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Sheet Metal Base Feature toolbar button or feature dialog) then retry.');
          }
          await shimAny.clickAt(base.x, base.y);

          // 4. Wait for the dialog, then enforce the prescribed ordering:
          //    EXTRUDE tab FIRST, then click the sketchCurves query field, then
          //    select the sketch via its tree-row ICON (a centre/row click while the
          //    query field is focused clears the entries; the icon click populates
          //    the grouped "Edges of Sketch N" entry). Finally verify there is no
          //    regen error before touching parameters or OK. A closed-loop profile
          //    (rectangle/circle) regen-errors "Sheet metal model cannot be
          //    unfolded." regardless of selection form or parameters — only an
          //    open chain of edges unfolds (probe-verified on Part Studio 10/11).
          const dialogState = async () => shimAny.evaluate<{ dialogOpen: boolean; process: string | null; sketchCurves: number; hasRegenError: boolean; errorBubble: string | null }>(
            `(() => {
              const active = document.querySelector('[data-parameter-id="process"] .option.os-active');
              const title = document.querySelector('.ns-dialog-title');
              const bubble = document.querySelector('.osx-message-bubble');
              return {
                dialogOpen: !!document.querySelector('.ns-dialog-button-ok'),
                process: active ? active.getAttribute('data-enum-param-value') : null,
                sketchCurves: [...document.querySelectorAll('[data-parameter-id="sketchCurves"] .os-param-selection-list-entry')].length,
                hasRegenError: !!title && /has-regen-error/.test(String(title.className || '')),
                errorBubble: bubble ? (bubble.textContent || '').trim() : null,
              };
            })()`,
          );
          const isGoodState = (s: Awaited<ReturnType<typeof dialogState>>) =>
            !!s && s.dialogOpen && s.process === 'EXTRUDE' && (s.sketchCurves ?? 0) >= 1 && !s.hasRegenError && !s.errorBubble;
          let state = await dialogState();
          for (let attempt = 0; attempt < 24 && !state?.dialogOpen; attempt++) { await sleep(500); state = await dialogState(); }
          if (!state?.dialogOpen) {
            throw new OnshapeError('not_supported', 'Sheet Metal dialog did not open after activating the Sheet Metal control — not committing anything.', undefined, 'Check the UI for a stuck dialog, dismiss it, then retry.');
          }
          // (a) EXTRUDE tab first — unconditionally re-check after switching.
          if (state.process !== 'EXTRUDE') {
            const extrudeTab = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const el = [...document.querySelectorAll('[data-parameter-id="process"] .option')].find(e => e.getAttribute('data-enum-param-value') === 'EXTRUDE');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
            if (!extrudeTab) {
              throw new OnshapeError('not_supported', `Sheet Metal dialog opened in "${state.process ?? 'unknown'}" mode with no Extrude tab found — not committing a Convert feature.`, undefined, 'Close the dialog and retry with the sketch selected in the tree.');
            }
            await shimAny.clickAt(extrudeTab.x, extrudeTab.y);
            await sleep(1000);
            state = await dialogState();
          }
          // (b) If the auto-populated state is already good, keep it. Otherwise
          //     click the sketchCurves query field, then select the sketch by its
          //     tree-row icon, polling for a populated, regen-error-free state.
          if (!isGoodState(state)) {
            const queryPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const el = document.querySelector('[data-parameter-id="sketchCurves"] .os-param-query-list');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 10) };
              })()`,
            );
            if (!queryPos) {
              await dismissDialog(shimAny);
              throw new OnshapeError('not_supported', `Sheet Metal dialog is not in a verified Extrude-from-sketch state (process=${state?.process ?? 'unknown'}, sketchCurves entries=${state?.sketchCurves ?? 0}, regenError=${state?.hasRegenError}) and the sketchCurves query field was not found — Dialog cancelled; nothing committed.`, undefined, 'Close the dialog, select the sketch in the feature tree, and retry.');
            }
            await shimAny.clickAt(queryPos.x, queryPos.y);
            await sleep(1200);
            for (let attempt = 0; attempt < 3 && !isGoodState(state); attempt++) {
              const iconPos = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => {
                  const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
                  if (!el) return null;
                  const r = el.getBoundingClientRect();
                  if (r.width < 5) return null;
                  return { x: Math.round(r.x + 14), y: Math.round(r.y + r.height / 2) };
                })()`,
              );
              if (!iconPos) break;
              await shimAny.clickAt(iconPos.x, iconPos.y);
              await sleep(1500);
              state = await dialogState();
            }
          }
          if (!isGoodState(state)) {
            await dismissDialog(shimAny);
            throw new OnshapeError('not_supported', `Sheet Metal dialog reports a regen error before commit (process=${state?.process ?? 'unknown'}, sketchCurves entries=${state?.sketchCurves ?? 0}, title has-regen-error=${state?.hasRegenError}, bubble=${state?.errorBubble ?? 'none'}) — the sketch profile cannot be unfolded into sheet metal (closed loops such as rectangles/circles do not unfold; use an open chain of lines/arcs). Dialog cancelled; nothing committed.`, undefined, 'Use a sketch that is an open chain of lines/arcs (not a closed rectangle/circle loop) and retry.');
          }

          // 5. set thickness via the dialog's data-parameter-id="thickness" input
          // (probe-verified selector; label search can match the wrong row), then verify.
          const thicknessStr = String(thickness);
          if (!/^[0-9]*\.?[0-9]+$/.test(thicknessStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${thicknessStr}" in the thickness field.`, undefined);
          }
          let field: { tag: string; name: string; x: number; y: number } | null = null;
          for (let attempt = 0; attempt < 24; attempt++) {
            field = await shimAny.evaluate<{ tag: string; name: string; x: number; y: number } | null>(
              `(() => {
                const inp = document.querySelector('[data-parameter-id="thickness"] input');
                if (!inp) return null;
                const r = inp.getBoundingClientRect();
                if (r.width < 10 || r.height < 5) return null;
                inp.focus(); if (typeof inp.select === 'function') inp.select();
                return { tag: inp.tagName, name: 'thickness', x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            ) ?? null;
            if (field) break;
            await sleep(500);
          }
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable thickness field (data-parameter-id="thickness") found in the Sheet Metal dialog — not committing.', undefined, 'Inspect the open sheet-metal dialog, then retry.');
          }
          await shimAny.pressBackspace(15);
          await sleep(200);
          await shimAny.insertText(thicknessStr);
          await sleep(250);
          const typedValue = (await shimAny.evaluate<string>(
            `(() => { const inp = document.querySelector('[data-parameter-id="thickness"] input'); return inp ? String(inp.value || '').trim() : ''; })()`,
          )) ?? '';
          // Strict numeric check: strip trailing unit/whitespace (e.g. "2 mm") and require exact equality —
          // a loose includes() passes wrong values such as "2.02" containing "2".
          const parsedThickness = Number(typedValue.trim().replace(/[a-zA-Z]+$/, '').trim());
          if (!Number.isFinite(parsedThickness) || parsedThickness !== thickness) {
            throw new OnshapeError('not_supported', `Thickness field reads "${typedValue}" after typing "${thicknessStr}" — the typed value did not take effect. Not committing a wrong thickness. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Inspect the open sheet-metal dialog (or take a screenshot) to see the expected field behavior, then update the tool.');
          }

          // 5. detect the direction control (recorded as best-effort — direction is not an input parameter, so we never change it)
          const direction = await shimAny.evaluate<{ label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const cand = els.filter(el => /direction|flip|material/.test(hay(el)))[0];
              if (!cand) return null;
              const r = cand.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { label: (cand.textContent || cand.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          // 6. pre-OK regen guard: the live preview already fails for un-unfoldable
          // profiles (e.g. a bad sketch) — the dialog shows "Sheet metal model
          // cannot be unfolded." and the title gets has-regen-error. Never click OK
          // on that; cancel the dialog (removes the uncommitted feature) and fail.
          const regenError = await shimAny.evaluate<string | null>(
            `(() => {
              const bubble = document.querySelector('.osx-message-bubble');
              const bubbleText = bubble ? (bubble.textContent || '').trim() : '';
              const titleBad = /has-regen-error/.test(String(document.querySelector('.ns-dialog-title')?.className || ''));
              return bubbleText || (titleBad ? 'dialog title has-regen-error' : null);
            })()`,
          );
          if (regenError) {
            await dismissDialog(shimAny);
            throw new OnshapeError('not_supported', `Sheet Metal dialog reports a regen error before commit (${regenError}) — the sketch profile cannot be unfolded into sheet metal. Dialog cancelled; nothing committed.`, undefined, 'Use a single closed-loop sketch profile (e.g. a fresh rectangle) and retry.');
          }

          // 7. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the sheet-metal flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

          // 8. verify the feature tree shows a new feature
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
            throw new OnshapeError('not_supported', `Sheet-metal base feature committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the sheet-metal feature may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the sheet-metal dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal base feature');
          return { newFeatures, baseLabel: base.label, fieldName: field.name, directionLabel: direction?.label ?? null };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal base feature: ${sketchName} — thickness ${thickness} on ${plane} plane (via Sheet Metal Base Feature control "${applied.baseLabel}", thickness typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — direction${applied.directionLabel ? `: control "${applied.directionLabel}" present (unchanged, direction not an input parameter)` : ': no direction control found (unchanged)'} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_flange',
      description:
        'Add a FLANGE to an EXISTING sheet metal base feature in the current Part Studio via CDP (does not create a new feature and does not draw anything — a sheet-metal base feature must already exist; verify it with get_features first). ' +
        'Flow: verify the target (exact base-feature name) exists and reaches the selected state in the feature tree → open the Flange tool (direct toolbar button in sheet-metal mode, otherwise the sheetMetalStart dropdown; command-id sheetMetalFlange, resolved from the live DOM) → if the `edges` query is empty, populate it by viewport picking → set `distance` (length) and `bendAngle` via their data-parameter-id inputs with strict numeric read-back → pre-OK regen guard → commit OK → verify a new, non-red feature in the tree. ' +
        'Required inputs: "plane" (only "top" verified), "sketchName" (exact base-feature name, e.g. from get_features after create_sheet_metal_base_feature), "length" (> 0, e.g. 10) and "angle" (finite, degrees, e.g. 90). "direction" is not an input in the verified dialog (the dialog exposes flange alignment / opposite-direction toggles, not a normal/inward/outward selector) — omit it. ' +
        'Side effect on the current Part Studio on success. Any unverified step cancels the dialog and reports not_supported without committing.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target lives on (only "top" verified). Used for validation/confirmation text only.',
          },
          sketchName: {
            type: 'string',
            description: 'Exact name of the existing sheet-metal base feature in the feature tree (from get_features, e.g. "Sheet metal model 1").',
          },
          length: {
            type: 'number',
            description: 'Flange length = dialog `distance` (must be > 0; e.g. 10).',
          },
          angle: {
            type: 'number',
            description: 'Flange angle = dialog `bendAngle` in degrees (finite; e.g. 90).',
          },
          direction: {
            type: 'string',
            enum: ['normal', 'inward', 'outward'],
            description: 'Not supported by the verified Flange dialog — omit it.',
          },
        },
        required: ['plane', 'sketchName', 'length', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and a target on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const length = asNumber(args.length, 'length', { positive: true });
        const angle = asNumber(args.angle, 'angle');
        if (args.direction !== undefined) {
          throw new OnshapeError('validation', 'Flange "direction" is not supported — the verified Flange dialog has no normal/inward/outward selector.', undefined, 'Omit "direction" and retry.');
        }
        const exists = (await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === '${sketchName.replace(/'/g, '')}'))()`,
        )) ?? false;
        if (!exists) {
          throw new OnshapeError('validation', `Target "${sketchName}" not found in the feature tree`, undefined, 'Create the sheet-metal base feature first (fresh Part Studio → create_sketch_line on Top → create_sheet_metal_base_feature) and pass the exact name from get_features.');
        }

        const applied = await schedule(async () => {
          const before = await snapshotTree(shimAny);
          await selectTreeRow(shimAny, sketchName);
          const tool = await openSheetMetalTool(shimAny, 'sheetMetalFlange', 'Sheet metal flange');
          try {
            let state = await queryState(shimAny, 'edges');
            if (state.entries < 1) {
              if (!(await pickViewportEntry(shimAny, 'edges'))) {
                throw new OnshapeError('not_supported', 'Could not populate the Flange `edges` query by viewport picking — no edge was picked in the scanned canvas area.', undefined, 'Fit/zoom the view so the base feature is visible, then retry.');
              }
              state = await queryState(shimAny, 'edges');
            }
            if (state.entries < 1 || state.regen) {
              throw new OnshapeError('not_supported', `Flange dialog is not in a verified state (edges entries=${state.entries}, regen=${state.regen}) — not committing.`, undefined, 'Check the selection in the dialog, then retry.');
            }
            await setNumericParam(shimAny, 'distance', length, 'Sheet metal flange');
            await setNumericParam(shimAny, 'bendAngle', angle, 'Sheet metal flange');
            await assertNoRegenError(shimAny, 'Sheet metal flange');
            const okPos = await findOkButton(shimAny);
            if (!okPos) {
              throw new OnshapeError('not_supported', 'Could not find the OK button — not committing. Cancel any active dialog in the UI before retrying.');
            }
            await shimAny.clickAt(okPos.x, okPos.y);
            await sleep(1500);
          } catch (err) {
            await dismissDialog(shimAny);
            throw err;
          }
          const after = await snapshotTree(shimAny);
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Flange committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}).`, undefined, 'Inspect the feature tree, then retry.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal flange');
          return { newFeatures, tool };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal flange: ${sketchName} — length ${length} (distance), angle ${angle}° (bendAngle) on ${plane} plane (via ${applied.tool}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_face_flange',
      description:
        'Add a FACE FLANGE to an EXISTING sheet metal base feature in the current Part Studio via CDP (does not create a new feature and does not draw anything — a sheet-metal base feature must already exist; verify it with get_features first). ' +
        'Flow (mirrors the recorded human trace): activate Flange via the Search tools palette (Search tool trigger → type "flange" in input[placeholder="Search tools"] → Enter) → pick an EDGE in the `edges` query ("Edges or side faces to flange") with ONE canvas click at a hover-verified edge point (default-view point (606,347), warm-highlight + EDGE-entry verification; a FACE entry is NOT required; no sweep/retry) → set `distance` (length) and `bendAngle` via their data-parameter-id inputs with focus+select+Backspace and strict numeric read-back → pre-OK regen check only after edge+params are set → commit OK → verify a new, non-red Flange feature in the tree. No feature-tree row selection. ' +
        'Required inputs: "plane" (only "top" verified), "length" (> 0, e.g. 10) and "angle" (finite, degrees, e.g. 90). Optional "sketchName": exact base-feature name (e.g. from get_features after create_sheet_metal_base_feature); existence is validated only. "direction" is not an input in the verified dialog (it exposes an opposite-direction toggle, not a normal/inward/outward selector) — omit it. ' +
        'Side effect on the current Part Studio on success. Any unverified step cancels the dialog and reports not_supported without committing.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target lives on (only "top" verified). Used for validation/confirmation text only.',
          },
          sketchName: {
            type: 'string',
            description: 'Optional exact name of the existing sheet-metal base feature in the feature tree (from get_features, e.g. "Sheet metal model 1"). Selected before opening the dialog when given.',
          },
          length: {
            type: 'number',
            description: 'Face-flange length = dialog `distance` (must be > 0; e.g. 10).',
          },
          angle: {
            type: 'number',
            description: 'Face-flange angle = dialog `bendAngle` in degrees (finite; e.g. 90).',
          },
          direction: {
            type: 'string',
            enum: ['normal', 'inward', 'outward'],
            description: 'Not supported by the verified Flange dialog — omit it.',
          },
        },
        required: ['plane', 'length', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and a target on the Top plane.');
        }
        const sketchName = args.sketchName !== undefined ? asString(args.sketchName, 'sketchName') : undefined;
        const length = asNumber(args.length, 'length', { positive: true });
        const angle = asNumber(args.angle, 'angle');
        if (args.direction !== undefined) {
          throw new OnshapeError('validation', 'Face flange "direction" is not supported — the verified Flange dialog has no normal/inward/outward selector.', undefined, 'Omit "direction" and retry.');
        }
        if (sketchName !== undefined) {
          const exists = (await shimAny.evaluate<boolean>(
            `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === '${sketchName.replace(/'/g, '')}'))()`,
          )) ?? false;
          if (!exists) {
            throw new OnshapeError('validation', `Target "${sketchName}" not found in the feature tree`, undefined, 'Create the sheet-metal base feature first (fresh Part Studio → create_sketch_line on Top → create_sheet_metal_base_feature) and pass the exact name from get_features.');
          }
        }

        const applied = await schedule(async () => {
          await dismissDialogIfOpen(shimAny);
          const before = await snapshotTree(shimAny);
          // No tree-row selection (dropped per the human trace): the Flange
          // dialog is opened via Search tools and the target is picked in the
          // viewport by ONE hover-verified edge click.
          await openFlangeViaSearch(shimAny, 'Sheet metal face flange');
          let pickedEdge = '';
          try {
            // ONE hover-verified edge pick only: if it fails, or the dialog
            // regen-errors once distance/bendAngle are set, the catch below
            // cancels the dialog — no sweep, retry, or re-click.
            const pick = await pickEdgeHoverVerified(shimAny, 'Sheet metal face flange');
            pickedEdge = pick.entry;
            await setNumericParam(shimAny, 'distance', length, 'Sheet metal face flange');
            await setNumericParam(shimAny, 'bendAngle', angle, 'Sheet metal face flange');
            await sleep(500);
            if (await hasRegenError(shimAny)) {
              throw new OnshapeError('not_supported', 'Sheet metal face flange — dialog reports a regen error after the edge pick with length/angle set; dialog cancelled, nothing committed.', undefined, 'Inspect the base feature geometry/view, then retry.');
            }
            const okPos = await findOkButton(shimAny);
            if (!okPos) {
              throw new OnshapeError('not_supported', 'Could not find the OK button — not committing. Cancel any active dialog in the UI before retrying.');
            }
            await shimAny.clickAt(okPos.x, okPos.y);
            await sleep(1500);
          } catch (err) {
            await dismissDialog(shimAny);
            throw err;
          }
          const after = await snapshotTree(shimAny);
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Face flange committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}).`, undefined, 'Inspect the feature tree, then retry.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal face flange');
          if (!newFeatures.some((f) => /flange/i.test(f.name))) {
            throw new OnshapeError('not_supported', `Face flange committed as "${newFeatures.map((f) => f.name).join(', ')}" instead of a Flange feature.`, undefined, 'Inspect the feature tree and retry.');
          }
          return { newFeatures, pickedEdge };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal face flange${sketchName ? `: ${sketchName}` : ''} — length ${length} (distance), angle ${angle}° (bendAngle) on ${plane} plane (via Search tools 'flange', edge "${applied.pickedEdge}" picked by hover-verified canvas click) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_bend',
      description:
        'Add a BEND to an EXISTING sheet metal base feature in the current Part Studio via CDP (does not create a new feature and does not draw anything — a sheet-metal base feature must already exist; verify it with get_features first). ' +
        'Flow: verify the target (exact base-feature name) exists and reaches the selected state in the feature tree → open the Bend tool (command-id sheetMetalBend, direct toolbar button or sheet-metal dropdown, resolved from the live DOM — never guessed) → populate the dialog query field(s) discovered live (bendReference "Bend line" and face "Sheet metal face to bend") by viewport picking, with a fine column scan for thin bend-line edges the coarse grid misses → set `bendAngle` with strict numeric read-back → pre-OK regen guard → commit OK → verify the dialog closed and a new, non-red Bend feature appears in the tree. ' +
        'Required inputs: "plane" (only "top" verified), "sketchName" (exact base-feature name from get_features), "angle" (finite, degrees, e.g. 90). ' +
        'Side effect on the current Part Studio on success. Any unverified step cancels the dialog and reports not_supported without committing.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: { type: 'string', enum: ['top'], description: 'Datum plane (only "top" verified).' },
          sketchName: { type: 'string', description: 'Exact name of the existing sheet-metal base feature in the feature tree (from get_features).' },
          angle: { type: 'number', description: 'Bend angle = dialog `bendAngle` in degrees (finite; e.g. 90).' },
        },
        required: ['plane', 'sketchName', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const angle = asNumber(args.angle, 'angle');
        const exists = (await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === '${sketchName.replace(/'/g, '')}'))()`,
        )) ?? false;
        if (!exists) {
          throw new OnshapeError('validation', `Target "${sketchName}" not found in the feature tree`, undefined, 'Create the sheet-metal base feature first and pass the exact name from get_features.');
        }

        const applied = await schedule(async () => {
          const before = await snapshotTree(shimAny);
          await selectTreeRow(shimAny, sketchName);
          const tool = await openSheetMetalTool(shimAny, 'sheetMetalBend', 'Sheet metal bend');
          try {
            const queryIds = (await shimAny.evaluate<string[]>(
              `(() => [...new Set([...document.querySelectorAll('[data-parameter-id] .os-param-query-list')].map(el => el.closest('[data-parameter-id]')?.getAttribute('data-parameter-id')))].filter(Boolean))()`,
            )) ?? [];
            if (queryIds.length === 0) {
              throw new OnshapeError('not_supported', 'Bend dialog opened but no query fields were found in the live DOM — not committing.', undefined, 'Inspect the open dialog, then retry.');
            }
            // Entry text alone cannot distinguish the corner bend line from any
            // other model edge, and the first canvas hit can be a sketch edge or
            // the wrong face — so collect owner-filtered candidate points for
            // both queries, then pair-test them against the live regen state
            // until a pair actually builds. Never commit on a regen error.
            const bendCandidates = await scanQueryCandidates(shimAny, 'bendReference', sketchName, 6);
            const faceCandidates = await scanQueryCandidates(shimAny, 'face', sketchName, 6);
            if (bendCandidates.length === 0 || faceCandidates.length === 0) {
              throw new OnshapeError('not_supported', `Could not populate the Bend queries with entries owned by "${sketchName}" (bend candidates: ${bendCandidates.length}, face candidates: ${faceCandidates.length}).`, undefined, 'Fit/zoom the view so the base feature is visible, then retry.');
            }
            let picked = false;
            let pairsTried = 0;
            for (const bend of bendCandidates) {
              if (picked) break;
              for (const face of faceCandidates) {
                if (picked || pairsTried >= 24) break;
                pairsTried += 1;
                await clearQueryEntry(shimAny, 'bendReference');
                await clearQueryEntry(shimAny, 'face');
                if (!(await focusQueryList(shimAny, 'bendReference'))) break;
                await shimAny.clickAt(bend.x, bend.y);
                await sleep(450);
                if (!(await focusQueryList(shimAny, 'face'))) break;
                await shimAny.clickAt(face.x, face.y);
                await sleep(700);
                if ((await readQueryEntries(shimAny, 'bendReference')).length >= 1
                  && (await readQueryEntries(shimAny, 'face')).length >= 1
                  && !(await hasRegenError(shimAny))) {
                  picked = true;
                }
              }
            }
            if (!picked) {
              throw new OnshapeError('not_supported', `No bendReference/face candidate pair from "${sketchName}" built without a regen error (tried ${pairsTried} pair(s) — the corner bend line or its face may not be pickable in the current view).`, undefined, 'Check the view so both the bend line and the face to bend are pickable, then retry.');
            }
            await setNumericParam(shimAny, 'bendAngle', angle, 'Sheet metal bend');
            await assertNoRegenError(shimAny, 'Sheet metal bend');
            const okPos = await findOkButton(shimAny);
            if (!okPos) {
              throw new OnshapeError('not_supported', 'Could not find the OK button — not committing.');
            }
            await shimAny.clickAt(okPos.x, okPos.y);
            let closed = false;
            for (let attempt = 0; attempt < 24 && !closed; attempt++) {
              await sleep(500);
              closed = (await shimAny.evaluate<boolean>(`(() => !!document.querySelector('.ns-dialog-button-ok'))()`)) === false;
            }
            if (!closed) {
              throw new OnshapeError('not_supported', 'Clicked OK in the Bend dialog but the dialog did not close — result unverified; not claiming success.', undefined, 'Check the UI, then retry.');
            }
          } catch (err) {
            await dismissDialog(shimAny);
            throw err;
          }
          const after = await snapshotTree(shimAny);
          const beforeIds = new Set(before.map((f) => f.id));
          const newFeatures = after.filter((f) => !beforeIds.has(f.id));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Bend committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}).`);
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal bend');
          if (!newFeatures.some((f) => /bend/i.test(f.name))) {
            throw new OnshapeError('not_supported', `Bend committed as "${newFeatures.map((f) => f.name).join(', ')}" instead of a Bend feature.`, undefined, 'Inspect the feature tree and retry.');
          }
          return { newFeatures, tool };
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `sheet metal bend: ${sketchName} — angle ${angle}° (bendAngle) on ${plane} plane (via ${applied.tool}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (not red, dialog closed).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_thickness_change',
      description:
        'Change the thickness of an EXISTING sheet metal feature in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sheet metal feature must already exist; verify it with get_features first). ' +
        'Live-probed flow (no "Thickness Change" toolbar/search tool exists in this Onshape build — the sheet-metal dropdown and Search tools palette have no such entry): select the base feature in the feature tree → double-click its tree row to open the existing feature\'s edit dialog → set the dialog\'s data-parameter-id="thickness" field → commit OK → verify the feature is still in the tree and not in error state → re-open the edit dialog and read the thickness back to prove the change took effect, then close it. ' +
        'The edit is in place: no new feature is created. The plane is only used for validation and confirmation text — this flow does not re-create the sketch. ' +
        'Side-effect caveats: on success this modifies the current Part Studio (the sheet metal feature is re-parameterized in place). If any step cannot be verified (edit dialog does not open, no thickness field, regen error, no OK button, feature goes red, or the read-back thickness differs) the tool reports not_supported and does NOT claim success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the sheet metal feature lives on (only "top" verified). Used for validation and confirmation text — the thickness-change flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the existing sheet metal feature in the feature tree to change the thickness on (e.g. "Sheet metal model 1").',
          },
          thickness: {
            type: 'number',
            description: 'New sheet-metal thickness to apply (must be > 0; e.g. 4).',
          },
        },
        required: ['plane', 'sketchName', 'thickness'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and a sheet metal feature on the Top plane.');
        }
        const sketchName = asString(args.sketchName, 'sketchName');
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });
        const nameJson = JSON.stringify(sketchName);

        // 0. verify the target exists in the feature tree (exact .os-list-item-name match)
        const exists = (await shimAny.evaluate<boolean>(
          `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === ${nameJson}))()`,
        )) ?? false;
        if (!exists) {
          throw new OnshapeError('validation', `Sheet metal feature "${sketchName}" not found in the feature tree`, undefined, 'Create the sheet metal feature first (e.g. via create_sheet_metal_base_feature) and retry, or list the feature tree with get_features to find the exact name.');
        }

        const rowPos = async (): Promise<{ x: number; y: number } | null> =>
          (await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => { const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.querySelector('.os-list-item-name')?.textContent || '').trim() === ${nameJson}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
          )) ?? null;

        const waitEditDialog = async (): Promise<boolean> => {
          for (let attempt = 0; attempt < 24; attempt++) {
            await sleep(500);
            const open = (await shimAny.evaluate<boolean>(
              `(() => !!document.querySelector('.ns-dialog-button-ok') && (document.querySelector('.ns-dialog-title')?.textContent || '').trim() === ${nameJson})()`,
            )) ?? false;
            if (open) return true;
          }
          return false;
        };

        const applied = await schedule(async () => {
          const before = await snapshotTree(shimAny);

          // 1. select the feature, then double-click its row to open the edit dialog.
          await selectTreeRow(shimAny, sketchName);
          const pos = await rowPos();
          if (!pos) {
            throw new OnshapeError('not_supported', `Could not locate the feature-tree row for "${sketchName}" to open its edit dialog.`, undefined, 'Check the feature tree in the UI, then retry.');
          }
          await shimAny.doubleClickAt(pos.x, pos.y);
          if (!(await waitEditDialog())) {
            throw new OnshapeError('not_supported', `Double-clicking "${sketchName}" did not open its edit dialog — not committing anything.`, undefined, 'Check the UI for a stuck dialog, dismiss it, then retry.');
          }

          // 2. set thickness via data-parameter-id (strict numeric read-back in the helper).
          await assertNoRegenError(shimAny, 'Sheet metal thickness change');
          await setNumericParam(shimAny, 'thickness', thickness, 'Sheet metal thickness change');
          await assertNoRegenError(shimAny, 'Sheet metal thickness change');

          // 3. commit OK and wait for the dialog to close.
          const okPos = await findOkButton(shimAny);
          if (!okPos) {
            await dismissDialog(shimAny);
            throw new OnshapeError('not_supported', 'Could not find the OK button in the sheet-metal edit dialog — dialog cancelled; nothing committed.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          let closed = false;
          for (let attempt = 0; attempt < 24 && !closed; attempt++) {
            await sleep(500);
            const stillOpen = await shimAny.evaluate<boolean>(`(() => !!document.querySelector('.ns-dialog-button-ok'))()`);
            closed = stillOpen === false;
          }
          if (!closed) {
            throw new OnshapeError('not_supported', 'Clicked OK in the sheet-metal edit dialog but the dialog did not close — result unverified; not claiming success.', undefined, 'Check the UI, then retry.');
          }

          // 4. verify: feature still present (in-place edit — no new feature expected), not red.
          const after = await snapshotTree(shimAny);
          const matched = after.filter((f) => f.name === sketchName);
          if (matched.length === 0) {
            throw new OnshapeError('not_supported', `After commit, "${sketchName}" is no longer in the feature tree (before: ${before.length}, after: ${after.length}) — thickness change unverified.`, undefined, 'Inspect the feature tree in the UI, then retry.');
          }
          await assertFeatureNotRed(shimAny, [sketchName], 'Sheet metal thickness change');

          // 5. proof: re-open the edit dialog and read the thickness back.
          const pos2 = await rowPos();
          if (!pos2) {
            throw new OnshapeError('not_supported', `Could not re-locate "${sketchName}" to verify the new thickness.`, undefined, 'Check the feature tree in the UI, then retry.');
          }
          await shimAny.doubleClickAt(pos2.x, pos2.y);
          if (!(await waitEditDialog())) {
            throw new OnshapeError('not_supported', `Could not re-open the edit dialog for "${sketchName}" to verify the new thickness.`, undefined, 'Check the UI for a stuck dialog, dismiss it, then retry.');
          }
          const readbackRaw = await readParamValue(shimAny, 'thickness');
          await dismissDialog(shimAny);
          const readback = Number(readbackRaw.trim().replace(/[a-zA-Z]+$/, '').trim());
          if (!Number.isFinite(readback) || readback !== thickness) {
            throw new OnshapeError('not_supported', `Thickness read-back after commit is "${readbackRaw}" for "${sketchName}", expected ${thickness} — the change did not take effect.`, undefined, 'Inspect the feature in the UI, then retry.');
          }
          return { matched, readback };
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `sheet metal thickness change: ${sketchName} — thickness set to ${thickness} on ${plane} plane (edited in place via the feature edit dialog, data-parameter-id="thickness") — feature still in tree: ${applied.matched.map((f) => f.name).join(', ')} (not red), dialog closed, thickness read back from the re-opened dialog: ${applied.readback}.`,
            },
          ],
        };
      },
    },
  ];
}
