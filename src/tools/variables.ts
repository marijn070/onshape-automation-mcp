import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Browser-native Variable Studio reader/writer.
 *
 * The Variable Studio is a table of inputs (not a form submission we can drive
 * without interaction) — a property grid rendered in the page. We read it by
 * walking rows:
 *   cell 0: name      (input.os-param-text)
 *   cell 1: type      (visible text; e.g. "Length")
 *   cell 2: value     (input.os-param-number)
 *   cell 3: description (input.os-param-text)
 *
 * The studio name comes from the input with placeholder "Variable Studio name".
 */

function parseJson(text: string, what: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new OnshapeError('api', `${what}: in-page extraction returned non-JSON (first 200 chars): ${String(text).slice(0, 200)}`);
  }
}

/** Map a printable char (digit/./-/+) to its CDP code and key for typing a value. Inline copy of the sketch.ts helper (that file is not exported/modified). */
function keyForChar(ch: string): { code: string; key: string } | null {
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch };
  if (ch === '.') return { code: 'Period', key: '.' };
  if (ch === ',') return { code: 'Comma', key: ',' };
  if (ch === '-') return { code: 'Minus', key: '-' };
  if (ch === '+') return { code: 'Equal', key: '+' };
  return null;
}

/** Same in-page row walk as get_variables; also returns the requested row's value-input geometry and the studio name. */
function buildProbe(name: string | null): string {
  return `(() => {
    const name = ${JSON.stringify(name)};
    const nameInput = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
    const studioName = nameInput ? (nameInput.value || '').trim() : null;
    const rows = [];
    for (const row of [...document.querySelectorAll('div.os-tr')]) {
      const tds = [...row.querySelectorAll('.os-td')];
      const inputs = [...row.querySelectorAll('input')];
      const textInputs = inputs.filter((i) => /os-param-text/.test(String(i.className)));
      const numberInputs = inputs.filter((i) => /os-param-number/.test(String(i.className)));
      if (!textInputs.length || !numberInputs.length) continue;
      const rowName = (textInputs[0].value || '').trim();
      if (!rowName) continue;
      const valueInput = numberInputs[0];
      const r = valueInput.getBoundingClientRect();
      rows.push({
        name: rowName,
        type: (tds[1]?.textContent || '').trim(),
        value: (valueInput.value || '').trim(),
        description: textInputs.length > 1 ? (textInputs[textInputs.length - 1].value || '').trim() : '',
        rect: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) },
        visible: r.width > 5 && r.height > 5 && r.bottom > 0 && r.right > 0,
      });
    }
    const deduped = [];
    const seen = new Set();
    for (const r of rows) { if (seen.has(r.name)) continue; seen.add(r.name); deduped.push(r); }
    if (name == null) return JSON.stringify({ studioName, variables: deduped });
    const target = deduped.find((v) => v.name === name);
    return JSON.stringify({ studioName, found: !!target, target: target ?? null, available: deduped.map((v) => v.name) });
  })()`;
}


/** Map a printable char in a studio name/description to its CDP key event. Returns null for unsupported chars. */
function studioKeyForChar(ch: string): { code: string; key: string; shift: boolean } | null {
  if (ch >= 'a' && ch <= 'z') return { code: 'Key' + ch.toUpperCase(), key: ch, shift: false };
  if (ch >= 'A' && ch <= 'Z') return { code: 'Key' + ch, key: ch, shift: true };
  if (ch >= '0' && ch <= '9') return { code: 'Digit' + ch, key: ch, shift: false };
  if (ch === ' ') return { code: 'Space', key: ' ', shift: false };
  const map: Record<string, { code: string; key: string; shift: boolean }> = {
    '-': { code: 'Minus', key: '-', shift: false },
    '_': { code: 'Minus', key: '_', shift: true },
    '.': { code: 'Period', key: '.', shift: false },
    ',': { code: 'Comma', key: ',', shift: false },
    '+': { code: 'Equal', key: '+', shift: true },
    '=': { code: 'Equal', key: '=', shift: false },
    '[': { code: 'BracketLeft', key: '[', shift: false },
    ']': { code: 'BracketRight', key: ']', shift: false },
    '{': { code: 'BracketLeft', key: '{', shift: true },
    '}': { code: 'BracketRight', key: '}', shift: true },
    ';': { code: 'Semicolon', key: ';', shift: false },
    ':': { code: 'Semicolon', key: ':', shift: true },
    "'": { code: 'Quote', key: "'", shift: false },
    '"': { code: 'Quote', key: '"', shift: true },
    '/': { code: 'Slash', key: '/', shift: false },
    '?': { code: 'Slash', key: '?', shift: true },
    '\\': { code: 'Backslash', key: '\\', shift: false },
    '|': { code: 'Backslash', key: '|', shift: true },
    '`': { code: 'Backquote', key: '`', shift: false },
    '~': { code: 'Backquote', key: '~', shift: true },
    '!': { code: 'Digit1', key: '!', shift: true },
    '@': { code: 'Digit2', key: '@', shift: true },
    '#': { code: 'Digit3', key: '#', shift: true },
    '$': { code: 'Digit4', key: '$', shift: true },
    '%': { code: 'Digit5', key: '%', shift: true },
    '^': { code: 'Digit6', key: '^', shift: true },
    '&': { code: 'Digit7', key: '&', shift: true },
    '*': { code: 'Digit8', key: '*', shift: true },
    '(': { code: 'Digit9', key: '(', shift: true },
    ')': { code: 'Digit0', key: ')', shift: true },
  };
  return map[ch] ?? null;
}

/** Type `text` into the currently focused, selected input via CDP Input.insertText (keyDown/keyUp without a 'char' event is dropped by React-controlled inputs). Validates all chars first; caller must have focused and selected the input. */
async function typeText(shimAny: typeof shim, text: string): Promise<void> {
  for (const ch of text) {
    if (!studioKeyForChar(ch)) throw new OnshapeError('validation', `Unsupported character "${ch}" in the text — only letters, digits and the punctuation - _ . , + = [ ] { } ; : ' \" / ? \\ | ~ ! @ # $ % ^ & * ( ) are supported`);
  }
  await shimAny.insertText(text);
}

export function makeVariablesTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'get_variables',
      description: 'Get the active Variable Studio: studio name and every variable (name, type, value, description). Browser-driven — the currently open tab must show the Variable Studio.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args) => {
        return schedule(async () => {
          const raw = await shimAny.evaluate<string>(buildProbe(null));
          const res = parseJson(String(raw), 'get_variables') as { studioName: string | null; variables: Array<{ name: string; type: string; value: string; description: string }> };
          const lines = res.variables.map((v) => `${v.name} | ${v.type || '?'} | ${v.value || '?'}${v.description ? ' | ' + v.description : ''}`);
          return `Variable Studio: ${res.studioName ?? '(unknown)'} — ${lines.length} variable(s):\n` + (lines.join('\n') || '(none)');
        }, { kind: 'read' });
      },
    },
    {
      name: 'set_variable',
      description: 'Set a variable in the currently open Variable Studio: locates the studio row, clicks its value input, types the new value via CDP Input.insertText (per-char keyDown/keyUp events are dropped by the React-controlled numeric input) and verifies it. Browser-driven — the active tab must show the Variable Studio in the current viewport. Clicks/typing use viewport-relative CDP coordinates (viewport-pixel caveats — the studio must be visible and not scrolled out of range). Side effect: mutates the open Variable Studio (and any linked document values it drives) — the studio is saved via an explicit save/OK control when one resolves in the live DOM, otherwise the value is reported as set-in-field but may require a manual save.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact variable name as shown in the studio (matched against the row name cell, case-sensitive).' },
          value: { type: 'number', description: 'New numeric value. Only characters CDP can type (digits, . , - +) are supported — strings outside that set are rejected.' },
        },
        required: ['name', 'value'],
      },
      handler: async (args) => {
        const name = asString(args.name, 'name').trim();
        if (!name) throw new OnshapeError('validation', 'name must be a non-empty string');
        const value = asNumber(args.value, 'value');
        const valueStr = String(value);
        for (const ch of valueStr) {
          if (!keyForChar(ch)) {
            throw new OnshapeError('validation', `Cannot type value character "${ch}" in "${valueStr}" — only digits and . , - + are supported`);
          }
        }
        return schedule(async () => {
          // 1. locate the row for the requested variable
          const probeRaw = await shimAny.evaluate<string>(buildProbe(name));
          const probe = parseJson(String(probeRaw), 'set_variable') as { studioName: string | null; found: boolean; target: { name: string; type: string; value: string; description: string; rect: { x: number; y: number; w: number; h: number }; visible: boolean } | null; available: string[] };
          if (!probe.found || !probe.target) {
            throw new OnshapeError('validation', `Variable "${name}" not found in the open Variable Studio. Available: ${probe.available.join(', ') || '(none)'}`, undefined, 'Check the studio (get_variables) for the exact name and retry.');
          }
          const { target } = probe;
          if (!target.visible) {
            throw new OnshapeError('not_supported', `Variable "${name}" exists in the studio but its value input is not visible in the viewport (rect ${target.rect.w}x${target.rect.h} at ${target.rect.x},${target.rect.y})`, undefined, 'Scroll the studio so the value input is visible, then retry.');
          }

          // 2. click the value input (viewport-relative CDP click)
          await shimAny.clickAt(target.rect.x, target.rect.y);
          await sleep(250);

          // 3. focus + select the field so typing replaces the old value
          const focusRes = await shimAny.evaluate<{ focused: boolean; value: string }>(`(() => {
            const name = ${JSON.stringify(name)};
            for (const row of [...document.querySelectorAll('div.os-tr')]) {
              const inputs = [...row.querySelectorAll('input')];
              const textInputs = inputs.filter((i) => /os-param-text/.test(String(i.className)));
              const numberInputs = inputs.filter((i) => /os-param-number/.test(String(i.className)));
              if (!textInputs.length || !numberInputs.length) continue;
              if ((textInputs[0].value || '').trim() !== name) continue;
              const input = numberInputs[0];
              input.focus();
              input.select();
              return { focused: document.activeElement === input, value: input.value || '' };
            }
            return { focused: false, value: '' };
          })()`);
          if (!focusRes || !focusRes.focused) {
            throw new OnshapeError('not_supported', `Clicked the value input for "${name}" but it could not be focused — the studio layout may have changed. Not typing blindly.`, undefined, 'Take a screenshot to verify the studio, then retry.');
          }

          // 4. Type the new value via CDP Input.insertText into the focused,
          // selected input. Per-char pressKey (keyDown/keyUp without a 'char'
          // event) is dropped by the React-controlled os-param-number input —
          // verified live: the field stayed "0 mm" after a Digit2 pressKey,
          // while insertText set it and Tab committed it as "2 mm".
          await shimAny.insertText(valueStr);
          await sleep(200);
          // Commit the field (blur) so the studio parses e.g. "2" -> "2 mm".
          await shimAny.pressKey('Tab', 'Tab');
          await sleep(400);

          // 5. verify the field now shows the new value
          const readBack = await shimAny.evaluate<{ found: boolean; value: string }>(`(() => {
            const name = ${JSON.stringify(name)};
            for (const row of [...document.querySelectorAll('div.os-tr')]) {
              const inputs = [...row.querySelectorAll('input')];
              const textInputs = inputs.filter((i) => /os-param-text/.test(String(i.className)));
              const numberInputs = inputs.filter((i) => /os-param-number/.test(String(i.className)));
              if (!textInputs.length || !numberInputs.length) continue;
              if ((textInputs[0].value || '').trim() !== name) continue;
              return { found: true, value: (numberInputs[0].value || '').trim() };
            }
            return { found: false, value: '' };
          })()`);
          if (!readBack || !readBack.found) {
            throw new OnshapeError('not_supported', `Variable "${name}" could not be read back after typing — the studio row disappeared. Not claiming success.`, undefined, 'Take a screenshot to verify the studio state.');
          }
          const actual = readBack.value;
          // Committed numeric fields render with a unit suffix ("2.5 mm");
          // compare the leading numeric part, not Number("2.5 mm") (NaN).
          if (Number.isNaN(Number.parseFloat(actual)) || Number.parseFloat(actual) !== value) {
            throw new OnshapeError('not_supported', `Typed "${valueStr}" into "${name}" but the field now shows "${actual}" — the value was NOT set. Not claiming success.`, undefined, 'Inspect the studio (or take a screenshot) and retry; do not assume the value was written.');
          }

          // 6. save: resolve any explicit save/OK/apply control from the live DOM — never guess
          const saveProbe = await shimAny.evaluate<Array<{ label: string; x: number; y: number }>>(`(() => {
            const btns = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], input[type="submit"]')];
            const hits = [];
            for (const b of btns) {
              const label = (b.textContent || b.value || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
              if (!label) continue;
              if (!/(save|apply|done|ok|confirm|commit|finish)/i.test(label)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const r = b.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) continue;
              if (r.bottom <= 0 || r.right <= 0) continue;
              hits.push({ label: label.slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
            }
            return hits.slice(0, 5);
          })()`);

          if (!saveProbe || !saveProbe.length) {
            return `Variable "${name}" set to ${valueStr} in Variable Studio "${probe.studioName ?? '(unknown)'}" — field updated and verified (${target.value || '(empty)'} -> ${actual}).\nNo explicit save/OK control was found in the open studio — the value is in the field but may require the user to save/close the studio to persist it.`;
          }

          const saveBtn = saveProbe[0]!;
          await shimAny.clickAt(saveBtn.x, saveBtn.y);
          await sleep(1000);
          const postSave = await shimAny.evaluate<{ found: boolean; value: string }>(`(() => {
            const name = ${JSON.stringify(name)};
            for (const row of [...document.querySelectorAll('div.os-tr')]) {
              const inputs = [...row.querySelectorAll('input')];
              const textInputs = inputs.filter((i) => /os-param-text/.test(String(i.className)));
              const numberInputs = inputs.filter((i) => /os-param-number/.test(String(i.className)));
              if (!textInputs.length || !numberInputs.length) continue;
              if ((textInputs[0].value || '').trim() !== name) continue;
              return { found: true, value: (numberInputs[0].value || '').trim() };
            }
            return { found: false, value: '' };
          })()`);
          const stillThere = postSave?.found;
          const verdict = !stillThere
            ? `the studio field disappeared after clicking "${saveBtn.label}" — the form appears to have been saved/closed`
            : `save control "${saveBtn.label}" was clicked; the field still shows "${postSave?.value}" — verify the studio state, the save may not have persisted`;
          return `Variable "${name}" set to ${valueStr} in Variable Studio "${probe.studioName ?? '(unknown)'}" — field updated and verified (${target.value || '(empty)'} -> ${actual}).\n${verdict}.`;
        }, { kind: 'write' });
      },
    },
    {
      name: 'create_variable_studio',
      description: 'Create a new Variable Studio in the current document via the live UI: click the bottom-left + button → choose "Variable Studio" (this creates the studio immediately and opens it — there is no Create dialog) → type the studio name into the "Variable Studio name" field in the open studio → blur the field and verify the name persists (name input value and/or tab label). Browser-driven — the active tab must show the Onshape workspace. Clicks/typing use viewport-relative CDP coordinates (viewport-pixel caveats — the + button, menu, and open studio must be visible and not scrolled out of range). Side effect: creates a new Variable Studio in the current document (and adds it to the workspace) — this is not undoable from here.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "Name for the new Variable Studio. Letters, digits and common punctuation ( - _ . , + = [ ] { } ; : ' ' / ? \\ | ~ ! @ # $ % ^ & * ( ) ) are supported by the CDP typing path." },
          description: { type: 'string', description: "Optional. Typed into a description field in the open studio when one exists in the live DOM; skipped and reported when the studio shows no description field." },
        },
        required: ['name'],
      },
      handler: async (args) => {
        const name = asString(args.name, 'name').trim();
        if (!name) throw new OnshapeError('validation', 'name must be a non-empty string');
        for (const ch of name) {
          if (!studioKeyForChar(ch)) {
            throw new OnshapeError('validation', `Unsupported character "${ch}" in "${name}" — only letters, digits and common punctuation ( - _ . , + = [ ] { } ; : ' " / ? \\ | ~ ! @ # $ % ^ & * ( ) ) are supported`);
          }
        }
        const description = args.description == null || String(args.description).trim() === '' ? undefined : asString(args.description, 'description').trim();
        if (description != null) {
          for (const ch of description) {
            if (!studioKeyForChar(ch)) {
              throw new OnshapeError('validation', `Unsupported character "${ch}" in the description — only letters, digits and common punctuation are supported`);
            }
          }
        }

        const outcome = await schedule(async () => {
          // 1. Resolve and click the bottom-left + button (same flow as create_part_studio)
          const plusBtn = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const use = document.querySelector('use[href="#svg-icon-plus-button"]');
              if (!use) return null;
              const host = use.closest('button, [role="button"], .os-tab-button, svg');
              const el = host || use;
              const r = el.getBoundingClientRect();
              if (r.width < 1 || r.height < 1) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
            30_000,
          );
          if (!plusBtn || !plusBtn.x || !plusBtn.y) {
            throw new OnshapeError('not_supported', 'Could not locate the bottom-left + button (use[href="#svg-icon-plus-button"]) — the tab bar layout may have changed.', undefined, 'Take a screenshot, find the + button, and update the selector in create_variable_studio.');
          }
          await shimAny.clickAt(plusBtn.x, plusBtn.y);

          // 2. Find and click the "Variable Studio" menu item (allow retry while the menu opens)
          let menuItem: { x: number; y: number } | null | undefined = null;
          for (let i = 0; i < 12; i++) {
            await sleep(500);
            menuItem = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const items = [...document.querySelectorAll('.dropdown-item, [role="menuitem"]')];
                for (const el of items) {
                  const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
                  if (!/^(create\\s+)?variable studio$/i.test(t)) continue;
                  const r = el.getBoundingClientRect();
                  if (r.width < 5 || r.height < 5) return null;
                  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                }
                return null;
              })()`,
              15_000,
            );
            if (menuItem && menuItem.x) break;
          }
          if (!menuItem || !menuItem.x || !menuItem.y) {
            throw new OnshapeError('not_supported', 'The + menu opened but "Variable Studio" was not found — the menu/item name may have changed. The menu may still be open; dismiss it (click the canvas or press Escape) before retrying.', undefined, 'Take a screenshot with the menu open, find the item, and update the selector in create_variable_studio.');
          }
          await shimAny.clickAt(menuItem.x, menuItem.y);
          await sleep(1500);

          // 3. Wait for the studio created by the menu click to open — there is
          // no Create dialog; the name field lives in the open studio itself.
          let nameInput: { x: number; y: number } | null = null;
          for (let i = 0; i < 25; i++) {
            const found = await shimAny.evaluate<{ x: number; y: number } | null>(`(() => {
              const input = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
              if (!input) return null;
              const r = input.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`);
            if (found) { nameInput = found; break; }
            await sleep(400);
          }
          if (!nameInput) {
            throw new OnshapeError('not_supported', 'The Variable Studio did not open after clicking the Variable Studio menu item — the menu item may be in a different state (e.g. a studio is already open or the feature is unavailable for this document).', undefined, 'Take a screenshot to verify the viewport state, then retry or create the studio manually in the UI.');
          }

          // 4. focus + select the name field
          await shimAny.clickAt(nameInput.x, nameInput.y);
          await sleep(250);
          const focusRes = await shimAny.evaluate<{ focused: boolean }>(`(() => {
            const input = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
            if (!input) return { focused: false };
            input.focus();
            input.select();
            return { focused: document.activeElement === input };
          })()`);
          if (!focusRes || !focusRes.focused) {
            throw new OnshapeError('not_supported', 'The Variable Studio name field could not be focused — the studio layout may have changed. Not typing blindly.', undefined, 'Take a screenshot to verify the studio state, then retry.');
          }

          // 5. type the studio name via CDP insertText into the focused field
          await typeText(shimAny, name);

          // 6. Blur the field (insertText does not persist until blur) and poll
          // for the name to persist. Persisted means the name input value is
          // exactly the requested name OR a tab label (.os-tab-name) is exactly
          // the requested name — never a bare document textContent substring.
          const persistedCheck = async (): Promise<boolean> => {
            const res = await shimAny.evaluate<{ persisted: boolean }>(`(() => {
              const name = ${JSON.stringify(name)};
              const input = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
              const inputOk = !!input && (input.value || '').trim() === name;
              const tabOk = [...document.querySelectorAll('.os-tab-bar-tab .os-tab-name')].some((el) => (el.textContent || '').trim() === name);
              return { persisted: inputOk || tabOk };
            })()`);
            return !!res?.persisted;
          };
          const pollPersisted = async (attempts: number, intervalMs: number): Promise<boolean> => {
            for (let i = 0; i < attempts; i++) {
              if (await persistedCheck()) return true;
              if (i < attempts - 1) await sleep(intervalMs);
            }
            return false;
          };
          await shimAny.pressKey('Tab', 'Tab');
          await sleep(300);
          let persisted = await pollPersisted(20, 400); // ~8s
          if (!persisted) {
            // Fallback blur path if Tab moved focus without committing.
            await shimAny.evaluate(`(() => { if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur(); })()`);
            persisted = await pollPersisted(5, 400); // ~2s more, ~10s total
          }
          if (!persisted) {
            throw new OnshapeError('not_supported', `Typed "${name}" into the Variable Studio name field and blurred it, but the name did not persist within ~10s — neither the name input nor a tab label shows exactly "${name}". The studio was created but its name was NOT changed; not claiming success.`, undefined, 'Inspect the open studio (take a screenshot) and rename it manually, or retry with a different name.');
          }

          // 7. optional description field — resolve from the open studio; skip (and report) when absent
          let descriptionSkipped = false;
          if (description != null) {
            const descField = await shimAny.evaluate<{ found: boolean; x: number; y: number }>(`(() => {
              const nameInput2 = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
              const cands = [...document.querySelectorAll('input, textarea')].filter((i) => i !== nameInput2 && /description/i.test((i.placeholder || i.getAttribute('aria-label') || i.getAttribute('name') || '')));
              const el = cands.find((i) => { const r = i.getBoundingClientRect(); return r.width > 5 && r.height > 5; });
              if (!el) return { found: false, x: 0, y: 0 };
              const r = el.getBoundingClientRect();
              return { found: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`);
            if (descField?.found) {
              await shimAny.clickAt(descField.x, descField.y);
              await sleep(250);
              const dFocus = await shimAny.evaluate<{ focused: boolean }>(`(() => {
                const nameInput2 = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
                const cands = [...document.querySelectorAll('input, textarea')].filter((i) => i !== nameInput2 && /description/i.test((i.placeholder || i.getAttribute('aria-label') || i.getAttribute('name') || '')));
                const el = cands.find((i) => { const r = i.getBoundingClientRect(); return r.width > 5 && r.height > 5; });
                if (!el) return { focused: false };
                el.focus();
                el.select();
                return { focused: document.activeElement === el };
              })()`);
              if (dFocus?.focused) {
                await typeText(shimAny, description);
                try { await shimAny.pressKey('Tab', 'Tab'); } catch { /* description blur is best-effort */ }
              } else {
                descriptionSkipped = true;
              }
            } else {
              descriptionSkipped = true;
            }
          }

          // 8. Create/OK only if a dialog is actually present. The normal flow
          // has no dialog (the menu click already created the studio), so this
          // is a non-fatal, dialog-scoped opportunistic click — absence is
          // expected and is not an error.
          let dialogButtonClicked: string | null = null;
          try {
            const okBtn = await shimAny.evaluate<{ label: string; x: number; y: number } | null>(`(() => {
              const dialogs = [...document.querySelectorAll('[role="dialog"], .os-dialog, .modal, .popup, .dialog')];
              for (const dlg of dialogs) {
                const btns = [...dlg.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], input[type="submit"], a')];
                for (const b of btns) {
                  const label = (b.textContent || b.value || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
                  if (!label || !/^(create|ok|confirm|done|apply|save|finish)/i.test(label)) continue;
                  if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
                  const r = b.getBoundingClientRect();
                  if (r.width < 5 || r.height < 5 || r.bottom <= 0 || r.right <= 0) continue;
                  return { label: label.slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                }
              }
              return null;
            })()`);
            if (okBtn) {
              await shimAny.clickAt(okBtn.x, okBtn.y);
              dialogButtonClicked = okBtn.label;
              await sleep(1000);
            }
          } catch {
            // Opportunistic dialog commit: a failed click must not mask the
            // already-verified persisted name; the re-check below decides.
            dialogButtonClicked = null;
          }

          // 9. Success requires the persisted-name check (name input value or
          // tab label, exactly), re-confirmed after any dialog click.
          if (!(await pollPersisted(10, 500))) {
            throw new OnshapeError('not_supported', `The Variable Studio name "${name}" did not remain persisted after blur (and any dialog button click) — neither the name input nor a tab label shows exactly "${name}". The studio may exist under a default name; not claiming success.`, undefined, 'Take a screenshot to verify the workspace, or check the feature tree manually, then retry with a different name if needed.');
          }

          return { ok: true, dialogButtonClicked, descriptionSkipped };
        }, { kind: 'write' });

        const shot = await shimAny.captureScreenshot();
        const skipped = outcome.descriptionSkipped ? ' Description was skipped: the open studio showed no description field.' : '';
        const dialogNote = outcome.dialogButtonClicked ? ` A dialog was present, so its "${outcome.dialogButtonClicked}" button was clicked.` : '';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `Variable Studio: "${name}" — created and verified (the name persisted after blur: name input value and/or tab label matches exactly).${dialogNote}${skipped} Side effect: a new Variable Studio now exists in the current document. Screenshot attached.`,
            },
          ],
        };
      },
    },
  ];
}
