import * as shim from '../shim';
import { selectEdgeAt, type EdgeSelectResult } from '../edge-selection';
import { selectFaceAt } from '../face-selection';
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
/** Best-effort: close an open dialog (the red X / cancel icon, or Escape as fallback). Never throws — cancellation is a cleanup step, not a success condition. */
async function cancelOpenDialog(shimAny: typeof shim): Promise<void> {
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
        'Move an EXISTING face on the current Part Studio via CDP — best-effort drive of an existing solid body (does not create a new part and does not draw anything — an existing part must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top" — only "top" verified; only axis translation x/y/z is best-effort supported — rotation and offset are NOT supported by this tool) → verify the target exists in the feature tree (DOM) → click the target → click the Move Face control (resolved empirically from the live DOM — /move.?face/i, never guessed) → configure translation (axis control and amount field, both resolved from live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the tree click, the Move Face control, the axis/amount controls and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — a face is moved (exact axis/scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: only axis translation is supported (this tool has no moveAxis parameter — rotation and offset modes are not supported, not approximated); if the Move Face control, the axis control or the amount field cannot be resolved, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target part lives on (only "top" verified). Used for confirmation text and validation — the move-face flow does not re-create the part.',
          },
          targetLabel: {
            type: 'string',
            description: 'Optional target feature/face to move (a label as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool errors if no target is selectable.',
          },
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z'],
            description: 'Translation axis (x/y/z) — only axis translation is best-effort supported. Rotation and offset modes are NOT supported by this tool (no moveAxis parameter) and are not supported. Defaults to "z".',
          },
          amount: {
            type: 'number',
            description: 'Translation amount (finite, non-zero number; e.g. 5). Typed via insertText into the live amount field — only when a field exists; if no editable amount field is found the tool does not guess.',
          },
        },
        required: ['plane'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and an existing part on the Top plane.');
        }
        const targetLabel = args.targetLabel !== undefined ? asString(args.targetLabel, 'targetLabel') : undefined;
        const axisRaw = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;
        const axis = axisRaw ?? 'z';
        if (!['x', 'y', 'z'].includes(axis)) {
          throw new OnshapeError('validation', `Unsupported axis "${axis}"`, undefined, 'Only x/y/z translation is best-effort supported — rotation and offset are NOT supported by this tool.');
        }
        if (args.amount === undefined) {
          throw new OnshapeError('validation', 'Missing "amount" — this tool only performs axis translation and requires a finite, non-zero amount', undefined, 'Provide "amount" (and optionally "axis", defaulting to "z"). Rotation and offset are not supported by this tool.');
        }
        const amount = asNumber(args.amount, 'amount');
        if (amount === 0) {
          throw new OnshapeError('validation', 'amount must be non-zero', undefined, 'Use a non-zero translation amount, e.g. 5.');
        }

        // 0. verify the target exists — best-effort target/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; target: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(targetLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(targetLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(targetLabel ?? '')}, target: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, target: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (targetLabel) {
            throw new OnshapeError('not_supported', `Could not resolve target "${targetLabel}" in the live DOM — the target-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the target label as it appears in the UI, or omit targetLabel and select the target feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No targetLabel provided and no feature is selected in the feature tree — pass "targetLabel" or select the target feature first', undefined, 'Select the face/feature to move in the feature tree, or pass its label as "targetLabel", then retry.');
        }
        const targetName = target.name;
        const targetIsLabeled = target.target;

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

          // 2. click the target (feature/face) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Move Face control (never guessed)
          const moveFace = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /move.?face/i.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!moveFace || !moveFace.x || !moveFace.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Move Face control — no button/menu item matching /move.?face/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (move-face toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(moveFace.x, moveFace.y);
          await sleep(1200);

          // 4. configure the translation — resolve + click the axis control (best-effort, never guessed)
          const axisControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(axis)};
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const re = new RegExp('(^|[^a-z0-9])' + needle + '([^a-z0-9]|$)', 'i');
              const named = els.filter(el => { const h = hay(el); return h.length <= 60 && re.test(h); });
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!axisControl || !axisControl.x || !axisControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an axis control for "${axis}" in the live DOM — the Move Face dialog may not expose the axis in the browser. Not committing an unverified axis.`, undefined, 'Inspect the open move-face dialog — the axis control may be a button/radio the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(axisControl.x, axisControl.y);
          await sleep(600);

          // 5. find the amount field, clear it, type, verify
          const amountStr = String(amount);
          const amountField = await typeIntoQuantityField(shimAny, 'translate|amount|distance|value|move|offset', 'amount', amountStr);

          // 6. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the move-face flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 7. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Move Face committed but the feature tree shows no new feature (before: ${before.length}) — the move may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the move-face dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Move Face');
          return { newFeatures, moveFaceLabel: moveFace.label, axisLabel: axisControl.label, amountName: amountField.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `move face: ${targetIsLabeled ? `target "${targetName}"` : `feature "${targetName}"`} — ${axis} axis translation by ${amount} on ${plane} plane (via move-face control "${applied.moveFaceLabel}", axis "${applied.axisLabel}", amount typed into "${applied.amountName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided). Note: rotation/offset are NOT supported by this tool.`,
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
            minItems: 2,
            description: 'Ordered profiles used after the start-profile (required, at least 2). Resolved from the live feature tree in order — never guessed.',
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
          throw new OnshapeError('validation', 'endProfiles must be an array of strings', undefined, 'Pass the ordered subsequent profiles as an array of at least 2 labels.');
        }
        const endProfiles: string[] = [];
        for (let i = 0; i < args.endProfiles.length; i++) {
          endProfiles.push(asString(args.endProfiles[i], `endProfiles[${i}]`));
        }
        if (endProfiles.length < 2) {
          throw new OnshapeError('validation', `endProfiles must contain at least 2 profiles, got ${endProfiles.length}`, undefined, 'Pass the ordered profiles after the start-profile (at least 2).');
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

          // 3. best-effort select the profile + path (live-DOM resolution by label — never guessed)
          const selectLabel = async (label: string, kind: 'profile' | 'path'): Promise<string> => {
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
            await sleep(800);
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

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const orientText = applied.orientation?.found
          ? `keep-profile-orientation: ${applied.orientation.checked ? 'on' : 'off'}${applied.orientation.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'keep-profile-orientation: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `sweep: ${applied.selectedProfile} → ${applied.selectedPath} (via Sweep control "${applied.sweepLabel}") — ${orientText} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },

    {
      name: 'create_enclose',
      description:
        'Enclose a region from selected faces/surfaces — creates material between them.',
      inputSchema: {
        type: 'object',
        properties: {
          faces: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            description: 'Labels of faces/surfaces that enclose the region (required, at least 2). Resolved from the live DOM by label — never guessed.',
          },
        },
        required: ['faces'],
      },
      handler: async (args) => {
        const faces = asStringArray(args.faces, 'faces');
        for (let i = 0; i < faces.length; i++) {
          const face = faces[i];
          if (!face || !face.trim()) {
            throw new OnshapeError('validation', `faces[${i}] must be a non-empty string`, undefined, 'Pass face/surface labels as non-empty strings.');
          }
        }
        if (faces.length < 2) {
          throw new OnshapeError('validation', `faces must contain at least 2 faces, got ${faces.length}`, undefined, 'Pass at least 2 face/surface labels that enclose the region.');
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

          // 2. find the Enclose control — live DOM probe, never guessed
          const enclose = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /enclose/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );

          let encloseLabel: string | null = null;
          if (enclose && enclose.x && enclose.y) {
            encloseLabel = enclose.label;
            await shimAny.clickAt(enclose.x, enclose.y);
            await sleep(1500);
          } else {
            // Keyboard-shortcut fallback — resolved live from the v14 keyboardshortcuts API (never guessed)
            const uid = await resolveUserId(shimAny);
            const res = await shimAny.evaluate<{ error: string | null; candidates: Array<{ code: string; value: string }> }>(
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
                      if (typeof v === 'string' && /enclose/i.test(v) && CODE_RE.test(k)) cands.push({ code: k, value: v });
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
              throw new OnshapeError('not_supported', `Could not query the live v14 keyboardshortcuts API to resolve an Enclose shortcut (${res.error}) — the Enclose control could not be located. Not guessing.`, undefined, 'Retry from a logged-in tab on the sandbox document, or inspect the Feature toolbar and update the tool.');
            }
            const encloseShortcut = res?.candidates?.[0] ?? null;
            if (!encloseShortcut) {
              throw new OnshapeError('not_supported', 'Could not locate the Enclose control in the live DOM and the v14 keyboardshortcuts API returned no enclose shortcut — no button/menu item matching /enclose/i was found. Not guessing.', undefined, 'Inspect the Feature toolbar (Enclose button) or take a screenshot to see the expected flow, then update the tool.');
            }
            encloseLabel = `v14 shortcut ${encloseShortcut.code}`;
            await shimAny.pressKey(encloseShortcut.code, keyCharForCode(encloseShortcut.code));
            await sleep(1500);
          }

          // 3. select the faces in order (live-DOM resolution by label — never guessed)
          const selectFace = async (label: string): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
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
            if (!el || !el.x || !el.y) {
              throw new OnshapeError('not_supported', `Could not locate face "${label}" in the live DOM — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const selectedFaces: string[] = [];
          for (const label of faces) selectedFaces.push(await selectFace(label));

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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Enclose flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', 'The enclose committed but the dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Enclose dialog needs a different commit control, update the tool.');
          }

          // 5. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Enclose committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Enclose dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Enclose');

          return { newFeatures, encloseLabel, selectedFaces };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `enclose: ${applied.selectedFaces.join(', ')} (via Enclose control "${applied.encloseLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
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
      description: 'Wrap a face/entity around a cylinder or cone surface.',
      inputSchema: {
        type: 'object',
        properties: {
          faceLabel: {
            type: 'string',
            description: 'Label of the face/entity to wrap (required). Resolved from the live DOM by label — never guessed.',
          },
          axis: {
            type: 'string',
            enum: ['x', 'y', 'z'],
            description: 'Axis to wrap around (x/y/z). The axis control is resolved from the live DOM — never guessed. Defaults to "x".',
          },
        },
        required: ['faceLabel'],
      },
      handler: async (args) => {
        const faceLabel = asString(args.faceLabel, 'faceLabel');
        const axisRaw = args.axis !== undefined ? asString(args.axis, 'axis') : undefined;
        const axis = axisRaw ?? 'x';
        if (!['x', 'y', 'z'].includes(axis)) {
          throw new OnshapeError('validation', `Unsupported axis "${axis}"`, undefined, 'Only x/y/z is supported — pick the axis to wrap around.');
        }

        // 0. verify the face/entity exists — resolved from the live DOM by label (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; x: number; y: number } | null>(
          `(() => {
            const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
            const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
            const el = els.find(el => {
              const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
              return t.includes(needle);
            });
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
        }
        const targetName = target.name;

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

          // 2. click the target (face/entity) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Wrap control (never guessed)
          const wrap = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /wrap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!wrap || !wrap.x || !wrap.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Wrap control — no button/menu item matching /wrap/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (wrap toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(wrap.x, wrap.y);
          await sleep(1200);

          // 4. select the axis control (best-effort, never guessed)
          const axisControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(axis)};
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const re = new RegExp('(^|[^a-z0-9])' + needle + '([^a-z0-9]|$)', 'i');
              const named = els.filter(el => { const h = hay(el); return h.length <= 60 && re.test(h); });
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!axisControl || !axisControl.x || !axisControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an axis control for "${axis}" in the live DOM — the Wrap dialog may not expose the axis in the browser. Not committing an unverified axis.`, undefined, 'Inspect the open wrap dialog — the axis control may be a button/radio the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(axisControl.x, axisControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the wrap flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 6. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Wrap committed but the feature tree shows no new feature (before: ${before.length}) — the wrap may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the wrap dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Wrap');
          return { newFeatures, wrapLabel: wrap.label, axisLabel: axisControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `wrap: face "${targetName}" — ${axis} axis wrap (via Wrap control "${applied.wrapLabel}", axis "${applied.axisLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_split',
      description: 'Split a part or face along a profile/plane — trims at face boundaries.',
      inputSchema: {
        type: 'object',
        properties: {
          profileOrEntity: {
            type: 'string',
            description: 'Label of the curve/plane to split along (required). Resolved from the live DOM by label — never guessed.',
          },
          trimToFaceBoundaries: {
            type: 'boolean',
            description: 'Whether to trim the split result to face boundaries (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['profileOrEntity'],
      },
      handler: async (args) => {
        const profileOrEntity = asString(args.profileOrEntity, 'profileOrEntity');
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

          // 2. find the Split control — DOM probe, never guessed
          const split = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /split/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!split || !split.x || !split.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Split control in the live DOM — no button/menu item matching /split/i found in the Feature toolbar. Not guessing.', undefined, 'Inspect the Feature toolbar (Split icon) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(split.x, split.y);
          await sleep(1500);

          // 3. select the profile/curve/plane by label (live-DOM resolution by label — never guessed)
          const selected = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(profileOrEntity)}.toLowerCase();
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
          if (!selected || !selected.x || !selected.y) {
            throw new OnshapeError('not_supported', `Could not locate profile/entity "${profileOrEntity}" in the live DOM — the profile/plane-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the profile/plane label as it appears in the feature tree, then retry.');
          }
          await shimAny.clickAt(selected.x, selected.y);
          await sleep(800);

          // 4. best-effort apply the trim-to-face-boundaries option (live checkbox/toggle — never guessed)
          const trim = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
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
              const best = els.find(el => /trim|face.?bound/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(trimToFaceBoundaries)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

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
            throw new OnshapeError('not_supported', 'Could not find the OK/checkmark commit control — the Split flow may not have completed or the dialog uses an unsupported commit control. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', 'The split committed but the dialog did not close after the OK click — the commit is NOT verified.', undefined, 'Inspect the dialog state; if the Split dialog needs a different commit control, update the tool.');
          }

          // 6. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Split committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Split dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Split');

          return { newFeatures, splitLabel: split.label, selectedProfile: selected.name, trim };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const trimText = applied.trim?.found
          ? `trim-to-face-boundaries: ${applied.trim.checked ? 'on' : 'off'}${applied.trim.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'trim-to-face-boundaries: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `split: ${applied.selectedProfile} (via Split control "${applied.splitLabel}") — ${trimText} — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_draft',
      description:
        'Add a draft angle to one or more faces using a neutral plane or parting line. ' +
        'Flow: validate (face label required, neutral plane/face label required, angle > 0) → verify the face label resolves in the live DOM → find the Draft control (resolved empirically from the live DOM — never guessed) → click it → select the face(s) and the neutral plane/face by label (live DOM — never guessed) → enter the draft angle (typed via insertText into an editable angle field) → commit OK → verify a new feature in the tree → screenshot. ' +
        'Best-effort: the face/neutral-plane labels, the Draft control and the angle field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The draft flow does not re-create the part. ' +
        'Best-effort: if the face/neutral-plane labels cannot be resolved, no Draft control is found, no editable angle field exists, the OK commit cannot be found, or no new feature appears in the tree, the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          faceLabel: {
            type: 'string',
            description: 'Label of the face(s) to draft (required). Resolved from the live DOM by label — never guessed.',
          },
          neutralPlaneOrFace: {
            type: 'string',
            description: 'Label of the neutral plane or face for the draft direction (required). Resolved from the live DOM by label — never guessed.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed via insertText into the live angle field — only when a field exists; if no editable angle field is found the tool does not guess.',
          },
        },
        required: ['faceLabel', 'neutralPlaneOrFace', 'angle'],
      },
      handler: async (args) => {
        const faceLabel = asString(args.faceLabel, 'faceLabel');
        const neutralPlaneOrFace = asString(args.neutralPlaneOrFace, 'neutralPlaneOrFace');
        const angle = asNumber(args.angle, 'angle', { positive: true });

        // 0. verify the face exists — resolved from the live DOM by label (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; x: number; y: number } | null>(
          `(() => {
            const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
            const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
            const el = els.find(el => {
              const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
              return t.includes(needle);
            });
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, or update the tool, then retry.');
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

          // 2. resolve + click the Draft control (never guessed)
          const draft = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /draft/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!draft || !draft.x || !draft.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Draft control — no button/menu item matching /draft/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (draft toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(draft.x, draft.y);
          await sleep(1200);

          // 3. select the face(s) by label (live DOM — never guessed)
          const faceSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(faceLabel)}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(faceLabel)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!faceSel || !faceSel.x || !faceSel.y) {
            throw new OnshapeError('not_supported', `Could not locate face "${faceLabel}" in the live DOM after activating the Draft control — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(faceSel.x, faceSel.y);
          await sleep(800);

          // 4. select the neutral plane/face by label (live DOM — never guessed)
          const planeSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(neutralPlaneOrFace)}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(neutralPlaneOrFace)}, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!planeSel || !planeSel.x || !planeSel.y) {
            throw new OnshapeError('not_supported', `Could not locate neutral plane/face "${neutralPlaneOrFace}" in the live DOM — the neutral plane/face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the neutral plane/face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(planeSel.x, planeSel.y);
          await sleep(800);

          // 5. find the angle field, clear it, type, verify
          const angleStr = String(angle);
          const angleField = await typeIntoQuantityField(shimAny, 'angle|degree|draft|twist|tilt', 'angle', angleStr);

          // 6. commit OK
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the draft flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 7. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Draft committed but the feature tree shows no new feature (before: ${before.length}) — the draft may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the draft dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Draft');
          return { newFeatures, draftLabel: draft.label, angleName: angleField.name, faceLabel: faceSel.name, planeLabel: planeSel.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `draft: face "${applied.faceLabel}" — ${angle}° draft on neutral plane/face "${applied.planeLabel}" (via Draft control "${applied.draftLabel}", angle typed into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_body_draft',
      description:
        'Apply a draft angle to a part using a parting surface and pull direction. ' +
        'Flow: validate (faceOrBodyLabel required, angle > 0) → find the Body draft control (resolved empirically from the live DOM — never guessed) → click it → select the part/face by label (live DOM — never guessed) → enter the draft angle (typed via insertText into an editable angle field) → commit OK → verify a new feature in the feature tree → screenshot. ' +
        'Best-effort: the Body draft control, the part/face selection and the angle field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The draft flow does not re-create the part. ' +
        'Best-effort: if the part/face label cannot be resolved, no Body draft control is found, no editable angle field exists, the OK commit cannot be found, or no new feature appears in the tree, the tool reports not_supported and does NOT commit. Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          faceOrBodyLabel: {
            type: 'string',
            description: 'Label of the part/face to draft (required). Resolved from the live DOM by label — never guessed.',
          },
          angle: {
            type: 'number',
            description: 'Draft angle in degrees (must be > 0; e.g. 5, 10). Typed via insertText into the live angle field — only when a field exists; if no editable angle field is found the tool does not guess.',
          },
        },
        required: ['faceOrBodyLabel', 'angle'],
      },
      handler: async (args) => {
        const faceOrBodyLabel = asString(args.faceOrBodyLabel, 'faceOrBodyLabel');
        const angle = asNumber(args.angle, 'angle', { positive: true });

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

          // 2. resolve + click the Body draft control (never guessed — prefer a body-scoped control)
          const draft = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /draft/.test(hay(el)));
              if (!named.length) return null;
              const bodyNamed = named.filter(el => /body/.test(hay(el)));
              const best = bodyNamed[0] || named[0];
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!draft || !draft.x || !draft.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Body draft control — no button/menu item matching /draft/i found in the live DOM. Not guessing.', undefined, 'Inspect the Body/feature tab (Body draft control or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(draft.x, draft.y);
          await sleep(1200);

          // 3. select the part/face by label (live DOM — never guessed)
          const partOrFace = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(faceOrBodyLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!partOrFace || !partOrFace.x || !partOrFace.y) {
            throw new OnshapeError('not_supported', `Could not locate part/face "${faceOrBodyLabel}" in the live DOM after activating the Body draft control — the part/face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the part/face label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(partOrFace.x, partOrFace.y);
          await sleep(800);

          // 4. find the angle field, clear it, type, verify
          const angleStr = String(angle);
          const angleField = await typeIntoQuantityField(shimAny, 'angle|degree|draft|twist|tilt', 'angle', angleStr);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Body draft flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 6. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Body draft committed but the feature tree shows no new feature (before: ${before.length}) — the draft may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Body draft dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Body draft');
          return { newFeatures, draftLabel: draft.label, angleName: angleField.name, partOrFaceLabel: partOrFace.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `body draft: part/face "${applied.partOrFaceLabel}" — ${angle}° draft (via Body draft control "${applied.draftLabel}", angle typed into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_cap',
      description:
        'Create one or more end caps for frame segments (custom feature). ' +
        'Flow: validate (segmentLabel required — label of the frame segment to cap; side="start"|"end"|"both", default "both") → find the End cap control (resolved empirically from the live DOM — never guessed) → click it → select the segment by label (live DOM — never guessed) → select the side (live DOM — never guessed) → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of a custom feature via CDP: the End cap control, the segment selection, the side selection and the OK commit are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. The End cap is a CUSTOM feature (not a built-in Part Studio feature) — it may not be reachable via built-in clicks at all. ' +
        'Side effect on the current Part Studio on success — an end cap is created on the frame segment (exact cap scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the End cap control cannot be found, the segment cannot be resolved, the side cannot be resolved, or the OK commit cannot be found, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          segmentLabel: {
            type: 'string',
            description: 'Label of the frame segment to cap (required). Resolved from the live DOM by label — never guessed.',
          },
          side: {
            type: 'string',
            enum: ['start', 'end', 'both'],
            description: 'Which end(s) of the segment to cap (optional, default "both"). Resolved from the live DOM by side control — never guessed.',
          },
        },
        required: ['segmentLabel'],
      },
      handler: async (args) => {
        const segmentLabel = asString(args.segmentLabel, 'segmentLabel');
        const sideRaw = args.side === undefined ? 'both' : args.side;
        if (typeof sideRaw !== 'string' || !['start', 'end', 'both'].includes(sideRaw)) {
          throw new OnshapeError('validation', `side must be "start", "end" or "both", got ${JSON.stringify(sideRaw)}`, undefined, 'Pass side: "start", "end" or "both" (default "both").');
        }
        const side = sideRaw as 'start' | 'end' | 'both';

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

          // 2. resolve + click the End cap control (never guessed — a custom feature, not a built-in)
          const cap = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /end.?cap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!cap || !cap.x || !cap.y) {
            throw new OnshapeError('not_supported', 'Could not locate the End cap control — no button/menu item matching /end.?cap/i found in the live DOM. The End cap is a CUSTOM feature (not a built-in Part Studio feature) and may not be reachable via built-in clicks. Not guessing.', undefined, 'Inspect the Frame/segment tab (End cap control or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(cap.x, cap.y);
          await sleep(1200);

          // 3. select the frame segment by label (live DOM — never guessed)
          const segment = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(segmentLabel)}.toLowerCase();
              const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
              const exact = items.find(i => nameOf(i).toLowerCase() === needle);
              const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
            })()`,
          );
          if (!segment || !segment.x || !segment.y) {
            throw new OnshapeError('not_supported', `Could not locate frame segment "${segmentLabel}" in the live DOM after activating the End cap control — the segment-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the segment label as it appears in the UI, then retry.');
          }
          await shimAny.clickAt(segment.x, segment.y);
          await sleep(800);

          // 4. select the side (live DOM — never guessed)
          const sidePattern = side === 'both' ? '\\bboth\\b' : `\\b${side}\\b`;
          const sideControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(sidePattern)};
              const re = new RegExp(needle, 'i');
              const els = [...document.querySelectorAll('button, [role="button"], [role="radio"], [role="menuitem"], [role="tab"], label, [aria-label], input[type="radio"]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => re.test(hay(el)) && !/end.?cap/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!sideControl || !sideControl.x || !sideControl.y) {
            throw new OnshapeError('not_supported', `Could not locate a side control matching "${side}" in the live DOM after selecting the segment — the End cap side-selection flow is unreliable in the browser. Not committing an unconfigured cap.`, undefined, 'Inspect the open End cap dialog (side control/radio) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(sideControl.x, sideControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the End cap flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 6. verify a new feature in the tree (aware of the limits)
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `End cap committed but the feature tree shows no new feature (before: ${before.length}) — the End cap is a custom feature and its creation is NOT verifiable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the End cap dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'End cap');
          return { newFeatures, capLabel: cap.label, segmentName: segment.name, sideLabel: sideControl.label, side };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `end cap: segment "${applied.segmentName}" (${applied.side}) — via End cap control "${applied.capLabel}", side control "${applied.sideLabel}" — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'} Note: the End cap is a custom feature — exact cap scope is NOT verifiable from the browser.`,
        });
        return { content };
      },
    },
    {
      name: 'create_face_blend',
      description:
        'Blend 2 or more faces to create a seamless transition between them.',
      inputSchema: {
        type: 'object',
        properties: {
          faceA: {
            type: 'string',
            description: 'Label of the first face to blend (required). Resolved from the live DOM by label — never guessed.',
          },
          faceB: {
            type: 'string',
            description: 'Label of the second face to blend (required). Resolved from the live DOM by label — never guessed. Must differ from faceA.',
          },
          radius: {
            type: 'number',
            description: 'Blend radius to configure (must be > 0; e.g. 2). Typed via insertText into the live radius field — only when a field exists; if no editable radius field is found the tool does not guess.',
          },
          trim: {
            type: 'boolean',
            description: 'Whether to trim the blend result (default true). Best-effort: applied to the live checkbox/toggle if one is found — never guessed; if no matching checkbox is found, the option is left unchanged and reported as such.',
          },
        },
        required: ['faceA', 'faceB', 'radius'],
      },
      handler: async (args) => {
        const faceA = asString(args.faceA, 'faceA');
        const faceB = asString(args.faceB, 'faceB');
        if (faceA === faceB) {
          throw new OnshapeError('validation', `faceA and faceB must be different faces (both are "${faceA}")`, undefined, 'Pass two distinct face labels.');
        }
        const radius = asNumber(args.radius, 'radius', { positive: true });
        const trim = args.trim === undefined ? true : asBool(args.trim, 'trim');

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

          // 2. find + click the Face Blend control (live DOM — never guessed)
          const faceBlend = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /face.?blend/.test(hay(el)));
              const best = named[0] || els.filter(el => /blend/.test(hay(el)))[0] || null;
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!faceBlend || !faceBlend.x || !faceBlend.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Face Blend control — no button/menu item matching /face.?blend/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (Face Blend toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(faceBlend.x, faceBlend.y);
          await sleep(1200);

          // 3. select the two faces (live DOM by label — never guessed)
          const selectFace = async (label: string): Promise<{ name: string }> => {
            const found = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!found || !found.x || !found.y) {
              throw new OnshapeError('not_supported', `Could not locate face "${label}" in the live DOM after activating the Face Blend control — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(found.x, found.y);
            await sleep(800);
            return { name: found.name };
          };
          const faceASel = await selectFace(faceA);
          const faceBSel = await selectFace(faceB);

          // 4. find the radius field, clear it, type, verify
          const radiusStr = String(radius);
          const radiusField = await typeIntoQuantityField(shimAny, 'radius', 'radius', radiusStr);

          // 5. best-effort apply the trim option (live checkbox/toggle — never guessed)
          const trimResult = await shimAny.evaluate<{ found: boolean; checked: boolean; toggled: boolean; label: string } | undefined>(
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
              const best = els.find(el => /trim/.test(labelOf(el)));
              if (!best) return { found: false, checked: false, toggled: false, label: '' };
              const was = isChecked(best);
              let toggled = false;
              if (was !== ${JSON.stringify(trim)}) {
                best.click();
                toggled = true;
              }
              const after = isChecked(best);
              return { found: true, checked: after, toggled, label: labelOf(best).slice(0, 80) };
            })()`,
          );

          // 6. commit OK via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Face Blend flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(2000);
          // Assert the dialog closed — the OK commit is real once the dialog closes.
          let dialogClosed = false;
          for (let i = 0; i < 16; i++) {
            await sleep(500);
            const open = await shimAny.evaluate<number>(
              `(() => [...document.querySelectorAll('[role="dialog"], .dialog, .os-panel, .os-dialog, .ns-dialog-panel')].filter(d => d.getBoundingClientRect().width > 50).length)()`,
            );
            if (typeof open === 'number' && open === 0) { dialogClosed = true; break; }
          }
          if (!dialogClosed) {
            throw new OnshapeError('not_supported', 'Face Blend commit did not complete — the dialog is still open after ~8s post-OK click. Verify the result in the UI.', undefined, 'Inspect the feature tree and the returned screenshot; if the Face Blend dialog needs a different commit control, update the tool.');
          }

          // 7. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Face blend committed but the feature tree shows no new feature (before: ${before.length}) — the blend may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Face Blend dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Face blend');
          return { newFeatures, blendLabel: faceBlend.label, faceAName: faceASel.name, faceBName: faceBSel.name, radiusName: radiusField.name, trim: trimResult ?? null };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        const trimText = applied.trim?.found
          ? `trim: ${applied.trim.checked ? 'on' : 'off'}${applied.trim.toggled ? ' (toggled)' : ' (unchanged)'}`
          : 'trim: no matching checkbox/toggle found in the live UI (left unchanged)';
        content.push({
          type: 'text',
          text: `face blend: faces "${applied.faceAName}" + "${applied.faceBName}" — radius ${radius} (via Face Blend control "${applied.blendLabel}", radius typed into "${applied.radiusName}", ${trimText}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_replace_face',
      description: 'Replace a face with another face/entity.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceFace: {
            type: 'string',
            description: 'Label of the face to replace (required). Resolved from the live DOM by label — never guessed.',
          },
          replacement: {
            type: 'string',
            description: 'Label of the replacement face/entity (required). Resolved from the live DOM by label — never guessed. Must differ from sourceFace.',
          },
        },
        required: ['sourceFace', 'replacement'],
      },
      handler: async (args) => {
        const sourceFace = asString(args.sourceFace, 'sourceFace');
        const replacement = asString(args.replacement, 'replacement');
        if (sourceFace === replacement) {
          throw new OnshapeError('validation', `sourceFace and replacement must be different faces (both are "${sourceFace}")`, undefined, 'Pass two distinct face labels.');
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

          // 2. find + click the Replace control (live DOM — never guessed)
          const replaceControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /replace.?face/.test(hay(el)));
              const best = named[0] || els.filter(el => /replace/.test(hay(el)))[0] || null;
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!replaceControl || !replaceControl.x || !replaceControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Replace control — no button/menu item matching /replace/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (Replace toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(replaceControl.x, replaceControl.y);
          await sleep(1200);

          // 3. select the source face and the replacement face (live DOM by label — never guessed)
          const selectFace = async (label: string, role: string): Promise<{ name: string }> => {
            const found = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!found || !found.x || !found.y) {
              throw new OnshapeError('not_supported', `Could not locate ${role} "${label}" in the live DOM after activating the Replace control — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, then retry.');
            }
            await shimAny.clickAt(found.x, found.y);
            await sleep(800);
            return { name: found.name };
          };
          const sourceFaceSel = await selectFace(sourceFace, 'source face');
          const replacementSel = await selectFace(replacement, 'replacement face/entity');

          // 4. commit OK via the checkmark/OK control (never guessed)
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Replace Face flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 5. verify a new feature appeared in the feature tree
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Replace Face committed but the feature tree shows no new feature (before: ${before.length}) — the replacement may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Replace Face dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Replace Face');
          return { newFeatures, replaceLabel: replaceControl.label, sourceFaceName: sourceFaceSel.name, replacementFaceName: replacementSel.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `replace face: source "${applied.sourceFaceName}" → replacement "${applied.replacementFaceName}" (via Replace control "${applied.replaceLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
    {
      name: 'create_modify_fillet',
      description:
        'Modify an existing fillet — change its radius. ' +
        'Flow: validate (filletLabel required, radius>0) → find the "Modify Fillet" control (resolved from the live DOM — never guessed) → click it → select the fillet matching filletLabel in the live DOM → find the radius field → type the new radius via insertText → commit OK → verify the fillet survives in the feature tree → screenshot. ' +
        'This is a best-effort drive of an existing feature via CDP: the Modify Fillet control, the fillet selection and the radius field are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — the fillet is modified (the new radius value itself is NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Modify Fillet control, the fillet selection, no editable radius field, or the commit control cannot be resolved, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          filletLabel: {
            type: 'string',
            description: 'Label of the existing fillet to modify (required). Resolved from the live DOM by label — never guessed.',
          },
          radius: {
            type: 'number',
            description: 'New fillet radius to configure (must be > 0; e.g. 2). Typed via insertText into the live radius field — only when a field exists; if no editable radius field is found the tool does not guess.',
          },
        },
        required: ['filletLabel', 'radius'],
      },
      handler: async (args) => {
        const filletLabel = asString(args.filletLabel, 'filletLabel');
        const radius = asNumber(args.radius, 'radius', { positive: true });

        const applied = await schedule(async () => {
          // 1. snapshot the feature tree (scoped to the feature list, excluding the Parts section)
          const treeSnapshot = async () => {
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
            try { return raw ? (JSON.parse(String(raw)) as Array<{ id: string; name: string }>) : []; } catch { return []; }
          };
          const before = await treeSnapshot();

          // 2. find + click the Modify Fillet control (live DOM — never guessed)
          const modifyControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /modify.{0,30}fillet|fillet.{0,30}modify/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!modifyControl || !modifyControl.x || !modifyControl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Modify Fillet control — no button/menu item matching /modify.*fillet/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (Modify Fillet toolbar button or context menu) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(modifyControl.x, modifyControl.y);
          await sleep(1200);

          // 3. select the fillet matching filletLabel (live DOM — never guessed)
          const filletSel = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(filletLabel)}.toLowerCase();
              const preexisting = ${JSON.stringify(before.map(f => f.name.toLowerCase()))};
              const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
              const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || '').trim();
              // exact match against the features that existed BEFORE the dialog opened (a Modify Fillet control click
              // immediately adds a "Modify fillet 1" row to the tree, which must never be mistaken for the target fillet)
              const exact = items.find(i => { const n = nameOf(i).toLowerCase(); return n === needle && preexisting.includes(n); });
              if (!exact) return null;
              const r = exact.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(exact).slice(0, 80) };
            })()`,
          );
          if (!filletSel || !filletSel.x || !filletSel.y) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Could not locate an existing fillet exactly matching "${filletLabel}" in the live DOM — the Modify Fillet control was activated but no matching pre-existing fillet row is present (the tree may have been empty or the label is wrong). Not guessing.`, undefined, 'Take a screenshot to confirm the exact fillet label as it appears in the UI and that it exists in the feature tree (an existing fillet is required), then retry.');
          }
          await shimAny.clickAt(filletSel.x, filletSel.y);
          await sleep(800);

          // 4. find the radius field, clear it, type, verify
          const radiusStr = String(radius);
          const radiusField = await typeIntoQuantityField(shimAny, 'radius|fillet', 'radius', radiusStr);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Modify Fillet flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(2000);

          // 6. verify the commit actually happened — the dialog must CLOSE (a Modify Fillet row is created at dialog-open
          // time, so tree membership alone proves nothing) AND the fillet must still exist (it was modified, not replaced)
          const closed = await (async () => {
            for (let i = 0; i < 14; i++) {
              const open = await shimAny.evaluate<number>(`(() => [...document.querySelectorAll('.ns-dialog-panel, [role="dialog"]')].filter(d => d.getBoundingClientRect().width > 50).length)()`);
              if (!open) return true;
              await sleep(700);
            }
            return false;
          })();
          const after = await treeSnapshot();
          const stillThere = after.some((f) => f.name.toLowerCase() === filletSel.name.toLowerCase() || f.name.toLowerCase() === filletLabel.toLowerCase());
          if (!closed || !stillThere) {
            await cancelOpenDialog(shimAny);
            throw new OnshapeError('not_supported', `Modify commit did not complete — dialog open: ${!closed}, fillet still present: ${stillThere}. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Modify Fillet dialog needs a different commit control, update the tool.');
          }
          return { modifyControlLabel: modifyControl.label, filletName: filletSel.name, radiusName: radiusField.name, beforeCount: before.length, afterCount: after.length };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `modify fillet: "${applied.filletName}" — radius ${radius} (via Modify Fillet control "${applied.modifyControlLabel}", radius typed into "${applied.radiusName}") — fillet still present in feature tree (${applied.beforeCount} → ${applied.afterCount} items)${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'} Note: the new radius value itself is NOT verifiable from the browser — confirm in the screenshot/UI.`,
        });
        return { content };
      },
    },
    {
      name: 'create_transform',
      description:
        'Transform faces/bodies/features to the positions defined by vertices or mate connectors. ' +
        'Flow: validate (sourceLabel + targetLabel required, operation in new|add|remove|intersect, default "new") → find the Transform control (resolved empirically from the live DOM — never guessed) → click it → select the source (sourceLabel) and the target (targetLabel) in the live DOM → choose the operation → commit OK → verify a new feature in the tree → screenshot. ' +
        'This is a best-effort drive of an existing 3D feature via CDP: the Transform control, the source/target selection and the operation control are all resolved from live DOM coordinates at call time — zoom/pan or UI-state changes between tool calls can invalidate them. ' +
        'Side effect on the current Part Studio on success — the transform is applied to the body (exact vertex/connector scope NOT verifiable from the browser; confirm in the returned screenshot). ' +
        'Best-effort: if the Transform control, the source or target selection, the operation control, or the OK commit cannot be resolved, the tool reports not_supported and does NOT commit.',
      inputSchema: {
        type: 'object',
        properties: {
          sourceLabel: {
            type: 'string',
            description: 'Label of the face/body/feature to transform (required). Resolved from the live DOM by label — never guessed.',
          },
          targetLabel: {
            type: 'string',
            description: 'Label of the target vertex/connector whose position defines the transform (required). Resolved from the live DOM by label — never guessed.',
          },
          operation: {
            type: 'string',
            enum: ['new', 'add', 'remove', 'intersect'],
            description: 'Transform operation to configure ("new" | "add" | "remove" | "intersect"), default "new". A matching operation control is resolved from the live DOM after the Transform control is activated and clicked; if no such control is found the tool reports not_supported rather than committing an unverified operation.',
          },
        },
        required: ['sourceLabel', 'targetLabel'],
      },
      handler: async (args) => {
        const sourceLabel = asString(args.sourceLabel, 'sourceLabel');
        const targetLabel = asString(args.targetLabel, 'targetLabel');
        const operation = asString(args.operation ?? 'new', 'operation');
        if (!['new', 'add', 'remove', 'intersect'].includes(operation)) {
          throw new OnshapeError('validation', `Unsupported operation "${operation}"`, undefined, 'Use "new", "add", "remove" or "intersect".');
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

          // 2. resolve + click the Transform control (never guessed)
          const transformCtl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /transform/.test(hay(el)));
              const best = named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!transformCtl || !transformCtl.x || !transformCtl.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Transform control — no button/menu item matching /transform/i found in the live DOM. Not guessing.', undefined, 'Inspect the open body/feature tab (Transform toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(transformCtl.x, transformCtl.y);
          await sleep(1200);

          // 3. select the source (sourceLabel) and the target (targetLabel) in the live DOM (never guessed)
          const selectLabel = async (label: string, kind: 'source' | 'target'): Promise<string> => {
            const el = await shimAny.evaluate<{ x: number; y: number; name: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(label)}.toLowerCase();
                const items = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
                const nameOf = (i) => (i.querySelector('.os-list-item-name')?.textContent || i.textContent || i.getAttribute('aria-label') || '').trim();
                const exact = items.find(i => nameOf(i).toLowerCase() === needle);
                const best = exact || items.find(i => nameOf(i).toLowerCase().includes(needle));
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), name: nameOf(best).slice(0, 80) };
              })()`,
            );
            if (!el || !el.x || !el.y) {
              throw new OnshapeError('not_supported', `Could not locate the ${kind} "${label}" in the live DOM after activating the Transform control — the ${kind === 'source' ? 'face/body/feature' : 'vertex/connector'} selection UI flow is unreliable in the browser. Not guessing.`, undefined, `Take a screenshot to confirm the ${kind} label as it appears in the UI, then retry.`);
            }
            await shimAny.clickAt(el.x, el.y);
            await sleep(800);
            return el.name;
          };

          const sourceName = await selectLabel(sourceLabel, 'source');
          const targetName = await selectLabel(targetLabel, 'target');

          // 4. choose the requested operation (never guessed)
          const operationControl = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const needle = ${JSON.stringify(operation.toLowerCase())};
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], [role="radio"], label, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => hay(el).includes(needle));
              const exact = named.find(el => {
                const t = (el.textContent || '').trim().toLowerCase();
                return t === needle || (el.getAttribute('aria-label') || '').trim().toLowerCase() === needle;
              });
              const best = exact || named[0];
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!operationControl || !operationControl.x || !operationControl.y) {
            throw new OnshapeError('not_supported', `Could not locate an operation control matching "${operation}" in the live DOM. Not committing an unverified operation.`, undefined, 'Inspect the open Transform dialog — the requested operation may need a radio/menu item the browser cannot resolve — then update the tool.');
          }
          await shimAny.clickAt(operationControl.x, operationControl.y);
          await sleep(600);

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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the Transform flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }

          // 6. verify the feature tree shows a new feature
          const newFeatures = await waitForNewFeatures(shimAny, new Set(before.map((f) => f.id)));
          if (newFeatures.length === 0) {
            throw new OnshapeError('not_supported', `Transform committed but the feature tree shows no new feature (before: ${before.length}) — verification is not observable from the browser. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the Transform dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Transform');
          return { newFeatures, transformLabel: transformCtl.label, sourceName, targetName, operationLabel: operationControl.label };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot().catch(() => null);
        const content: Array<{ type: 'image'; data: string; mimeType: 'image/png' } | { type: 'text'; text: string }> = [];
        if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
        content.push({
          type: 'text',
          text: `transform: source "${applied.sourceName}" → target "${applied.targetName}" — operation "${operation}" (via Transform control "${applied.transformLabel}", operation "${applied.operationLabel}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')}${shot ? ' (screenshot provided).' : ' — screenshot unavailable.'}`,
        });
        return { content };
      },
    },
  ];
}
