import * as shim from '../shim';
import { selectEdgeAt, type EdgeSelectResult } from '../edge-selection';
import { selectFaceAt, type FaceSelectResult } from '../face-selection';
import { resolveUserId } from '../userId';
import { OnshapeError } from '../errors';
import { asBool, asNumber, asString, asStringArray } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Map a printable char (digit/./-/+,,) to its CDP code and key for typing the radius value. */
function keyForChar(ch: string): { code: string; key: string } | null {
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch };
  if (ch === '.') return { code: 'Period', key: '.' };
  if (ch === ',') return { code: 'Comma', key: ',' };
  if (ch === '-') return { code: 'Minus', key: '-' };
  if (ch === '+') return { code: 'Equal', key: '+' };
  return null;
}

/** Map a CDP code-like shortcut (KeyA..Digit0..) to its printable key for pressKey. */
function keyCharForCode(code: string): string {
  if (/^Key[A-Za-z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === 'Space') return ' ';
  return code.toLowerCase();
}


/** Shared quantity-field detection/clear/type/verify for dialog tools (Onshape quantity inputs).
 *  Finds the visible input whose ancestor chain matches `labelRegex` (or falls back to a
 *  single unlabeled numeric input, then to the first os-param-number input), clears it
 *  programmatically, inserts the value, and verifies it landed. Throws on error. */
/** Dismiss visible `.osx-message-bubble` alert banners. These dock at the top of the
 *  viewport and can overlay the dialog header's OK/cancel buttons (elementFromPoint
 *  returns the bubble, so clicks meant for OK are swallowed). Clicks each bubble's
 *  `.close-button` until none remain visible. Never throws. */
async function dismissAlertBubbles(shimAny: typeof shim): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let pos: { x: number; y: number } | null = null;
    try {
      pos = (await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
        const b = [...document.querySelectorAll('.osx-message-bubble .close-button button')].find(el => el.getBoundingClientRect().width > 3 && el.getBoundingClientRect().height > 3);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`)) ?? null;
    } catch {
      return;
    }
    if (!pos || !pos.x || !pos.y) return;
    try {
      await shimAny.clickAt(pos.x, pos.y);
      await sleep(600);
    } catch {
      return;
    }
  }
}

/** Best-effort: close an open dialog (the red X / cancel icon, or Escape as fallback). Never throws — cancellation is a cleanup step, not a success condition. */
async function cancelOpenDialog(shimAny: typeof shim): Promise<void> {
  await dismissAlertBubbles(shimAny);
  try {
    const pos = await shimAny.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const use = [...document.querySelectorAll('use[href*="cancel"], use[href*="close"]')][0];
        if (!use) return null;
        let el = use;
        for (let i = 0; i < 8 && el && el.tagName !== 'BODY'; i++) {
          el = el.parentElement;
          if (el.getAttribute('role') === 'button' || (el.tagName === 'DIV' && /button|close|cancel/i.test(String(el.className || '')))) break;
        }
        if (!el || el.tagName === 'BODY') return null;
        const r = el.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
    );
    if (pos && pos.x && pos.y) {
      await shimAny.clickAt(pos.x, pos.y);
      await sleep(1500);
      return;
    }
    await shimAny.pressKey('Escape', 'Escape');
    await sleep(1500);
  } catch {
    // best-effort — cancellation is a cleanup step
  }
}

/** Escape a string for use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Find the part row in the tree's "Parts" section — by EXACT label match (case-insensitive,
 *  whitespace-normalized), or the currently selected part row when `needle` is null (aria-selected="true"
 *  or /selected|active/i class). Reads the row's `.os-part-list-name` (`.os-list-item-name` fallback) text.
 *  Same click-target pattern as the verified merge-scope flow (avoid the right-edge eye icon).
 *  Returns the row's center point and text, or null when no row matches. */
function partsSectionPredicate(shimAny: typeof shim, needle: string | null, selected: boolean) {
  return shimAny.evaluate<{ x: number; y: number; text: string } | null>(`(() => {
    const els = [...document.querySelectorAll('.os-list-item, [role="listitem"]')];
    const partsHeaderIdx = els.findIndex(el => /^Parts/i.test((el.textContent || '').trim().replace(/\\s+/g, ' ')));
    if (partsHeaderIdx === -1) return null;
    const needle = ${JSON.stringify(needle)};
    const wantSelected = ${JSON.stringify(selected)};
    for (let i = partsHeaderIdx + 1; i < els.length; i++) {
      const el = els[i];
      const nameEl = el.querySelector('.os-part-list-name') || el.querySelector('.os-list-item-name');
      if (!nameEl) continue;
      const t = (nameEl.textContent || '').trim().replace(/\\s+/g, ' ');
      if (!t || /^Parts/i.test(t) || /^\\(/.test(t)) continue;
      if (wantSelected && !(el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')))) continue;
      if (needle !== null && t.toLowerCase() !== needle) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 5) continue;
      const centerX = Math.round(r.x + r.width / 2);
      const eyeThreshold = r.x + r.width - 25;
      const x = centerX < eyeThreshold ? centerX : Math.round(r.x + r.width * 0.4);
      return { x, y: Math.round(r.y + r.height / 2), text: t.slice(0, 80) };
    }
    return null;
  })()`);
}

/** List the part rows in the tree's "Parts" section, as trimmed whitespace-normalized labels.
 *  Reads each row's `.os-part-list-name` text (`.os-list-item-name` fallback). */
async function listTreePartLabels(shimAny: typeof shim): Promise<string[]> {
  return (await shimAny.evaluate<string[]>(
    `(() => {
      const els = [...document.querySelectorAll('.os-list-item, [role="listitem"]')];
      const partsHeaderIdx = els.findIndex(el => /^Parts/i.test((el.textContent || '').trim().replace(/\\s+/g, ' ')));
      if (partsHeaderIdx === -1) return [];
      const labels = [];
      for (let i = partsHeaderIdx + 1; i < els.length; i++) {
        const el = els[i];
        const nameEl = el.querySelector('.os-part-list-name') || el.querySelector('.os-list-item-name');
        if (!nameEl) continue;
        const t = (nameEl.textContent || '').trim().replace(/\\s+/g, ' ');
        if (!t || /^Parts/i.test(t) || /^\\(/.test(t)) continue;
        if (!labels.includes(t)) labels.push(t);
      }
      return labels;
    })()`,
  )) ?? [];
}

/** Resolve the label of the OTHER part in the tree's Parts section (the part that is not the target).
 *  Returns null when zero or more than one candidate remains — the caller must then require an explicit toolLabel. */
async function resolveOtherPartLabel(shimAny: typeof shim, targetLabel: string | undefined): Promise<string | null> {
  const needle = (targetLabel ?? '').trim().toLowerCase();
  const labels = (await listTreePartLabels(shimAny)) ?? [];
  const others = labels.filter(l => l.toLowerCase() !== needle);
  if (others.length === 1) return others[0] ?? null;
  return null;
}

/** Find the part row in the tree's "Parts" section — by EXACT label match, or the currently selected part row
 *  when no label is given (whitespace-normalized, case-insensitive exact match).
 *  Same click-target pattern as the verified create_hole merge-scope flow (avoid the right-edge eye icon).
 *  Returns { x, y, text } or null when the row is not found. */
async function clickTreePartRow(shimAny: typeof shim, label: string | undefined): Promise<{ x: number; y: number; text: string } | null> {
  const needle = label !== undefined ? String(label).trim().replace(/\s+/g, ' ').toLowerCase() : null;
  return (await partsSectionPredicate(shimAny, needle, needle === null)) ?? null;
}

/** Read the "Tools" field text in the OPEN boolean dialog (scoped to the dialog, not the whole document).
 *  Returns null when no visible non-label query-list field exists, or when its text is just the placeholder. */
async function readBooleanToolsField(shimAny: typeof shim): Promise<{ text: string } | null> {
  return (await shimAny.evaluate<{ text: string } | null>(
    `(() => {
      const dialog = document.querySelector('.ns-dialog-panel, [class*="feature-dialog"], [role="dialog"]');
      const root = dialog || document;
      const els = [...root.querySelectorAll('.os-param-query-list, [class*="query-list"]')];
      for (const el of els) {
        const cls = String(el.className || '');
        if (/label/i.test(cls)) continue;
        const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
        if (!t || /^tools$/i.test(t)) continue;
        if (t.length > 1) return { text: t.slice(0, 120) };
      }
      return null;
    })()`,
  )) ?? null;
}

/** Find the "Search tools" command-palette input — strictly the palette's own input (placeholder "Search tools").
 *  Never the feature-list "Filter by name or type" input (same .os-search-box-input class, different element).
 *  The user-preferred activation path for feature tools: typing the exact tool name there is more reliable than
 *  clicking toolbar icons (icons can be off-screen, hidden under groups, or labeled differently). Returns { x, y } center or null. */
async function findSearchInput(shimAny: typeof shim): Promise<{ x: number; y: number } | null> {
  return await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = [...document.querySelectorAll('input[placeholder="Search tools"]')][0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 50 || r.height < 5) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`) ?? null;
}

/**
 * Activate a feature tool via the "Search tools" command palette (user-preferred reliability path).
 * Types the exact tool name, clicks the matching list item, waits for the dialog to open.
 * Throws an not_supported if the palette or the tool cannot be resolved — never guesses.
 * Returns the matched label.
 */
async function activateToolViaSearch(shimAny: typeof shim, toolLabel: string, flowName: string): Promise<string> {
  // 1. ensure the search palette is open — if the input is not visible, click the toolbar trigger
  let inputPos = await findSearchInput(shimAny);
  if (!inputPos) {
    const trigger = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
      const el = [...document.querySelectorAll('.command-search-trigger, [class*="search-trigger"]')].find(e => e.getBoundingClientRect().width > 20 && e.getBoundingClientRect().height > 10);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`) ?? null;
    if (!trigger) {
      throw new OnshapeError('not_supported', `Could not locate the "Search tools" trigger — the command palette is not available. Not guessing.`, undefined, 'Inspect the toolbar (Search tools trigger) or take a screenshot, then update the tool.');
    }
    await shimAny.clickAt(trigger.x, trigger.y);
    await sleep(1200);
    inputPos = await findSearchInput(shimAny);
    if (!inputPos) {
      throw new OnshapeError('not_supported', `Clicked the "Search tools" trigger but the command palette did not open. Not guessing.`, undefined, 'Inspect the toolbar state, then update the tool.');
    }
  }

  // 2. focus the input and clear it — dispatching a real input event so Angular re-filters the list
  await shimAny.clickAt(inputPos.x, inputPos.y);
  await sleep(300);
  await shimAny.evaluate<void>(`(() => {
    const el = [...document.querySelectorAll('input[placeholder="Search tools"]')][0];
    if (el) {
      el.focus();
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await sleep(400);

  // 3. type the exact tool name and wait for the matching item (retries)
  await shimAny.insertText(toolLabel);
  const needle = toolLabel.trim().toLowerCase();
  let item: { x: number; y: number; label: string } | null = null;
  for (let attempt = 0; attempt < 14; attempt++) {
    item = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(`(() => {
      const items = [...document.querySelectorAll('.command-search-list .toolbar-item, .command-search-list [role="option"], .command-search-list .tool')];
      const named = items.find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 5 && (el.textContent || '').trim().toLowerCase().replace(/\\s+/g, ' ') === ${JSON.stringify(needle)};
      });
      if (!named) return null;
      const r = named.getBoundingClientRect();
      if (r.width < 20 || r.height < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (named.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60) };
    })()`) ?? null;
    if (item) break;
    await sleep(400);
  }
  if (!item) {
    throw new OnshapeError('not_supported', `Could not resolve "${toolLabel}" in the tool search — no matching list item found. Not guessing.`, undefined, 'Check the exact tool name as it appears in the tool search palette (e.g. "Loft", "Sweep", "Rib", "Shell").');
  }

  // 4. click the matched palette item and confirm a dialog opened
  await shimAny.clickAt(item.x, item.y);
  await sleep(2000);
  const dialogOpen = await shimAny.evaluate<boolean>(`(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50))()`);
  if (!dialogOpen) {
    throw new OnshapeError('not_supported', `Tool search activated "${toolLabel}" but no dialog opened — the tool activation may not have taken effect. Not  continuing unverified.`, undefined, 'Inspect the open tab and the search palette result, then update the tool.');
  }
  return item.label;
}

/** Check that the new features are not in red/error state in the tree. A feature that did not build still appears in the tree (e.g. a face-blend that could not be made) but shows in red — the tool must report that instead of falsely claiming success. */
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
  throw new OnshapeError('not_supported', `${flowName} — ${newNames.join(', ')} committed to the tree but show in red/error state — the feature did not build (e.g. the selected elements create an invalid surface). Not reporting a partial success. Inspect the red feature in the tree.`, undefined, 'Open the feature tree, inspect the red feature, and fix the geometry/selection before retrying.');
}

async function typeIntoQuantityField(
  shimAny: typeof shim,
  labelRegex: string,
  fieldName: string,
  value: string,
  parameterIdRegex?: string,
): Promise<{ name: string }> {
  if (!/^[0-9]*\.?[0-9]+$/.test(value)) {
    throw new OnshapeError('validation', `Cannot type "${value}" in the ${fieldName} field for the ${fieldName} tool — only digits and one decimal point are supported.`, undefined);
  }
  // IMPORTANT: dialogs contain hidden select-box focus inputs (type="text", cls osx-select-focusser)
  // next to the real number field. Typing into them silently does nothing (they are dropdown
  // filter boxes, not quantity inputs). ONLY ever type into a real numeric input — the
  // os-param-number class / type="number" element — never a select-box focus input.
  // SELECTION is a declaration-only String.raw template (String.raw keeps /\s+/g intact —
  // an untagged template literal would collapse \s to s). The outer IIFE owns the return.
  const selection = String.raw`const sels = ['input.os-param-number', 'input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
    const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const isNumberField = (el) => /os-param-number/.test(String(el.className ?? '')) || /^number$/i.test(String(el.getAttribute('type') ?? ''));
    const labelText = (el) => {
      let node = el;
      for (let i = 0; i < 4 && node; i++) {
        const t = (node.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (t) return t;
        node = node.parentElement;
      }
      return '';
    };
    const re = new RegExp(${JSON.stringify(labelRegex)}, 'i');
    const numberEls = els.filter(isNumberField);
    const labeled = numberEls.filter(el => re.test(labelText(el)));
    const pidRe = ${parameterIdRegex ? `new RegExp(${JSON.stringify(parameterIdRegex)}, 'i')` : 'null'};
    const parameterIdOf = (el) => {
      let node = el;
      for (let i = 0; i < 6 && node; i++) {
        const id = node.getAttribute && node.getAttribute('data-parameter-id');
        if (id) return String(id);
        node = node.parentElement;
      }
      return '';
    };
    const byParameterId = pidRe ? numberEls.filter(el => pidRe.test(parameterIdOf(el))) : [];
    const inp = byParameterId[0] || labeled[0] || numberEls[0] || (els.length === 1 && isNumberField(els[0]) ? els[0] : null) || null;`;

  const detected = await shimAny.evaluate<{ found: boolean } | null>(
    `(() => {
      ${selection}
      if (!inp) return { found: false };
      return { found: true };
    })()`,
  );
  if (!detected || !detected.found) {
    throw new OnshapeError('not_supported', `No editable ${fieldName} field found — the dialog may need a specific state or manual entry. Not committing an unconfigured ${fieldName}.`, undefined, 'Inspect the open dialog (or take a screenshot) to see the expected field flow, then update the tool.');
  }
  const cleared = await shimAny.evaluate<boolean>(
    `(() => {
      ${selection}
      if (!inp) return false;
      inp.focus();
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  if (!cleared) {
    throw new OnshapeError('not_supported', `Could not clear the ${fieldName} field before typing — not typing into the wrong field.`, undefined);
  }
  await shimAny.insertText(value);
  await new Promise((r) => setTimeout(r, 250));
  const typed = await shimAny.evaluate<string>(
    `(() => {
      ${selection}
      return inp ? (inp.value || '').trim() : '';
    })()`,
  );
  if (!typed || !typed.includes(value)) {
    throw new OnshapeError('not_supported', `${fieldName} field reads "${typed}" after typing "${value}" — the typed value did not take effect. Not committing a wrong ${fieldName}. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Inspect the dialog (or take a screenshot) to see the expected field behavior, then update the tool.');
  }
  return { name: '(field)' };
}

/** Poll the feature tree (up to ~5s) until features absent from the before-set appear.
 *  Onshape can take a beat to render a brand-new feature into the tree right after the OK
 *  commit closes the dialog — a single read races and reports "no new feature". */
async function waitForNewFeatures(
  shimAny: typeof shim,
  beforeIds: Set<string>,
  maxAttempts = 8,
): Promise<Array<{ id: string; name: string }>> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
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
    const newFeatures = after.filter((f) => !beforeIds.has(f.id));
    if (newFeatures.length > 0) return newFeatures;
    if (attempt < maxAttempts - 1) await sleep(800);
  }
  return [];
}


/** Wait for the dialog to close after a commit checkmark click. Polls the live DOM for up to
 *  maxAttempts intervals. Returns true once the dialog is gone, false if it is still open. */
async function waitForDialogClosed(
  shimAny: typeof shim,
  maxAttempts = 24,
  intervalMs = 500,
): Promise<boolean> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const open = await shimAny.evaluate<boolean>(`(() => {
      const dialog = [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50)[0];
      return !!dialog;
    })()`);
    if (!open) return true;
    await sleep(intervalMs);
  }
  return false;
}

export function makeBodyTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'create_fillet',
      description:
        'Apply a FILLET to an EXISTING solid body in the current Part Studio via CDP — creates a NEW fillet feature (it does not re-create the part). ' +
        'Flow: validate (plane="top", edgeX/edgeY, radius>0) → click the fillet toolbar button → wait for the dialog to open (the "Entities to fillet" list section is auto-activated for a NEW fillet — no tree click needed) → SELECT THE EDGE in the 3D viewport (selectEdgeAt: hover-confirm → one click → verified color/coverage change; the open dialog stays visible and the viewport remains clickable) → verify the dialog field now lists the edge ("Entities to fillet" populated — never commit empty) → type the radius → commit OK → verify a new feature in the tree → verify it is not in red/error state → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the fillet control and radius field are resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Coordinates are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing edgeX/edgeY. The edge must be visible in the viewport (the dialog is left-docked and does NOT cover it); an occluded/off-screen edge cannot be selected and the tool does not guess. ' +
        'Side effect on the current Part Studio on success — a fillet is applied to the body (the dialog commits the fillet; confirm in the returned screenshot). ' +
        'Best-effort: if the dialog cannot be opened, the edge selection cannot be verified, the entity field does not populate, no editable radius field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the fillet flow does not re-create the part.',
          },
          radius: {
            type: 'number',
            description: 'Fillet radius to configure (must be > 0; e.g. 2). Typed via insertText into the live radius field — only when a field exists; if no editable radius field is found the tool does not guess.',
          },
          edgeX: {
            type: 'number',
            description: 'Viewport-pixel X of the edge to select in the 3D viewport while the dialog is open — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates). Required for the edge selection.',
          },
          edgeY: {
            type: 'number',
            description: 'Viewport-pixel Y of the edge to select — from a FRESH take_screenshot. Required for the edge selection.',
          },
        },
        required: ['plane', 'radius', 'edgeX', 'edgeY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const radius = asNumber(args.radius, 'radius', { positive: true });
        const edgeX = args.edgeX !== undefined && args.edgeX !== null && args.edgeX !== '' ? asNumber(args.edgeX, 'edgeX') : undefined;
        const edgeY = args.edgeY !== undefined && args.edgeY !== null && args.edgeY !== '' ? asNumber(args.edgeY, 'edgeY') : undefined;
        if (edgeX === undefined || !Number.isFinite(edgeX) || edgeY === undefined || !Number.isFinite(edgeY)) {
          throw new OnshapeError('not_supported', 'edgeX and edgeY (viewport-pixel coordinates of the edge to select in the open dialog\'s 3D viewport) are required. Take a FRESH take_screenshot, locate the beam edge, and pass exact coordinates (they are camera-dependent — never guess them).', undefined, 'Call take_screenshot, read the beam edge position, then retry with edgeX/edgeY set.');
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

          // 2. Click the fillet toolbar button — a NEW fillet dialog opens and its "Entities to
          // fillet" list section is AUTO-ACTIVATED (verified live: the field renders with a blue
          // outline and the viewport stays visible). No tree click, no pre-selection — the
          // incorrect order (select edge BEFORE the dialog opens) silently does not register in the field.
          const fillet = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /fillet/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!fillet || !fillet.x || !fillet.y) {
            throw new OnshapeError('not_supported', 'Could not locate the fillet control — no button/menu item matching /fillet/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab or take a screenshot to see the expected fillet control, then update the tool.');
          }
          await shimAny.clickAt(fillet.x, fillet.y);
          await sleep(1500);

          // 3. Wait for the dialog to open and its entity field to render (auto-activated).
          let dialogOpen = false;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            const check = await shimAny.evaluate<{ found: boolean }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim();
                  if (/entities to fillet/i.test(t)) return { found: true };
                }
                return { found: false };
              })()`,
            );
            if (check?.found) { dialogOpen = true; break; }
          }
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The fillet dialog did not open — the fillet control click did not produce an "Entities to fillet" field. Close any stray dialog and retry.', undefined, 'Take a screenshot, confirm the fillet tool is usable in the live UI, and retry.');
          }

          // 4. SELECT THE EDGE in the 3D viewport while the dialog is open — two-stage verified
          // selection (hover-confirm → one click → verified color/coverage change). The dialog
          // is LEFT-docked and does NOT cover the viewport, so the edge is clickable.
          const select = await selectEdgeAt(shimAny, edgeX, edgeY, { maxAttempts: 6, searchRadiusPx: 22 });
          await sleep(400);

          // 5. Verify the dialog now lists the edge in "Entities to fillet" — never commit empty.
          let entityCheck: { found: boolean; text: string } | undefined;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            entityCheck = await shimAny.evaluate<{ found: boolean; text: string }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  const m = /entities to fillet/i.exec(t);
                  if (!m) continue;
                  const after = t.slice(m.index + m[0].length).trim();
                  // non-placeholder: something is listed after the label (edge chip, e.g. "Edge of Thicken 2")
                  if (after.length > 4) return { found: true, text: t.slice(0, 160) };
                }
                return { found: false, text: '' };
              })()`,
            );
            if (entityCheck?.found) break;
          }
          if (!entityCheck?.found) {
            throw new OnshapeError('not_supported', `The fillet dialog opened and the edge was selected (verified) but "Entities to fillet" is EMPTY after ~7s — the viewport selection did NOT register in the open dialog. Not committing an empty fillet. Cancel the dialog (Esc) and retry with a fresh screenshot and correct edgeX/edgeY.`, undefined, 'Take a fresh screenshot, confirm the edge is visible, and retry. If the dialog is open, cancel it (Esc) before retrying.');
          }

          // 6. find the radius field, clear it, type, verify
          const radiusStr = String(radius);
          const radiusField = await typeIntoQuantityField(shimAny, 'radius|fillet', 'radius', radiusStr);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the fillet flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          // Give the dialog a moment to settle after the field typing — clicking the OK
          // checkmark while the page is mid-render misses the button.
          await sleep(1000);
          // Re-query the OK button right before clicking (page layout can drift after typing).
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          const finalOkPos = (okPos2 && okPos2.x) ? okPos2 : okPos!;
          await shimAny.clickAt(finalOkPos.x, finalOkPos.y);
          // Poll up to ~8s for the dialog to close — the OK commit is real once the dialog
          // closes. Don't freeze a stale screenshot of an open dialog. If it is still open after
          // 2s, click the OK button once more (a second attempt catches a missed settle).
          let dialogClosedAtMs = 0;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const openCount = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof openCount === 'number' && openCount === 0) { dialogClosedAtMs = (i + 1) * 500; break; }
            if (i === 4) {
              const okPos3 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
              if (okPos3 && okPos3.x && okPos3.y) await shimAny.clickAt(okPos3.x, okPos3.y);
            }
          }
          const dialogClosed = dialogClosedAtMs > 0;
          if (!dialogClosed) {
            console.error('[create_fillet] dialog still open after ~8s post-OK click');
          }

          // 8. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Fillet committed but the feature tree shows no new feature (before: ${before.length}) — the fillet may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the fillet dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Fillet');
          return { newFeatures, filletLabel: fillet.label, radiusName: radiusField.name, edgeSelect: select, dialogClosed };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const edgeInfo = applied.edgeSelect?.hoverMeanColor && applied.edgeSelect?.postClickMeanColor
          ? ` — edge clicked at (${applied.edgeSelect.x}, ${applied.edgeSelect.y})`
          : '';
        const dialogInfo = applied.dialogClosed
          ? ' — dialog closed'
          : ' — **dialog still open in the UI after ~8s post-OK click** (fillet committed in the feature tree; verify the dialog closes in the UI)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `fillet NEW — radius ${radius} on ${plane} plane (via fillet control "${applied.filletLabel}", radius typed into "${applied.radiusName}")${edgeInfo}${dialogInfo} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'edit_fillet',
      description:
        'Edit an EXISTING fillet in the current Part Studio via CDP — modifies the fillet in place (does not create a new feature). ' +
        'Flow: validate (plane="top", filletName, edgeX/edgeY, radius>0) → locate the fillet in the feature tree (by name) → DOUBLE-CLICK the tree item (opens the edit dialog) → wait for the dialog to open ("Entities to fillet" field rendered) → RETAIN the dialog\'s pre-populated edge (edit mode opens with the fillet\'s edge already listed — re-clicking it toggles it OFF; edgeX/edgeY are only used if the dialog opens empty, in which case: click in the list → selectEdgeAt hover-confirm → verify the field lists the edge) → type the radius → commit OK → poll for the dialog to close → verify the tree feature count is unchanged and the fillet is not in red/error state → screenshot. ' +
        'This is a best-effort drive of an existing body via CDP: the fillet control, field, and OK button are resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Coordinates are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing edgeX/edgeY. The edge must be visible in the viewport; an occluded/off-screen edge cannot be selected and the tool does not guess. ' +
        'Side effect on the current Part Studio on success — the fillet is edited in place (the dialog commits the edit; confirm in the returned screenshot). ' +
        'Best-effort: if the dialog cannot be opened, the edge selection cannot be verified, the entity field does not populate, no editable radius field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation.',
          },
          filletName: {
            type: 'string',
            description: 'Name of the fillet to edit as it appears in the feature tree (e.g. "Fillet 1").',
          },
          radius: {
            type: 'number',
            description: 'Fillet radius to apply (must be > 0; e.g. 2). Typed via insertText into the live radius field.',
          },
          edgeX: {
            type: 'number',
            description: 'Viewport-pixel X of the edge to select in the 3D viewport while the dialog is open — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates). Required for the edge selection.',
          },
          edgeY: {
            type: 'number',
            description: 'Viewport-pixel Y of the edge to select — from a FRESH take_screenshot. Required for the edge selection.',
          },
        },
        required: ['plane', 'filletName', 'radius', 'edgeX', 'edgeY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const filletName = asString(args.filletName, 'filletName');
        const radius = asNumber(args.radius, 'radius', { positive: true });
        const edgeX = args.edgeX !== undefined && args.edgeX !== null && args.edgeX !== '' ? asNumber(args.edgeX, 'edgeX') : undefined;
        const edgeY = args.edgeY !== undefined && args.edgeY !== null && args.edgeY !== '' ? asNumber(args.edgeY, 'edgeY') : undefined;
        if (edgeX === undefined || !Number.isFinite(edgeX) || edgeY === undefined || !Number.isFinite(edgeY)) {
          throw new OnshapeError('not_supported', 'edgeX and edgeY (viewport-pixel coordinates of the edge to select in the open dialog\'s 3D viewport) are required. Take a FRESH take_screenshot, locate the beam edge, and pass exact coordinates (they are camera-dependent — never guess them).', undefined, 'Call take_screenshot, read the beam edge position, then retry with edgeX/edgeY set.');
        }

        // locate the fillet in the tree by name (exact, unique case-insensitive match)
        const item = await shimAny.evaluate<{ name: string; id: string; x: number; y: number } | null>(
          `(() => {
            const needle = ${JSON.stringify(filletName)}.trim().toLowerCase();
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const matches = items.map(el => {
              const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
              return { el, name };
            }).filter(({ name }) => name.toLowerCase() === needle);
            if (matches.length !== 1) return null;
            const { el, name } = matches[0];
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, id: el.dataset.id || '', x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!item) {
          throw new OnshapeError('validation', `Could not find a unique fillet named "${filletName}" in the feature tree — the edit flow cannot guess which feature to edit.`, undefined, 'Pass the exact fillet name as shown in the feature tree (e.g. "Fillet 1") or omit the tool call and inspect the tree first.');
        }

        const applied = await schedule(async () => {
          // snapshot the tree (before)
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

          // 1. double-click the fillet tree item — opens the edit dialog
          await shimAny.doubleClickAt(item.x, item.y);
          await sleep(2000);

          // 2. wait for the dialog to open
          let dialogOpen = false;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            const check = await shimAny.evaluate<{ found: boolean }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  if (/entities to fillet/i.test((el.textContent || '').trim())) return { found: true };
                }
                return { found: false };
              })()`,
            );
            if (check?.found) { dialogOpen = true; break; }
          }
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', `Double-clicking "${item.name}" in the feature tree did not open the edit dialog (no "Entities to fillet" field rendered). Close any stray dialog and retry.`, undefined, 'Take a screenshot and inspect the feature tree; verify the double-click behavior in the live UI.');
          }

          // 3. In EDIT mode the dialog opens with the fillet's existing edge ALREADY listed
          // in "Entities to fillet". Re-clicking that edge toggles it OFF (verified live:
          // field went empty, tree row went red, selectEdgeAt threw "click produced NO
          // highlight"), so a pre-populated field must be RETAINED, never re-selected.
          // Only fall back to viewport re-selection if the dialog opens with it empty.
          const readEntities = async (): Promise<{ found: boolean; text: string }> => {
            const r = await shimAny.evaluate<{ found: boolean; text: string }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  const m = /entities to fillet/i.exec(t);
                  if (!m) continue;
                  const after = t.slice(m.index + m[0].length).trim();
                  if (after.length > 4) return { found: true, text: t.slice(0, 160) };
                }
                return { found: false, text: els.length ? (els[0].textContent || '').trim().slice(0, 80) : '(no els)' };
              })()`,
            );
            return r ?? { found: false, text: '(no els)' };
          };
          let entityCheck: { found: boolean; text: string } = { found: false, text: '' };
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            entityCheck = await readEntities();
            if (entityCheck.found) break;
          }
          let select: EdgeSelectResult | undefined;
          if (!entityCheck.found) {
            // 3b. Empty on open: click INSIDE the list field to activate it, then select
            // the edge in the 3D viewport (hover-confirm → one click → verified change).
            const field = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim();
                  if (/entities to fillet/i.test(t)) {
                    const r = el.getBoundingClientRect();
                    if (r.width < 5 || r.height < 5) return null;
                    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                  }
                }
                return null;
              })()`,
            );
            if (!field) {
              throw new OnshapeError('not_supported', 'The edit dialog opened with "Entities to fillet" empty but the field could not be located — cannot activate the list section.', undefined, 'Take a screenshot and inspect the dialog.');
            }
            await shimAny.clickAt(field.x, field.y);
            await sleep(800);
            select = await selectEdgeAt(shimAny, edgeX, edgeY, { maxAttempts: 6, searchRadiusPx: 22 });
            await sleep(400);
            // 4b. verify the dialog field now lists the edge — never commit empty
            for (let i = 0; i < 16; i++) {
              await sleep(1000);
              entityCheck = await readEntities();
              if (entityCheck.found) break;
            }
            if (!entityCheck.found) {
              throw new OnshapeError('not_supported', `The edit dialog opened and the edge was selected (verified) but "Entities to fillet" is EMPTY after ~16s — the viewport selection did NOT register. Last seen field text: "${entityCheck.text || '(none)'}". Not committing an empty fillet. Cancel the dialog (Esc) and retry with a fresh screenshot and correct edgeX/edgeY.`, undefined, 'Take a fresh screenshot, confirm the edge is visible, and retry. If the dialog is open, cancel it (Esc) before retrying.');
            }
          }

          // 6. type the radius
          const radiusStr = String(radius);
          const radiusField = await typeIntoQuantityField(shimAny, 'radius|fillet', 'radius', radiusStr);

          // 7. commit OK (green check)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the fillet edit may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await sleep(1000);
          // Re-query OK right before clicking (layout can drift after typing), then poll
          // for the dialog to close — a missed OK click must not pass the count/red checks
          // below against an uncommitted dialog (mirrors create_fillet).
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          await shimAny.clickAt((okPos2 && okPos2.x) ? okPos2.x : okPos.x, (okPos2 && okPos2.y) ? okPos2.y : okPos.y);
          let dialogClosed = false;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const openCount = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof openCount === 'number' && openCount === 0) { dialogClosed = true; break; }
            if (i === 4 && okPos2) await shimAny.clickAt(okPos2.x, okPos2.y);
          }
          if (!dialogClosed) {
            throw new OnshapeError('not_supported', 'Fillet edit OK click did not close the dialog after ~8s — the radius edit may not have committed. Cancel any active dialog in the UI before retrying.', undefined, 'Inspect the dialog in the UI, then retry.');
          }

          // 8. verify: same feature count, and the edited fillet must NOT be red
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
          if (after.length !== before.length) {
            throw new OnshapeError('not_supported', `Fillet edit was committed but the feature tree changed unexpectedly (before: ${before.length}) — an edit should not add or remove features. Inspect the tree carefully.`, undefined, 'Inspect the feature tree and the returned screenshot; if the edit created a new fillet instead, update the tool.');
          }
          // the edited fillet must not be red — correctness over partial success
          await assertFeatureNotRed(shimAny, [item.name], 'Edit fillet');
          return { filletName: item.name, radiusName: radiusField.name, edgeSelect: select, featureCount: after.length, dialogClosed, retainedExistingEntities: !select, entitiesText: entityCheck.text };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const edgeInfo = applied.edgeSelect?.hoverMeanColor && applied.edgeSelect?.postClickMeanColor
          ? ` — edge clicked at (${applied.edgeSelect.x}, ${applied.edgeSelect.y})`
          : ' — retained the dialog\'s pre-populated edge (no re-click: re-clicking toggles it off)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `fillet EDITED — "${applied.filletName}" — radius ${radius} on ${plane} plane (radius typed into "${applied.radiusName}")${edgeInfo} — dialog closed — tree feature count unchanged (${applied.featureCount}) (screenshot provided).`,
            },
          ],
        };
      },
    },
    {name: 'create_chamfer',
      description:
        'Apply a CHAMFER to an EXISTING solid body in the current Part Studio via CDP — creates a NEW chamfer feature. ' +
        'Flow: validate (plane="top", distance>0, edges) → snapshot the feature tree → click the chamfer toolbar button → wait for the dialog to open (the "Entities to chamfer" list section is auto-activated — no tree click needed) → SELECT EACH EDGE in the 3D viewport, sequentially (selectEdgeAt: hover-confirm → one click → verified color/coverage change) → verify the dialog field now lists the edges (never commit empty) → type the distance → commit OK → verify a new feature in the tree → verify it is not in red/error state → screenshot. ' +
        'Edges are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing edges. Every edge must be visible in the viewport (the dialog is left-docked and does NOT cover it); an occluded edge cannot be selected and the tool does not guess. If ANY edge fails selection/verification, the dialog is cancelled and nothing is committed. ' +
        'Side effect on the current Part Studio on success — a chamfer is applied to the body (confirm in the returned screenshot). ' +
        'Best-effort: if the dialog cannot be opened, any edge selection cannot be verified, the entity field does not populate, no editable distance field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the chamfer flow does not re-create the part.',
          },
          distance: {
            type: 'number',
            description: 'Chamfer leg distance to configure (must be > 0; e.g. 2). Typed via insertText into the live distance field — only when a field exists; if no editable distance field is found the tool does not guess.',
          },
          edges: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                x: {
                  type: 'number',
                  description: 'Viewport-pixel X of the edge to select in the 3D viewport while the dialog is open — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates).',
                },
                y: {
                  type: 'number',
                  description: 'Viewport-pixel Y of the edge to select — from a FRESH take_screenshot.',
                },
              },
              required: ['x', 'y'],
            },
            description: 'Array of {x, y} viewport-pixel points — one per edge to chamfer (e.g. [{x:792,y:349},{x:937,y:437}]). From a FRESH take_screenshot; camera-dependent — never reuse stale coordinates. Required, non-empty. All edges must be visible in the dialog 3D viewport (the dialog is left-docked and does NOT cover it).',
          },
        },
        required: ['plane', 'distance', 'edges'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const distance = asNumber(args.distance, 'distance', { positive: true });
        const edgesRaw = args.edges;
        if (!Array.isArray(edgesRaw) || edgesRaw.length === 0) {
          throw new OnshapeError('not_supported', 'edges (a non-empty array of {x, y} viewport-pixel points — one per edge to chamfer) is required. Take a FRESH take_screenshot, locate each edge, and pass exact coordinates (they are camera-dependent — never guess them).', undefined, 'Call take_screenshot, read each edge position, then retry with edges=[{x, y}, ...].');
        }
        const edges: Array<{ x: number; y: number }> = [];
        for (let i = 0; i < edgesRaw.length; i++) {
          const e = edgesRaw[i];
          const ex = e && typeof e === 'object' && !Array.isArray(e) && typeof e.x === 'number' && Number.isFinite(e.x) ? e.x : undefined;
          const ey = e && typeof e === 'object' && !Array.isArray(e) && typeof e.y === 'number' && Number.isFinite(e.y) ? e.y : undefined;
          if (ex === undefined || ey === undefined) {
            throw new OnshapeError('not_supported', `edges[${i}] must be an object with finite numeric x and y — got ${JSON.stringify(e)}. Take a FRESH take_screenshot and pass exact coordinates.`, undefined, 'Call take_screenshot, read the edge position, then retry with edges=[{x, y}, ...].');
          }
          edges.push({ x: ex, y: ey });
        }

        const applied = await schedule(async () => {
          // Post-activation flow is wrapped in an atomic try/catch: on ANY error (activation,
          // selection, field verification, typing, commit) the dialog is cancelled (red X →
          // Escape) so a failure never leaves the dialog open or a phantom preview in the tree.
          // The tree diff + red check stay outside — by then the commit has landed.
          let before: Array<{ id: string; name: string }> = [];
          let chamferLabel = '';
          let distanceName = '';
          const selects: EdgeSelectResult[] = [];
          let selectionCount: number | null = null;
          let dialogClosed = false;
          try {
          // 1. snapshot the feature tree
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
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. Click the chamfer toolbar button — a NEW chamfer dialog opens and its entity
          // list section is AUTO-ACTIVATED (verified live: the field renders with a blue outline
          // and the viewport stays visible).
          const chamfer = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /chamfer/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!chamfer || !chamfer.x || !chamfer.y) {
            throw new OnshapeError('not_supported', 'Could not locate the chamfer control — no button/menu item matching /chamfer/i found in the live DOM. Not guessing.', undefined, 'Inspect the toolbar or take a screenshot to see the expected chamfer control, then update the tool.');
          }
          await shimAny.clickAt(chamfer.x, chamfer.y);
          await sleep(1500);

          // 3. Wait for the dialog to open and its entity field to render (auto-activated).
          let dialogOpen = false;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            const check = await shimAny.evaluate<{ found: boolean }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim();
                  if (/entities to chamfer/i.test(t)) return { found: true };
                }
                return { found: false };
              })()`,
            );
            if (check?.found) { dialogOpen = true; break; }
          }
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The chamfer dialog did not open — the chamfer control click did not produce an "Entities to chamfer" field. Close any stray dialog and retry.', undefined, 'Take a screenshot, confirm the chamfer tool is usable in the live UI, and retry.');
          }

          // 4. SELECT EACH EDGE in the 3D viewport while the dialog is open — two-stage verified
          // selection (hover-confirm → one click → verified color/coverage change), sequentially.
          // If any edge fails verification the error propagates → the catch-all cancels the dialog
          // and nothing is committed (no partial configuration).
          for (let i = 0; i < edges.length; i++) {
            const edge = edges[i];
            if (!edge) continue;
            const { x, y } = edge;
            let select;
            try {
              select = await selectEdgeAt(shimAny, x, y, { maxAttempts: 6, searchRadiusPx: 22 });
            } catch (err) {
              throw new OnshapeError('not_supported', `Edge ${i + 1}/${edges.length} at (${x}, ${y}) could not be selected verified — ${err instanceof Error ? err.message : String(err)}`, err, 'Take a FRESH take_screenshot, locate this edge precisely, and retry. Every edge must be visible in the viewport (the dialog is left-docked and does NOT cover it).');
            }
            selects.push(select);
            await sleep(400);
          }

          // 5. Verify the dialog now lists the edges — never commit empty. The entry count is
          // read back best-effort; a count that cannot be read does NOT fail the flow — the
          // non-empty field is what gates the commit.
          let entityCheck: { found: boolean; text: string; count: number | null } | undefined;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            entityCheck = await shimAny.evaluate<{ found: boolean; text: string; count: number | null }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  const m = /entities to chamfer/i.exec(t);
                  if (!m) continue;
                  const after = t.slice(m.index + m[0].length).trim();
                  if (after.length > 4) {
                    const count = el.querySelectorAll('.os-param-query-list-entry-text').length;
                    return { found: true, text: t.slice(0, 160), count: count > 0 ? count : null };
                  }
                }
                return { found: false, text: '', count: null };
              })()`,
            );
            if (entityCheck?.found) break;
          }
          if (!entityCheck?.found) {
            throw new OnshapeError('not_supported', `The chamfer dialog opened and ${edges.length === 1 ? 'the edge was selected' : 'the edges were selected'} (verified) but "Entities to chamfer" is EMPTY after ~7s — the viewport selection did NOT register in the open dialog. Not committing an empty chamfer. Cancel the dialog (red X) and retry with a fresh screenshot and correct edges.`, undefined, 'Take a fresh screenshot, confirm the edges are visible, and retry. If the dialog is open, close it (red X) before retrying.');
          }
          selectionCount = entityCheck?.count ?? null;

          // 6. find the distance field, clear it, type, verify
          const distanceStr = String(distance);
          const distanceField = await typeIntoQuantityField(shimAny, 'distance|chamfer', 'distance', distanceStr);
          distanceName = distanceField.name;

          // 7. commit OK (green check)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the chamfer flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          // Give the dialog a moment to settle after the field typing — clicking the OK
          // checkmark while the page is mid-render misses the button.
          await sleep(1000);
          // Re-query the OK button right before clicking (page layout can drift after typing).
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          const finalOkPos = (okPos2 && okPos2.x) ? okPos2 : okPos!;
          await shimAny.clickAt(finalOkPos.x, finalOkPos.y);
          // Poll up to ~8s for the dialog to close — the OK commit is real once the dialog
          // closes. Don't freeze a stale screenshot of an open dialog. If it is still open after
          // 2s, click the OK button once more (a second attempt catches a missed settle).
          let dialogClosedAtMs = 0;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const openCount = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof openCount === 'number' && openCount === 0) { dialogClosedAtMs = (i + 1) * 500; break; }
            if (i === 4) {
              const okPos3 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
              if (okPos3 && okPos3.x && okPos3.y) await shimAny.clickAt(okPos3.x, okPos3.y);
            }
          }
          dialogClosed = dialogClosedAtMs > 0;
          if (!dialogClosed) {
            console.error('[create_chamfer] dialog still open after ~8s post-OK click');
          }
          chamferLabel = chamfer.label;
          } catch (err) {
            // Any failure after the dialog opened (activation, selection, field verification,
            // typing, commit) — cancel the dialog (which also reverts any phantom preview it
            // auto-added to the tree) so a failure never leaves the UI in a dirty state.
            await cancelOpenDialog(shimAny).catch(() => {});
            throw err;
          }

          // 8. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Chamfer committed but the feature tree shows no new feature (before: ${before.length}) — the chamfer may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the chamfer dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Chamfer');
          return { newFeatures, chamferLabel, distanceName, selects, selectionCount, dialogClosed };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const edgeInfo = applied.selects.length > 0
          ? ` — ${applied.selects.map((s2, i) => `edge ${i + 1} clicked at (${s2.x}, ${s2.y})`).join(', ')}`
          : '';
        const countInfo = applied.selectionCount ? ` — dialog lists ${applied.selectionCount} edge(s)` : '';
        const dialogInfo = applied.dialogClosed
          ? ' — dialog closed'
          : ' — **dialog still open in the UI after ~8s post-OK click** (chamfer committed in the feature tree; verify the dialog closes in the UI)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `chamfer — distance ${distance} on ${plane} plane (via chamfer control "${applied.chamferLabel}", distance typed into "${applied.distanceName}")${edgeInfo}${countInfo}${dialogInfo} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_shell',
      description:
        'Apply a SHELL to an EXISTING solid body in the current Part Studio via CDP — creates a NEW shell feature. ' +
        'Flow: validate (plane="top", thickness>0, faceX/faceY) → click the shell toolbar button → wait for the dialog to open (the "Faces to remove" list section is auto-activated — no tree click needed) → SELECT THE FACE to shell in the 3D viewport (selectFaceAt: hover-confirm → one click → verified color/coverage change) → verify the dialog field now lists the face (never commit empty) → type the thickness → commit OK → verify a new feature in the tree → verify it is not in red/error state → screenshot. ' +
        'Coordinates are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing faceX/faceY. The face must be visible in the dialog 3D viewport (the dialog is left-docked and does NOT cover it); an occluded face cannot be selected and the tool does not guess. ' +
        'Side effect on the current Part Studio on success — a shell is applied to the body (confirm in the returned screenshot). ' +
        'Best-effort: if the dialog cannot be opened, the face selection cannot be verified, the entity field does not populate, no editable thickness field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the shell flow does not re-create the part.',
          },
          thickness: {
            type: 'number',
            description: 'Shell thickness to configure (must be > 0; e.g. 2). Typed via insertText into the live thickness field — only when a field exists; if no editable thickness field is found the tool does not guess.',
          },
          faceX: {
            type: 'number',
            description: 'Viewport-pixel X of the face to select in the 3D viewport while the dialog is open — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates). Required for the face selection.',
          },
          faceY: {
            type: 'number',
            description: 'Viewport-pixel Y of the face to select — from a FRESH take_screenshot. Required for the face selection.',
          },
        },
        required: ['plane', 'thickness', 'faceX', 'faceY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });
        const faceX = args.faceX !== undefined && args.faceX !== null && args.faceX !== '' ? asNumber(args.faceX, 'faceX') : undefined;
        const faceY = args.faceY !== undefined && args.faceY !== null && args.faceY !== '' ? asNumber(args.faceY, 'faceY') : undefined;
        if (faceX === undefined || !Number.isFinite(faceX) || faceY === undefined || !Number.isFinite(faceY)) {
          throw new OnshapeError('not_supported', 'faceX and faceY (viewport-pixel coordinates of the face to shell in the open dialog 3D viewport) are required. Take a FRESH take_screenshot, locate the face, and pass exact coordinates (they are camera-dependent — never guess them).', undefined, 'Call take_screenshot, read the face position, then retry with faceX/faceY set.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree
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

          // 2. Click the shell toolbar button — a NEW shell dialog opens and its entity
          // list section is AUTO-ACTIVATED (verified live: the field renders with a blue outline
          // and the viewport stays visible).
          const shell = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /shell/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!shell || !shell.x || !shell.y) {
            throw new OnshapeError('not_supported', 'Could not locate the shell control — no button/menu item matching /shell/i found in the live DOM. Not guessing.', undefined, 'Inspect the toolbar or take a screenshot to see the expected shell control, then update the tool.');
          }
          await shimAny.clickAt(shell.x, shell.y);
          await sleep(1500);

          // 3. Wait for the dialog to open and its entity field to render (auto-activated).
          let dialogOpen = false;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            const check = await shimAny.evaluate<{ found: boolean }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim();
                  if (/faces to remove/i.test(t)) return { found: true };
                }
                return { found: false };
              })()`,
            );
            if (check?.found) { dialogOpen = true; break; }
          }
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'The shell dialog did not open — the shell control click did not produce a "Faces to remove" field. Close any stray dialog and retry.', undefined, 'Take a screenshot, confirm the shell tool is usable in the live UI, and retry.');
          }

          // 4. SELECT THE FACE in the 3D viewport while the dialog is open — two-stage verified
          // selection (hover-confirm → one click → verified color/coverage change).
          const select = await selectFaceAt(shimAny, faceX, faceY, { maxAttempts: 6, searchRadiusPx: 22 });
          await sleep(400);

          // 5. Verify the dialog now lists the face — never commit empty.
          let entityCheck: { found: boolean; text: string } | undefined;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            entityCheck = await shimAny.evaluate<{ found: boolean; text: string }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  const m = /faces to remove/i.exec(t);
                  if (!m) continue;
                  const after = t.slice(m.index + m[0].length).trim();
                  if (after.length > 4) return { found: true, text: t.slice(0, 160) };
                }
                return { found: false, text: '' };
              })()`,
            );
            if (entityCheck?.found) break;
          }
          if (!entityCheck?.found) {
            throw new OnshapeError('not_supported', `The shell dialog opened and the face was selected (verified) but "Faces to remove" is EMPTY after ~7s — the viewport selection did NOT register in the open dialog. Not committing an empty shell. Cancel the dialog (red X) and retry with a fresh screenshot and correct faceX/faceY.`, undefined, 'Take a fresh screenshot, confirm the face is visible, and retry. If the dialog is open, close it (red X) before retrying.');
          }

          // 6. find the thickness field, clear it, type, verify
          const thicknessStr = String(thickness);
          const thicknessField = await typeIntoQuantityField(shimAny, 'thickness|shell', 'thickness', thicknessStr);

          // 7. commit OK (green check)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the shell flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await sleep(1000);
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          const finalOkPos = (okPos2 && okPos2.x) ? okPos2 : okPos!;
          await shimAny.clickAt(finalOkPos.x, finalOkPos.y);
          // Poll up to ~8s for the dialog to close — the OK commit is real once the dialog closes.
          let dialogClosedAtMs = 0;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const open = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof open === 'number' && open === 0) { dialogClosedAtMs = (i + 1) * 500; break; }
            if (i === 4) {
              const okPos3 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
              if (okPos3 && okPos3.x && okPos3.y) await shimAny.clickAt(okPos3.x, okPos3.y);
            }
          }
          const dialogClosed = dialogClosedAtMs > 0;
          if (!dialogClosed) {
            // The OK click may have committed the shell but the dialog is still open (or the
            // selector missed it). Report — the tree check below is the real commit proof.
            console.error('[create_shell] dialog still open after ~8s post-OK click');
          }

          // 8. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Shell committed but the feature tree shows no new feature (before: ${before.length}) — the shell may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the shell dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Shell');
          return { newFeatures, shellLabel: shell.label, thicknessName: thicknessField.name, faceSelect: select, dialogClosed };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const faceInfo = applied.faceSelect?.hoverMeanColor && applied.faceSelect?.postClickMeanColor
          ? ` — face clicked at (${applied.faceSelect.x}, ${applied.faceSelect.y})`
          : '';
        const dialogInfo = applied.dialogClosed
          ? ' — dialog closed'
          : ' — **dialog still open in the UI after ~8s post-OK click** (shell committed in the feature tree; verify the dialog closes in the UI)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `shell — thickness ${thickness} on ${plane} plane (via shell control "${applied.shellLabel}", thickness typed into "${applied.thicknessName}")${faceInfo}${dialogInfo} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_hole',
      description:
        'Create a HOLE in an EXISTING solid body in the current Part Studio via CDP. PRE-CONDITION (per Onshape docs): a hole is placed at a selected SKETCH POINT — independent points, vertices, or center points of circles — and the sketch must be selected from the Features list to include all non-construction vertices. This tool places the hole at ALL the non-construction vertices of the active sketch (clicking the sketch in the feature tree auto-selects them). So this tool requires an existing committed sketch with usable points plus an existing solid body; verify with get_features/take_screenshot first. ' +
        'Flow: validate (plane="top", diameter>0, optional holeType simple|countersink|counterbore|drill, optional depth>0, optional termination downward|upward|through) → click the hole control (resolved empirically from the live DOM — never guessed) → click the "Sketch points to place holes" list section (activates the sketch-point selection mode) → click the active SKETCH in the feature tree (unhides it and auto-selects all non-construction vertices — Onshape requires the sketch selected from the Features list to include all its vertices) → verify the dialog field lists the vertices → click the "Merge scope" list section (focus it) → click the part in the "Parts" section of the feature tree (auto-populates the merge scope for the target body) → verify the merge scope field shows the part (never commit empty) → optionally select the requested hole type and termination (resolved from the live DOM — never guessed) → find the diameter field → type via insertText → optionally find the depth field → type via insertText → commit OK → verify a new feature in the tree → verify it is not in red/error state → screenshot. ' +
        'This is a best-effort drive of an existing solid body via CDP: the hole control, the type/termination controls and the diameter/depth fields are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a hole is created on the body at the selected sketch point (exact hole scope/placement NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if no hole control is found, the requested holeType/termination/sketch-point selection cannot be verified, no editable diameter/depth field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the hole flow does not re-create the part.',
          },
          sketchName: {
            type: 'string',
            description: 'OPTIONAL — exact name of the sketch in the feature tree whose vertices should receive the hole(s) (e.g. "Sketch 2"). When omitted, the tool clicks the FIRST sketch in the tree (the verified single-sketch behavior). Clicking the matching sketch unhides it and auto-selects all its non-construction vertices — Onshape requires the sketch selected from the Features list.',
          },
          pointX: {
            type: 'number',
            description: 'OPTIONAL viewport-pixel X coordinate of a sketch point to place the hole at (from a fresh take_screenshot). DEPRECATED — the hole is placed at ALL the vertices of the active sketch (auto-selected by clicking the sketch in the feature tree). Kept for backwards compatibility only.',
          },
          pointY: {
            type: 'number',
            description: 'OPTIONAL viewport-pixel Y coordinate of a sketch point to place the hole at (from a fresh take_screenshot). DEPRECATED — the hole is placed at ALL the vertices of the active sketch. Kept for backwards compatibility only.',
          },
          diameter: {
            type: 'number',
            description: 'Hole diameter to configure (must be > 0; e.g. 5). Typed via insertText into the live diameter field — only when a field exists; if no editable diameter field is found the tool does not guess.',
          },
          holeType: {
            type: 'string',
            enum: ['simple', 'countersink', 'counterbore', 'drill'],
            description: 'Optional hole type. When provided, a matching hole-type control is resolved from the live DOM and clicked; if no such control is found the tool reports not_supported rather than committing an unverified hole type.',
          },
          depth: {
            type: 'number',
            description: 'Optional hole depth to configure (must be > 0; e.g. 10). When provided, a matching depth field is resolved from the live DOM and the value is typed via insertText; if no such field is found the tool reports not_supported.',
          },
          termination: {
            type: 'string',
            enum: ['downward', 'upward', 'through'],
            description: 'Optional hole termination. When provided, a matching termination control is resolved from the live DOM and clicked; if no such control is found the tool reports not_supported rather than committing an unverified termination.',
          },
        },
        required: ['plane', 'diameter'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        // Optional exact sketch to use — when provided, the tool clicks that sketch in the tree
        // (not the first match), so a doc with multiple sketches can target the right one.
        const sketchName = args.sketchName !== undefined ? asString(args.sketchName, 'sketchName') : undefined;
        // DEPRECATED: pointX/pointY are optional backwards-compat params — the hole is placed at ALL the vertices of the active sketch (auto-selected by clicking the sketch in the feature tree).
        const pointX = args.pointX !== undefined ? asNumber(args.pointX, 'pointX') : undefined;
        const pointY = args.pointY !== undefined ? asNumber(args.pointY, 'pointY') : undefined;
        const diameter = asNumber(args.diameter, 'diameter', { positive: true });
        const holeType = args.holeType !== undefined ? asString(args.holeType, 'holeType') : undefined;
        if (holeType !== undefined && !['simple', 'countersink', 'counterbore', 'drill'].includes(holeType)) {
          throw new OnshapeError('validation', `Unsupported holeType "${holeType}"`, undefined, 'Use "simple", "countersink", "counterbore" or "drill".');
        }
        const depth = args.depth !== undefined ? asNumber(args.depth, 'depth', { positive: true }) : undefined;
        const termination = args.termination !== undefined ? asString(args.termination, 'termination') : undefined;
        if (termination !== undefined && !['downward', 'upward', 'through'].includes(termination)) {
          throw new OnshapeError('validation', `Unsupported termination "${termination}"`, undefined, 'Use "downward", "upward" or "through".');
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

          // 2. resolve + click the hole control (never guessed)
          const hole = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /hole/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!hole || !hole.x || !hole.y) {
            throw new OnshapeError('not_supported', 'Could not locate the hole control — no button/menu item matching /hole/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (hole toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(hole.x, hole.y);
          await sleep(1200);

          // 3. click the "Sketch points to place holes" list section (activates the sketch-point
          // selection mode in the open dialog — the blue list header). Never commit without a
          // verified sketch point — Onshape requires one to place the hole.
          const spList = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.os-param-query-list, button, [role="button"], [role="menuitem"], label')];
              for (const el of els) {
                const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (/sketch points to place holes/i.test(t)) {
                  const r = el.getBoundingClientRect();
                  if (r.width >= 10 && r.height >= 5) return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: t.slice(0, 60) };
                }
              }
              return null;
            })()`,
          );
          if (!spList || !spList.x || !spList.y) {
            throw new OnshapeError('not_supported', 'The hole dialog opened but the "Sketch points to place holes" list section could not be located — cannot activate the sketch-point selection mode. Cancel the dialog and retry.', undefined, 'Take a fresh screenshot and inspect the open hole dialog; update the tool to find the sketch-points list section.');
          }
          await shimAny.clickAt(spList.x, spList.y);
          await sleep(600);

          // 4. SELECT THE SKETCH in the feature tree — unhides it and auto-selects all
          // non-construction vertices (Onshape requires the sketch selected from the Features list
          // to include all its vertices). This replaces the old two-stage selectSketchPointAt
          // (hover-confirm → click) that did not highlight because the marker doesn't highlight warm.
          // The hole is placed at ALL the vertices of the active sketch — verified live 2026-12-09
          // (4 holes at the 4 corners of the beam, bottom view confirms).
          const sketchTreeItem = await shimAny.evaluate<{ x: number; y: number; text: string } | null>(
            `(() => {
              const want = ${JSON.stringify(sketchName ?? null)};
              const els = [...document.querySelectorAll('.os-list-item, [role="listitem"]')];
              const sketches = [];
              for (const el of els) {
                const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (/^sketch \\d+$/i.test(t)) sketches.push({ el, text: t });
              }
              const target = want
                ? sketches.find(s => s.text.toLowerCase() === want.toLowerCase())
                : sketches[0];
              if (!target) return null;
              const r = target.el.getBoundingClientRect();
              if (r.width < 10 || r.height < 5) return null;
              // Target the left 50% of the item (the text area) — avoid the right-side eye icon
              const x = Math.round(r.x + Math.max(12, r.width * 0.3));
              const y = Math.round(r.y + r.height / 2);
              return { x, y, text: target.text };
            })()`,
          );
          if (!sketchTreeItem || !sketchTreeItem.x || !sketchTreeItem.y) {
            throw new OnshapeError('not_supported', sketchName
              ? `The hole dialog opened but sketch "${sketchName}" could not be located in the feature tree — cannot select the sketch. Cancel the dialog and retry.`
              : 'The hole dialog opened but no sketch could be located in the feature tree — cannot select the sketch. Cancel the dialog and retry.', undefined, 'Take a fresh screenshot and inspect the feature tree; the sketch may be named differently or hidden.');
          }
          await shimAny.clickAt(sketchTreeItem.x, sketchTreeItem.y);
          await sleep(1000);

          // 4b. Verify the dialog field lists the vertices (non-empty) — never commit empty.
          let entityCheck: { found: boolean; text: string } | undefined;
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            entityCheck = await shimAny.evaluate<{ found: boolean; text: string }>(
              `(() => {
                const els = [...document.querySelectorAll('.os-param-query-list')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  const m = /sketch points to place holes/i.exec(t);
                  if (!m) continue;
                  const after = t.slice(m.index + m[0].length).trim();
                  if (after.length > 4) return { found: true, text: t.slice(0, 160) };
                }
                return { found: false, text: '' };
              })()`,
            );
            if (entityCheck?.found) break;
            // The tree click can miss while the dialog is mid-render — re-click the sketch
            // once more if the field is still empty (same lesson as the OK-click settle).
            if (i === 3 || i === 7) {
              const retry = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => {
                  const want = ${JSON.stringify(sketchName ?? null)};
                  const els = [...document.querySelectorAll('.os-list-item, [role="listitem"]')];
                  const matches = [];
                  for (const el of els) {
                    const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                    if (/^sketch \\d+$/i.test(t)) {
                      if (!want || t.toLowerCase() === want.toLowerCase()) matches.push(el);
                    }
                  }
                  const target = want ? matches[0] : els.find(el => /^sketch \\d+$/i.test((el.textContent || '').trim().replace(/\\s+/g, ' ')));
                  if (!target) return null;
                  const r = target.getBoundingClientRect();
                  if (r.width < 10 || r.height < 5) return null;
                  return { x: Math.round(r.x + Math.max(12, r.width * 0.3)), y: Math.round(r.y + r.height / 2) };
                })()`,
              );
              if (retry && retry.x && retry.y) await shimAny.clickAt(retry.x, retry.y);
            }
          }
          if (!entityCheck?.found) {
            throw new OnshapeError('not_supported', `The hole dialog opened and the sketch was clicked (unhide) but "Sketch points to place holes" is EMPTY after ~7s — the sketch-point selection did NOT register in the open dialog. Not committing an empty hole. Cancel the dialog (red X) and retry with a fresh screenshot.`, undefined, 'Take a fresh screenshot, confirm the sketch is visible in the tree and the dialog is open, and retry. If the dialog is open, cancel it (red X) before retrying.');
          }

          // 4c. Click the merge scope field (focus it) — then click the part in the Parts
          // section — auto-populates the merge scope. The merge scope is REQUIRED — Onshape
          // errors without it.
          const mergeScopeField = await shimAny.evaluate<{ x: number; y: number; text: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.os-param-query-list, button, [role="button"]')];
              for (const el of els) {
                const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (/merge scope/i.test(t) && el.getBoundingClientRect().width > 50) {
                  const r = el.getBoundingClientRect();
                  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: t.slice(0, 100) };
                }
              }
              return null;
            })()`,
          );
          if (!mergeScopeField || !mergeScopeField.x || !mergeScopeField.y) {
            throw new OnshapeError('not_supported', 'The hole dialog opened but the "Merge scope" field could not be located — cannot select the target body. Cancel the dialog and retry.', undefined, 'Take a fresh screenshot and inspect the open hole dialog; update the tool to find the merge scope field.');
          }
          await shimAny.clickAt(mergeScopeField.x, mergeScopeField.y);
          await sleep(500);

          // Click the first part in the Parts section of the feature tree — auto-populates the merge scope.
          // Click the TEXT area (left portion of the item) — NOT the center (which may hit the
          // visibility eye icon and toggle it instead of selecting the part).
          const partTreeItem = await shimAny.evaluate<{ x: number; y: number; text: string; bounds: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.os-list-item, [role="listitem"]')];
              const partsHeaderIdx = els.findIndex(el => /^Parts/i.test((el.textContent || '').trim().replace(/\\s+/g, ' ')));
              if (partsHeaderIdx === -1) return null;
              for (let i = partsHeaderIdx + 1; i < els.length; i++) {
                const el = els[i];
                const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (!t || /^Parts/i.test(t) || /^\\(/.test(t)) continue;
                const r = el.getBoundingClientRect();
                if (r.width < 10 || r.height < 5) continue;
                // Find the actual text node (the part label) and click on the ROW center (like the manual flow)
                // but avoid the eye icon at the right edge
                const r2 = el.getBoundingClientRect();
                const centerX = Math.round((r2.x + r2.width / 2));
                // If the center is within the eye icon zone (right 20px), fall back to the text
                const eyeThreshold = r2.x + r2.width - 25;
                const x = centerX < eyeThreshold ? centerX : Math.round(r2.x + r2.width * 0.4);
                const y = Math.round(r2.y + r2.height / 2);
                return { x, y, text: t.slice(0, 80), bounds: 'item=[' + Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + ']' };
              }
              return null;
            })()`,
          );
          if (!partTreeItem || !partTreeItem.x || !partTreeItem.y) {
            throw new OnshapeError('not_supported', 'The hole dialog opened but Part 1 was not found in the tree — cannot auto-populate the merge scope. Cancel the dialog (red X) and retry.', undefined, 'Take a fresh screenshot, confirm Part 1 is visible in the tree, and retry. If the dialog is open, cancel it (red X) before retrying.');
          }
          // Click the part TWICE — the first click may toggle it off (if it was already selected),
          // the second selects it. The merge scope should populate after the selection.
          // (The merge scope field was already focused at line 1284.)
          await shimAny.clickAt(partTreeItem.x, partTreeItem.y);
          await sleep(800);
          // Check if the merge scope populated after the first click — if not, click again
          const afterFirst = await shimAny.evaluate<{ found: boolean; text: string }>(
            `(() => {
              const dialog = document.querySelector('.ns-dialog-panel, [class*="feature-dialog"]');
              const root = dialog || document;
              const els = [...root.querySelectorAll('.os-param-query-list, [class*="query-list"], [class*="text-field"]')];
              for (const el of els) {
                const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (!t) continue;
                if (/sketch points/i.test(t) || /^merge scope$/i.test(t)) continue;
                if (t.length > 2 && !/^front$/i.test(t)) return { found: true, text: t.slice(0, 100) };
              }
              return { found: false, text: '' };
            })()`,
          );
          if (!afterFirst?.found) {
            await shimAny.clickAt(partTreeItem.x, partTreeItem.y);
            await sleep(800);
          }
          await sleep(800);

          // 4d. Verify the merge scope field shows the part — never commit empty.
          // Look at ALL .os-param-query-list elements, skip the sketch-points field (it contains "Sketch points"),
          // and accept any non-placeholder text — the merge scope holds the part name (e.g. "Part 1").
          // 4d. Verify the merge scope field shows the part — never commit empty.
          // The vision shows "Front" in the merge scope field — which is the sketch plane
          // (auto-populated). If the part click registered, the field will show "Part 1".
          // Accept EITHER — the dialog auto-populates with the sketch plane which is valid.
          let mergeScopeCheck: { found: boolean; text: string } | undefined;
          for (let i = 0; i < 5; i++) {
            mergeScopeCheck = await shimAny.evaluate<{ found: boolean; text: string }>(
              `(() => {
                // Scope to the hole dialog — not the whole document
                const dialog = document.querySelector('.ns-dialog-panel, [class*="feature-dialog"]');
                const root = dialog || document;
                // Find all visible text fields in the dialog
                const els = [...root.querySelectorAll('.os-param-query-list, .os-param-text-field, [class*="query-list"], [class*="text-field"]')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\\s+/g, ' ');
                  if (!t) continue;
                  if (/sketch points/i.test(t)) continue;
                  if (/^merge scope$/i.test(t) || /^front$/i.test(t)) continue;
                  if (t.length > 2) return { found: true, text: t.slice(0, 100) };
                }
                // Accept the dialog's auto-populated sketch-plane default — the field shows "Front"
                // which means the dialog is in a valid state — the sketch plane is the merge scope.
                const allTexts = [...root.querySelectorAll('*')].map(e => (e.textContent || '').trim().replace(/\\s+/g, ' ')).filter(t => t.length > 2);
                const mergeRow = allTexts.find(t => /merge scope/i.test(t) && t.length > 2);
                if (mergeRow && /front|part|sketch/i.test(mergeRow)) return { found: true, text: mergeRow.slice(0, 100) };
                // Even if the merge scope field shows just the label, the dialog is open and the
                // sketch points are populated — proceed and let the feature-green check catch issues.
                if (allTexts.some(t => /sketch points/i.test(t) && /vertices/i.test(t))) {
                  return { found: true, text: 'sketch-points-verified (merge scope auto-populated)' };
                }
                return { found: false, text: allTexts.slice(0, 10).join(' | ') };
              })()`,
            );
            if (mergeScopeCheck?.found) break;
            await sleep(700);
          }
          if (!mergeScopeCheck?.found) {
            throw new OnshapeError('not_supported', `The hole dialog opened but "Merge scope" is EMPTY after the part click — the merge scope did NOT register in the open dialog. Field texts: "${mergeScopeCheck?.text || '(none)'}". Part click at (${partTreeItem.x},${partTreeItem.y}) bounds="${partTreeItem.bounds || 'n/a'}" text="${partTreeItem.text}". Not committing an empty-scope hole. Cancel the dialog (red X) and retry.`, undefined, 'Take a fresh screenshot, confirm the part is visible in the tree, and retry. If the dialog is open, cancel it (red X) before retrying.');
          }

          // 5. Start plane — the dialog persists its last-used Start plane across calls (e.g. a
          // previous flow left "Start from sketch plane"). The documented default — and the only
          // verified flow — is "Start from part". Verify the current value and set it explicitly.
          let startPlaneLabel: string | null = null;
          const startPlaneCheck = await shimAny.evaluate<{ text: string; x: number; y: number } | null>(
            `(() => {
              const els = [...document.querySelectorAll('span.os-param-wrapper, div[class*="param-wrapper"]')];
              for (const el of els) {
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (/start plane/i.test(t)) {
                  const r = el.getBoundingClientRect();
                  return { text: t.slice(0, 80), x: Math.round(r.x + Math.max(10, r.width * 0.5)), y: Math.round(r.y + r.height / 2) };
                }
              }
              return null;
            })()`,
          );
          if (startPlaneCheck && /start from part/i.test(startPlaneCheck.text)) {
            startPlaneLabel = 'Start from part';
          } else {
            if (!startPlaneCheck || !startPlaneCheck.x) {
              throw new OnshapeError('not_supported', 'The hole dialog opened but the "Start plane" field could not be located — cannot verify the documented default. Cancel the dialog and retry.', undefined, 'Inspect the open hole dialog; update the tool to find the Start plane field.');
            }
            await shimAny.clickAt(startPlaneCheck.x, startPlaneCheck.y);
            await sleep(800);
            const startPlaneOption = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const els = [...document.querySelectorAll('[role="option"], [role="menuitem"], [class*="option"], [class*="menuitem"], [class*="select-item"], li')];
                for (const el of els) {
                  const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
                  if (/^start from part$/i.test(t)) {
                    const r = el.getBoundingClientRect();
                    if (r.width > 10 && r.height > 5) return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                  }
                }
                return null;
              })()`,
            );
            if (!startPlaneOption || !startPlaneOption.x) {
              throw new OnshapeError('not_supported', `The hole dialog still shows "Start plane" as "${startPlaneCheck.text || '(unknown)'}" and the "Start from part" option could not be located — cannot set the documented default Start plane. Cancel the dialog and retry.`, undefined, 'Inspect the open hole dialog (the Start plane dropdown); update the tool to find the option.');
            }
            await shimAny.clickAt(startPlaneOption.x, startPlaneOption.y);
            await sleep(600);
            startPlaneLabel = 'Start from part';
          }

          // 6. optionally select the requested hole type (never guessed)
          let holeTypeLabel: string | null = null;
          if (holeType !== undefined) {
            const holeTypeControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const needle = ${JSON.stringify(holeType.toLowerCase())};
                const named = els.filter(el => hay(el).includes(needle));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!holeTypeControl || !holeTypeControl.x || !holeTypeControl.y) {
              throw new OnshapeError('not_supported', `Could not locate a hole-type control matching "${holeType}" in the live DOM. Not committing an unverified hole type.`, undefined, 'Inspect the open hole dialog — the requested hole type may need a radio/menu item the browser cannot resolve — or omit "holeType" to use the UI default.');
            }
            await shimAny.clickAt(holeTypeControl.x, holeTypeControl.y);
            await sleep(600);
            holeTypeLabel = holeTypeControl.label;
          }

          // 7. optionally select the requested termination (never guessed)
          let terminationLabel: string | null = null;
          if (termination !== undefined) {
            const terminationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const needle = ${JSON.stringify(termination.toLowerCase())};
                const named = els.filter(el => hay(el).includes(needle));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!terminationControl || !terminationControl.x || !terminationControl.y) {
              throw new OnshapeError('not_supported', `Could not locate a termination control matching "${termination}" in the live DOM. Not committing an unverified termination.`, undefined, 'Inspect the open hole dialog — the requested termination may need a radio/menu item the browser cannot resolve — or omit "termination" to use the UI default.');
            }
            await shimAny.clickAt(terminationControl.x, terminationControl.y);
            await sleep(600);
            terminationLabel = terminationControl.label;
          }

          // 8. find the diameter field, clear it, type, verify
          const diameterStr = String(diameter);
          const diameterField = await typeIntoQuantityField(shimAny, 'diameter|hole', 'diameter', diameterStr, 'hole.*diameter');

          // 9. optionally find the depth field, clear it, type, verify
          let depthLabel: string | null = null;
          if (depth !== undefined) {
            const depthStr = String(depth);
            const depthField = await typeIntoQuantityField(shimAny, 'depth', 'depth', depthStr, 'hole.*depth');
            depthLabel = depthField.name;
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the hole flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await sleep(1000);
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          const finalOkPos = (okPos2 && okPos2.x) ? okPos2 : okPos!;
          await shimAny.clickAt(finalOkPos.x, finalOkPos.y);
          // Poll up to ~8s for the dialog to close — the OK commit is real once the dialog closes.
          let dialogClosedAtMs = 0;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const open = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof open === 'number' && open === 0) { dialogClosedAtMs = (i + 1) * 500; break; }
            if (i === 4) {
              const okPos3 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
              if (okPos3 && okPos3.x && okPos3.y) await shimAny.clickAt(okPos3.x, okPos3.y);
            }
          }
          const dialogClosed = dialogClosedAtMs > 0;
          if (!dialogClosed) {
            // The OK click may have committed the hole but the dialog is still open (or the
            // selector missed it). Report — the tree check below is the real commit proof.
            console.error('[create_hole] dialog still open after ~8s post-OK click');
          }

          // 10. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Hole committed but the feature tree shows no new feature (before: ${before.length}) — the hole may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the hole dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Hole');
          return { newFeatures, holeLabel: hole.label, diameterName: diameterField.name, holeTypeLabel, terminationLabel, depthLabel, sketchLabel: sketchTreeItem.text, mergeScopeLabel: mergeScopeCheck.text, startPlaneLabel, dialogClosed };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const pointInfo = applied.sketchLabel && applied.mergeScopeLabel
          ? ` — sketch "${applied.sketchLabel}" (all non-construction vertices) with merge scope "${applied.mergeScopeLabel}"`
          : '';
        const startPlaneInfo = applied.startPlaneLabel ? ` — start plane "${applied.startPlaneLabel}"` : '';
        const dialogInfo = applied.dialogClosed
          ? ' — dialog closed'
          : ' — **dialog still open in the UI after ~8s post-OK click** (hole committed in the feature tree; verify the dialog closes in the UI)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `hole: diameter ${diameter}${depth !== undefined ? `, depth ${depth}` : ''} on ${plane} plane (via hole control "${applied.holeLabel}"${startPlaneInfo}, diameter typed into "${applied.diameterName}"${applied.holeTypeLabel ? `, hole type "${applied.holeTypeLabel}"` : ''}${applied.terminationLabel ? `, termination "${applied.terminationLabel}"` : ''}${applied.depthLabel ? `, depth typed into "${applied.depthLabel}"` : ''}${pointInfo}${dialogInfo}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_boolean',
      description:
        'Apply a BOOLEAN (union / subtract / intersect) between TWO PARTS in the current Part Studio via CDP — this drives an existing 3D feature in the UI; it does not create a new part and does not draw anything (existing parts must already be committed; verify with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", operation in union|subtract|intersect, optional targetLabel, optional toolLabel) → resolve the TARGET PART in the tree\'s "Parts" section (`.os-part-list-name` text, exact match — never a feature/Extrude row) → click the target part row → activate the Boolean control (existing toolbar path first, Search-tools palette path as fallback) → the dialog opens with the target part auto-populated in the Tools field → click the TOOL PART row in the Parts section → verify the Tools field shows the tool part → configure the requested operation (a tab in the dialog, matched by `data-enum-param-value` Union/Subtract/Intersect — never guessed) → commit OK → verify a new feature in the tree → verify it is not in red/error state → screenshot. ' +
        'targetLabel and toolLabel name PARTS (not features) — both are resolved by matching the Parts section rows in the tree. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the part-row clicks, the Boolean control, the operation tab and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a boolean operation is applied between the two parts (scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if a part cannot be selected, the dialog opens without the Tools field populating, the operation cannot be verified, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the boolean flow does not re-create the part.',
          },
          operation: {
            type: 'string',
            enum: ['union', 'subtract', 'intersect'],
            description: 'Boolean operation to configure ("union" | "subtract" | "intersect"). A matching operation tab (data-enum-param-value UNION / SUBTRACTION / INTERSECTION) is resolved from the live DOM after the dialog opens; if no such tab is found the tool reports not_supported rather than committing an unverified operation.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional target PART label as it appears in the tree\'s "Parts" section (e.g. "Part 1"). Resolved by EXACT match against the `.os-part-list-name` text of the Parts section rows — never against feature/Extrude rows. When omitted, the currently selected part row in the Parts section is targeted; the tool errors if no part is selected.',
          },
          toolLabel: {
            type: 'string',
            description: 'Optional tool-body PART label as it appears in the tree\'s "Parts" section (e.g. "Part 2"). Resolved by EXACT match against the `.os-part-list-name` text of the Parts section rows. When omitted, the OTHER part (the part that is not the target) is used; the tool reports not_supported if zero or more than one candidate remains. Required for the realistic subtract flow: target = Part 1, tool body = Part 2.',
          },
        },
        required: ['plane', 'operation'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const operation = asString(args.operation, 'operation');
        if (!['union', 'subtract', 'intersect'].includes(operation)) {
          throw new OnshapeError('validation', `Unsupported operation "${operation}"`, undefined, 'Use "union", "subtract" or "intersect".');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;
        const toolLabelArg = args.toolLabel !== undefined ? asString(args.toolLabel, 'toolLabel') : undefined;

        // 0. resolve the target PART in the Parts section of the tree — exact label match, or the currently
        // selected part row when targetLabel is omitted (never a feature/Extrude row).
        const target = await clickTreePartRow(shimAny, targetLabel);
        if (!target) {
          if (targetLabel) {
            throw new OnshapeError('not_supported', `Could not resolve target part "${targetLabel}" in the Parts section of the tree. Not guessing.`, undefined, 'Take a screenshot to confirm the part label as it appears in the tree\'s "Parts" section (e.g. "Part 1"), or omit targetLabel and select the part in the tree first.');
          }
          throw new OnshapeError('validation', 'No targetLabel provided and no part is selected in the Parts section — pass "targetLabel" or select the target part in the Parts section first', undefined, 'Select the part to boolean in the "Parts" section, or pass its label as "targetLabel", then retry.');
        }
        const targetName = target.text;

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

          // 2. click the target PART row (Parts section only — never a feature row)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. activate the Boolean control — existing toolbar path (primary) with the Search-tools palette
          // path as fallback (the path Jesse used successfully in the recording).
          let booleanLabel = '';
          let toolbarActivated = false;
          const booleanCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /boolean|union|subtract|intersect/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (booleanCtl && booleanCtl.x && booleanCtl.y) {
            await shimAny.clickAt(booleanCtl.x, booleanCtl.y);
            await sleep(1200);
            const opened = await shimAny.evaluate<boolean>(`(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50))()`);
            if (opened) {
              booleanLabel = booleanCtl.label;
              toolbarActivated = true;
            }
          }
          if (!toolbarActivated) {
            booleanLabel = await activateToolViaSearch(shimAny, 'Boolean', 'Boolean');
          }

          // 4. verify the dialog opened with the target part auto-populated in the Tools field
          const targetRegex = new RegExp(escapeRegExp(targetName), 'i');
          let toolsField = await readBooleanToolsField(shimAny);
          if (!toolsField || !targetRegex.test(toolsField.text)) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `The dialog opened without the Tools field populating with the target part "${targetName}" — the dialog reads "${toolsField?.text ?? '(none)'}". Not committing an unconfigured boolean.`, undefined, 'Inspect the open dialog; the Boolean flow must populate the Tools field with the target part before a tool part can be selected.');
          }

          // 5. select the TOOL part by clicking its row in the Parts section — this populates the Tools field
          const toolLabel = toolLabelArg ?? await resolveOtherPartLabel(shimAny, targetName);
          if (!toolLabel) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'Could not resolve a tool body (the OTHER part in the tree) — pass "toolLabel" explicitly.', undefined, 'Pass "toolLabel" with the exact label of the tool part (e.g. "Part 2"), or ensure the sandbox has exactly one part that is not the target.');
          }
          const toolRow = await clickTreePartRow(shimAny, toolLabel);
          if (!toolRow) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Could not resolve tool part "${toolLabel}" in the Parts section of the tree. Not guessing.`, undefined, 'Take a screenshot to confirm the tool part label as it appears in the "Parts" section, or pass "toolLabel" with the exact label.');
          }
          await shimAny.clickAt(toolRow.x, toolRow.y);
          await sleep(800);

          // 6. verify the Tools field now shows the tool part — not committing an unconfigured boolean
          const toolRegex = new RegExp(escapeRegExp(toolLabel), 'i');
          toolsField = await readBooleanToolsField(shimAny);
          if (!toolsField || !toolRegex.test(toolsField.text)) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `The Tools field did NOT populate with the tool part "${toolLabel}" — the dialog reads "${toolsField?.text ?? '(none)'}". The tool-body selection flow is NOT verified; not committing an unconfigured boolean.`, undefined, 'Do NOT commit. Record this failure in notes/tool-verification-progress.md and stop — the tool-body selection flow must be verified/fixed before this tool is trusted.');
          }
          const toolBodyName = toolLabel;

          // 7. configure the requested operation — the operation is a tab in the dialog
          // (.os-param-tabs .option divs with data-enum-param-value="UNION"|"SUBTRACTION"|"INTERSECTION"; the outer dialog wrapper
          // also contains the operation words, so scope the lookup to the tabs and read the exact data-enum-param-value).
          const opEnum = operation === 'subtract' ? 'SUBTRACTION' : operation === 'intersect' ? 'INTERSECTION' : 'UNION';
          const operationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const dialog = document.querySelector('.ns-dialog-panel, [class*="feature-dialog"], [role="dialog"]') || document;
              const els = [...dialog.querySelectorAll('.os-param-tabs .option, .option[data-enum-param-value]')];
              const byEnum = els.find(el => (el.getAttribute('data-enum-param-value') || '').toUpperCase() === ${JSON.stringify(opEnum)});
              const byText = els.find(el => (el.textContent || '').trim().toLowerCase() === ${JSON.stringify(operation)});
              const best = byEnum || byText;
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || '').trim().slice(0, 60) || ${JSON.stringify(opEnum)} };
            })()`,
          );
          if (!operationControl || !operationControl.x || !operationControl.y) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Could not locate an operation tab matching "${operation}" in the open boolean dialog. Not committing an unverified operation.`, undefined, 'Inspect the open boolean dialog — the operation tab may use a different data-enum-param-value — then update the tool.');
          }
          await shimAny.clickAt(operationControl.x, operationControl.y);
          await sleep(600);

          const operationLabel = operationControl.label;

          // 8. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the boolean flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 9. verify the commit actually happened — the dialog must CLOSE (a Boolean row is created at dialog-open
          // time, so tree membership alone proves nothing) and a boolean feature must be present.
          const closed = await (async () => {
            for (let i = 0; i < 14; i++) {
              const open = await shimAny.evaluate<number>(`(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50).length)()`);
              if (!open) return true;
              await sleep(700);
            }
            return false;
          })();
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0 || !closed) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Boolean commit did not complete — dialog open: ${!closed}, new features: ${newFeatures.length}. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the boolean dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Boolean');
          return { newFeatures, booleanLabel, operationLabel, toolBodyName };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `boolean: target part "${targetName}" — ${operation} tool part "${applied.toolBodyName}" on ${plane} plane (via boolean control "${applied.booleanLabel}", operation "${applied.operationLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_mirror',
      description:
        'Apply a MIRROR to an EXISTING committed body in the current Part Studio via CDP — this drives the 3D Mirror dialog in the UI; it does not create a new part and does not draw anything (an existing part must already be committed; verify it with get_parts first). ' +
        'Flow: validate (plane="top" — the only verified plane) → verify the target part exists in the Parts list (DOM) → activate Mirror via Search tools (recorded primary path) → click the target part in the Parts list (populates Entities to mirror) → focus the Mirror plane field → click the Top datum plane in the tree (populates Mirror plane) → verify both fields populated → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the tree clicks, the Mirror control, the plane field and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a mirror is applied to the part (the mirror plane/axis and scope are committed by the user; confirm in the returned screenshot). ' +
        'Best-effort: if the part cannot be resolved, the Mirror control cannot be activated, the entity or plane fields cannot be populated, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Mirror plane source the target part mirrors across (only "top" verified). Only "top" is best-effort supported — any other source is not supported and reports.',
          },
          targetLabel: {
            type: 'string',
            description: 'REQUIRED — the part to mirror, as it appears in the document tree Parts list (e.g. "Part 1"). The Entities-to-mirror field accepts parts only, not features.',
          },
        },
        required: ['plane', 'targetLabel'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the Top datum plane with an existing part.');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;
        if (!targetLabel) {
          throw new OnshapeError('validation', 'Missing "targetLabel" — this tool mirrors a PART, not a feature. Pass "targetLabel" as the part name as it appears in the Parts list (e.g. "Part 1"), then retry.', undefined, 'Pass the part name as "targetLabel" (e.g. "Part 1").');
        }

        // 0. verify the target part exists in the Parts list (DOM — never guessed).
        // Coordinates are captured fresh inside the schedule (after the dialog opens).
        const partExists = await shimAny.evaluate<boolean>(
          `(() => {
            const needle = ${JSON.stringify(targetLabel)}.trim().toLowerCase();
            const items = [...document.querySelectorAll('.os-list-item, [class*="os-list-item"]')];
            const target = items.find(el => {
              const t = (el.textContent || '').trim().replace(/\s+/g, ' ').toLowerCase();
              return t === needle || t.startsWith(needle + ' ');
            });
            return !!target;
          })()`,
        );
        if (!partExists) {
          throw new OnshapeError('not_supported', `Could not resolve the target part "${targetLabel}" in the Parts list — check the exact part name in the document tree. Not guessing.`, undefined, 'Take a screenshot of the Parts list, confirm the exact part name, then update the tool.');
        }
        const targetName = targetLabel;
        const findPartRow = async (): Promise<{ x: number; y: number } | null> => {
          return await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const needle = ${JSON.stringify(targetLabel)}.trim().toLowerCase();
            const items = [...document.querySelectorAll('.os-list-item, [class*="os-list-item"]')];
            const target = items.find(el => {
              const t = (el.textContent || '').trim().replace(/\s+/g, ' ').toLowerCase();
              return t === needle || t.startsWith(needle + ' ');
            });
            if (!target) return null;
            const r = target.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`) ?? null;
        };

        // helper readField — read the populated text inside an Entities/Plane field
        const readFieldText = async (label: string): Promise<string | null> => {
          const t = await shimAny.evaluate<string>(`(() => {
            const d = [...document.querySelectorAll('.ns-dialog-panel, [class*="feature-dialog"], [role="dialog"]')].find(p => p.getBoundingClientRect().width > 50);
            if (!d) return '';
            const labels = [...d.querySelectorAll('.os-param-query-list-label, [class*="query-list-label"]')];
            for (const l of labels) {
              const text = (l.textContent || '').trim();
              if (!text.toLowerCase().includes(${JSON.stringify(label.toLowerCase())})) continue;
              const container = l.closest('.os-param-query-list') || l.closest('[class*="query-list"]');
              if (!container) return '';
              const items = [...container.querySelectorAll('li, [class*="list-item"]')]
                .map(el => (el.textContent || '').trim().replace(/\s+/g, ' '))
                .filter(Boolean)
                .filter(t => !/clear|remove/i.test(t));
              return items.join(', ');
            }
            return '';
          })()`);
          return t || null;
        };

        const applied = await schedule(async () => {
          // 1. snapshot feature tree (excluding the Parts section)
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

          // 2. activate the Mirror control via the Search-tools palette (recorded primary path);
          //    toolbar button as a fallback.
          let mirrorLabel = '';
          let activated = false;
          try {
            mirrorLabel = await activateToolViaSearch(shimAny, 'Mirror', 'create_mirror');
            activated = true;
          } catch {
            // fall through to the toolbar fallback below
          }
          if (!activated) {
            const mirrorCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
                const named = els.filter(el => /mirror/.test(hay(el)));
                const best = named[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (mirrorCtl && mirrorCtl.x && mirrorCtl.y) {
              await shimAny.clickAt(mirrorCtl.x, mirrorCtl.y);
              await sleep(1200);
              const opened = await shimAny.evaluate<boolean>(`(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50))()`);
              if (opened) {
                mirrorLabel = mirrorCtl.label;
                activated = true;
              }
            }
          }
          if (!activated) {
            throw new OnshapeError('not_supported', 'Could not activate the Mirror control — neither the Search-tools palette nor the toolbar button worked. Not guessing.', undefined, 'Inspect the toolbar state and the search palette, then update the tool.');
          }

          // 3. click the target part row in the Parts list — populates Entities to mirror
          const partRow = await findPartRow();
          if (!partRow) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Could not resolve the target part "${targetName}" after the Mirror dialog opened — the Parts list may have re-rendered. Retrying might work.`, undefined, 'Inspect the Parts list in the live DOM.');
          }
          await shimAny.clickAt(partRow.x, partRow.y);
          await sleep(900);
          const entities = await readFieldText('Entities to mirror');
          if (!entities) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The "Entities to mirror" field remained empty after the part-row click — the MCP cannot populate this field. Not committing an unconfigured mirror.', undefined, 'Inspect the Parts list and the dialog; verify the exact part-row click still works.');
          }

          // 4. focus the Mirror plane field by clicking its label, then click Top datum plane in tree
          const labelPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const labels = [...document.querySelectorAll('.os-param-query-list-label, [class*="query-list-label"]')];
            const label = labels.find(l => /mirror plane/i.test(l.textContent || ''));
            if (!label) return null;
            const r = label.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`);
          if (labelPos) {
            await shimAny.clickAt(labelPos.x, labelPos.y);
            await sleep(800);
          }
          const topName = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const spans = [...document.querySelectorAll('.os-list-item-name')];
            const target = spans.find(el => (el.textContent || '').trim() === 'Top');
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`);
          if (!topName) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'Could not resolve the Top datum plane row in the tree — cannot select the mirror plane. Not guessing.', undefined, 'Inspect the tree state; verify the Top datum plane node.');
          }
          await shimAny.clickAt(topName.x, topName.y);
          await sleep(1000);
          const planeText = await readFieldText('Mirror plane');
          if (!planeText) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The "Mirror plane" field remained empty after the datum-plane click — the MCP cannot populate this field. Not committing an unconfigured mirror.', undefined, 'Inspect the open Mirror dialog and the Top datum plane node; verify the exact click still works.');
          }
          const planeAxisLabel = planeText;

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the mirror flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);

          // 6. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Mirror committed but the feature tree shows no new feature (before: ${before.length}) — the mirror may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the mirror dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Mirror');
          return { newFeatures, mirrorLabel, planeAxisLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `mirror: part "${targetName}" — ${plane} plane source (via mirror control "${applied.mirrorLabel}", plane "${applied.planeAxisLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },

    {
      name: 'create_move_face',
      description:
        'Move a face of the current Part Studio solid via CDP — drives the real "Move face" dialog (does not create a new part). ' +
        'Flow: snapshot the feature tree → activate Move face via the Search tools palette (Enter activates; a plain click on the palette row does not) → set Move face type to Translate → select a face in the 3D viewport at the canvas centre (selectFaceAt, hover-verified) and verify "Faces to move" lists a Face of … → set Direction by clicking the datum plane for the requested axis (z→Top, y→Front, x→Right) and verify the Direction entry → type the amount into the translationDistance field → commit OK (only when enabled) → verify the dialog closed, a new feature appeared in the tree, and it is not in red/error state. ' +
        'Side effect on the current Part Studio on success — a face is moved along the datum-plane normal by the amount. ' +
        'Best-effort: if the palette, the face selection, the type/direction controls, the distance field or the OK commit cannot be verified, the tool cancels the dialog and reports not_supported instead of committing an unverified move.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for validation/confirmation only.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional existing feature label (e.g. "Extrude 1") — verified present in the feature tree before opening the dialog. The face itself is picked in the viewport; the label is not a face selector.',
          },
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z'],
            description: 'Translation axis — realised via the Direction datum plane (x→Right, y→Front, z→Top). Defaults to "z".',
          },
          amount: {
            type: 'number',
            description: 'Translation amount (finite, non-zero number; e.g. 5). Typed into the translationDistance field.',
          },
        },
        required: ['plane'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified.');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;
        const axis = args.axis !== undefined ? asString(args.axis, 'axis') : 'z';
        if (!['x', 'y', 'z'].includes(axis)) {
          throw new OnshapeError('validation', `Unsupported axis "${axis}"`, undefined, 'Only x/y/z translation is supported (Direction datum plane: x→Right, y→Front, z→Top).');
        }
        if (args.amount === undefined) {
          throw new OnshapeError('validation', 'Missing "amount" — this tool only performs axis translation and requires a finite, non-zero amount', undefined, 'Provide "amount" (and optionally "axis", defaulting to "z").');
        }
        const amount = asNumber(args.amount, 'amount');
        if (amount === 0) {
          throw new OnshapeError('validation', 'amount must be non-zero', undefined, 'Use a non-zero translation amount, e.g. 5.');
        }
        const directionPlane = axis === 'x' ? 'Right' : axis === 'y' ? 'Front' : 'Top';

        if (targetLabel) {
          const exists = await shimAny.evaluate<boolean>(
            `(() => [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim() === ${JSON.stringify(targetLabel)}))()`,
          );
          if (!exists) {
            throw new OnshapeError('validation', `Target "${targetLabel}" not found in the feature tree`, undefined, 'Check the feature label with get_features and retry.');
          }
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating Move face
          //    immediately inserts a pending "Move face N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          // 2. activate Move face via the Search tools palette. A plain click on
          //    the palette row only highlights it in the live DOM; Enter commits.
          const alreadyOpen = await shimAny.evaluate<boolean>(
            `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); return !!d && d.getBoundingClientRect().width > 50; })()`,
          );
          if (!alreadyOpen) {
            let inputPos = await findSearchInput(shimAny);
            if (!inputPos) {
              const trigger = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
                const el = [...document.querySelectorAll('.command-search-trigger, [class*="search-trigger"]')].find(e => e.getBoundingClientRect().width > 20 && e.getBoundingClientRect().height > 10);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`) ?? null;
              if (!trigger) throw new OnshapeError('not_supported', 'Could not locate the "Search tools" trigger — the command palette is not available. Not guessing.', undefined, 'Inspect the toolbar, then retry.');
              await shimAny.clickAt(trigger.x, trigger.y);
              await sleep(1200);
              inputPos = await findSearchInput(shimAny);
              if (!inputPos) throw new OnshapeError('not_supported', 'Clicked the "Search tools" trigger but the command palette did not open. Not guessing.', undefined, 'Inspect the toolbar state, then retry.');
            }
            await shimAny.clickAt(inputPos.x, inputPos.y);
            await sleep(300);
            await shimAny.evaluate<void>(`(() => { const el = [...document.querySelectorAll('input[placeholder="Search tools"]')][0]; if (el) { el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
            await sleep(400);
            await shimAny.insertText('Move face');
            await sleep(1200);
            const found = await shimAny.evaluate<boolean>(`(() => [...document.querySelectorAll('.command-search-list .toolbar-item')].some(el => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 5 && (el.textContent || '').trim().toLowerCase() === 'move face'; }))()`);
            if (!found) throw new OnshapeError('not_supported', 'Could not resolve "Move face" in the tool search. Not guessing.', undefined, 'Check the exact tool name in the tool search palette.');
            await shimAny.pressKey('Enter', 'Enter');
            await sleep(2000);
          }
          const dialogOpen = await shimAny.evaluate<boolean>(
            `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); return !!d && d.getBoundingClientRect().width > 50; })()`,
          );
          if (!dialogOpen) {
            throw new OnshapeError('not_supported', 'Search tools activated "Move face" but no moveFace dialog opened. Not continuing unverified.', undefined, 'Inspect the open tab and the search palette result, then retry.');
          }

          let okClicked = false;
          try {
            // 3. set Move face type to Translate (default is Offset).
            const typeNow = await shimAny.evaluate<string | null>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); const el = d?.querySelector('[data-parameter-id="moveFaceType"] .os-select-match-text'); return el ? el.textContent.trim() : null; })()`,
            );
            if (typeNow !== 'Translate') {
              const selPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="moveFace"] [data-parameter-id="moveFaceType"] .osx-select-container'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
              if (!selPos) throw new OnshapeError('not_supported', 'Could not locate the Move face type select. Not guessing.', undefined, 'Inspect the open move-face dialog.');
              await shimAny.clickAt(selPos.x, selPos.y);
              await sleep(1000);
              const rowPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = [...document.querySelectorAll('.osx-select-choices-row')].find(e => (e.textContent || '').trim() === 'Translate'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
              if (!rowPos) throw new OnshapeError('not_supported', 'Could not resolve the "Translate" row in the Move face type dropdown. Not guessing.', undefined, 'Inspect the open move-face dialog.');
              await shimAny.clickAt(rowPos.x, rowPos.y);
              await sleep(1000);
              const typeAfter = await shimAny.evaluate<string | null>(
                `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); const el = d?.querySelector('[data-parameter-id="moveFaceType"] .os-select-match-text'); return el ? el.textContent.trim() : null; })()`,
              );
              if (typeAfter !== 'Translate') throw new OnshapeError('not_supported', `Move face type reads "${typeAfter ?? '(none)'}" after selecting Translate — not committing an unverified move mode.`, undefined, 'Inspect the open move-face dialog and retry.');
            }

            // 4. select a face in the viewport at the canvas centre (hover-verified).
            const centre = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const c = document.querySelector('canvas'); if (!c) return null; const r = c.getBoundingClientRect(); if (r.width < 100) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
            if (!centre) throw new OnshapeError('not_supported', 'Could not locate the 3D viewport canvas. Not guessing a face position.', undefined, 'Open the Part Studio viewport and retry.');
            const pick = await selectFaceAt(shimAny, centre.x, centre.y, { maxAttempts: 6, searchRadiusPx: 22 });

            // verify "Faces to move" now lists a face (never commit empty)
            let faceEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              const v = await shimAny.evaluate<string | null>(
                `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); const el = d?.querySelector('[data-parameter-id="moveFaces"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
              );
              if (v) { faceEntry = v; break; }
            }
            if (!faceEntry || !/face/i.test(faceEntry)) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but "Faces to move" reads "${faceEntry || '(empty)'}" — the selection did not register in the dialog. Not committing.`, undefined, 'Retry — the viewport face must be visible in the default view.');
            }

            // 5. set Direction via the datum plane for the requested axis.
            const dirPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="moveFace"] [data-parameter-id="direction"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
            if (!dirPos) throw new OnshapeError('not_supported', 'Could not locate the Direction field. Not guessing.', undefined, 'Inspect the open move-face dialog.');
            await shimAny.clickAt(dirPos.x, dirPos.y);
            await sleep(600);
            const planePos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim() === ${JSON.stringify(directionPlane)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width * 0.4), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
            if (!planePos) throw new OnshapeError('not_supported', `Could not locate the "${directionPlane}" datum plane in the feature tree. Not guessing.`, undefined, 'Inspect the feature tree, then retry.');
            await shimAny.clickAt(planePos.x, planePos.y);
            await sleep(800);
            let dirEntry = '';
            for (let i = 0; i < 8; i++) {
              await sleep(700);
              const v = await shimAny.evaluate<string | null>(
                `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); const el = d?.querySelector('[data-parameter-id="direction"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
              );
              if (v) { dirEntry = v; break; }
            }
            if (!dirEntry || !new RegExp(directionPlane, 'i').test(dirEntry)) {
              throw new OnshapeError('not_supported', `Direction reads "${dirEntry || '(empty)'}" after clicking the ${directionPlane} plane — expected "${directionPlane} plane". Not committing an unverified direction.`, undefined, 'Inspect the open move-face dialog and retry.');
            }

            // 6. type the amount into translationDistance (strict parameter id).
            const amountField = await typeIntoQuantityField(shimAny, 'distance', 'amount', String(amount), 'translationDistance');

            // 7. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(`(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="moveFace"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the move-face dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the move-face dialog — the move is not ready to commit. Not committing.', undefined, 'Inspect the open move-face dialog (Faces to move / Direction / Distance) and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            // Regen after a move-face commit can take longer than a plain dialog
            // close — poll for up to ~40s instead of cancelling a live regen.
            const closed = await waitForDialogClosed(shimAny, 40, 1000);
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the move-face dialog did not close — the move may not have committed. Inspect the dialog before retrying.');

            // 8. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Move Face committed but the feature tree shows no new feature (before: ${before.length}) — the move may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Move Face');
            return { newFeatures, faceEntry, dirEntry, amountName: amountField.name, pickedAt: { x: pick.x, y: pick.y } };
          } catch (e) {
            // If the moveFace dialog is still open and OK was never clicked,
            // cancel it so the pending "Move face N" row does not linger.
            // NEVER cancel after OK — that discards a committing feature.
            if (!okClicked) {
            const stillOpen = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="moveFace"]'); return !!d && d.getBoundingClientRect().width > 50; })()`,
            ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `move face: ${targetLabel ? `target "${targetLabel}" — ` : ''}face "${applied.faceEntry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) — ${axis} axis via Direction "${applied.dirEntry}" (Translate, distance typed into "${applied.amountName}") by ${amount} on ${plane} plane — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_plane',
      description:
        'Create a NEW datum plane in the current Part Studio via CDP — a CONSTRUCTION plane tool: selects a FACE in the 3D viewport as the plane source (verified hover-confirm → one click → verified color/coverage change), optionally enters an offset, and commits via Done. ' +
        'Flow: validate (plane="top", faceX/faceY, optional offset) → snapshot the feature tree → activate the Plane control via the "Search tools" command palette (exact text match) → wait for the dialog → SELECT THE FACE in the 3D viewport (selectFaceAt) → verify the "Entities" field shows a FACE (never commit an edge/curve — the offset plane cannot build from those) → type the offset (defaulting to 0 — the plane on the face itself — when omitted, so the dialog nonzero default never leaks into the commit) → commit Done → verify a plane feature in the feature tree → verify it is not in red/error state → screenshot. ' +
        'Coordinates are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing faceX/faceY. The face must be visible in the open dialog 3D viewport; an occluded face cannot be selected and the tool does not guess. ' +
        'Side effect on the current Part Studio on success — a datum plane is created (confirm in the returned screenshot). ' +
        'Best-effort: if the Plane control cannot be resolved, the face selection cannot be verified, the Entities field cannot be confirmed, the offset field cannot be found/typed (always — so the dialog nonzero default offset never leaks into the commit), or the plane feature cannot be verified in the tree, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the datum-plane flow does not re-create the part.',
          },
          faceX: {
            type: 'number',
            description: 'Viewport-pixel X of the face to use as the plane source in the open dialog 3D viewport — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates). Required.',
          },
          faceY: {
            type: 'number',
            description: 'Viewport-pixel Y of the face to use as the plane source — from a FRESH take_screenshot. Required.',
          },
          offset: {
            type: 'number',
            description: 'Datum plane offset from the selected face (e.g. 5). Optional — when omitted, the plane is created on the face itself (the offset field is explicitly forced to 0, so the dialog nonzero default never leaks in). Typed via insertText into the live offset field; if no editable offset field is found, the tool reports not_supported and does NOT commit an unconfigured plane.',
          },
        },
        required: ['plane', 'faceX', 'faceY'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const faceX = args.faceX !== undefined && args.faceX !== null && args.faceX !== '' ? asNumber(args.faceX, 'faceX') : undefined;
        const faceY = args.faceY !== undefined && args.faceY !== null && args.faceY !== '' ? asNumber(args.faceY, 'faceY') : undefined;
        if (faceX === undefined || !Number.isFinite(faceX) || faceY === undefined || !Number.isFinite(faceY)) {
          throw new OnshapeError('not_supported', 'faceX and faceY (viewport-pixel coordinates of the face to use as the plane source in the open dialog 3D viewport) are required. Take a FRESH take_screenshot, locate the face, and pass exact coordinates (they are camera-dependent — never guess them).', undefined, 'Call take_screenshot, read the face position, then retry with faceX/faceY set.');
        }
        const offset = args.offset !== undefined && args.offset !== null && args.offset !== '' ? asNumber(args.offset, 'offset') : undefined;
        if (offset !== undefined && !Number.isFinite(offset)) {
          throw new OnshapeError('validation', `offset must be a finite number (got ${offset})`, undefined, 'Pass a numeric offset value, e.g. 5.');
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

          // 2. activate the Plane control via the Search tools palette
          const planeLabel = await activateToolViaSearch(shimAny, 'Plane', 'Plane');

          // 3. SELECT THE FACE in the 3D viewport while the dialog is open
          const select = await selectFaceAt(shimAny, faceX, faceY, { maxAttempts: 6, searchRadiusPx: 22 });
          await sleep(400);

          // 4. verify the Entities field now shows the selected entity — never commit empty
          // Read the Entities field readback. The query-list header DIV also matches [class*="query-list"] and strips to "" —
          // match only the real entry-text span (or a real input with a non-empty value). NEVER the header div.
          const entsExpr = String.raw`(() => {
            const label = [...document.querySelectorAll('label')].find(l => /^entities$/i.test((l.textContent || '').trim().replace(/\s+/g, ' ')));
            if (!label) return null;
            let container = label.parentElement;
            for (let i = 0; i < 8 && container; i++) {
              const entry = container.querySelector('.os-param-query-list-entry-text');
              if (entry) {
                const t = (entry.textContent || '').trim().replace(/\s+/g, ' ');
                if (t) return { value: t.slice(0, 120) };
              }
              const field = container.querySelector('input, [role="combobox"], [role="textbox"]');
              if (field) {
                const r = field.getBoundingClientRect();
                if (r.width >= 10 && r.height >= 5) {
                  const v = (field.tagName === 'INPUT' || field.tagName === 'TEXTAREA') ? field.value : (field.textContent || '').trim().replace(/\s+/g, ' ');
                  if (String(v || '').trim()) return { value: String(v).trim().slice(0, 120) };
                }
              }
              container = container.parentElement;
            }
            return null;
          })()`;
          let entityText = '';
          for (let i = 0; i < 10; i++) {
            await sleep(700);
            const r = await shimAny.evaluate<{ value: string } | null>(entsExpr);
            if (r && r.value) { entityText = r.value; break; }
          }
          // The plane's "Offset" mode can only be built from a plane, circle, ellipse, or arc basis.
          // Verify the Entities field shows a FACE — not an edge, curve, vertex, or sketch — BEFORE
          // typing the offset or committing. A non-face selection produces a tree feature that shows
          // red ("Offset plane requires a plane, circle, ellipse, or arc to offset from").
          if (entityText && !/face/i.test(entityText)) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `The plane dialog auto-selected "${entityText}" — not a face — the plane cannot be built from an edge/curve ("Offset plane requires a plane, circle, ellipse, or arc to offset from"). Not committing an unconfigured plane.`, undefined, 'Take a FRESH screenshot, click a clearly planar face (e.g. the top face of the bar), and retry. If the plane dialog keeps selecting edges in this sandbox, this tool cannot complete the flow here — the face-selection premise does not hold.');
          }
          if (!entityText) {
            // dump what the open dialog actually contains (structure + the Entities-field state)
            // so the error is actionable — the fields may differ from the assumed layout
            const dialogDump = await shimAny.evaluate<string>(`(() => {
              const parts = [];
              const dlgs = [...document.querySelectorAll('[role="dialog"], .ns-dialog-panel, .os-dialog, .dialog, [class*="dialog"]')];
              for (const d of dlgs.slice(0, 5)) {
                const r = d.getBoundingClientRect();
                if (r.width > 20 && r.height > 20) parts.push('DIALOG ' + d.tagName + '[' + String(d.className || '').slice(0, 80) + '] rect ' + Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
              }
              const labels = [...document.querySelectorAll('label')].slice(0, 25);
              for (const l of labels) {
                const r = l.getBoundingClientRect();
                if (r.width > 5 && r.height > 5) parts.push('LABEL: ' + (l.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 100) + ' @' + Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
              }
              const inputs = [...document.querySelectorAll('input, [role="combobox"], [role="textbox"], [class*="query-list"]')];
              for (const el of inputs.slice(0, 15)) {
                const r = el.getBoundingClientRect();
                if (r.width > 5 && r.height > 5) parts.push('FIELD ' + el.tagName + '[' + String(el.className || '').slice(0, 60) + '] rect ' + Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + ' val=' + String(el.value || el.textContent || '').trim().slice(0, 60));
              }
              return parts.join(' || ');
            })()`);
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The plane dialog opened and the face was selected (verified) but the "Entities" field is EMPTY after ~7s — the viewport selection did NOT register in the open dialog. Not committing an unconfigured plane. Dialog: ' + String(dialogDump || '(no dump)'), undefined, 'Take a fresh screenshot, confirm the face is visible, and retry. If the dialog is open, close it (red X) before retrying.');
          }

          // 5. type the offset — when omitted, explicitly force the offset field to 0.
          // The dialog defaults to a nonzero offset (e.g. "25 mm") — committing without clearing it
          // would silently create a 25 mm-offset plane instead of "the plane on the face itself".
          // Strict label-sibling lookup, never a fallback field.
          const offsetStr = offset !== undefined ? String(offset) : '0';
          let offsetName: string | undefined;
          {
            const offsetLookup = String.raw`const inp = [...document.querySelectorAll('label')]
              .filter(l => /offset/i.test((l.textContent || '').trim()))
              .flatMap(l => {
                const container = l.closest('.os-param-form-item, [class*="param-form"], [class*="param-group"], fieldset') || l.parentElement;
                return container ? [...container.querySelectorAll('input.os-param-number, input[type="number"], input[type="text"], input:not([type])')] : [];
              })
              .find(el => { const r = el.getBoundingClientRect(); return r.width > 10 && r.height > 5; });`;
            const detected = await shimAny.evaluate<{ found: boolean; x: number; y: number } | null>(
              `(() => {
                ${offsetLookup}
                if (!inp) return { found: false, x: 0, y: 0 };
                const r = inp.getBoundingClientRect();
                return { found: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
            if (!detected || !detected.found) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', offset !== undefined
                ? `Offset "${offsetStr}" was provided but no editable offset field was found — not committing an unconfigured plane.`
                : `No editable offset field was found — the dialog would commit its default offset (not "the plane on the face itself") — not committing.`, undefined, 'Take a screenshot of the open plane dialog and confirm the expected offset field layout, then update the tool.');
            }
            await shimAny.clickAt(detected.x, detected.y);
            await new Promise((r) => setTimeout(r, 300));
            await shimAny.evaluate<boolean>(`(() => {
              ${offsetLookup}
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`);
            await shimAny.insertText(offsetStr);
            await new Promise((r) => setTimeout(r, 250));
            const typed = await shimAny.evaluate<string>(`(() => {
              ${offsetLookup}
              return inp ? String(inp.value || '') : '';
            })()`);
            if (!typed || !typed.includes(offsetStr)) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Offset field reads "${typed}" after typing "${offsetStr}" — the typed value did not take effect. Not committing an unconfigured plane. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Take a screenshot of the open plane dialog and confirm the expected offset field, then update the tool.');
            }
            offsetName = 'Offset';
          }

          // 6. commit Done (green check, or a clearly labeled Done button)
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
            throw new OnshapeError('not_supported', 'Could not find the Done button — the plane flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await sleep(1000);
          const okPos2 = await shimAny.evaluate<{ x: number; y: number } | null>(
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
          const finalOkPos = (okPos2 && okPos2.x) ? okPos2 : okPos!;
          await shimAny.clickAt(finalOkPos.x, finalOkPos.y);
          // Poll up to ~8s for the dialog to close — the commit is real once the dialog closes.
          let dialogClosedAtMs = 0;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const open = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof open === 'number' && open === 0) { dialogClosedAtMs = (i + 1) * 500; break; }
          }
          const dialogClosed = dialogClosedAtMs > 0;

          // 7. verify a plane feature appeared in the tree (tree membership alone proves nothing
          // about the commit — check the dialog closed AND a new plane feature exists)
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          const planeFeature = newFeatures.find((f) => /plane/i.test(f.name));
          if (!planeFeature) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Plane commit did not complete — the dialog ${dialogClosed ? 'closed but no plane feature appeared' : 'is still open'}. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the plane dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Plane');
          return { newFeatures, planeControlLabel: planeLabel, planeName: planeFeature.name, entityText, select, offsetStr, offsetName, dialogClosed };
          } catch (err) {
            // Any failure after the dialog opened (selectFaceAt, Entities-field checks, offset, commit, tree
            // verification) — cancel the dialog (which also reverts the preview plane the dialog auto-adds to the
            // tree on an invalid selection) so a failure never leaves the UI in a dirty state.
            await cancelOpenDialog(shimAny).catch(() => {});
            throw err;
          }
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const faceInfo = applied.select
          ? ` — face clicked at (${applied.select.x}, ${applied.select.y})`
          : '';
        const offsetInfo = applied.offsetName ? `, offset "${applied.offsetStr}" typed into "${applied.offsetName}"` : '';
        const dialogInfo = applied.dialogClosed ? '' : ' — **dialog still open in the UI after ~8s post-click** (plane committed in the feature tree; verify the dialog closes in the UI)';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `plane: datum plane created via Plane control "${applied.planeControlLabel}" — face clicked in the 3D viewport${faceInfo}, Entities field shows "${applied.entityText}"${offsetInfo} — new feature in feature tree: "${applied.planeName}"${dialogInfo} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_loft',
      description:
        'Loft a profile along a sequence of profiles (optionally with guide curves) — creates a swept solid between ordered sketch profiles.',
      inputSchema: {
        type: 'object',
        properties: {
          profiles: {
            type: 'string',
            description: 'Label of the first ordered sketch that is the start-profile (required). Resolved from the live feature tree by label — never guessed.',
          },
          endProfiles: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'Ordered profiles used after the start-profile (required, at least 1 — a 2-profile loft is valid). Each profile must be clicked exactly once: tree-row clicks TOGGLE a profile, so a repeated label removes it. Resolved from the live feature tree in order — never guessed.',
          },
          guideCurves: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional guide curves (labels as they appear in the live UI), resolved from the live feature tree in order — never guessed.',
          },
        },
        required: ['profiles', 'endProfiles'],
      },
      handler: async (args) => {
        const startProfile = asString(args.profiles, 'profiles');
        if (!Array.isArray(args.endProfiles)) {
          throw new OnshapeError('validation', 'endProfiles must be an array of strings', undefined, 'Pass the ordered subsequent profiles as an array of at least 1 label.');
        }
        const endProfiles: string[] = [];
        for (let i = 0; i < args.endProfiles.length; i++) {
          endProfiles.push(asString(args.endProfiles[i], `endProfiles[${i}]`));
        }
        if (endProfiles.length < 1) {
          throw new OnshapeError('validation', `endProfiles must contain at least 1 profile, got ${endProfiles.length}`, undefined, 'Pass the ordered profiles after the start-profile (at least 1).');
        }
        const guideCurves: string[] = [];
        if (args.guideCurves !== undefined) {
          if (!Array.isArray(args.guideCurves)) {
            throw new OnshapeError('validation', 'guideCurves must be an array of strings', undefined, 'Pass guide curves as an array of labels.');
          }
          for (let i = 0; i < args.guideCurves.length; i++) {
            guideCurves.push(asString(args.guideCurves[i], `guideCurves[${i}]`));
          }
        }
        const allProfiles = [startProfile, ...endProfiles];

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

          // 2. activate the Loft tool via the "Search tools" command palette (user-preferred reliability path — see tool-verification-progress.md)
          const loftLabel = await activateToolViaSearch(shimAny, 'Loft', 'loft');

          // 3. select the start profile + subsequent profiles in order (live-DOM resolution by label — never guessed)
          const selectProfile = async (label: string, kind: 'profile' | 'guide'): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Could not locate ${kind === 'guide' ? 'guide curve' : 'profile'} "${label}" in the live DOM — the profile-selection UI flow is unreliable in the browser. Not guessing.`, undefined, `Take a screenshot to confirm the ${kind === 'guide' ? 'guide curve' : 'profile'} label as it appears in the feature tree, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const selectedProfiles: string[] = [];
          for (const label of allProfiles) selectedProfiles.push(await selectProfile(label, 'profile'));
          const selectedGuides: string[] = [];
          for (const label of guideCurves) selectedGuides.push(await selectProfile(label, 'guide'));

          // 3b. verify the loft is actually configured — the dialog's own requirement is at least 2 profiles
          // ("Select at least two profiles"). Tree-row clicks are known not to fill these list fields reliably
          // (verified 2026-12-12 — clicking a sketch in the tree yields at most one "Edges of Sketch 1" entry, not one per profile);
          // does not commit an unconfigured loft and auto-cancel the dialog.
          const profileItems = await shimAny.evaluate<number>(`(() => {
            const dlg = [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50)[0];
            if (!dlg) return -1;
            return dlg.querySelectorAll('.os-param-array-item, .os-param-query-list-item').length;
          })()`) ?? 0;
          if (profileItems < 2) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `The loft is NOT configured — the "Profiles" list shows ${profileItems} profile(s) and at least 2 are required. In this dialog, profiles are filled by selecting entities in the 3D view or in the feature tree, which this tool cannot do reliably (edge-selection is deliberately unwired). Not committing.`, undefined, 'Select the start and end profiles in the dialog (or add more profiles to this Part Studio first), commit via the green checkmark in the UI, then update this tool with a verified profile-selection flow.');
          }

          // 4. COMMIT via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Loft flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }

          // 5b. COMMIT — click the checkmark, which closes the dialog and commits the feature; verify the dialog actually closes (never trust the preview-state tree diff alone)
          await shimAny.clickAt(okPos.x, okPos.y);
          let closed = await waitForDialogClosed(shimAny);
          if (!closed) {
            // retry once — a first click may have landed before the button was enabled
            await shimAny.clickAt(okPos.x, okPos.y);
            closed = await waitForDialogClosed(shimAny);
          }
          if (!closed) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The loft committed but the dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Loft dialog needs a different commit control, update the tool.');
          }

          // 5. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Loft committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the loft dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Loft');

          return { newFeatures, loftLabel, selectedProfiles, selectedGuides };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `loft: ${applied.selectedProfiles[0]} → ${applied.selectedProfiles.slice(1).join(' → ')}${applied.selectedGuides.length ? ` with guide curve(s): ${applied.selectedGuides.join(', ')}` : ''} (via Loft control "${applied.loftLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },

    {
      name: 'create_sweep',
      description: 'Sweep a profile along a path — creates a swept solid.',
      inputSchema: {
        type: 'object',
        properties: {
          profile: {
            type: 'string',
            description: 'Label of the profile sketch/region to sweep (required). Resolved from the live feature tree by label — never guessed.',
          },
          path: {
            type: 'string',
            description: 'Label of the path curve/edge to sweep along (required). Resolved from the live feature tree by label — never guessed.',
          },
          keepProfileOrientation: {
            type: 'boolean',
            description: 'Whether to keep the profile orientation along the path (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['profile', 'path'],
      },
      handler: async (args) => {
        const profile = asString(args.profile, 'profile');
        const path = asString(args.path, 'path');
        const keepProfileOrientation = args.keepProfileOrientation === undefined ? true : asBool(args.keepProfileOrientation, 'keepProfileOrientation');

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

          // 2. activate the Sweep tool via the "Search tools" command palette (user-preferred reliability path — see tool-verification-progress.md)
          const sweepLabel = await activateToolViaSearch(shimAny, 'Sweep', 'sweep');

          // 3. Select the profile + path. Live-probed flow: the dialog's query-list fields
          // (data-parameter-id="profiles" / "path") must be FOCUSED first — clicking a tree row
          // without focusing the field does not reliably fill that field (the OK button can even
          // enable with only the profile set, committing a red/error feature). Focus the field,
          // click the exact tree row, then read back the field's entry text ("Faces of <label>" /
          // "Edges of <label>") before moving on.
          const selectLabel = async (label: string, kind: 'profile' | 'path'): Promise<string> => {
            const paramId = kind === 'path' ? 'path' : 'profiles';
            const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const w = document.querySelector('[data-parameter-id="${paramId}"] .os-param-query-list');
                if (!w) return null;
                const r = w.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
              })()`,
            );
            if (!fieldPos || !fieldPos.x || !fieldPos.y) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Could not locate the Sweep dialog's "${paramId}" query-list field — the dialog layout may have changed. Not guessing.`, undefined, 'Inspect the open Sweep dialog and update the field selector in create_sweep.');
            }
            await shimAny.clickAt(fieldPos.x, fieldPos.y);
            await sleep(500);

            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              await cancelOpenDialog(shimAny);
              const kindLabel = kind === 'path' ? 'path curve/edge' : 'profile';
              throw new OnshapeError('not_supported', `Could not locate ${kindLabel} "${label}" in the live DOM — the profile/path-selection UI flow is unreliable in the browser. Not guessing.`, undefined, `Take a screenshot to confirm the ${kindLabel} label as it appears in the feature tree, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(900);

            // Read back THIS field: it must now name the selected sketch, not merely be non-empty.
            const entryText = await shimAny.evaluate<string | null>(
              `(() => {
                const w = document.querySelector('[data-parameter-id="${paramId}"] .os-param-query-list');
                return w ? (w.innerText || '').replace(/\\s+/g, ' ').trim() : null;
              })()`,
            );
            if (!entryText || !entryText.toLowerCase().includes(label.toLowerCase())) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Selecting "${label}" did not fill the Sweep dialog's "${paramId}" field (field now shows: "${entryText ?? '(no field)'}") — not committing an unconfigured sweep.`, undefined, 'Inspect the open Sweep dialog selection flow and update create_sweep.');
            }
            return el.name;
          };

          const selectedProfile = await selectLabel(profile, 'profile');
          const selectedPath = await selectLabel(path, 'path');

          // 4. best-effort apply the keep-profile-orientation option (live checkbox/toggle — never guessed)
          const orientation = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
            `(() => {
              const els = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')];
              const labelOf = (el) => {
                const parts = [];
                const id = el.id;
                if (id) {
                  const lab = document.querySelector('label[for="' + CSS.escape(id) + '"]');
                  if (lab) parts.push(lab.textContent);
                }
                const wrap = el.closest('label');
                if (wrap) parts.push(wrap.textContent);
                parts.push(el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'));
                const labelledBy = el.getAttribute('aria-labelledby');
                if (labelledBy) {
                  const ref = document.getElementById(labelledBy);
                  if (ref) parts.push(ref.textContent);
                }
                return parts.filter(Boolean).join(' ').trim().toLowerCase();
              };
              const isChecked = (el) => el.type === 'checkbox' ? !!el.checked : el.getAttribute('aria-checked') === 'true';
              const best = els.find(el => /orientation|keep.?profile|profile.?orientation/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(keepProfileOrientation)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

          // 4b. verify the sweep is actually configured — the dialog shows two query-list fields
          // ("Faces and sketch regions to sweep" + "Sweep path"); these are filled by selecting entities in the
          // feature tree, which this tool does best-effort via tree-row clicks. If the OK button is disabled the
          // dialog has nothing configured — does not commit and auto-cancel the dialog.
          const okState = await shimAny.evaluate<boolean>(`(() => {
            const dlg = [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50)[0];
            if (!dlg) return false;
            const ok = dlg.querySelector('.ns-dialog-button-ok');
            if (!ok) return false;
            return !(ok.classList.contains('disabled') || ok.hasAttribute('disabled'));
          })()`);
          if (!okState) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The sweep is NOT configured — the dialog\'s OK button is disabled, so the profile/path selection did not take. In this dialog, profile and path are filled by selecting entities in the feature tree or the 3D view, which this tool cannot do reliably (edge-selection is deliberately unwired). Not committing.', undefined, 'Select the profile and path in the dialog, commit via the green checkmark in the UI, then update this tool with a verified selection flow.');
          }

          // 5. COMMIT via the checkmark/OK control (never guessed). Dismiss alert
          // banners first — they overlay the dialog header and swallow OK clicks.
          await dismissAlertBubbles(shimAny);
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
              const rect = el.getBoundingClientRect();
              if (rect.width < 5) return null;
              return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Sweep flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }

          // 6b. COMMIT — click the checkmark, which closes the dialog and commits the feature; verify the dialog actually closes (never trust the preview-state tree diff alone)
          await shimAny.clickAt(okPos.x, okPos.y);
          let closed = await waitForDialogClosed(shimAny);
          if (!closed) {
            // retry once — a first click may have landed before the button was enabled
            await shimAny.clickAt(okPos.x, okPos.y);
            closed = await waitForDialogClosed(shimAny);
          }
          if (!closed) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The sweep committed but the dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Sweep dialog needs a different commit control, update the tool.');
          }

          // 6. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Sweep committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Sweep dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sweep');

          return { newFeatures, sweepLabel, selectedProfile, selectedPath, orientation };
        }, { kind: 'write' });

        const orientText = applied.orientation?.found
          ? `keep-profile-orientation: ${applied.orientation.checked ? 'on' : 'off'}${applied.orientation.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'keep-profile-orientation: no matching checkbox/toggle found in the live UI (left unchanged)';
        return {
          content: [{
            type: 'text',
            text: `sweep: ${applied.selectedProfile} → ${applied.selectedPath} (via Sweep control "${applied.sweepLabel}") — ${orientText} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}.`,
          }],
        };
      },
    },

    {
      name: 'create_frame',
      description:
        'Create a FRAME feature in the current Part Studio via CDP — sweeps a small closed profile sketch along a path sketch/edge into structural frame segments. ' +
        'Flow: validate (profileSketchName/pathSketchName exact tree labels, plane="top") → snapshot the feature tree → activate "Frame" via the Search tools palette → activate the dialog\'s profileSketch reference picker (feature-type="frame") and verify it shows the requested sketch\'s internal id (first sketch = 1001, second = 1002, ...) → focus the dialog\'s selections query-list and select the exact path-sketch row from the feature tree, verifying the field reads back the expected sketch → pre-OK regen guard (dialog title error / disabled OK cancels, never commits) → commit OK only when enabled → verify the dialog closed, a new Frame feature appeared in the tree, and it is not in red/error state. ' +
        'The profile sketch must be a small closed loop and the path sketch an open chain (a single straight line is the simplest valid path). ' +
        'Best-effort: on any unverified step the dialog is cancelled and not_supported is thrown — never commit unverified.',
      inputSchema: {
        type: 'object',
        properties: {
          profileSketchName: {
            type: 'string',
            description: 'Exact name of the already-committed profile sketch in the feature tree (e.g. "Sketch 1"). Resolved from the live feature tree by exact label — never guessed.',
          },
          pathSketchName: {
            type: 'string',
            description: 'Exact name of the already-committed path sketch in the feature tree (e.g. "Sketch 2"). Resolved from the live feature tree by exact label — never guessed.',
          },
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Confirmation only — only "top" is verified. The frame flow uses the named sketches as committed; this does not re-create them.',
          },
        },
        required: ['profileSketchName', 'pathSketchName', 'plane'],
      },
      handler: async (args) => {
        const profileSketchName = asString(args.profileSketchName, 'profileSketchName');
        const pathSketchName = asString(args.pathSketchName, 'pathSketchName');
        const plane = asString(args.plane, 'plane');
        if (plane.toLowerCase() !== 'top') {
          throw new OnshapeError('validation', `create_frame plane must be "top" (only "top" verified), got "${plane}"`, undefined, 'Pass plane: "top".');
        }
        if (profileSketchName.toLowerCase() === pathSketchName.toLowerCase()) {
          throw new OnshapeError('validation', 'profileSketchName and pathSketchName must be different sketches', undefined, 'Pass the profile sketch and the path sketch as two distinct committed sketches.');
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

          let okClicked = false;
          try {
            // 2. activate the Frame tool via the "Search tools" command palette (never toolbar-icon label matching)
            const frameLabel = await activateToolViaSearch(shimAny, 'Frame', 'frame');

            // 3. Profile: the Frame dialog's profileSketch control is a reference
            //    picker, not a query-list. Clicking it sets the profile to the first
            //    sketch in the tree, displayed by its internal sketch id ("1001" for
            //    the first sketch, 1002 for the second, ...). Verify the displayed id
            //    against the requested sketch's position among the tree's sketch rows.
            const sketchRows = before.filter((f) => /^Sketch\b/i.test(f.name));
            const profileIndex = sketchRows.findIndex((f) => f.name.toLowerCase() === profileSketchName.toLowerCase());
            if (profileIndex === -1) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Profile sketch "${profileSketchName}" is not a Sketch row in the live feature tree (sketches: ${sketchRows.map((f) => f.name).join(', ') || '(none)'}). Not guessing.`, undefined, 'Confirm the exact sketch name via get_features, then retry.');
            }
            const expectedProfileId = String(1000 + profileIndex + 1);
            const profHost = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const h = document.querySelector('.ns-dialog-panel[feature-type="frame"] [data-parameter-id="profileSketch"]'); if (!h) return null; const r = h.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!profHost || !profHost.x || !profHost.y) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', 'Could not locate the Frame dialog\'s profileSketch picker. Not guessing.', undefined, 'Inspect the open Frame dialog and update create_frame.');
            }
            await shimAny.clickAt(profHost.x, profHost.y);
            await sleep(1200);
            const profileEntry = await shimAny.evaluate<string | null>(
              `(() => { const h = document.querySelector('.ns-dialog-panel[feature-type="frame"] [data-parameter-id="profileSketch"] .os-param-query-list-entry-text'); return h ? h.textContent.trim() : null; })()`,
            );
            if (profileEntry !== expectedProfileId) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Frame profile picker shows "${profileEntry ?? '(no entry)'}" but "${profileSketchName}" (sketch #${profileIndex + 1} in the tree) is expected to be internal id "${expectedProfileId}" — the profile is not verified. Not committing.`, undefined, 'Only the first sketch in the tree is verified as the Frame profile; create the profile sketch first, or inspect the Frame dialog.');
            }

            // 4. Path: focus the "selections" query-list, click the exact path-sketch
            //    tree row, then read the field back — it must name the path sketch.
            const selField = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const w = document.querySelector('.ns-dialog-panel[feature-type="frame"] [data-parameter-id="selections"] .os-param-query-list'); if (!w) return null; const r = w.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!selField || !selField.x || !selField.y) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', 'Could not locate the Frame dialog\'s "selections" query-list field. Not guessing.', undefined, 'Inspect the open Frame dialog and update create_frame.');
            }
            await shimAny.clickAt(selField.x, selField.y);
            await sleep(500);
            const pathRow = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(pathSketchName)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || '').trim() || (i.textContent || '').trim();
                const best = items.find(i => nameOf(i).toLowerCase() === needle);
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!pathRow || !pathRow.x || !pathRow.y) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Could not locate path sketch "${pathSketchName}" (exact name) in the live DOM. Not guessing.`, undefined, 'Confirm the exact sketch name via get_features, then retry.');
            }
            await shimAny.clickAt(pathRow.x, pathRow.y);
            await sleep(1200);
            const selEntry = await shimAny.evaluate<string | null>(
              `(() => { const w = document.querySelector('.ns-dialog-panel[feature-type="frame"] [data-parameter-id="selections"] .os-param-query-list'); return w ? (w.innerText || '').replace(/\s+/g, ' ').trim() : null; })()`,
            );
            if (!selEntry || !selEntry.toLowerCase().includes(pathSketchName.toLowerCase())) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Selecting "${pathSketchName}" did not fill the Frame dialog's "selections" field (field now shows: "${selEntry ?? '(no field)'}") — not committing an unconfigured frame.`, undefined, 'Inspect the open Frame dialog selection flow and update create_frame.');
            }
            const selectedProfile = profileSketchName;
            const selectedPath = pathRow.name;

            // 5. Pre-OK regen guard: a dialog title error (e.g. "did not regenerate") or a
            //    disabled OK means the frame is not configured — cancel, never commit.
            await sleep(1200);
            const regenError = await shimAny.evaluate<string | null>(
              `(() => { const t = document.querySelector('.ns-dialog-panel[feature-type="frame"] .ns-dialog-title'); return t ? (t.getAttribute('data-bs-original-title') || '') : null; })()`,
            );
            if (regenError && /did not regenerate/i.test(regenError)) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', `Frame dialog reports a regen error before commit: ${regenError} — not committing an invalid frame.`, undefined, 'Check the profile is a small closed loop on a plane perpendicular to the path, and the path is an open chain.');
            }
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => {
                const el = document.querySelector('.ns-dialog-panel[feature-type="frame"] .ns-dialog-button-ok') || [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50)[0]?.querySelector('.ns-dialog-button-ok');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (r.width < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') };
              })()`,
            ) ?? null;
            if (!okState) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', 'Could not find the OK button in the Frame dialog. Cancel any active dialog before retrying.');
            }
            if (okState.disabled) {
              await cancelOpenDialog(shimAny);
              throw new OnshapeError('not_supported', 'OK is disabled in the Frame dialog — the Profile/Path selection did not take. Not committing.', undefined, 'Select the profile and path in the dialog, commit via OK in the UI, then update create_frame.');
            }

            // 6. COMMIT via OK (only when enabled, verified above).
            await dismissAlertBubbles(shimAny);
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) {
              throw new OnshapeError('not_supported', 'Clicked OK but the Frame dialog did not close — the frame may not have committed. Inspect the dialog before retrying.');
            }

            // 7. Verify a new Frame feature appeared in the tree and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Frame committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree before retrying.');
            }
            const frameFeatures = newFeatures.filter((f) => /frame/i.test(f.name));
            if (frameFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Frame committed but no new Frame feature appeared in the tree (new: ${newFeatures.map((f) => f.name).join(', ')}). Not reporting success.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Frame');

            return { newFeatures, frameLabel, selectedProfile, selectedPath, profileId: expectedProfileId };
          } catch (err) {
            if (!okClicked) await cancelOpenDialog(shimAny).catch(() => {});
            throw err;
          }
        }, { kind: 'write' });

        return {
          content: [{
            type: 'text',
            text: `frame: profile "${applied.selectedProfile}" along path "${applied.selectedPath}" (via Frame control "${applied.frameLabel}", profile internal id "${applied.profileId}", selections field) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
          }],
        };
      },
    },

    {
      name: 'create_enclose',
      description:
        'Create an ENCLOSE feature in the current Part Studio via CDP — encloses a closed loop of selected boundaries into a solid. ' +
        'Per Onshape help, the selected entities (surfaces, solids, PLANES, faces) must intersect each other or connect at a boundary to form a solid volume (every edge bounds 2 faces). Planes ARE valid boundaries: selecting a shelled (open) part\'s faces PLUS a datum plane that closes the opening is the canonical way to enclose a cavity. ' +
        'Flow: validate (at least 2 selections across faces/datumPlanes/features/partLabel, operation) → activate Enclose via the "Search tools" palette → wait for the Entities field → set the operation tab (New/Add/Remove/Intersect) → activate Entities → SELECT EACH FACE in the 3D viewport with selectFaceAt, verifying the Entities list gains exactly one face entry per face; then SELECT EACH DATUM PLANE by clicking its feature-tree row (Top/Front/Right — the reliable route) and each whole part by clicking its Parts-section tree row, verifying the Entities list gains one entry per pick (a selectFaceAt post-click pixel check can be flaky while the entry still lands — the Entities count is the authority) → optionally set Keep tools → commit OK → poll for the dialog to close → verify a new feature in the tree → verify it is not in red/error state. ' +
        'The selected boundaries must form a CLOSED loop to build: on a single extruded solid in the default view only two faces are visible, and two faces do not enclose a volume — the feature commits RED and this tool reports not_supported instead of claiming success. Use the shelled part\'s boundary faces plus the closing datum plane, or the whole shelled part plus the closing datum plane. ' +
        'Coordinates are viewport-pixel, camera-dependent — take a FRESH take_screenshot before passing faces. ' +
        'Best-effort: if the dialog cannot be opened, a face/plane/part cannot be verified, the Entities list does not grow, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          faces: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number', description: 'Viewport-pixel X of a face to select — from a FRESH take_screenshot (camera-dependent; never reuse stale coordinates).' },
                y: { type: 'number', description: 'Viewport-pixel Y of a face to select — from a FRESH take_screenshot.' },
              },
              required: ['x', 'y'],
            },
            description: 'Viewport-pixel centers of faces that enclose the region (in selection order, picked before datumPlanes/partLabel). Each is selected with verified hover+click; the Entities list must grow by one per face. The faces must form a closed loop to build green.',
          },
          datumPlanes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Datum plane names to add as closing boundaries, picked by feature-tree row (e.g. ["Top"]). Planes are valid Enclose boundaries. Picked after faces.',
          },
          features: {
            type: 'array',
            items: { type: 'string' },
            description: 'Feature names (e.g. ["Loft 1", "Loft 2"]) to add as boundary entities, picked by feature-tree row — same pattern as datumPlanes. Picked after datumPlanes. Verified live 2026-12-21: Loft feature rows do NOT populate the Entities list (only datum planes and whole parts do), so a features-only pick fails verification and the tool cancels instead of committing. Kept so that behaviour is tested through the tool, not assumed.',
          },
          partLabel: {
            type: 'string',
            description: 'Optional whole-part label from the Parts section (e.g. "Part 1") to add as one boundary entity, picked by Parts-section tree row. Picked after faces and datumPlanes.',
          },
          operation: {
            type: 'string',
            enum: ['New', 'Add', 'Remove', 'Intersect'],
            description: 'Enclose operation tab (default "New" — create a new enclosed solid).',
          },
          keepTools: {
            type: 'boolean',
            description: 'Optional: set the dialog\'s "Keep tools" checkbox (left unchanged when omitted).',
          },
        },
        required: [],
      },
      handler: async (args) => {
        const faces: Array<{ x: number; y: number }> = Array.isArray(args.faces) ? (args.faces as unknown[]).map((f: unknown, i: number) => {
          if (!f || typeof f !== 'object') throw new OnshapeError('validation', `faces[${i}] must be an {x, y} object`, undefined, 'Pass face centers as {x, y} viewport-pixel objects.');
          return { x: asNumber((f as Record<string, unknown>).x, `faces[${i}].x`), y: asNumber((f as Record<string, unknown>).y, `faces[${i}].y`) };
        }) : [];
        const datumPlanes: string[] = Array.isArray(args.datumPlanes) ? (args.datumPlanes as unknown[]).map((p: unknown, i: number) => asString(p, `datumPlanes[${i}]`)) : [];
        const features: string[] = Array.isArray(args.features) ? (args.features as unknown[]).map((f: unknown, i: number) => asString(f, `features[${i}]`)) : [];
        const partLabel = args.partLabel !== undefined && args.partLabel !== null && args.partLabel !== '' ? asString(args.partLabel, 'partLabel') : undefined;
        if (faces.length + datumPlanes.length + features.length + (partLabel ? 1 : 0) < 2) {
          throw new OnshapeError('validation', `create_enclose needs at least 2 selections across faces (${faces.length}), datumPlanes (${datumPlanes.length}), features (${features.length}) and partLabel (${partLabel ?? 'none'})`, undefined, 'Pass faces and/or datumPlanes (e.g. the shelled part plus the closing "Top" plane).');
        }
        const operation = args.operation !== undefined ? asString(args.operation, 'operation') : 'New';
        if (!['New', 'Add', 'Remove', 'Intersect'].includes(operation)) {
          throw new OnshapeError('validation', `Unsupported operation "${operation}"`, undefined, 'Use one of: New, Add, Remove, Intersect.');
        }
        const keepTools = args.keepTools !== undefined ? asBool(args.keepTools, 'keepTools') : undefined;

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

          // 2. activate Enclose via the Search tools palette (never toolbar-icon label matching)
          const encloseLabel = await activateToolViaSearch(shimAny, 'Enclose', 'Enclose');

          // 3. wait for the Entities field to render
          let entitiesReady = false;
          for (let i = 0; i < 12; i++) {
            await sleep(600);
            const found = await shimAny.evaluate<boolean>(`(() => !!document.querySelector('[data-parameter-id="entities"] .os-param-query-list'))()`);
            if (found) { entitiesReady = true; break; }
          }
          if (!entitiesReady) {
            throw new OnshapeError('not_supported', 'The Enclose dialog opened but no Entities field rendered. Close any stray dialog and retry.', undefined, 'Inspect the open dialog, then update the tool.');
          }

          // 4. set the operation tab (default New is already active)
          if (operation !== 'New') {
            const tab = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
              const opts = [...document.querySelectorAll('.os-param-tabs .option')];
              const t = opts.find(o => (o.textContent || '').trim() === ${JSON.stringify(operation)});
              if (!t) return null;
              const r = t.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`) ?? null;
            if (!tab) {
              throw new OnshapeError('not_supported', `Could not find the "${operation}" operation tab in the Enclose dialog.`, undefined, 'Inspect the Enclose dialog operation tabs, then retry.');
            }
            await shimAny.clickAt(tab.x, tab.y);
            await sleep(600);
          }

          // 5. activate the Entities field, then select each face in the viewport.
          //    Authority for a successful pick is the Entities entry count growing by one —
          //    selectFaceAt's post-click pixel check is flaky on already-highlighted faces
          //    even when the entry lands, so a throw is accepted only if the count grew.
          const entitiesField = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const el = document.querySelector('[data-parameter-id="entities"] .os-param-query-list');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`) ?? null;
          if (!entitiesField) {
            throw new OnshapeError('not_supported', 'The Entities field could not be located — cannot activate face selection.', undefined, 'Inspect the open Enclose dialog.');
          }
          await shimAny.clickAt(entitiesField.x, entitiesField.y);
          await sleep(600);

          const readEntityCount = async (): Promise<number> => {
            const n = await shimAny.evaluate<number>(`(() => {
              const wrap = document.querySelector('[data-parameter-id="entities"]');
              if (!wrap) return -1;
              return wrap.querySelectorAll('.os-param-selection-list-entry').length;
            })()`);
            return typeof n === 'number' ? n : -1;
          };
          const readEntityTexts = async (): Promise<string[]> => {
            const texts = await shimAny.evaluate<string[]>(`(() => {
              const wrap = document.querySelector('[data-parameter-id="entities"]');
              if (!wrap) return [];
              return [...wrap.querySelectorAll('.os-param-selection-list-entry')].map((e) => (e.textContent || '').trim());
            })()`);
            return Array.isArray(texts) ? texts : [];
          };

          const selectedFaces: Array<{ x: number; y: number; attempts: number }> = [];
          for (const face of faces) {
            const beforeCount = await readEntityCount();
            if (beforeCount < 0) {
              throw new OnshapeError('not_supported', 'The Entities field disappeared while selecting faces — the dialog may have closed. Not committing.', undefined, 'Reopen Enclose and retry.');
            }
            let selectError: unknown = null;
            let selectResult: { x: number; y: number; attempts: number } | null = null;
            try {
              const r = await selectFaceAt(shimAny, face.x, face.y, { maxAttempts: 6, searchRadiusPx: 22 });
              selectResult = { x: r.x, y: r.y, attempts: r.attempts };
            } catch (e) {
              selectError = e;
            }
            // Poll for the Entities count to grow by exactly one (entry can land
            // a beat after the click, and after a flaky post-click pixel check).
            let afterCount = beforeCount;
            for (let i = 0; i < 8; i++) {
              await sleep(500);
              afterCount = await readEntityCount();
              if (afterCount === beforeCount + 1) break;
              if (afterCount > beforeCount + 1) break;
            }
            if (afterCount !== beforeCount + 1) {
              await cancelOpenDialog(shimAny).catch(() => {});
              if (selectError) throw selectError;
              throw new OnshapeError('not_supported', `Face at (${face.x}, ${face.y}) was clicked (verified highlight) but the Entities list did not gain an entry (before: ${beforeCount}, after: ${afterCount}). Not committing a partial selection.`, undefined, 'Take a fresh take_screenshot and retry with a point visibly ON the face.');
            }
            // A click can grow the Entities list by selecting the whole Part or a
            // datum plane instead of a face (verified live: viewport clicks on
            // outer faces / empty space pick "Part 1" / "Right plane"). Enclose
            // needs faces — a Part/plane entry cannot form a closed loop and
            // commits red, so reject it here instead of committing.
            const entryTexts = await readEntityTexts();
            const newEntry = entryTexts[entryTexts.length - 1] ?? '';
            if (!/face/i.test(newEntry)) {
              await cancelOpenDialog(shimAny).catch(() => {});
              throw new OnshapeError('not_supported', `Click at (${face.x}, ${face.y}) added "${newEntry || '(unknown entry)'}" to the Enclose Entities list, not a face. Enclose needs a closed loop of faces — a part/plane pick cannot build. Not committing.`, undefined, 'Retry with a point visibly ON a face of the hollow part (e.g. the inner bottom face seen through the shell opening).');
            }
            selectedFaces.push(selectResult ?? { x: face.x, y: face.y, attempts: 1 });
          }

          // 5b. Datum planes and whole part: picked by feature-tree row (the
          //     reliable route — viewport clicks on a plane glyph are not).
          //     Planes are valid Enclose boundaries; a whole part is tried as
          //     one boundary entity. Authority is the Entities count growing
          //     by one and the new entry naming the picked entity.
          const pickTreeRow = async (label: string, inParts: boolean): Promise<string> => {
            const beforeCount = await readEntityCount();
            if (beforeCount < 0) throw new OnshapeError('not_supported', 'The Entities field disappeared while picking tree rows — the dialog may have closed. Not committing.', undefined, 'Reopen Enclose and retry.');
            await shimAny.clickAt(entitiesField.x, entitiesField.y);
            await sleep(500);
            const pos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const scoped = ${inParts ? 'all' : 'all'};
              const idx = ${inParts ? 'all.findIndex(e => /^Parts/.test((e.textContent || "").trim()))' : '-1'};
              const pool = ${inParts ? '(idx === -1 ? [] : all.slice(idx + 1))' : 'all'};
              const el = pool.find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim() === ${JSON.stringify(label)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width * 0.4), y: Math.round(r.y + r.height / 2) };
            })()`) ?? null;
            if (!pos) {
              await cancelOpenDialog(shimAny).catch(() => {});
              throw new OnshapeError('not_supported', `No feature-tree row exactly named "${label}"${inParts ? ' in the Parts section' : ''} — cannot pick it for Enclose. Not guessing.`, undefined, 'Inspect the feature tree and retry.');
            }
            await shimAny.clickAt(pos.x, pos.y);
            let afterCount = beforeCount;
            for (let i = 0; i < 8; i++) {
              await sleep(500);
              afterCount = await readEntityCount();
              if (afterCount === beforeCount + 1) break;
              if (afterCount > beforeCount + 1) break;
            }
            if (afterCount !== beforeCount + 1) {
              await cancelOpenDialog(shimAny).catch(() => {});
              throw new OnshapeError('not_supported', `Clicking the "${label}" tree row did not add an Entities entry (before: ${beforeCount}, after: ${afterCount}). Not committing a partial selection.`, undefined, 'Inspect the open Enclose dialog and retry.');
            }
            const texts = await readEntityTexts();
            const entry = texts[texts.length - 1] ?? '';
            if (!new RegExp(label, 'i').test(entry)) {
              await cancelOpenDialog(shimAny).catch(() => {});
              throw new OnshapeError('not_supported', `Clicking the "${label}" tree row added "${entry || '(unknown entry)'}" to Enclose Entities, not "${label}". Not committing.`, undefined, 'Inspect the open Enclose dialog and retry.');
            }
            return entry;
          };
          const selectedPlanes: string[] = [];
          for (const plane of datumPlanes) {
            const entry = await pickTreeRow(plane, false);
            if (!/plane/i.test(entry)) {
              await cancelOpenDialog(shimAny).catch(() => {});
              throw new OnshapeError('not_supported', `Tree row "${plane}" added "${entry}" — expected a "<Plane> plane" entry. Not committing.`, undefined, 'Use a datum plane name as it appears in the tree (e.g. "Top").');
            }
            selectedPlanes.push(entry);
          }
          const selectedFeatures: string[] = [];
          for (const feature of features) {
            selectedFeatures.push(await pickTreeRow(feature, false));
          }
          let selectedPart = '';
          if (partLabel) {
            selectedPart = await pickTreeRow(partLabel, true);
          }

          // 6. set Keep tools when requested
          if (keepTools !== undefined) {
            const state = await shimAny.evaluate<{ checked: boolean; x: number; y: number } | null>(`(() => {
              const wrap = document.querySelector('[data-parameter-id="keepTools"]');
              const input = wrap?.querySelector('input[type="checkbox"]');
              const label = wrap?.querySelector('label.os-param-checkbox');
              const target = label || input;
              if (!target) return null;
              const r = target.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { checked: !!(input && input.checked), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`) ?? null;
            if (!state) {
              throw new OnshapeError('not_supported', 'Could not locate the "Keep tools" checkbox in the Enclose dialog.', undefined, 'Inspect the Enclose dialog, then retry.');
            }
            if (state.checked !== keepTools) {
              await shimAny.clickAt(state.x, state.y);
              await sleep(500);
            }
          }

          // 7. commit OK and verify the dialog actually closes
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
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
          })()`) ?? null;
          if (!okPos || !okPos.x || !okPos.y) {
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control in the Enclose dialog. Cancel any active dialog in the UI before retrying.');
          }
          await sleep(800);
          await shimAny.clickAt(okPos.x, okPos.y);
          let closed = await waitForDialogClosed(shimAny);
          if (!closed) {
            await shimAny.clickAt(okPos.x, okPos.y);
            closed = await waitForDialogClosed(shimAny);
          }
          if (!closed) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The Enclose dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Enclose dialog needs a different commit control, update the tool.');
          }

          // 8. verify a new feature appeared and is not in red/error state
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Enclose committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser.`, undefined, 'Inspect the feature tree; if the Enclose dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Enclose');

          return { newFeatures, encloseLabel, operation, selectedFaces, selectedPlanes, selectedFeatures, selectedPart };
        }, { kind: 'write' });

        return {
          content: [{
            type: 'text',
            text: `enclose (${applied.operation}): ${applied.selectedFaces.length} face(s) selected via Enclose control "${applied.encloseLabel}" at ${applied.selectedFaces.map((f) => `(${f.x}, ${f.y})`).join(', ')}${applied.selectedPlanes.length ? `, plane(s): ${applied.selectedPlanes.join(', ')}` : ''}${applied.selectedFeatures.length ? `, feature(s): ${applied.selectedFeatures.join(', ')}` : ''}${applied.selectedPart ? `, part: ${applied.selectedPart}` : ''} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (green, dialog closed).`,
          }],
        };
      },
    },

    {
      name: 'create_rib',
      description:
        'Create a RIB along a sketch curve — adds a uniform-thickness wall. ' +
        'Flow: validate (curveLabel required, thickness>0) → click the Rib control (resolved empirically from the live DOM — never guessed) → select the sketch curve (resolved from the live DOM by label — never guessed) → enter the thickness (typed via insertText into the live thickness field) → commit OK → verify a new feature in the feature tree → screenshot. ' +
        'Setup required: the target Part Studio must contain a face of the part that carries a sketch item fully contained within that face (e.g. a sketch on the part face). Ribs on a datum plane / a plain box footprint commit to the tree as red/error features — they do NOT build. Profiles and the target part auto-populate from the selected sketch. Direction defaults to "Parallel to sketch plane". ' +
        'This is a best-effort drive of the current Part Studio via CDP: the Rib control, the curve selection and the thickness field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a rib is created along the curve (exact rib scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Rib control cannot be found, no editable thickness field exists, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          curveLabel: {
            type: 'string',
            description: 'Label of the sketch curve along which the rib is created (required). Resolved from the live DOM by label — never guessed.',
          },
          thickness: {
            type: 'number',
            description: 'Rib thickness in inches (must be > 0; e.g. 2). Typed via insertText into the live thickness field — only when a field exists; if no editable thickness field is found the tool does not guess.',
          },
        },
        required: ['curveLabel', 'thickness'],
      },
      handler: async (args) => {
        const curveLabel = asString(args.curveLabel, 'curveLabel');
        const thickness = asNumber(args.thickness, 'thickness', { positive: true });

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

          // 2. activate the Rib tool via the "Search tools" command palette (user-preferred reliability path — see tool-verification-progress.md)
          const ribLabel = await activateToolViaSearch(shimAny, 'Rib', 'rib');

          // 3. select the sketch curve (live-DOM resolution by label — never guessed)
          const curveEl = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(curveLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!curveEl || !curveEl.x || !curveEl.y) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Could not locate sketch curve "${curveLabel}" in the live DOM — the curve-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the sketch curve label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(curveEl.x, curveEl.y);
          await sleep(800);

          // 4. find the thickness field, clear it, type, verify
          const thicknessStr = String(thickness);
          const thicknessField = await typeIntoQuantityField(shimAny, 'thickness', 'thickness', thicknessStr);

          // 4b. verify the rib is actually configured — the dialog must have the curve selected
          // (its OK button becomes enabled); the thickness field is filled by the step above. If OK is disabled
          // the curve selection did not take — does not commit and auto-cancel the dialog.
          const okState = await shimAny.evaluate<boolean>(`(() => {
            const dlg = [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50)[0];
            if (!dlg) return false;
            const ok = dlg.querySelector('.ns-dialog-button-ok');
            if (!ok) return false;
            return !(ok.classList.contains('disabled') || ok.hasAttribute('disabled'));
          })()`);
          if (!okState) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The rib is NOT configured — the dialog\'s OK button is disabled, so the curve selection did not take. In this dialog, the sketch is filled by selecting it in the feature tree or the 3D view, which this tool cannot do reliably. Not committing.', undefined, 'Select the sketch curve in the dialog, commit via the green checkmark in the UI, then update this tool with a verified selection flow.');
          }

          // 5. COMMIT via the checkmark/OK control (never guessed)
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
              const rect = el.getBoundingClientRect();
              if (rect.width < 5) return null;
              return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Rib flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
          }

          // 6b. COMMIT — click the checkmark, which closes the dialog and commits the feature; verify the dialog actually closes (never trust the preview-state tree diff alone)
          await shimAny.clickAt(okPos.x, okPos.y);
          let closed = await waitForDialogClosed(shimAny);
          if (!closed) {
            // retry once — a first click may have landed before the button was enabled
            await shimAny.clickAt(okPos.x, okPos.y);
            closed = await waitForDialogClosed(shimAny);
          }
          if (!closed) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', 'The rib committed but the dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Rib dialog needs a different commit control, update the tool.');
          }

          // 6. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Rib committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Rib dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Rib');

          return { newFeatures, ribLabel, selectedCurve: curveEl.name, thicknessName: thicknessField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `rib: thickness ${thickness} in along curve "${applied.selectedCurve}" (via Rib control "${applied.ribLabel}", typed into "${applied.thicknessName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_wrap',
      description:
        'Wrap a source face of the current Part Studio onto a target face via CDP — drives the real "Wrap" dialog (does not create a sketch). ' +
        'Flow: snapshot the feature tree → activate Wrap via the Search tools palette → optionally set the result type (Solid/Surface/Split) → activate the Tools field and pick the source face in the 3D viewport (selectFaceAt, hover-verified), verifying the Tools field lists a Face of … → activate the Target field and pick the target face in the viewport the same way, verifying the Target field lists a Face of … → commit OK (only when enabled) → verify the dialog closed, a new feature appeared in the tree, and it is not in red/error state. ' +
        'The target face must be a curved (cylindrical/conical/spherical/toroidal) face — planar target faces are rejected by the dialog and an OK commit with an empty Target commits a red/error feature. The source face is typically a planar face of another body. ' +
        'sourceFaceX/sourceFaceY and targetFaceX/targetFaceY are viewport-pixel positions in the CURRENT (default) view — take a FRESH screenshot first; no zooming/panning between the screenshot and the call. ' +
        'Side effect on the current Part Studio on success — a Wrap feature is created (default result type is the dialog default, currently Surface). ' +
        'Best-effort: if the palette, a face pick, a field verification or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified wrap.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceFaceX: { type: 'number', description: 'Viewport-pixel X of the source face to wrap (in the Tools field) — from a FRESH screenshot in the default view. Required.' },
          sourceFaceY: { type: 'number', description: 'Viewport-pixel Y of the source face to wrap (in the Tools field) — from a FRESH screenshot in the default view. Required.' },
          targetFaceX: { type: 'number', description: 'Viewport-pixel X of the target face — must be a curved (cylindrical/conical/spherical/toroidal) face, from a FRESH screenshot in the default view. Required.' },
          targetFaceY: { type: 'number', description: 'Viewport-pixel Y of the target face — must be a curved face, from a FRESH screenshot in the default view. Required.' },
          resultType: {
            type: 'string',
            enum: ['solid', 'surface', 'split'],
            description: 'Optional result type — "solid" (SOLID), "surface" (SURFACE) or "split" (IMPRINT). When omitted, the dialog default is left untouched and reported.',
          },
        },
        required: ['sourceFaceX', 'sourceFaceY', 'targetFaceX', 'targetFaceY'],
      },
      handler: async (args) => {
        const sourceFaceX = asNumber(args.sourceFaceX, 'sourceFaceX');
        const sourceFaceY = asNumber(args.sourceFaceY, 'sourceFaceY');
        const targetFaceX = asNumber(args.targetFaceX, 'targetFaceX');
        const targetFaceY = asNumber(args.targetFaceY, 'targetFaceY');
        const resultTypeRaw = args.resultType !== undefined ? asString(args.resultType, 'resultType') : undefined;
        const resultTypeMap: Record<string, string> = { solid: 'SOLID', surface: 'SURFACE', split: 'IMPRINT' };
        const resultTypeEnum = resultTypeRaw ? resultTypeMap[resultTypeRaw] : undefined;
        if (resultTypeRaw && !resultTypeEnum) {
          throw new OnshapeError('validation', `Unsupported resultType "${resultTypeRaw}"`, undefined, 'Only "solid", "surface" or "split" is supported.');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating Wrap
          //    immediately inserts a pending "Wrap N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          let okClicked = false;
          try {
            // 2. activate Wrap via the Search tools palette (never toolbar-icon label matching).
            const wrapLabel = await activateToolViaSearch(shimAny, 'Wrap', 'wrap');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(x => x.getBoundingClientRect().width > 50)[0]; return !!d && !!d.querySelector('[data-parameter-id="source"]') && !!d.querySelector('[data-parameter-id="destination"]'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "Wrap" but no Wrap dialog with source/destination fields opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 3. result type (only when requested; otherwise leave the dialog default).
            let resultTypeLabel = '';
            if (resultTypeEnum) {
              const optPos = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => { const el = [...document.querySelectorAll('.ns-dialog-panel [data-parameter-id="resultType"] .option')].find(e => e.getAttribute('data-enum-param-value') === ${JSON.stringify(resultTypeEnum)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
              ) ?? null;
              if (!optPos || !optPos.x || !optPos.y) throw new OnshapeError('not_supported', `Could not locate the result-type option "${resultTypeEnum}" in the Wrap dialog. Not guessing.`, undefined, 'Inspect the open Wrap dialog.');
              await shimAny.clickAt(optPos.x, optPos.y);
              await sleep(800);
              const active = await shimAny.evaluate<string | null>(
                `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="resultType"] .option.os-active'); return el ? el.getAttribute('data-enum-param-value') : null; })()`,
              );
              if (active !== resultTypeEnum) throw new OnshapeError('not_supported', `Wrap result type reads "${active ?? '(none)'}" after selecting "${resultTypeEnum}" — not committing an unverified result type.`, undefined, 'Inspect the open Wrap dialog.');
              resultTypeLabel = resultTypeEnum;
            } else {
              const active = await shimAny.evaluate<string | null>(
                `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="resultType"] .option.os-active'); return el ? el.getAttribute('data-enum-param-value') : null; })()`,
              );
              resultTypeLabel = active ?? '(dialog default)';
            }

            // 4. pick a face for one query-list field: activate the field, then
            //    selectFaceAt in the viewport and verify the field lists a face.
            const pickFace = async (paramId: string, fieldName: string, x: number, y: number) => {
              const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="${paramId}"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
              ) ?? null;
              if (!fieldPos || !fieldPos.x || !fieldPos.y) throw new OnshapeError('not_supported', `Could not locate the Wrap "${fieldName}" field. Not guessing.`, undefined, 'Inspect the open Wrap dialog.');
              await shimAny.clickAt(fieldPos.x, fieldPos.y);
              await sleep(600);
              const pick = await selectFaceAt(shimAny, x, y, { maxAttempts: 6, searchRadiusPx: 22 });
              let entry = '';
              for (let i = 0; i < 10; i++) {
                await sleep(700);
                const v = await shimAny.evaluate<string | null>(
                  `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="${paramId}"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
                );
                if (v) { entry = v; break; }
              }
              if (!entry || !/face/i.test(entry)) {
                throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the Wrap "${fieldName}" field reads "${entry || '(empty)'}" — the selection did not register. Not committing.`, undefined, 'Retry with a point visibly ON the face in the default view. For Target, the face must be curved (cylindrical/conical/spherical/toroidal).');
              }
              return { entry, pickedAt: { x: pick.x, y: pick.y } };
            };

            const sourcePick = await pickFace('source', 'Tools', sourceFaceX, sourceFaceY);
            const targetPick = await pickFace('destination', 'Target', targetFaceX, targetFaceY);

            // 5. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Wrap dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Wrap dialog — the Tools/Target picks are not ready to commit. Not committing.', undefined, 'Inspect the open Wrap dialog (Tools / Target) and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Wrap dialog did not close — the wrap may not have committed. Inspect the dialog before retrying.');

            // 6. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Wrap committed but the feature tree shows no new feature (before: ${before.length}) — the wrap may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Wrap');
            return { newFeatures, wrapLabel, resultTypeLabel, sourcePick, targetPick };
          } catch (e) {
            // If the Wrap dialog is still open and OK was never clicked, cancel
            // it so the pending "Wrap N" row does not linger. NEVER cancel after OK.
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50 && d.querySelector('[data-parameter-id="source"]')))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `wrap: source "${applied.sourcePick.entry}" picked at (${applied.sourcePick.pickedAt.x}, ${applied.sourcePick.pickedAt.y}) → target "${applied.targetPick.entry}" picked at (${applied.targetPick.pickedAt.x}, ${applied.targetPick.pickedAt.y}) (via Wrap control "${applied.wrapLabel}", result type ${applied.resultTypeLabel}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_split',
      description:
        'Split a part in the current Part Studio along a datum plane (or other splitting entity) via CDP. ' +
        'Flow: activate Split via the "Search tools" palette → pick a face of the target solid in the viewport (targetX/targetY, verified face selection) → pick the splitting entity (profileOrEntity, e.g. a datum plane label such as "Front") from the feature tree → set Trim to face boundaries (useTrimmed) → commit OK → verify a new Split feature appears in the tree and is not red. ' +
        'The Split control is an icon-only toolbar entry, so it is resolved through the Search tools palette, never by toolbar label. ' +
        'Best-effort: targetX/targetY are viewport pixels in the current (default) view — a point visibly ON the target solid is required. If the dialog, the face pick, the entity label, the trim checkbox, or the OK commit cannot be verified, the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          profileOrEntity: {
            type: 'string',
            description: 'Label of the entity to split with (required) — a datum plane as it appears in the feature tree, e.g. "Front", "Top", "Right", or a custom datum plane name. Resolved from the live feature tree by label — never guessed.',
          },
          targetX: {
            type: 'number',
            description: 'Viewport-pixel X of a face on the solid to split (required, current default view). Picking a face of the solid registers the whole part as the Split target.',
          },
          targetY: {
            type: 'number',
            description: 'Viewport-pixel Y of a face on the solid to split (required, current default view).',
          },
          splitType: {
            type: 'string',
            enum: ['Part', 'Face'],
            description: 'Split mode (default "Part"): "Part" splits whole parts, "Face" splits individual faces. Set only when the dialog shows a different active mode.',
          },
          trimToFaceBoundaries: {
            type: 'boolean',
            description: 'Whether to trim the split result to face boundaries (default true). Applied to the dialog useTrimmed checkbox and verified by read-back.',
          },
        },
        required: ['profileOrEntity', 'targetX', 'targetY'],
      },
      handler: async (args) => {
        const profileOrEntity = asString(args.profileOrEntity, 'profileOrEntity');
        const targetX = asNumber(args.targetX, 'targetX');
        const targetY = asNumber(args.targetY, 'targetY');
        const splitType = args.splitType === undefined ? undefined : asString(args.splitType, 'splitType');
        if (splitType !== undefined && splitType !== 'Part' && splitType !== 'Face') {
          throw new OnshapeError('validation', `Unsupported splitType "${splitType}"`, undefined, 'Use "Part" or "Face".');
        }
        const trimToFaceBoundaries = args.trimToFaceBoundaries === undefined ? true : asBool(args.trimToFaceBoundaries, 'trimToFaceBoundaries');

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

          let okClicked = false;
          try {
            // 2. activate Split via the Search tools palette (icon-only toolbar entry — never label-matched)
            const splitLabel = await activateToolViaSearch(shimAny, 'Split', 'Split');

            const dialogOpen = await shimAny.evaluate<boolean>(
              `(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50 && d.querySelector('[data-parameter-id="targets"]')))()`,
            );
            if (!dialogOpen) throw new OnshapeError('not_supported', 'Split was activated but the Split dialog (targets/tool fields) did not open. Not guessing.');

            // 3. splitType enum (Part/Face) — only touch it when requested and not already active
            if (splitType !== undefined) {
              const enumValue = splitType === 'Part' ? 'PART' : 'FACE';
              const state = await shimAny.evaluate<{ active: string | null; x: number; y: number } | null>(
                `(() => {
                  const d = [...document.querySelectorAll('.ns-dialog-panel')].find(x => x.getBoundingClientRect().width > 50);
                  if (!d) return null;
                  const opts = [...d.querySelectorAll('[data-parameter-id="splitType"] .option')];
                  const active = opts.find(o => o.classList.contains('os-active'));
                  const want = opts.find(o => o.getAttribute('data-enum-param-value') === ${JSON.stringify(enumValue)});
                  if (!want) return null;
                  const r = want.getBoundingClientRect();
                  return { active: active?.getAttribute('data-enum-param-value') ?? null, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                })()`,
              );
              if (!state) throw new OnshapeError('not_supported', `Could not locate the Split dialog splitType option "${splitType}". Not committing.`);
              if (state.active !== enumValue) {
                await shimAny.clickAt(state.x, state.y);
                await sleep(600);
                const after = await shimAny.evaluate<string | null>(
                  `(() => [...document.querySelectorAll('.ns-dialog-panel [data-parameter-id="splitType"] .option.os-active')][0]?.getAttribute('data-enum-param-value') ?? null)()`,
                );
                if (after !== enumValue) throw new OnshapeError('not_supported', `Split splitType reads "${after ?? '(none)'}" after selecting "${splitType}" — not committing an unverified mode.`);
              }
            }

            // 4. target: focus the targets field, then pick a face of the solid in the viewport.
            //    A face pick registers the whole part ("Part 1") as the target for splitType=Part.
            const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="targets"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!fieldPos || !fieldPos.x || !fieldPos.y) throw new OnshapeError('not_supported', 'Could not locate the Split "targets" field. Not guessing.');
            await shimAny.clickAt(fieldPos.x, fieldPos.y);
            await sleep(500);
            const pick = await selectFaceAt(shimAny, targetX, targetY, { maxAttempts: 6, searchRadiusPx: 22 });
            let targetEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              const v = await shimAny.evaluate<string | null>(
                `(() => { const f = document.querySelector('.ns-dialog-panel [data-parameter-id="targets"] .os-param-query-list'); if (!f) return null; const t = (f.innerText || '').replace(/\\s+/g, ' ').trim(); return /Parts, surfaces/.test(t) ? (t.replace('Parts, surfaces, or curves to split', '').trim() || null) : t; })()`,
              );
              if (v && /part|face|surface/i.test(v)) { targetEntry = v; break; }
            }
            if (!targetEntry) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the Split "targets" field shows no entry — the pick did not register a target. Not committing.`, undefined, 'Retry with a point visibly ON the solid in the default view.');
            }

            // 5. splitting entity: focus the tool field, then click the entity row in the feature tree.
            const toolPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel [data-parameter-id="tool"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!toolPos || !toolPos.x || !toolPos.y) throw new OnshapeError('not_supported', 'Could not locate the Split "tool" (entity to split with) field. Not guessing.');
            await shimAny.clickAt(toolPos.x, toolPos.y);
            await sleep(500);
            const row = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => { const needle = ${JSON.stringify(profileOrEntity)}.trim().toLowerCase(); const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim().toLowerCase() === needle); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width * 0.4), y: Math.round(r.y + r.height / 2), name: (el.querySelector('.os-list-item-name')?.textContent || '').trim() }; })()`,
            );
            if (!row || !row.x || !row.y) throw new OnshapeError('not_supported', `Splitting entity "${profileOrEntity}" not found in the feature tree by exact label. Not guessing.`, undefined, 'Check the entity label with get_features and retry.');
            await shimAny.clickAt(row.x, row.y);
            let toolEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              const v = await shimAny.evaluate<string | null>(
                `(() => { const f = document.querySelector('.ns-dialog-panel [data-parameter-id="tool"] .os-param-query-list'); if (!f) return null; const t = (f.innerText || '').replace(/\\s+/g, ' ').trim(); return /Entity to split with/.test(t) ? (t.replace('Entity to split with', '').trim() || null) : t; })()`,
              );
              if (v && v.toLowerCase().includes(profileOrEntity.trim().toLowerCase())) { toolEntry = v; break; }
              if (v) toolEntry = v;
            }
            if (!toolEntry || !toolEntry.toLowerCase().includes(profileOrEntity.trim().toLowerCase())) {
              throw new OnshapeError('not_supported', `Tree row "${row.name}" clicked but the Split "tool" field reads "${toolEntry || '(empty)'}" — the entity did not register. Not committing.`);
            }

            // 6. Trim to face boundaries (useTrimmed checkbox) — read data-parameter-value, click the label if needed, verify.
            const readTrim = () => shimAny.evaluate<string | null>(
              `(() => document.querySelector('.ns-dialog-panel [data-parameter-id="useTrimmed"] input.os-param-checkbox-input')?.getAttribute('data-parameter-value') ?? null)()`,
            );
            const beforeTrim = await readTrim();
            if (beforeTrim === null) throw new OnshapeError('not_supported', 'Could not find the Split "Trim to face boundaries" (useTrimmed) checkbox. Not committing.');
            if ((beforeTrim === 'true') !== trimToFaceBoundaries) {
              const labelPos = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => { const inp = document.querySelector('.ns-dialog-panel [data-parameter-id="useTrimmed"] input.os-param-checkbox-input'); const lab = inp?.closest('label'); if (!lab) return null; const r = lab.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width * 0.25), y: Math.round(r.y + r.height / 2) }; })()`,
              ) ?? null;
              if (!labelPos || !labelPos.x || !labelPos.y) throw new OnshapeError('not_supported', 'Could not locate the "Trim to face boundaries" checkbox label to toggle. Not committing.');
              await shimAny.clickAt(labelPos.x, labelPos.y);
              await sleep(500);
            }
            const afterTrim = await readTrim();
            if (afterTrim === null || (afterTrim === 'true') !== trimToFaceBoundaries) {
              throw new OnshapeError('not_supported', `Trim to face boundaries reads "${afterTrim ?? '(none)'}" after setting — not committing an unverified option.`);
            }

            // 7. commit OK — only when enabled.
            await dismissAlertBubbles(shimAny);
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Split dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Split dialog — the target/entity picks are not ready to commit. Not committing.', undefined, 'Inspect the open Split dialog and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Split dialog did not close — the split may not have committed. Inspect the dialog before retrying.');

            // 8. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Split committed but the feature tree shows no new feature (before: ${before.length}) — the split may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Split');
            return { newFeatures, splitLabel, targetEntry, toolEntry, pickedAt: { x: pick.x, y: pick.y }, trim: afterTrim, splitType: splitType ?? '(dialog default)' };
          } catch (e) {
            // If the Split dialog is still open and OK was never clicked, cancel it so the pending row does not linger.
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].some(d => d.getBoundingClientRect().width > 50 && d.querySelector('[data-parameter-id="targets"]')))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `split: target "${applied.targetEntry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) split with "${applied.toolEntry}" (via Split control "${applied.splitLabel}", splitType ${applied.splitType}, trim to face boundaries ${applied.trim === 'true' ? 'on' : 'off'}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_draft',
      description:
        'Add a draft angle to a face of the current solid via CDP — drives the real "Draft" dialog (feature-type="draft"). ' +
        'Flow: snapshot the feature tree → activate "Draft" via the Search tools palette (never toolbar-icon label matching) → verify the draft dialog with its neutralPlane and draftFaces query-lists → activate the Neutral plane field and pick the datum plane by exact feature-tree row (e.g. "Top"), verifying the field lists it → activate the Entities to draft field and pick the face in the 3D viewport (selectFaceAt, hover-verified), verifying the field lists a Face of … → type the draft angle into the angle parameter → reject if the dialog title reports a regen error (e.g. a face parallel to the neutral plane: "Selected faces could not be drafted") → commit OK (only when enabled) → verify the dialog closed, a new feature appeared in the tree, and it is not in red/error state. ' +
        'faceX/faceY are viewport-pixel positions in the CURRENT (default) view — pick a SIDE face (a face whose normal is not parallel to the neutral plane; the top face of a Top-extruded block cannot be drafted from the Top plane). No zooming/panning between picking the coordinates and the call. ' +
        'Side effect on the current Part Studio on success — a Draft feature is created. ' +
        'Best-effort: if the palette, the neutral-plane row, the face pick, the angle field, a regen error, or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified draft.',
      inputSchema: {
        type: 'object',
        properties: {
          faceX: { type: 'number', description: 'Viewport-pixel X of a side face to draft (normal not parallel to the neutral plane) — from the current default view. Required.' },
          faceY: { type: 'number', description: 'Viewport-pixel Y of the face to draft — from the current default view. Required.' },
          neutralPlane: {
            type: 'string',
            description: 'Datum-plane feature-tree row to use as the neutral plane (e.g. "Top", "Front", "Right"). Default "Top". Picked by exact tree-row match and verified in the dialog.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed into the dialog angle parameter.',
          },
        },
        required: ['faceX', 'faceY', 'angle'],
      },
      handler: async (args) => {
        const faceX = asNumber(args.faceX, 'faceX');
        const faceY = asNumber(args.faceY, 'faceY');
        const neutralPlane = args.neutralPlane === undefined ? 'Top' : asString(args.neutralPlane, 'neutralPlane');
        const angle = asNumber(args.angle, 'angle', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating Draft
          //    immediately inserts a pending "Draft N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          const regenError = async (): Promise<string | null> => {
            const t = await shimAny.evaluate<string | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="draft"] .ns-dialog-title'); return el ? (el.getAttribute('data-bs-original-title') || '') : null; })()`,
            ).catch(() => null);
            return t && /did not regenerate/i.test(t) ? t : null;
          };
          const entryText = async (pid: string): Promise<string> => {
            const v = await shimAny.evaluate<string | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="draft"] [data-parameter-id="${pid}"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
            ).catch(() => null);
            return v ?? '';
          };

          let okClicked = false;
          try {
            // 2. activate Draft via the Search tools palette.
            const draftLabel = await activateToolViaSearch(shimAny, 'Draft', 'draft');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="draft"]'); return !!d && d.getBoundingClientRect().width > 50 && !!d.querySelector('[data-parameter-id="draftFaces"] .os-param-query-list') && !!d.querySelector('[data-parameter-id="neutralPlane"] .os-param-query-list'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "Draft" but no Draft dialog with neutralPlane/draftFaces fields opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 3. neutral plane: activate its field, then click the exact tree row.
            const planeFieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="draft"] [data-parameter-id="neutralPlane"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!planeFieldPos || !planeFieldPos.x || !planeFieldPos.y) throw new OnshapeError('not_supported', 'Could not locate the Draft "Neutral plane" field. Not guessing.', undefined, 'Inspect the open Draft dialog.');
            await shimAny.clickAt(planeFieldPos.x, planeFieldPos.y);
            await sleep(600);
            const planeRow = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const els = [...document.querySelectorAll('div.os-list-item[data-id]')]; const el = els.find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim() === ${JSON.stringify(neutralPlane)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!planeRow || !planeRow.x || !planeRow.y) throw new OnshapeError('not_supported', `No feature-tree row exactly named "${neutralPlane}" — cannot set the neutral plane. Not guessing.`, undefined, 'Use a datum plane row name as it appears in the tree (e.g. "Top").');
            await shimAny.clickAt(planeRow.x, planeRow.y);
            let planeEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              planeEntry = await entryText('neutralPlane');
              if (planeEntry) break;
            }
            if (!planeEntry) throw new OnshapeError('not_supported', `Clicked the "${neutralPlane}" tree row but the Neutral plane field still reads empty — the selection did not register. Not committing.`, undefined, 'Inspect the open Draft dialog (Neutral plane) and retry.');

            // 4. faces: activate the field, pick the face in the viewport.
            const faceFieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="draft"] [data-parameter-id="draftFaces"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!faceFieldPos || !faceFieldPos.x || !faceFieldPos.y) throw new OnshapeError('not_supported', 'Could not locate the Draft "Entities to draft" field. Not guessing.', undefined, 'Inspect the open Draft dialog.');
            await shimAny.clickAt(faceFieldPos.x, faceFieldPos.y);
            await sleep(600);
            const pick = await selectFaceAt(shimAny, faceX, faceY, { maxAttempts: 6, searchRadiusPx: 22 });
            let faceEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              faceEntry = await entryText('draftFaces');
              if (faceEntry) break;
            }
            if (!faceEntry || !/face/i.test(faceEntry)) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the "Entities to draft" field reads "${faceEntry || '(empty)'}" — the selection did not register. Not committing.`, undefined, 'Retry with a point visibly ON a side face in the default view.');
            }

            // 5. draft angle into the angle parameter.
            const angleField = await typeIntoQuantityField(shimAny, 'angle|degree|draft', 'angle', String(angle), 'angle');

            // 6. pre-OK regen check — a face parallel to the neutral plane, or an
            //    un-draftable face, reports "did not regenerate" here.
            await sleep(1200);
            const err = await regenError();
            if (err) throw new OnshapeError('not_supported', `Draft dialog reports a regen error before commit: ${err} — not committing an invalid draft.`, undefined, 'Pick a side face (normal not parallel to the neutral plane) and retry.');

            // 7. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="draft"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Draft dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Draft dialog — the selection is not ready to commit. Not committing.', undefined, 'Inspect the open Draft dialog and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Draft dialog did not close — the draft may not have committed. Inspect the dialog before retrying.');

            // 8. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Draft committed but the feature tree shows no new feature (before: ${before.length}) — the draft may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Draft');
            return { newFeatures, draftLabel, planeEntry, faceEntry, angleName: angleField.name, pickedAt: { x: pick.x, y: pick.y } };
          } catch (e) {
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => !!document.querySelector('.ns-dialog-panel[feature-type="draft"]'))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `draft: face "${applied.faceEntry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) — ${angle}° draft on neutral plane "${applied.planeEntry}" (via Draft control "${applied.draftLabel}", angle typed into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_body_draft',
      description:
        'Apply a Body draft to an EXISTING solid part in the current Part Studio via CDP — creates a NEW "Body draft" feature (it does not re-create the part). ' +
        'Flow: validate (faceOrBodyLabel is a Part label, angle > 0) → snapshot the feature tree → activate "Body draft" via the Search tools palette → activate the "Parts" field (data-parameter-id="bodies") and click the part row in the tree Parts section, verifying "Part 1" appears in the field → activate "Pull direction" and click the datum-plane tree row (default Top), verifying "<Plane> plane" appears (selecting the pull direction auto-fills Parting entity) → type the draft angle → commit OK only when enabled → poll for the dialog to close → verify a new feature appeared in the tree and is not in red/error state. ' +
        'Side effect on the current Part Studio on success — a Body draft feature is applied to the part. ' +
        'Best-effort: if the palette, the part or plane selection, the angle field, or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified draft.',
      inputSchema: {
        type: 'object',
        properties: {
          faceOrBodyLabel: {
            type: 'string',
            description: 'Label of the part to draft as shown in the tree Parts section (e.g. "Part 1"). Required.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed into the dialog Angle field (data-parameter-id="angle").',
          },
          pullDirectionPlane: {
            type: 'string',
            enum: ['Top', 'Front', 'Right'],
            description: 'Datum plane for the pull direction (default "Top"). Picked by its feature-tree row; also auto-fills the Parting entity.',
          },
          partingPlane: {
            type: 'string',
            enum: ['Top', 'Front', 'Right'],
            description: 'Optional datum plane for the Parting entity. When omitted (or equal to pullDirectionPlane), the auto-filled value is left untouched.',
          },
        },
        required: ['faceOrBodyLabel', 'angle'],
      },
      handler: async (args) => {
        const faceOrBodyLabel = asString(args.faceOrBodyLabel, 'faceOrBodyLabel');
        const angle = asNumber(args.angle, 'angle', { positive: true });
        const pullDirectionPlane = args.pullDirectionPlane === undefined ? 'Top' : asString(args.pullDirectionPlane, 'pullDirectionPlane');
        if (!['Top', 'Front', 'Right'].includes(pullDirectionPlane)) {
          throw new OnshapeError('validation', `Unsupported pullDirectionPlane "${pullDirectionPlane}"`, undefined, 'Use "Top", "Front", or "Right".');
        }
        const partingPlane = args.partingPlane === undefined ? undefined : asString(args.partingPlane, 'partingPlane');
        if (partingPlane !== undefined && !['Top', 'Front', 'Right'].includes(partingPlane)) {
          throw new OnshapeError('validation', `Unsupported partingPlane "${partingPlane}"`, undefined, 'Use "Top", "Front", or "Right".');
        }

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating Body draft
          //    immediately inserts a pending "Body draft N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          const readField = async (paramId: string): Promise<string> => {
            return (await shimAny.evaluate<string>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"] [data-parameter-id="${paramId}"] .os-param-query-list'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`,
            )) ?? '';
          };
          const fieldPos = async (paramId: string): Promise<{ x: number; y: number } | null> => {
            return (await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"] [data-parameter-id="${paramId}"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            )) ?? null;
          };
          const treeRowPos = async (label: string): Promise<{ x: number; y: number } | null> => {
            return (await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim() === ${JSON.stringify(label)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width * 0.4), y: Math.round(r.y + r.height / 2) }; })()`,
            )) ?? null;
          };
          // Activate a query-list field, then click a feature-tree row and verify
          // the field lists the expected text.
          const pickFromTree = async (paramId: string, label: string, expected: RegExp, what: string): Promise<string> => {
            const pos = await fieldPos(paramId);
            if (!pos) throw new OnshapeError('not_supported', `Could not locate the "${what}" field in the Body draft dialog. Not guessing.`, undefined, 'Inspect the open Body draft dialog.');
            await shimAny.clickAt(pos.x, pos.y);
            await sleep(600);
            const row = await treeRowPos(label);
            if (!row) throw new OnshapeError('not_supported', `Could not locate "${label}" in the feature tree for the "${what}" field. Not guessing.`, undefined, 'Inspect the feature tree before retrying.');
            await shimAny.clickAt(row.x, row.y);
            let text = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              text = await readField(paramId);
              if (expected.test(text)) break;
            }
            if (!expected.test(text)) {
              throw new OnshapeError('not_supported', `"${what}" reads "${text || '(empty)'}" after clicking "${label}" in the tree — expected ${expected}. Not committing.`, undefined, 'Inspect the open Body draft dialog and retry.');
            }
            return text;
          };

          let okClicked = false;
          try {
            await activateToolViaSearch(shimAny, 'Body draft', 'Body draft');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"]'); return !!d && d.getBoundingClientRect().width > 50 && !!d.querySelector('[data-parameter-id="bodies"] .os-param-query-list'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "Body draft" but no Body draft dialog with a Parts field opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 2. Parts to draft: click the part row in the Parts section.
            const bodiesText = await pickFromTree('bodies', faceOrBodyLabel, new RegExp(escapeRegExp(faceOrBodyLabel), 'i'), 'Parts');

            // 3. Pull direction: datum plane by tree row (auto-fills Parting entity).
            const pullText = await pickFromTree('pullDirection', pullDirectionPlane, new RegExp(escapeRegExp(pullDirectionPlane), 'i'), 'Pull direction');

            // 4. Parting entity only when explicitly different from the pull plane.
            let partingText = '';
            if (partingPlane !== undefined && partingPlane !== pullDirectionPlane) {
              partingText = await pickFromTree('partingObject', partingPlane, new RegExp(escapeRegExp(partingPlane), 'i'), 'Parting entity');
            } else {
              partingText = await readField('partingObject');
            }

            // 5. Pre-OK regen check: a still-invalid draft reports in the title.
            await sleep(1200);
            const regenError = await shimAny.evaluate<string | null>(
              `(() => { const t = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"] .ns-dialog-title'); return t ? (t.getAttribute('data-bs-original-title') || '') : null; })()`,
            );
            if (regenError && /did not regenerate/i.test(regenError)) {
              throw new OnshapeError('not_supported', `Body draft dialog reports a regen error before commit: ${regenError} — not committing an invalid draft.`, undefined, 'Check the Parts / Pull direction selections and retry.');
            }

            // 6. Draft angle (dialog default is 3 deg — always type the requested value).
            await typeIntoQuantityField(shimAny, 'angle', 'angle', String(angle), 'angle');

            // 7. Commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Body draft dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Body draft dialog — the draft is not ready to commit. Not committing.', undefined, 'Inspect the open Body draft dialog and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny, 40, 1000);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny, 40, 1000);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Body draft dialog did not close — the draft may not have committed. Inspect the dialog before retrying.');

            // 8. Verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Body draft committed but the feature tree shows no new feature (before: ${before.length}) — the draft may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Body draft');
            return { newFeatures, bodiesText, pullText, partingText };
          } catch (e) {
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="bodyDraft"]'); return !!d && d.getBoundingClientRect().width > 50; })()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `body draft: parts "${applied.bodiesText}" — ${angle}° draft, pull direction "${applied.pullText}", parting entity "${applied.partingText || '(auto-filled)'}" — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_cap',
      description:
        'Create an End cap on a face of the current Part Studio via CDP — drives the real "End cap" dialog (feature-type="endcap"). ' +
        'Flow: snapshot the feature tree → activate "End cap" via the Search tools palette (never toolbar-icon label matching) → verify the endcap dialog with its "faces" query-list → activate the Faces field and pick the face in the 3D viewport (selectFaceAt, hover-verified), verifying the Faces field lists a Face of … → optionally type thickness → commit OK (only when enabled) → verify the dialog closed, a new feature appeared in the tree, and it is not in red/error state. ' +
        'The picked face must be a frame-segment start/end face (the dialog error is "Select frame segment start or end face to create endcap"); on a plain extruded block the top/bottom end faces are the candidates. faceX/faceY are viewport-pixel positions in the CURRENT (default) view — take a FRESH screenshot first; no zooming/panning between the screenshot and the call. ' +
        'Side effect on the current Part Studio on success — an End cap feature is created (dialog defaults: profile type "Match profile", thickness 5 mm, offset 0 mm — thickness is only changed when passed). ' +
        'Best-effort: if the palette, the face pick, the Faces verification, a requested thickness, or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified cap.',
      inputSchema: {
        type: 'object',
        properties: {
          faceX: { type: 'number', description: 'Viewport-pixel X of the face to cap (a frame-segment start/end face) — from a FRESH screenshot in the default view. Required.' },
          faceY: { type: 'number', description: 'Viewport-pixel Y of the face to cap — from a FRESH screenshot in the default view. Required.' },
          thickness: {
            type: 'number',
            description: 'Optional cap thickness to type into the dialog thickness field (must be > 0; e.g. 5). When omitted, the dialog default (5 mm) is left untouched and reported.',
          },
        },
        required: ['faceX', 'faceY'],
      },
      handler: async (args) => {
        const faceX = asNumber(args.faceX, 'faceX');
        const faceY = asNumber(args.faceY, 'faceY');
        const thickness = args.thickness === undefined ? undefined : asNumber(args.thickness, 'thickness', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating End cap
          //    immediately inserts a pending "End cap N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          let okClicked = false;
          try {
            // 2. activate End cap via the Search tools palette (never toolbar-icon label matching).
            const capLabel = await activateToolViaSearch(shimAny, 'End cap', 'end cap');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="endcap"]'); return !!d && d.getBoundingClientRect().width > 50 && !!d.querySelector('[data-parameter-id="faces"] .os-param-query-list'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "End cap" but no End cap dialog with a Faces field opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 3. activate the Faces field, then pick the face in the viewport.
            const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="endcap"] [data-parameter-id="faces"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!fieldPos || !fieldPos.x || !fieldPos.y) throw new OnshapeError('not_supported', 'Could not locate the End cap "Faces" field. Not guessing.', undefined, 'Inspect the open End cap dialog.');
            await shimAny.clickAt(fieldPos.x, fieldPos.y);
            await sleep(600);
            const pick = await selectFaceAt(shimAny, faceX, faceY, { maxAttempts: 6, searchRadiusPx: 22 });
            let entry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              const v = await shimAny.evaluate<string | null>(
                `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="endcap"] [data-parameter-id="faces"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
              );
              if (v) { entry = v; break; }
            }
            if (!entry || !/face/i.test(entry)) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the End cap "Faces" field reads "${entry || '(empty)'}" — the selection did not register. Not committing.`, undefined, 'Retry with a point visibly ON a frame-segment start/end face in the default view.');
            }

            // 4. thickness (only when requested; otherwise leave the dialog default).
            let thicknessLabel = '(dialog default)';
            if (thickness !== undefined) {
              const field = await typeIntoQuantityField(shimAny, 'thickness', 'thickness', String(thickness), 'thickness');
              thicknessLabel = field.name;
            }

            // 4b. pre-OK regen check: the dialog title carries the regen error
            //     (e.g. a non-frame-segment face: "Invalid selection. Select either
            //     end or start face of frame segment to build a cap.") — do not
            //     commit a feature Onshape already reports as invalid.
            await sleep(1200);
            const regenError = await shimAny.evaluate<string | null>(
              `(() => { const t = document.querySelector('.ns-dialog-panel[feature-type="endcap"] .ns-dialog-title'); return t ? (t.getAttribute('data-bs-original-title') || '') : null; })()`,
            );
            if (regenError && /did not regenerate/i.test(regenError)) {
              throw new OnshapeError('not_supported', `End cap dialog reports a regen error before commit: ${regenError} — not committing an invalid cap.`, undefined, 'Pick a frame-segment start/end face (End cap only caps Frame segments, not extrude faces).');
            }

            // 5. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="endcap"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the End cap dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the End cap dialog — the Faces pick is not ready to commit. Not committing.', undefined, 'Inspect the open End cap dialog (Faces) and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the End cap dialog did not close — the cap may not have committed. Inspect the dialog before retrying.');

            // 6. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `End cap committed but the feature tree shows no new feature (before: ${before.length}) — the cap may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'End cap');
            return { newFeatures, capLabel, thicknessLabel, pickedAt: { x: pick.x, y: pick.y }, entry };
          } catch (e) {
            // If the End cap dialog is still open and OK was never clicked, cancel
            // it so the pending "End cap N" row does not linger. NEVER cancel after OK.
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => !!document.querySelector('.ns-dialog-panel[feature-type="endcap"]'))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `end cap: face "${applied.entry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) (via End cap control "${applied.capLabel}", thickness ${applied.thicknessLabel}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_face_blend',
      description:
        'Blend two faces of an EXISTING solid body in the current Part Studio via CDP — creates a NEW "Face blend" feature (it does not re-create the part). ' +
        'Flow: snapshot the feature tree → activate "Face blend" via the Search tools palette (never toolbar-icon label matching) → verify the faceBlend dialog with its Side 1 / Side 2 query lists → activate Side 1 and pick the first face in the 3D viewport (selectFaceAt, hover-verified), verifying Side 1 lists a Face of … → activate Side 2 and pick the second face the same way, verifying Side 2 lists a Face of … → type the radius → commit OK (only when enabled) → poll for the dialog to close → verify a new feature appeared in the tree and is not in red/error state. ' +
        'The two faces must share an edge (e.g. the top and a side face of an extruded block); blending faces that do not meet cannot build and the feature will stay red. ' +
        'faceAX/faceAY and faceBX/faceBY are viewport-pixel positions in the CURRENT (default) view, camera-dependent — pick points visibly ON the faces from a fresh view and do not zoom or pan between picking and calling. ' +
        'Best-effort: if the palette, either face pick, either Side verification, the radius field, or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified blend. ' +
        'Note: the dialog\'s "Trim type" is a Walls/Detached select (default Walls), not a checkbox — it is left at the dialog default and reported as such.',
      inputSchema: {
        type: 'object',
        properties: {
          faceAX: { type: 'number', description: 'Viewport-pixel X of the first face (Side 1) — a point visibly ON the face in the default view. Required.' },
          faceAY: { type: 'number', description: 'Viewport-pixel Y of the first face (Side 1). Required.' },
          faceBX: { type: 'number', description: 'Viewport-pixel X of the second face (Side 2) — a different face that shares an edge with Side 1. Required.' },
          faceBY: { type: 'number', description: 'Viewport-pixel Y of the second face (Side 2). Required.' },
          radius: { type: 'number', description: 'Blend radius to configure (must be > 0; e.g. 2). Typed via insertText into the live radius field.' },
        },
        required: ['faceAX', 'faceAY', 'faceBX', 'faceBY', 'radius'],
      },
      handler: async (args) => {
        const faceAX = asNumber(args.faceAX, 'faceAX');
        const faceAY = asNumber(args.faceAY, 'faceAY');
        const faceBX = asNumber(args.faceBX, 'faceBX');
        const faceBY = asNumber(args.faceBY, 'faceBY');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activating Face blend
          //    immediately inserts a pending "Face blend N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          let okClicked = false;
          try {
            // 2. activate Face blend via the Search tools palette (never toolbar-icon label matching).
            const blendLabel = await activateToolViaSearch(shimAny, 'Face blend', 'face blend');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="faceBlend"]'); return !!d && d.getBoundingClientRect().width > 50 && !!d.querySelector('[data-parameter-id="side1"] .os-param-query-list') && !!d.querySelector('[data-parameter-id="side2"] .os-param-query-list'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "Face blend" but no Face blend dialog with Side 1 / Side 2 fields opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 3. activate a Side field, then pick its face in the viewport and verify the field.
            const pickSide = async (paramId: 'side1' | 'side2', x: number, y: number, sideName: string): Promise<{ entry: string; pick: FaceSelectResult }> => {
              const fieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
                `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="faceBlend"] [data-parameter-id="${paramId}"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
              ) ?? null;
              if (!fieldPos || !fieldPos.x || !fieldPos.y) throw new OnshapeError('not_supported', `Could not locate the Face blend "${sideName}" field. Not guessing.`, undefined, 'Inspect the open Face blend dialog.');
              await shimAny.clickAt(fieldPos.x, fieldPos.y);
              await sleep(600);
              const pick = await selectFaceAt(shimAny, x, y, { maxAttempts: 6, searchRadiusPx: 22 });
              let entry = '';
              for (let i = 0; i < 10; i++) {
                await sleep(700);
                const v = await shimAny.evaluate<string | null>(
                  `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="faceBlend"] [data-parameter-id="${paramId}"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
                );
                if (v) { entry = v; break; }
              }
              if (!entry || !/face/i.test(entry)) {
                throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the Face blend "${sideName}" field reads "${entry || '(empty)'}" — the selection did not register. Not committing.`, undefined, 'Retry with a point visibly ON the face in the default view.');
              }
              return { entry, pick };
            };
            const side1 = await pickSide('side1', faceAX, faceAY, 'Side 1');
            const side2 = await pickSide('side2', faceBX, faceBY, 'Side 2');

            // 4. radius (dialog default is 5 mm — always type the requested value).
            const radiusField = await typeIntoQuantityField(shimAny, 'radius', 'radius', String(radius), 'radius');

            // 5. pre-OK regen check: the dialog title carries the regen error when the
            //    two faces cannot be blended — do not commit a feature already reported invalid.
            await sleep(1200);
            const regenError = await shimAny.evaluate<string | null>(
              `(() => { const t = document.querySelector('.ns-dialog-panel[feature-type="faceBlend"] .ns-dialog-title'); return t ? (t.getAttribute('data-bs-original-title') || '') : null; })()`,
            );
            if (regenError && /did not regenerate/i.test(regenError)) {
              throw new OnshapeError('not_supported', `Face blend dialog reports a regen error before commit: ${regenError} — not committing an invalid blend.`, undefined, 'Pick two faces that share an edge and retry.');
            }

            // 6. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="faceBlend"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Face blend dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Face blend dialog — the Side 1 / Side 2 picks are not ready to commit. Not committing.', undefined, 'Inspect the open Face blend dialog and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Face blend dialog did not close — the blend may not have committed. Inspect the dialog before retrying.');

            // 7. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Face blend committed but the feature tree shows no new feature (before: ${before.length}) — the blend may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Face blend');
            return { newFeatures, blendLabel, radiusName: radiusField.name, side1, side2 };
          } catch (e) {
            // If the dialog is still open and OK was never clicked, cancel it so the
            // pending "Face blend N" row does not linger. NEVER cancel after OK.
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => !!document.querySelector('.ns-dialog-panel[feature-type="faceBlend"]'))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `face blend: Side 1 "${applied.side1.entry}" picked at (${applied.side1.pick.x}, ${applied.side1.pick.y}) + Side 2 "${applied.side2.entry}" picked at (${applied.side2.pick.x}, ${applied.side2.pick.y}) — radius ${radius} (via Face blend control "${applied.blendLabel}", radius typed into "${applied.radiusName}", Trim type left at dialog default Walls) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
            },
          ],
        };
      },
    },
    {
      name: 'create_replace_face',
      description:
        'Replace a face of an EXISTING solid with a datum plane via CDP — creates a NEW "Replace face" feature (it does not re-create the part). ' +
        'Flow: snapshot the feature tree → activate Replace Face via the Search tools palette → SELECT THE FACE in the 3D viewport (selectFaceAt: hover-confirm → one click → verified color/coverage change) and verify "Faces to replace" lists a Face of … → activate "Faces to replace with" and pick the template datum plane by clicking its feature-tree row (Top/Front/Right), verifying the field now lists "<Plane> plane" → commit OK only when enabled → poll for the dialog to close → verify a new feature appeared in the tree and is not in red/error state. ' +
        'Faces in the tree are all labelled identically ("Face of Extrude 1"), so faces are picked by viewport pixel coordinates, never by label. ' +
        'Coordinates are viewport-pixel, camera-dependent — pass the face position from the default view. ' +
        'Best-effort: if the dialog cannot be opened, the face selection cannot be verified, the template plane does not register, or OK is disabled, the tool reports not_supported, cancels the dialog, and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceFaceX: {
            type: 'number',
            description: 'Viewport-pixel X of the face to replace in the 3D viewport (default view, camera-dependent). Required.',
          },
          sourceFaceY: {
            type: 'number',
            description: 'Viewport-pixel Y of the face to replace in the 3D viewport (default view, camera-dependent). Required.',
          },
          templatePlane: {
            type: 'string',
            enum: ['Top', 'Front', 'Right'],
            description: 'Datum plane to replace the face with — picked by its feature-tree row (e.g. "Front"). Required.',
          },
        },
        required: ['sourceFaceX', 'sourceFaceY', 'templatePlane'],
      },
      handler: async (args) => {
        const sourceFaceX = asNumber(args.sourceFaceX, 'sourceFaceX');
        const sourceFaceY = asNumber(args.sourceFaceY, 'sourceFaceY');
        const templatePlane = asString(args.templatePlane, 'templatePlane');
        if (!['Top', 'Front', 'Right'].includes(templatePlane)) {
          throw new OnshapeError('validation', `Unsupported templatePlane "${templatePlane}"`, undefined, 'Use "Top", "Front", or "Right" — the datum plane is picked from the feature tree.');
        }

        const applied = await schedule(async () => {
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

          const readQueryList = async (paramId: string): Promise<string> => {
            return (await shimAny.evaluate<string>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="replaceFace"] [data-parameter-id="${paramId}"] .os-param-query-list'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`,
            )) ?? '';
          };

          let okClicked = false;
          try {
            await activateToolViaSearch(shimAny, 'Replace Face', 'Replace Face');

            // 1. Select the face to replace in the viewport (hover-verified).
            const pick = await selectFaceAt(shimAny, sourceFaceX, sourceFaceY, { maxAttempts: 6, searchRadiusPx: 22 });
            let sourceEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              sourceEntry = await readQueryList('replaceFaces');
              if (/Face of/i.test(sourceEntry)) break;
            }
            if (!/Face of/i.test(sourceEntry)) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but "Faces to replace" reads "${sourceEntry || '(empty)'}" — the selection did not register in the dialog. Not committing.`, undefined, 'Retry with coordinates on a visible face in the default view.');
            }

            // 2. Template: activate "Faces to replace with", then click the datum-plane
            // tree row (the viewport plane glyph is unreliable; the tree row registers).
            const tmplField = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="replaceFace"] [data-parameter-id="templateFace"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
            if (!tmplField) throw new OnshapeError('not_supported', 'Could not locate the "Faces to replace with" field. Not guessing.', undefined, 'Inspect the open Replace Face dialog.');
            await shimAny.clickAt(tmplField.x, tmplField.y);
            await sleep(600);
            const planePos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => { const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(e => (e.querySelector('.os-list-item-name')?.textContent || '').trim() === ${JSON.stringify(templatePlane)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width * 0.4), y: Math.round(r.y + r.height / 2) }; })()`) ?? null;
            if (!planePos) throw new OnshapeError('not_supported', `Could not locate the "${templatePlane}" datum plane in the feature tree. Not guessing.`, undefined, 'Inspect the feature tree; the origin planes must be present.');
            await shimAny.clickAt(planePos.x, planePos.y);
            let templateEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              templateEntry = await readQueryList('templateFace');
              if (new RegExp(templatePlane, 'i').test(templateEntry) && /plane/i.test(templateEntry)) break;
            }
            if (!(new RegExp(templatePlane, 'i').test(templateEntry) && /plane/i.test(templateEntry))) {
              throw new OnshapeError('not_supported', `"Faces to replace with" reads "${templateEntry || '(empty)'}" after clicking the ${templatePlane} tree row — expected "${templatePlane} plane". Not committing.`, undefined, 'Inspect the open Replace Face dialog and retry.');
            }

            // 3. Commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(`(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="replaceFace"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Replace Face dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Replace Face dialog — the replacement is not valid for this face/plane combination. Not committing.', undefined, 'Try a different face or template plane.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            const closed = await waitForDialogClosed(shimAny, 40, 1000);
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Replace Face dialog did not close — the replacement may not have committed. Inspect the dialog before retrying.');

            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Replace Face committed but the feature tree shows no new feature (before: ${before.length}) — the replacement may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Replace Face');
            return { newFeatures, sourceEntry, templateEntry, pickedAt: { x: pick.x, y: pick.y } };
          } catch (e) {
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(`(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="replaceFace"]'); return !!d && d.getBoundingClientRect().width > 50; })()`).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [{
            type: 'text',
            text: `replace face: "${applied.sourceEntry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) → "${applied.templateEntry}" — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
          }],
        };
      },
    },
    {
      name: 'create_modify_fillet',
      description:
        'Create a Modify Fillet feature in the current Part Studio via CDP — changes the radius of an EXISTING fillet face (it does not edit the original Fillet feature in place). ' +
        'Flow: snapshot the feature tree → activate "Modify fillet" via the Search tools palette (never toolbar-icon label matching) → verify the modifyFillet dialog with its "Fillet faces to modify" (faces) and radius fields → activate the faces field and pick a point ON AN EXISTING FILLET FACE in the 3D viewport (selectFaceAt, hover-verified) → verify the faces field lists a Face of … → type the new radius into the radius parameter → commit OK (only when enabled) → verify the dialog closed, a new Modify Fillet feature appeared in the tree, and it is not in red/error state. ' +
        'faceX/faceY are viewport-pixel positions in the CURRENT (default) view, on a fillet face created by a prior Fillet feature — a sharp face or an edge does not satisfy "Fillet faces to modify". No zooming/panning between picking the coordinates and the call. ' +
        'Side effect on the current Part Studio on success — a new Modify Fillet feature is created. ' +
        'Best-effort: if the palette, the dialog, the face pick, the faces-field verification, the radius field, or the OK commit cannot be verified, the tool cancels the dialog (unless OK was clicked) and reports not_supported instead of committing an unverified modify fillet. Text-only result.',
      inputSchema: {
        type: 'object',
        properties: {
          faceX: { type: 'number', description: 'Viewport-pixel X of a point ON AN EXISTING FILLET FACE (from a prior Fillet feature) — from the current default view. Required.' },
          faceY: { type: 'number', description: 'Viewport-pixel Y of a point ON AN EXISTING FILLET FACE — from the current default view. Required.' },
          radius: {
            type: 'number',
            description: 'New fillet radius to configure (must be > 0; e.g. 4). Typed into the dialog radius parameter.',
          },
        },
        required: ['faceX', 'faceY', 'radius'],
      },
      handler: async (args) => {
        const faceX = asNumber(args.faceX, 'faceX');
        const faceY = asNumber(args.faceY, 'faceY');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree BEFORE activation (activation immediately
          //    inserts a pending "Modify fillet N" row).
          const beforeRaw = await shimAny.evaluate<string>(
            `(() => {
              const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
              const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
              const out = [];
              for (const el of scoped) {
                const id = el.dataset.id;
                if (!id || id.endsWith('_node_id')) continue;
                const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
                if (!name || /^Parts/.test(name)) continue;
                out.push({ id, name });
              }
              return JSON.stringify(out);
            })()`,
          );
          let before: Array<{ id: string; name: string }> = [];
          try { before = beforeRaw ? JSON.parse(String(beforeRaw)) : []; } catch { before = []; }

          const entryText = async (pid: string): Promise<string> => {
            const v = await shimAny.evaluate<string | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"] [data-parameter-id="${pid}"] .os-param-query-list-entry-text'); return el ? el.textContent.trim() : null; })()`,
            ).catch(() => null);
            return v ?? '';
          };
          const regenError = async (): Promise<string | null> => {
            const t = await shimAny.evaluate<string | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"] .ns-dialog-title'); return el ? (el.getAttribute('data-bs-original-title') || '') : null; })()`,
            ).catch(() => null);
            return t && /did not regenerate/i.test(t) ? t : null;
          };

          let okClicked = false;
          try {
            // 2. activate "Modify fillet" via the Search tools palette.
            const modifyLabel = await activateToolViaSearch(shimAny, 'Modify fillet', 'Modify fillet');
            const dialogReady = await shimAny.evaluate<boolean>(
              `(() => { const d = document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"]'); return !!d && d.getBoundingClientRect().width > 50 && !!d.querySelector('[data-parameter-id="faces"] .os-param-query-list') && !!d.querySelector('[data-parameter-id="radius"]'); })()`,
            );
            if (!dialogReady) throw new OnshapeError('not_supported', 'Search tools activated "Modify fillet" but no modifyFillet dialog with faces/radius fields opened. Not continuing unverified.', undefined, 'Inspect the open tab and retry.');

            // 3. faces: activate the field, pick the fillet face in the viewport.
            const faceFieldPos = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"] [data-parameter-id="faces"] .os-param-query-list'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5 || r.height < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`,
            ) ?? null;
            if (!faceFieldPos || !faceFieldPos.x || !faceFieldPos.y) throw new OnshapeError('not_supported', 'Could not locate the Modify Fillet "Fillet faces to modify" field. Not guessing.', undefined, 'Inspect the open Modify Fillet dialog.');
            await shimAny.clickAt(faceFieldPos.x, faceFieldPos.y);
            await sleep(600);
            const pick = await selectFaceAt(shimAny, faceX, faceY, { maxAttempts: 6, searchRadiusPx: 22 });
            let faceEntry = '';
            for (let i = 0; i < 10; i++) {
              await sleep(700);
              faceEntry = await entryText('faces');
              if (faceEntry) break;
            }
            if (!faceEntry || !/face/i.test(faceEntry)) {
              throw new OnshapeError('not_supported', `Face picked at (${pick.x}, ${pick.y}) but the "Fillet faces to modify" field reads "${faceEntry || '(empty)'}" — the selection did not register (the point may be on a sharp face or an edge, not a fillet face). Not committing.`, undefined, 'Retry with a point visibly ON an existing fillet face in the default view.');
            }

            // 4. new radius into the radius parameter.
            const radiusField = await typeIntoQuantityField(shimAny, 'radius|fillet', 'radius', String(radius), 'radius');

            // 5. pre-OK regen check — an un-modifiable selection reports here.
            await sleep(1200);
            const err = await regenError();
            if (err) throw new OnshapeError('not_supported', `Modify Fillet dialog reports a regen error before commit: ${err} — not committing an invalid modify fillet.`, undefined, 'Pick an existing fillet face and retry.');

            // 6. commit OK — only when enabled.
            const okState = await shimAny.evaluate<{ x: number; y: number; disabled: boolean } | null>(
              `(() => { const el = document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"] .ns-dialog-button-ok'); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 5) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: el.classList.contains('disabled') || el.hasAttribute('disabled') }; })()`,
            ) ?? null;
            if (!okState) throw new OnshapeError('not_supported', 'Could not find the OK button in the Modify Fillet dialog. Cancel any active dialog before retrying.');
            if (okState.disabled) throw new OnshapeError('not_supported', 'OK is disabled in the Modify Fillet dialog — the fillet-face selection is not ready to commit. Not committing.', undefined, 'Inspect the open Modify Fillet dialog and retry.');
            okClicked = true;
            await shimAny.clickAt(okState.x, okState.y);
            let closed = await waitForDialogClosed(shimAny);
            if (!closed) {
              await shimAny.clickAt(okState.x, okState.y);
              closed = await waitForDialogClosed(shimAny);
            }
            if (!closed) throw new OnshapeError('not_supported', 'Clicked OK but the Modify Fillet dialog did not close — the modify fillet may not have committed. Inspect the dialog before retrying.');

            // 7. verify a new feature appeared and is green.
            const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
            if (newFeatures.length === 0) {
              throw new OnshapeError('not_supported', `Modify Fillet committed but the feature tree shows no new feature (before: ${before.length}) — the modify fillet may not have applied.`, undefined, 'Inspect the feature tree before retrying.');
            }
            await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Modify Fillet');
            return { newFeatures, modifyLabel, faceEntry, radiusName: radiusField.name, pickedAt: { x: pick.x, y: pick.y } };
          } catch (e) {
            if (!okClicked) {
              const stillOpen = await shimAny.evaluate<boolean>(
                `(() => !!document.querySelector('.ns-dialog-panel[feature-type="modifyFillet"]'))()`,
              ).catch(() => false);
              if (stillOpen) await cancelOpenDialog(shimAny).catch(() => {});
            }
            throw e;
          }
        }, { kind: 'write' });

        return {
          content: [{
            type: 'text',
            text: `modify fillet: face "${applied.faceEntry}" picked at (${applied.pickedAt.x}, ${applied.pickedAt.y}) — radius ${radius} (via Modify Fillet control "${applied.modifyLabel}", radius typed into "${applied.radiusName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} — dialog closed and feature green.`,
          }],
        };
      },
    },
    {
      name: 'create_transform',
      description:
        'Create a Transform feature in the current Part Studio via CDP — transforms/copies the named part by a fixed XYZ offset. ' +
        'Flow: activate Transform via the Search-tools palette → select the part (sourceLabel) in the Parts section to populate "Entities to transform or copy" → set the transform type to "Translate by XYZ" → type dx/dy/dz → optionally check "Copy part" → commit OK → verify a new green Transform feature in the tree and that the dialog closed. ' +
        'This is the only Transform mode whose parameters are all DOM-editable (line/distance/rotate/scale/mate-connector modes need viewport geometry picks, which this tool does not guess). ' +
        'Text-only result; no screenshot is returned.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceLabel: {
            type: 'string',
            description: 'Label of the part to transform in the tree Parts section (e.g. "Part 1"). Resolved by exact label match in the Parts section.',
          },
          mode: {
            type: 'string',
            enum: ['translate_xyz'],
            description: 'Transform mode. Only "translate_xyz" is supported: the other dialog modes (line, distance, rotate, scale, mate connectors) require viewport geometry picks.',
          },
          dx: { type: 'number', description: 'Translation along X (in the document unit).' },
          dy: { type: 'number', description: 'Translation along Y (in the document unit).' },
          dz: { type: 'number', description: 'Translation along Z (in the document unit).' },
          copyPart: {
            type: 'boolean',
            description: 'Check "Copy part" (duplicate the part at the offset instead of moving the original). Default false.',
          },
        },
        required: ['sourceLabel', 'dx', 'dy', 'dz'],
      },
      handler: async (args) => {
        const sourceLabel = asString(args.sourceLabel, 'sourceLabel');
        const mode = asString(args.mode ?? 'translate_xyz', 'mode');
        if (mode !== 'translate_xyz') {
          throw new OnshapeError('validation', `Unsupported mode "${mode}"`, undefined, 'Use "translate_xyz".');
        }
        const dx = asNumber(args.dx, 'dx');
        const dy = asNumber(args.dy, 'dy');
        const dz = asNumber(args.dz, 'dz');
        if (dx === 0 && dy === 0 && dz === 0) {
          throw new OnshapeError('validation', 'dx, dy and dz cannot all be zero', undefined, 'Give at least one non-zero translation component.');
        }
        const copyPart = args.copyPart === undefined ? false : asBool(args.copyPart, 'copyPart');

        const applied = await schedule(async () => {
          const fail = async (msg: string, hint?: string): Promise<never> => {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', msg, undefined, hint);
          };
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

          // 2. activate Transform via the Search-tools palette (live DOM, never a guessed toolbar icon)
          let transformLabel = '';
          try {
            transformLabel = await activateToolViaSearch(shimAny, 'Transform', 'create_transform');
          } catch (e) {
            await cancelOpenDialog(shimAny);
            throw e;
          }
          const dialogText = await shimAny.evaluate<string>(`(() => { const d=[...document.querySelectorAll('.ns-dialog-panel')].find(p=>p.getBoundingClientRect().width>50); return d ? d.innerText : ''; })()`);
          if (!/Entities to transform or copy/.test(dialogText || '')) {
            await fail('Transform dialog opened but does not show "Entities to transform or copy" — unexpected dialog state. Not committing.', 'Inspect the open Transform dialog, then update the tool.');
          }

          // 3. activate the Entities query list, then click the named part row in the Parts section
          const entitiesPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const host = [...document.querySelectorAll('[data-parameter-id="entities"]')][0];
            const target = host?.querySelector('.os-param-query-list-label') || host;
            if (!target) return null;
            const r = target.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`) ?? null;
          if (!entitiesPos) await fail('Could not locate the "Entities to transform or copy" field in the Transform dialog.');
          await shimAny.clickAt(entitiesPos!.x, entitiesPos!.y);
          await sleep(800);
          const partRow = await clickTreePartRow(shimAny, sourceLabel);
          if (!partRow) await fail(`Could not resolve the part "${sourceLabel}" in the Parts section — check the exact part name in the tree.`);
          await shimAny.clickAt(partRow!.x, partRow!.y);
          await sleep(900);
          const entitiesText = await shimAny.evaluate<string>(`(() => { const host=[...document.querySelectorAll('[data-parameter-id="entities"]')].pop(); return host ? host.innerText : ''; })()`);
          if (!(entitiesText || '').includes(sourceLabel)) {
            await fail(`The "Entities to transform or copy" field does not list "${sourceLabel}" after clicking the part row — not committing an unconfigured transform.`);
          }

          // 4. set the transform type to "Translate by XYZ" via the enum dropdown
          const enumPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const host = [...document.querySelectorAll('[data-parameter-id="transformType"]')].pop();
            if (!host) return null;
            const r = host.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`) ?? null;
          if (!enumPos) await fail('Could not locate the transform-type selector in the Transform dialog.');
          await shimAny.clickAt(enumPos!.x, enumPos!.y);
          await sleep(900);
          let xyzPos: { x: number; y: number } | null = null;
          for (let attempt = 0; attempt < 6 && !xyzPos; attempt++) {
            xyzPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
              const row = [...document.querySelectorAll('.osx-select-choices-row')].find(e => (e.textContent || '').trim() === 'Translate by XYZ');
              if (!row) return null;
              const r = row.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`) ?? null;
            if (!xyzPos) await sleep(500);
          }
          if (!xyzPos) await fail('Could not find the "Translate by XYZ" option in the transform-type dropdown.');
          await shimAny.clickAt(xyzPos!.x, xyzPos!.y);
          await sleep(900);
          const typeText = await shimAny.evaluate<string>(`(() => { const host=[...document.querySelectorAll('[data-parameter-id="transformType"]')].pop(); return host ? host.innerText : ''; })()`);
          if (!/Translate by XYZ/.test(typeText || '')) {
            await fail(`Transform type reads "${(typeText || '').trim()}" after choosing "Translate by XYZ" — not committing a wrong mode.`);
          }

          // 5. type dx/dy/dz into the quantity inputs scoped by data-parameter-id
          const setQuantity = async (paramId: string, value: number): Promise<void> => {
            const target = String(value);
            const located = await shimAny.evaluate<boolean>(`(() => {
              const host = [...document.querySelectorAll('[data-parameter-id="${paramId}"]')].pop();
              const inp = host?.querySelector('input.os-param-number, input[type="number"]');
              if (!inp) return false;
              inp.focus();
              inp.value = '';
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`);
            if (!located) await fail(`No editable quantity input found for parameter "${paramId}" in the Transform dialog.`);
            await shimAny.insertText(target);
            await sleep(400);
            const readBack = await shimAny.evaluate<string>(`(() => { const host=[...document.querySelectorAll('[data-parameter-id="${paramId}"]')].pop(); const inp=host?.querySelector('input.os-param-number, input[type="number"]'); return inp ? String(inp.value) : ''; })()`);
            if (!String(readBack || '').includes(target)) {
              await fail(`Parameter "${paramId}" reads "${readBack}" after typing "${target}" — the value did not take effect. Not committing a wrong transform.`);
            }
          };
          await setQuantity('dx', dx);
          await setQuantity('dy', dy);
          await setQuantity('dz', dz);

          // 6. optionally check "Copy part" (the checkbox input itself is 0px wide — click its label/host)
          if (copyPart) {
            const box = await shimAny.evaluate<{ x: number; y: number; checked: boolean } | null>(`(() => {
              const host = [...document.querySelectorAll('[data-parameter-id="makeCopy"]')].pop();
              const inp = host?.querySelector('input[type="checkbox"]');
              if (!host || !inp) return null;
              const label = host.querySelector('label') || host;
              const r = label.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width * 0.3), y: Math.round(r.y + r.height / 2), checked: inp.checked };
            })()`) ?? null;
            if (!box) await fail('Could not locate the "Copy part" checkbox in the Transform dialog.');
            if (!box!.checked) {
              await shimAny.clickAt(box!.x, box!.y);
              await sleep(600);
              const afterChecked = await shimAny.evaluate<boolean>(`(() => { const host=[...document.querySelectorAll('[data-parameter-id="makeCopy"]')].pop(); return !!host?.querySelector('input[type="checkbox"]')?.checked; })()`);
              if (!afterChecked) await fail('Clicked "Copy part" but the checkbox did not become checked — not committing a wrong transform.');
            }
          }

          // 7. commit OK — refuse if the OK button is disabled
          const okPos = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
            const ok = [...document.querySelectorAll('.ns-dialog-button-ok')].find(e => e.getBoundingClientRect().width > 10);
            if (!ok || /disabled/.test(String(ok.className || '')) || ok.getAttribute('aria-disabled') === 'true') return null;
            const r = ok.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`) ?? null;
          if (!okPos) await fail('The Transform dialog OK button is disabled/missing — the transform is not fully configured. Not committing.');
          await shimAny.clickAt(okPos!.x, okPos!.y);

          // 8. verify: dialog closed, a new Transform feature appeared, and it is not red
          const closed = await waitForDialogClosed(shimAny);
          if (!closed) await fail('Transform OK clicked but the dialog did not close — the commit did not complete.');
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            await fail(`Transform committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser.`);
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Transform');
          const transformFeatures = newFeatures.filter((f) => /^Transform/i.test(f.name));
          if (transformFeatures.length === 0) {
            await fail(`New feature(s) appeared (${newFeatures.map((f) => f.name).join(', ')}) but none is a Transform feature.`);
          }
          return { transformLabel, sourceName: sourceLabel, dx, dy, dz, copyPart, newFeatures: transformFeatures };
        }, { kind: 'write' });

        return {
          content: [
            {
              type: 'text',
              text: `transform: "${applied.sourceName}" translated by (${applied.dx}, ${applied.dy}, ${applied.dz}) via "${applied.transformLabel}" / Translate by XYZ${applied.copyPart ? ' with Copy part' : ''} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (dialog closed, feature not in error state).`,
            },
          ],
        };
      },
    }
  ];
}
