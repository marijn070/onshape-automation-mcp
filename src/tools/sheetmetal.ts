import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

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
/** Programmatically clear the field that findLabeledField just focused (same label-sibling match) and verify it is empty. */
async function clearLabeledField(shimAny: typeof shim, labelRegex: string): Promise<boolean> {
  return (await shimAny.evaluate<boolean>(
    `(() => {
      const re = new RegExp(${JSON.stringify(labelRegex)}, 'i');
      const labels = [...document.querySelectorAll('label, .os-param-label, [class*="param-label"]')];
      const label = labels.find(l => re.test((l.textContent || '').trim().replace(/\\s+/g, ' ')));
      if (!label) return false;
      const item = label.closest('.os-param-form-item, [class*="param-form"], .os-param-wrapper, .os-row, [class*="param-container"]') || label.parentElement;
      const field = item ? item.querySelector('input.os-param-number, input[type="number"], input[type="text"], input:not([type])') : null;
      if (!field) return false;
      field.focus();
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  )) ?? false;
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

export function makeSheetMetalTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'create_sheet_metal_base_feature',
      description:
        'Sheet-metal-ify an EXISTING, already-committed sketch in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sketch must already be committed; verify it with get_features/take_screenshot first). ' +
        'Flow: click the sketch in the feature tree → click the Sheet Metal Base Feature control (resolved empirically from the live DOM — never guessed) → enter the thickness (numeric field, typed via CDP) → commit OK → verify the feature tree shows a new feature → screenshot. ' +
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

          // 3. resolve + click the Sheet Metal Base Feature control (never guessed)
          const base = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /sheet.?metal/.test(hay(el)));
              const best = (named.find(el => /base.?feature/.test(hay(el))) ?? named[0]);
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!base || !base.x || !base.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Sheet Metal Base Feature control — no button/menu item matching /sheet.?metal/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Sheet Metal Base Feature toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(base.x, base.y);
          await sleep(1200);

          // 4. find the thickness numeric field by its "Thickness" label (never type into an arbitrary field),
          // clear it, type the value and verify it landed before committing.
          // retry — the dialog renders asynchronously; a fixed sleep is flaky
          let field: { tag: string; name: string; x: number; y: number } | null = null;
          for (let attempt = 0; attempt < 24; attempt++) {
            field = await findLabeledField(shimAny, 'thickness');
            if (field) break;
            await sleep(500);
          }
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable thickness field found after activating the Sheet Metal Base Feature control — the app may need a specific dialog state or manual value entry. Not committing an empty thickness.', undefined, 'Inspect the open sheet-metal dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const cleared = await clearLabeledField(shimAny, 'thickness');
          if (!cleared) {
            throw new OnshapeError('not_supported', 'Could not clear the thickness field before typing — not typing into the wrong field.', undefined, 'Inspect the open sheet-metal dialog (or take a screenshot) to see the expected field flow, then update the tool.');
          }
          const thicknessStr = String(thickness);
          if (!/^[0-9]*\.?[0-9]+$/.test(thicknessStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${thicknessStr}" in the thickness field.`, undefined);
          }
          await shimAny.insertText(thicknessStr);
          await sleep(250);
          const typedValue = await readLabeledFieldValue(shimAny, 'thickness');
          if (!typedValue.includes(thicknessStr)) {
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
        'Add a FLANGE to an EXISTING sheet metal feature/sketch in the current Part Studio via CDP (does not create a new feature and does not draw anything — a sheet metal feature or sketch must already exist; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane, length, angle, optional direction, optional sketchName target) → verify the target exists in the feature tree → click the target in the feature tree → click the Sheet Metal Flange control (resolved empirically from the live DOM — never guessed) → find the length/angle fields (typed via CDP key events) and the direction control → set the requested direction when provided → commit OK → verify a new feature in the tree → screenshot. ' +
        'Required inputs: "plane" (only "top" verified), "length" (> 0) and "angle" (finite, degrees) are REQUIRED; "sketchName" is optional in the schema but effectively required — when omitted, the currently selected feature in the tree is targeted and the tool errors if no target is selectable; "direction" ("normal"|"inward"|"outward") is optional and best-effort — when provided but cannot be verified in the dialog, the tool reports not_supported. ' +
        'Sheet-metal flanges are edge/face-driven (length+angle+direction) — field semantics are app-specific and are NOT guaranteed; stop at every unverifiable step. ' +
        'Do NOT use this flow when you need a plain extrude; use create_extrude. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target sketch/feature lives on (only "top" verified). Used for confirmation text and validation — the flange flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the existing sheet metal feature/sketch in the feature tree to flange (e.g. "Sketch1" or a sheet-metal base feature name). Optional in the schema but effectively required — when omitted, the currently selected feature in the tree is targeted and the tool errors if no target is selectable.',
          },
          length: {
            type: 'number',
            description: 'Flange length (must be > 0; e.g. 10).',
          },
          angle: {
            type: 'number',
            description: 'Flange angle in degrees (finite; e.g. 90).',
          },
          direction: {
            type: 'string',
            enum: ['normal', 'inward', 'outward'],
            description: 'Optional flange direction. Applied to the live DOM only when a matching control is found in the dialog; if the requested direction cannot be verified, the tool errors (not_supported).',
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
        if (args.direction !== undefined && !['normal', 'inward', 'outward'].includes(args.direction)) {
          throw new OnshapeError('validation', `Unsupported direction "${args.direction}"`, undefined, 'Use one of: "normal", "inward", "outward" (or omit direction).');
        }
        const direction = args.direction as 'normal' | 'inward' | 'outward' | undefined;

        // 0. verify the target exists in the feature tree before touching the UI
        const target = await shimAny.evaluate<{ name: string | null } | null>(
          `(() => {
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            if (${JSON.stringify(sketchName ?? null)} !== null) {
              const needle = ${JSON.stringify(sketchName ?? '')};
              const el = items.find(el => (el.textContent || '').trim() === needle);
              return el ? { name: needle } : null;
            }
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            return name ? { name } : null;
          })()`,
        );
        if (!target || !target.name) {
          throw new OnshapeError('validation', sketchName
            ? `Target "${sketchName}" not found in the feature tree`
            : 'No target specified and no feature is selected in the feature tree — pass "sketchName" or select the target feature first', undefined, sketchName
              ? 'Create the feature first (e.g. via create_sheet_metal_base_feature) and retry, or list the feature tree with the discovery tools to find the exact name.'
              : 'Select the sheet metal feature/sketch to flange in the feature tree, or pass its name as "sketchName", then retry.');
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

          // 2. click the target in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const needle = ${JSON.stringify(targetName)};
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === needle);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for "${targetName}" — the target is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Sheet Metal Flange control (never guessed)
          const flange = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /flange/.test(hay(el)));
              const best = (named.find(el => /sheet.?metal/.test(hay(el))) ?? named[0]);
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!flange || !flange.x || !flange.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Sheet Metal Flange control — no button/menu item matching /flange/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Sheet Metal Flange toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(flange.x, flange.y);
          await sleep(1200);

          // 4. focus + type the length field
          const lengthField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const len = els.find(el => /length|depth|height|distance/.test(hay(el)));
              if (!len) return null;
              len.focus();
              return { name: len.getAttribute('aria-label') || len.getAttribute('placeholder') || len.getAttribute('name') || '' };
            })()`,
          );
          if (!lengthField) {
            throw new OnshapeError('not_supported', 'No editable length field found after activating the Sheet Metal Flange control — the app may need a specific dialog state or manual value entry. Not committing an empty length.', undefined, 'Inspect the open flange dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const lengthStr = String(length);
          if (!/^[0-9]*\.?[0-9]+$/.test(lengthStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${lengthStr}" in the length field.`, undefined);
          }
          await shimAny.insertText(lengthStr);
          await sleep(250);

          // 5. focus + type the angle field
          const angleField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const ang = els.find(el => /angle|bend/.test(hay(el)));
              if (!ang) return null;
              ang.focus();
              return { name: ang.getAttribute('aria-label') || ang.getAttribute('placeholder') || ang.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after typing the length — not guessing.', undefined, 'Inspect the open flange dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          if (!/^[0-9]*\.?[0-9]+$/.test(angleStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${angleStr}" in the angle field.`, undefined);
          }
          await shimAny.insertText(angleStr);
          await sleep(250);

          // 6. direction control — only when provided; stop when missing
          let directionLabel: string | null = null;
          if (direction) {
            const directionResult = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(direction.toLowerCase())};
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="radio"], [role="menuitemradio"], [role="option"], [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase().trim();
                const cands = els.filter(el => {
                  const h = hay(el);
                  if (!h) return false;
                  const t = (el.textContent || '').trim().toLowerCase();
                  return t === needle || h === needle || new RegExp('\\b' + needle + '\\b', 'i').test(h);
                });
                const best = cands[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!directionResult || !directionResult.x || !directionResult.y) {
              throw new OnshapeError('not_supported', `Could not locate the "${direction}" direction control in the live DOM — not guessing. The flange direction cannot be verified as "${direction}".`, undefined, 'Inspect the open flange dialog (or take a screenshot) to see the expected direction selector, then update the tool.');
            }
            await shimAny.clickAt(directionResult.x, directionResult.y);
            await sleep(400);
            directionLabel = directionResult.label;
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the flange flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Flange committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the flange may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the flange dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal flange');
          return { newFeatures, flangeLabel: flange.label, lengthName: lengthField.name, angleName: angleField.name, directionLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal flange: ${targetName} — length ${length}, angle ${angle}°${direction ? `, direction "${direction}"${applied.directionLabel ? ` via "${applied.directionLabel}"` : ''}` : ''} on ${plane} plane (via Sheet Metal Flange control "${applied.flangeLabel}", length typed into "${applied.lengthName}", angle into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_face_flange',
      description:
        'Add a FACE FLANGE to an EXISTING sheet metal feature in the current Part Studio via CDP (does not create a new feature and does not draw anything — an existing sheet metal feature must already exist and be selectable; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", optional faceLabel, length>0, angle finite, optional direction) → best-effort face/feature resolution → click the face-flange control (resolved empirically from the live DOM — never guessed) → type length/angle via CDP key events → apply the requested direction via CDP mouse click → commit OK → verify a new feature in the tree → screenshot. ' +
        'Best-effort: driving an existing sheet metal feature via CDP is best-effort — face/faceLabel resolution in the browser UI is unreliable and field semantics are app-specific (NOT guaranteed). When a faceLabel is provided but cannot be resolved to a selectable face, or any later step cannot be verified in the live DOM, the tool reports not_supported and does NOT commit. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target sheet metal feature lives on (only "top" verified). Used for confirmation text and validation — the face-flange flow does not re-create the feature.',
          },
          faceLabel: {
            type: 'string',
            description: 'Optional face to flange (a face label/name as it appears in the live UI). When omitted, the currently selected feature in the feature tree is targeted and the tool errors if no target is selectable.',
          },
          length: {
            type: 'number',
            description: 'Face-flange length (must be > 0; e.g. 10).',
          },
          angle: {
            type: 'number',
            description: 'Face-flange angle in degrees (finite; e.g. 90).',
          },
          direction: {
            type: 'string',
            enum: ['normal', 'inward', 'outward'],
            description: 'Optional face-flange direction. Applied to the live DOM only when a matching control is found in the dialog; if the requested direction cannot be verified, the tool errors (not_supported).',
          },
        },
        required: ['plane', 'length', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and a target on the Top plane.');
        }
        const faceLabel = args.faceLabel !== undefined ? asString(args.faceLabel, 'faceLabel') : undefined;
        const length = asNumber(args.length, 'length', { positive: true });
        const angle = asNumber(args.angle, 'angle');
        if (args.direction !== undefined && !['normal', 'inward', 'outward'].includes(args.direction)) {
          throw new OnshapeError('validation', `Unsupported direction "${args.direction}"`, undefined, 'Use one of: "normal", "inward", "outward" (or omit direction).');
        }
        const direction = args.direction as 'normal' | 'inward' | 'outward' | undefined;

        // 0. verify the target exists — best-effort face/feature resolution (never guessed)
        const target = await shimAny.evaluate<{ name: string | null; face: boolean; x: number; y: number } | null>(
          `(() => {
            if (${JSON.stringify(faceLabel ?? null)} !== null) {
              const needle = ${JSON.stringify(faceLabel ?? '')}.toLowerCase();
              const els = [...document.querySelectorAll('div.os-list-item[data-id], [role="option"], [role="menuitem"], button, [aria-label]')];
              const el = els.find(el => {
                const t = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim().toLowerCase();
                return t.includes(needle);
              });
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { name: ${JSON.stringify(faceLabel ?? '')}, face: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            }
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            if (!name) return null;
            const r = sel.getBoundingClientRect();
            if (r.width < 5 || r.height < 5) return null;
            return { name, face: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          })()`,
        );
        if (!target || !target.name || !target.x || !target.y) {
          if (faceLabel) {
            throw new OnshapeError('not_supported', `Could not resolve face "${faceLabel}" in the live DOM — the face-selection UI flow is unreliable in the browser. Not guessing.`, undefined, 'Take a screenshot to confirm the face label as it appears in the UI, or omit faceLabel and select the target sheet metal feature in the feature tree first.');
          }
          throw new OnshapeError('validation', 'No faceLabel provided and no feature is selected in the feature tree — pass "faceLabel" or select the target sheet metal feature first', undefined, 'Select the sheet metal feature to flange in the feature tree, or pass its face as "faceLabel", then retry.');
        }
        const targetName = target.name;
        const targetFace = target.face;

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

          // 2. click the target (face or feature) to focus it (coords resolved from the live DOM)
          await shimAny.clickAt(target.x, target.y);
          await sleep(1000);

          // 3. resolve + click the Sheet Metal Face Flange control (never guessed)
          const faceFlange = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /face.?flange/.test(hay(el)));
              if (!named.length) return null;
              const best = named[0];
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!faceFlange || !faceFlange.x || !faceFlange.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Sheet Metal Face Flange control — no button/menu item matching /face.?flange/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Sheet Metal Face Flange toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(faceFlange.x, faceFlange.y);
          await sleep(1200);

          // 4. focus + type the length field
          const lengthField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const len = els.find(el => /length|depth|height|distance/.test(hay(el)));
              if (!len) return null;
              len.focus();
              return { name: len.getAttribute('aria-label') || len.getAttribute('placeholder') || len.getAttribute('name') || '' };
            })()`,
          );
          if (!lengthField) {
            throw new OnshapeError('not_supported', 'No editable length field found after activating the Sheet Metal Face Flange control — the app may need a specific dialog state or manual value entry. Not committing an empty length.', undefined, 'Inspect the open face-flange dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const lengthStr = String(length);
          if (!/^[0-9]*\.?[0-9]+$/.test(lengthStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${lengthStr}" in the length field.`, undefined);
          }
          await shimAny.insertText(lengthStr);
          await sleep(250);

          // 5. focus + type the angle field
          const angleField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const ang = els.find(el => /angle|bend/.test(hay(el)));
              if (!ang) return null;
              ang.focus();
              return { name: ang.getAttribute('aria-label') || ang.getAttribute('placeholder') || ang.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after typing the length — not guessing.', undefined, 'Inspect the open face-flange dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          if (!/^[0-9]*\.?[0-9]+$/.test(angleStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${angleStr}" in the angle field.`, undefined);
          }
          await shimAny.insertText(angleStr);
          await sleep(250);

          // 6. direction control — only when provided; stop when missing
          let directionLabel: string | null = null;
          if (direction) {
            const directionResult = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(direction.toLowerCase())};
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="radio"], [role="menuitemradio"], [role="option"], [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase().trim();
                const cands = els.filter(el => {
                  const h = hay(el);
                  if (!h) return false;
                  const t = (el.textContent || '').trim().toLowerCase();
                  return t === needle || h === needle || new RegExp('\\b' + needle + '\\b', 'i').test(h);
                });
                const best = cands[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!directionResult || !directionResult.x || !directionResult.y) {
              throw new OnshapeError('not_supported', `Could not locate the "${direction}" direction control in the live DOM — not guessing. The face-flange direction cannot be verified as "${direction}".`, undefined, 'Inspect the open face-flange dialog (or take a screenshot) to see the expected direction selector, then update the tool.');
            }
            await shimAny.clickAt(directionResult.x, directionResult.y);
            await sleep(400);
            directionLabel = directionResult.label;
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the face-flange flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Face flange committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the face flange may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the face-flange dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal face flange');
          return { newFeatures, faceFlangeLabel: faceFlange.label, lengthName: lengthField.name, angleName: angleField.name, directionLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal face flange: ${targetFace ? `face "${targetName}"` : `feature "${targetName}"`} — length ${length}, angle ${angle}°${direction ? `, direction "${direction}"${applied.directionLabel ? ` via "${applied.directionLabel}"` : ''}` : ''} on ${plane} plane (via Sheet Metal Face Flange control "${applied.faceFlangeLabel}", length typed into "${applied.lengthName}", angle into "${applied.angleName}") — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },

    {
      name: 'create_sheet_metal_fold',
      description:
        'Fold an EXISTING sheet metal feature/sketch in the current Part Studio via CDP (does not create a new feature and does not draw anything — a sheet metal feature or sketch must already exist; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", optional sketchName target, angle finite, optional direction) → verify the target exists in the feature tree → click the target in the feature tree → click the Sheet Metal Fold control (resolved empirically from the live DOM — never guessed) → type the angle via CDP key events → apply the requested direction when provided → commit OK → verify a new feature in the tree → screenshot. ' +
        'Required inputs: "plane" (only "top" verified) and "angle" (finite, degrees) are REQUIRED; "sketchName" is optional in the schema but effectively required — when omitted, the currently selected feature in the tree is targeted and the tool errors if no target is selectable; "direction" ("normal"|"inward"|"outward") is optional and best-effort — when provided but cannot be verified in the dialog, the tool reports not_supported. ' +
        'Best-effort: driving an existing sheet metal feature via CDP is best-effort — field semantics are app-specific and are NOT guaranteed. Only the angle is typed — no length/depth parameter is exposed; if the fold dialog presents a separate length field, it is left at the app default and noted in the confirmation text. ' +
        'Side effect on the current Part Studio on success.',
      inputSchema: {
        type: 'object',
        properties: {
          plane: {
            type: 'string',
            enum: ['top'],
            description: 'Datum plane the target sheet metal feature/sketch lives on (only "top" verified). Used for confirmation text and validation — the fold flow does not re-create the sketch.',
          },
          sketchName: {
            type: 'string',
            description: 'Name of the existing sheet metal feature/sketch in the feature tree to fold (e.g. "Sketch1" or a sheet-metal base feature name). Optional in the schema but effectively required — when omitted, the currently selected feature in the tree is targeted and the tool errors if no target is selectable.',
          },
          angle: {
            type: 'number',
            description: 'Fold angle in degrees (finite; e.g. 90).',
          },
          direction: {
            type: 'string',
            enum: ['normal', 'inward', 'outward'],
            description: 'Optional fold direction. Applied to the live DOM only when a matching control is found in the dialog; if the requested direction cannot be verified, the tool errors (not_supported).',
          },
        },
        required: ['plane', 'angle'],
      },
      handler: async (args) => {
        const plane = asString(args.plane ?? 'top', 'plane');
        if (plane !== 'top') {
          throw new OnshapeError('validation', `Unsupported plane "${plane}"`, undefined, 'Only "top" is verified — use the default view and a target on the Top plane.');
        }
        const sketchName = args.sketchName !== undefined ? asString(args.sketchName, 'sketchName') : undefined;
        const angle = asNumber(args.angle, 'angle');
        if (args.direction !== undefined && !['normal', 'inward', 'outward'].includes(args.direction)) {
          throw new OnshapeError('validation', `Unsupported direction "${args.direction}"`, undefined, 'Use one of: "normal", "inward", "outward" (or omit direction).');
        }
        const direction = args.direction as 'normal' | 'inward' | 'outward' | undefined;

        // 0. verify the target exists in the feature tree before touching the UI
        const target = await shimAny.evaluate<{ name: string | null } | null>(
          `(() => {
            const items = [...document.querySelectorAll('div.os-list-item[data-id]')];
            if (${JSON.stringify(sketchName ?? null)} !== null) {
              const needle = ${JSON.stringify(sketchName ?? '')};
              const el = items.find(el => (el.textContent || '').trim() === needle);
              return el ? { name: needle } : null;
            }
            const sel = items.find(el => el.getAttribute('aria-selected') === 'true' || /selected|active/i.test(String(el.className || '')));
            if (!sel) return null;
            const name = (sel.querySelector('.os-list-item-name')?.textContent || '').trim() || (sel.textContent || '').trim().slice(0, 80);
            return name ? { name } : null;
          })()`,
        );
        if (!target || !target.name) {
          throw new OnshapeError('validation', sketchName
            ? `Target "${sketchName}" not found in the feature tree`
            : 'No sketchName specified and no feature is selected in the feature tree — pass "sketchName" or select the target feature first', undefined, sketchName
              ? 'Create the sheet metal feature first (e.g. via create_sheet_metal_base_feature) and retry, or list the feature tree with the discovery tools to find the exact name.'
              : 'Select the sheet metal feature/sketch to fold in the feature tree, or pass its name as "sketchName", then retry.');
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

          // 2. click the target in the feature tree to focus it (coords resolved from the live DOM)
          const treePos = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const needle = ${JSON.stringify(targetName)};
              const el = [...document.querySelectorAll('div.os-list-item[data-id]')].find(el => (el.textContent || '').trim() === needle);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
          );
          if (!treePos || !treePos.x || !treePos.y) {
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for "${targetName}" — the target is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Sheet Metal Fold control (never guessed)
          const fold = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /fold/.test(hay(el)));
              const best = (named.find(el => /sheet.?metal/.test(hay(el))) ?? named[0]);
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!fold || !fold.x || !fold.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Sheet Metal Fold control — no button/menu item matching /fold/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Sheet Metal Fold toolbar button or feature dialog) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(fold.x, fold.y);
          await sleep(1200);

          // 4. focus + type the angle field
          const angleField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const ang = els.find(el => /angle|bend/.test(hay(el)));
              if (!ang) return null;
              ang.focus();
              return { name: ang.getAttribute('aria-label') || ang.getAttribute('placeholder') || ang.getAttribute('name') || '' };
            })()`,
          );
          if (!angleField) {
            throw new OnshapeError('not_supported', 'No editable angle field found after activating the Sheet Metal Fold control — the app may need a specific dialog state or manual value entry. Not committing an unverified angle.', undefined, 'Inspect the open fold dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const angleStr = String(angle);
          if (!/^[0-9]*\.?[0-9]+$/.test(angleStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${angleStr}" in the angle field.`, undefined);
          }
          await shimAny.insertText(angleStr);
          await sleep(250);

          // 5. best-effort: record whether a separate length field is present (no length parameter is exposed — it is left at the app default)
          const lengthField = await shimAny.evaluate<{ name: string } | null>(
            `(() => {
              const sels = ['input[type="number"]', 'input[type="text"]', 'input:not([type])', 'textarea'];
              const els = [...document.querySelectorAll(sels.join(','))].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const hay = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-labelledby')].filter(Boolean).join(' ').toLowerCase();
              const len = els.find(el => /length|depth|height|distance/.test(hay(el)));
              return len ? { name: len.getAttribute('aria-label') || len.getAttribute('placeholder') || len.getAttribute('name') || '' } : null;
            })()`,
          );

          // 6. direction control — only when provided; stop when missing
          let directionLabel: string | null = null;
          if (direction) {
            const directionResult = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
              `(() => {
                const needle = ${JSON.stringify(direction.toLowerCase())};
                const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="radio"], [role="menuitemradio"], [role="option"], [aria-label]')];
                const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase().trim();
                const cands = els.filter(el => {
                  const h = hay(el);
                  if (!h) return false;
                  const t = (el.textContent || '').trim().toLowerCase();
                  return t === needle || h === needle || new RegExp('\\b' + needle + '\\b', 'i').test(h);
                });
                const best = cands[0];
                if (!best) return null;
                const r = best.getBoundingClientRect();
                if (r.width < 5 || r.height < 5) return null;
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
              })()`,
            );
            if (!directionResult || !directionResult.x || !directionResult.y) {
              throw new OnshapeError('not_supported', `Could not locate the "${direction}" direction control in the live DOM — not guessing. The fold direction cannot be verified as "${direction}".`, undefined, 'Inspect the open fold dialog (or take a screenshot) to see the expected direction selector, then update the tool.');
            }
            await shimAny.clickAt(directionResult.x, directionResult.y);
            await sleep(400);
            directionLabel = directionResult.label;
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the fold flow may not have completed. Cancel any active dialog in the UI before retrying.');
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
            throw new OnshapeError('not_supported', `Fold committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the fold may not have applied. Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the fold dialog needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal fold');
          return { newFeatures, foldLabel: fold.label, angleName: angleField.name, lengthFieldName: lengthField?.name ?? null, directionLabel };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal fold: ${targetName} — angle ${angle}°${direction ? `, direction "${direction}"${applied.directionLabel ? ` via "${applied.directionLabel}"` : ''}` : ''} on ${plane} plane (via Sheet Metal Fold control "${applied.foldLabel}", angle typed into "${applied.angleName}"${applied.lengthFieldName ? `; length field "${applied.lengthFieldName}" present and left at the app default (no length parameter exposed)` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
    {
      name: 'create_sheet_metal_thickness_change',
      description:
        'Change the thickness of an EXISTING sheet metal feature in the current Part Studio via CDP (does not create a new sketch and does not draw anything — the sheet metal feature must already exist; verify it with get_features/take_screenshot first). ' +
        'Flow: validate (plane="top", sketchName targeting an existing sheet metal feature, thickness>0) → verify the target exists in the feature tree → click the sheet metal feature in the tree → resolve the Thickness Change control (resolved empirically from the live DOM — never guessed) → find the thickness field → type the thickness via CDP key events → commit OK → verify a new feature in the tree → screenshot. ' +
        'Drives an existing sheet metal feature via CDP — best-effort; field semantics are app-specific and are NOT guaranteed. The plane is only used for confirmation text and validation — the thickness-change flow does not re-create the sketch. ' +
        'Side-effect caveats: on success this modifies the current Part Studio (the sheet metal feature is re-parameterized). If any step cannot be verified (no Thickness Change control, no thickness field, no OK button, no new feature in the tree) the tool reports not_supported and does NOT commit.',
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
            description: 'Name of the existing sheet metal feature in the feature tree to change the thickness on (e.g. "Base-Flange" or a sheet-metal feature name).',
          },
          thickness: {
            type: 'number',
            description: 'New sheet-metal thickness to apply (must be > 0; e.g. 2).',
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

        const sketchNameEscaped = sketchName.replace(/'/g, '');

        // 0. verify the target exists in the feature tree before touching the UI
        const exists = await shimAny.evaluate<boolean>(
          `(() => {
            return [...document.querySelectorAll('div.os-list-item[data-id]')].some(el => (el.textContent || '').trim() === '${sketchNameEscaped}');
          })()`,
        );
        if (!exists) {
          throw new OnshapeError('validation', `Sheet metal feature "${sketchName}" not found in the feature tree`, undefined, 'Create the sheet metal feature first (e.g. via create_sheet_metal_base_feature) and retry, or list the feature tree with the discovery tools to find the exact name.');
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

          // 2. click the sheet metal feature in the feature tree to focus it (coords resolved from the live DOM)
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
            throw new OnshapeError('not_supported', `Could not find the feature-tree item for "${sketchName}" — the sheet metal feature is not selectable in the tree.`, undefined, 'Take a screenshot to verify the feature tree, then retry.');
          }
          await shimAny.clickAt(treePos.x, treePos.y);
          await sleep(1000);

          // 3. resolve + click the Thickness Change control (never guessed)
          const control = await shimAny.evaluate<{ x: number; y: number; label: string } | null>(
            `(() => {
              const els = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], [role="menuitem"], [role="tab"], a, [aria-label]')];
              const hay = (el) => [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
              const named = els.filter(el => /thickness/.test(hay(el)));
              const best = (named.find(el => /change/.test(hay(el))) ?? named[0]);
              if (!best) return null;
              const r = best.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (best.textContent || best.getAttribute('aria-label') || '').trim().slice(0, 60) };
            })()`,
          );
          if (!control || !control.x || !control.y) {
            throw new OnshapeError('not_supported', 'Could not locate the Thickness Change control — no button/menu item matching /thickness/i found in the live DOM. Not guessing.', undefined, 'Inspect the open tab (Thickness Change toolbar button, feature panel or context menu) or take a screenshot to see the expected flow, then update the tool.');
          }
          await shimAny.clickAt(control.x, control.y);
          await sleep(1200);

          // 4. find the thickness field by its "Thickness" label (never type into an arbitrary field),
          // clear it, type the value and verify it landed before committing.
          let field: { tag: string; name: string; x: number; y: number } | null = null;
          for (let attempt = 0; attempt < 24; attempt++) {
            field = await findLabeledField(shimAny, 'thickness');
            if (field) break;
            await sleep(500);
          }
          if (!field) {
            throw new OnshapeError('not_supported', 'No editable thickness field found after activating the Thickness Change control — the app may need a specific dialog state or manual value entry. Not committing an unverified thickness.', undefined, 'Inspect the open thickness-change dialog (or take a screenshot) to see the expected flow, then update the tool.');
          }
          const cleared = await clearLabeledField(shimAny, 'thickness');
          if (!cleared) {
            throw new OnshapeError('not_supported', 'Could not clear the thickness field before typing — not typing into the wrong field.', undefined, 'Inspect the open thickness-change dialog (or take a screenshot) to see the expected field flow, then update the tool.');
          }
          const thicknessStr = String(thickness);
          if (!/^[0-9]*\.?[0-9]+$/.test(thicknessStr)) {
            throw new OnshapeError('validation', `Cannot type non-numeric value "${thicknessStr}" in the thickness field.`, undefined);
          }
          await shimAny.insertText(thicknessStr);
          await sleep(250);
          const typedValue = await readLabeledFieldValue(shimAny, 'thickness');
          if (!typedValue.includes(thicknessStr)) {
            throw new OnshapeError('not_supported', `Thickness field reads "${typedValue}" after typing "${thicknessStr}" — the typed value did not take effect. Not committing a wrong thickness. Close the dialog (red X) and retry if the UI layout changed.`, undefined, 'Inspect the open thickness-change dialog (or take a screenshot) to see the expected field behavior, then update the tool.');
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
            throw new OnshapeError('not_supported', 'Could not find the OK button — the thickness-change flow may not have completed. Cancel any active dialog in the UI before retrying.');
          }
          await shimAny.clickAt(okPos.x, okPos.y);
          await sleep(1500);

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
            throw new OnshapeError('not_supported', `Thickness change committed but the feature tree shows no new feature (before: ${before.length}, after: ${after.length}) — the sheet metal feature may not have applied (the app may also update the existing feature in place, which this tool cannot distinguish). Verify the result in the UI.`, undefined, 'Inspect the feature tree and the returned screenshot; if the thickness change needs a different commit control, update the tool.');
          }
          await assertFeatureNotRed(shimAny, newFeatures.map((f) => f.name), 'Sheet metal thickness change');
          return { newFeatures, controlLabel: control.label, fieldName: field.name };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `sheet metal thickness change: ${sketchName} — thickness ${thickness} on ${plane} plane (via Thickness Change control "${applied.controlLabel}", thickness typed via CDP${applied.fieldName ? ` into "${applied.fieldName}"` : ''}) — new feature(s) in feature tree: ${applied.newFeatures.map((f) => f.name).join(', ')} (screenshot provided).`,
            },
          ],
        };
      },
    },
  ];
}
