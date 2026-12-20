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

/** Type `text` into the currently focused input via real CDP key events. Caller must have validated chars. */
async function typeText(shimAny: typeof shim, text: string): Promise<void> {
  for (const ch of text) {
    const kc = studioKeyForChar(ch);
    if (!kc) throw new OnshapeError('validation', `Unsupported character "${ch}" in the text — only letters, digits and the punctuation - _ . , + = [ ] { } ; : ' \" / ? \\ | ~ ! @ # $ % ^ & * ( ) are supported`);
    await shimAny.pressKey(kc.code, kc.key, kc.shift);
    await sleep(60);
  }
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
      description: 'Set a variable in the currently open Variable Studio: locates the studio row, clicks its value input, types the new value via real CDP key events and verifies it. Browser-driven — the active tab must show the Variable Studio in the current viewport. Clicks/typing use viewport-relative CDP coordinates (viewport-pixel caveats — the studio must be visible and not scrolled out of range). Side effect: mutates the open Variable Studio (and any linked document values it drives) — the studio is saved via an explicit save/OK control when one resolves in the live DOM, otherwise the value is reported as set-in-field but may require a manual save.',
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

          // 4. type the new value via real CDP key events
          for (const ch of valueStr) {
            const kc = keyForChar(ch)!;
            await shimAny.pressKey(kc.code, kc.key);
            await sleep(60);
          }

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
          if (Number(actual) !== value) {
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
      description: 'Create a new Variable Studio in the current document via the live UI: Variable Studio toolbar button (resolved from the live DOM) → new-studio dialog → type the studio name into the name field → click the Create/OK button → verify the new studio state. Browser-driven — the active tab must show the Onshape workspace. Clicks/typing use viewport-relative CDP coordinates (viewport-pixel caveats — the toolbar and dialog must be visible and not scrolled out of range). Side effect: creates a new Variable Studio in the current document (and adds it to the workspace) — this is not undoable from here.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: "Name for the new Variable Studio. Letters, digits and common punctuation ( - _ . , + = [ ] { } ; : ' ' / ? \\ | ~ ! @ # $ % ^ & * ( ) ) are supported by the CDP typing path." },
          description: { type: 'string', description: "Optional. Typed into the dialog's description field when one exists in the live DOM; skipped and reported when the dialog shows no description field." },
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
          // 1. resolve the Variable Studio toolbar control from the live DOM — never guess
          const btn = await shimAny.evaluate<{ label: string; x: number; y: number } | null>(`(() => {
            const btns = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], a, [role="tab"]')];
            const hits = [];
            for (const b of btns) {
              const label = (b.textContent || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
              if (!/variable/i.test(label)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const r = b.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) continue;
              if (r.bottom <= 0 || r.right <= 0) continue;
              hits.push({ label: label.slice(0, 60), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
            }
            return hits[0] ?? null;
          })()`);
          if (!btn) {
            throw new OnshapeError('not_supported', 'Could not find a Variable Studio control in the live DOM — the toolbar may be in a different state or the naming may differ. Not guessing coordinates.', undefined, 'Take a screenshot to verify the toolbar state, then retry.');
          }
          await shimAny.clickAt(btn.x, btn.y);
          await sleep(1500);

          // 2. wait for the new-studio dialog (name field) to open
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
            throw new OnshapeError('not_supported', 'The Variable Studio dialog did not open after clicking the Variable Studio control — the toolbar may be in a different state (e.g. a studio is already open or the feature is unavailable for this document).', undefined, 'Take a screenshot to verify the viewport state, then retry or create the studio manually in the UI.');
          }

          // 3. focus + select the name field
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
            throw new OnshapeError('not_supported', 'The Variable Studio name field could not be focused — the dialog layout may have changed. Not typing blindly.', undefined, 'Take a screenshot to verify the dialog state, then retry.');
          }

          // 4. type the studio name via real CDP key events
          await typeText(shimAny, name);

          // 5. verify the field holds the name
          const readBack = await shimAny.evaluate<{ value: string }>(`(() => {
            const input = [...document.querySelectorAll('input.os-param-text')].find((i) => i.placeholder === 'Variable Studio name');
            return { value: input ? (input.value || '').trim() : '' };
          })()`);
          if (!readBack || readBack.value !== name) {
            throw new OnshapeError('not_supported', `Typed "${name}" into the name field but the field shows "${readBack?.value ?? '(missing)'}" — the name was NOT accepted. Not claiming success.`, undefined, 'Inspect the dialog (take a screenshot) and retry.');
          }

          // 6. optional description field — resolve from live DOM; skip (and report) when absent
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
              } else {
                descriptionSkipped = true;
              }
            } else {
              descriptionSkipped = true;
            }
          }

          // 7. resolve the Create/OK button from the live DOM
          const okBtn = await shimAny.evaluate<{ label: string; x: number; y: number } | null>(`(() => {
            const btns = [...document.querySelectorAll('.tool.is-activatable.is-button, button, [role="button"], input[type="submit"], a')];
            const hits = [];
            for (const b of btns) {
              const label = (b.textContent || b.value || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
              if (!label || !/^(create|ok|confirm|done|apply|save|finish)/i.test(label)) continue;
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const r = b.getBoundingClientRect();
              if (r.width < 5 || r.height < 5) continue;
              if (r.bottom <= 0 || r.right <= 0) continue;
              hits.push({ label: label.slice(0, 40), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
            }
            return hits[0] ?? null;
          })()`);
          if (!okBtn) {
            throw new OnshapeError('not_supported', 'Could not find a Create/OK button in the live DOM — the dialog may not be in a state where creation can proceed.', undefined, 'Take a screenshot to verify the dialog state, then retry or create the studio manually in the UI.');
          }
          await shimAny.clickAt(okBtn.x, okBtn.y);
          await sleep(1500);

          // 8. verify the studio was created — the name now appears in the workspace DOM
          let verified = false;
          for (let i = 0; i < 15; i++) {
            const visible = await shimAny.evaluate<boolean>(`(() => {
              const name = ${JSON.stringify(name)};
              return document.body && document.body.textContent ? document.body.textContent.includes(name) : false;
            })()`);
            if (visible) { verified = true; break; }
            await sleep(800);
          }

          return { ok: true, verified, okLabel: okBtn.label, descriptionSkipped };
        }, { kind: 'write' });

        if (!outcome.verified) {
          throw new OnshapeError('not_supported', `Clicked "${outcome.okLabel}" to create the studio but could not verify the studio "${name}" was created (the name never appeared in the live DOM). The studio may still have been created silently — do not assume.`, undefined, 'Take a screenshot to verify the workspace, or check the feature tree manually, then retry with a different name if the dialog is stuck.');
        }

        const shot = await shimAny.captureScreenshot();
        const skipped = outcome.descriptionSkipped ? ' Description was skipped: the dialog showed no description field.' : '';
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `Variable Studio: "${name}" — created and verified (the name appears in the live DOM after clicking "${outcome.okLabel}").${skipped} Side effect: a new Variable Studio now exists in the current document. Screenshot attached.`,
            },
          ],
        };
      },
    },
  ];
}
