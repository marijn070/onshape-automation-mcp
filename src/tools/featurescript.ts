import { OnshapeError } from '../errors';
import { asString } from '../validate';
import type * as shimModule from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

type Shim = typeof shimModule;
interface Point { x: number; y: number }
export interface Notice { source: string; stale: boolean; level: string; message: string; at: string[] }
interface Param { id: string; label: string; kind: 'text' | 'checkbox' | 'other'; value: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const js = (value: unknown) => JSON.stringify(value);

const SIGNED_OUT = '__signed_out__';
const TABS = `[...document.querySelectorAll('.os-tab-bar-tab')]`;
const TAB_NAME = `((t) => (t.querySelector('.os-tab-name')?.textContent || '').trim())`;
const FEATURES = `[...document.querySelectorAll('div.os-list-item[data-id]')]`;
const FEATURE_NAME = `((f) => (f.querySelector('.os-list-item-name')?.textContent || f.textContent || '').trim())`;
const DIALOG = `document.querySelector('.ns-dialog-panel.feature-dialog')`;
const EDITOR = `document.querySelector('.ace_editor')?.env?.editor`;
const COMMIT = `[...document.querySelectorAll('.tool.is-button')].find((b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === 'Commit')`;

async function waitFor<T>(shim: Shim, expression: string, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await shim.evaluate<T>(expression);
    if (value) return value;
    if (Date.now() >= deadline) throw new OnshapeError('timeout', `Timed out waiting for ${what}`);
    await sleep(250);
  }
}

/** Click with real input events: Onshape ignores synthetic DOM clicks on tabs and lists. */
async function clickElement(shim: Shim, element: string, what: string, double = false): Promise<void> {
  const p = await waitFor<Point>(shim, `(() => {
    const el = ${element};
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
  })()`, what);
  await shim.hoverAt(p.x, p.y);
  if (double) await shim.doubleClickAt(p.x, p.y);
  else await shim.clickAt(p.x, p.y);
}

const tabNames = async (shim: Shim) => (await shim.evaluate<string[]>(`${TABS}.map(${TAB_NAME})`)) ?? [];

async function waitForActiveTab(shim: Shim): Promise<string> {
  const tab = await waitFor<string>(shim, `(() => {
    if (location.pathname.startsWith('/signin')) return ${js(SIGNED_OUT)};
    const tab = document.querySelector('.os-tab-bar-tab.active');
    if (!tab) return null;
    const ready = ${EDITOR} || ${FEATURES}.length > 0 || !/partstudio|featurestudio|feature-studio/.test(tab.dataset.iconSrc || '');
    return ready ? ${TAB_NAME}(tab) : null;
  })()`, 'a document tab to load (is a document open? use open_page with its link)', 45_000);
  if (tab === SIGNED_OUT) throw new OnshapeError('auth', 'Onshape is signed out. Ask the user to run "bun run login" in the folder of this server.');
  return tab;
}

async function openTab(shim: Shim, name: string): Promise<void> {
  await waitForActiveTab(shim);
  const names = await tabNames(shim);
  const matches = names.filter((n) => n === name).length;
  if (matches !== 1) throw new OnshapeError('validation', `${matches} tabs are named "${name}". Tabs: ${names.join(', ')}`);
  const active = `${TAB_NAME}(document.querySelector('.os-tab-bar-tab.active')) === ${js(name)}`;
  if (!(await shim.evaluate<boolean>(active))) {
    await clickElement(shim, `${TABS}.find((t) => ${TAB_NAME}(t) === ${js(name)})`, `tab "${name}"`);
    await waitFor(shim, active, `tab "${name}" to become active`);
    // The previous tab's content stays in the DOM for a moment after the switch.
    await sleep(1_000);
  }
  await waitForActiveTab(shim);
}

async function requireEditor(shim: Shim): Promise<void> {
  await waitFor(shim, `!!${EDITOR}`, 'the Feature Studio editor (is a Feature Studio tab active?)', 10_000);
}

async function readNotices(shim: Shim): Promise<Notice[]> {
  const visible = `(document.querySelector('.notices-container .btn-close')?.getBoundingClientRect().width > 0)`;
  const wasOpen = await shim.evaluate<boolean>(visible);
  if (!wasOpen) {
    await clickElement(shim, `document.querySelector('.notice-pane-toggle-button')`, 'the FeatureScript notices button');
    await waitFor(shim, visible, 'the FeatureScript notices panel');
    await sleep(300);
  }
  const notices = await shim.evaluate<Notice[]>(`[...document.querySelectorAll('.element-notice-set-container')].flatMap((set) => {
    const source = (set.querySelector('.element-notice-title')?.textContent || '').trim();
    const stale = !!set.querySelector('.element-notices-header.notices-out-of-date');
    const rows = [...set.querySelectorAll('table.feature-script-notice-table')].map((table) => ({
      source, stale,
      level: (table.querySelector('[class*="fs-notice-"]')?.className.match(/fs-notice-(\\w+)/) || [])[1] || 'info',
      message: (table.querySelector('.notice-location-message')?.textContent || '').trim(),
      at: [...table.querySelectorAll('tr')].slice(1).map((row) => {
        const line = row.querySelector('.notice-location-line-number')?.textContent;
        const column = row.querySelector('.notice-location-column-number')?.textContent;
        const where = (row.querySelector('.notice-location-message')?.textContent || '').trim();
        return line ? where + ' ' + line + ':' + column : where;
      }),
    }));
    const output = (set.querySelector('.part-studio-console-output')?.textContent || '').trim();
    return output ? [...rows, { source, stale, level: 'output', message: output, at: [] }] : rows;
  })`);
  if (!notices) throw new OnshapeError('api', 'Could not read the FeatureScript notices panel');
  // An open panel halves the 3D view, so leave it the way it was.
  if (!wasOpen) await clickElement(shim, `document.querySelector('.notices-container .btn-close')`, 'the close button of the notices panel');
  return notices;
}

export function formatNotices(notices: Notice[]): string {
  const current = notices.filter((n) => !n.stale && n.message !== 'Result: Regeneration complete');
  if (current.length === 0) return 'No errors or warnings.';
  return current.map((n) => {
    const message = n.message.length > 600 ? `${n.message.slice(0, 600)}...` : n.message;
    return `${n.level.toUpperCase()} [${n.source}] ${message}${n.at.length ? `\n  at ${n.at.slice(0, 5).join('\n  at ')}` : ''}`;
  }).join('\n');
}

async function commitCode(shim: Shim, code: string): Promise<void> {
  await requireEditor(shim);
  const state = await shim.evaluate<string>(`(() => {
    const editor = ${EDITOR};
    if (editor.getReadOnly()) return 'read-only';
    if (editor.getValue() === ${js(code)}) return 'same';
    editor.focus();
    editor.setValue(${js(code)}, -1);
    return editor.getValue() === ${js(code)} ? 'changed' : 'mismatch';
  })()`);
  if (state === 'read-only') throw new OnshapeError('validation', 'This Feature Studio is read-only.');
  if (state !== 'same' && state !== 'changed') throw new OnshapeError('api', 'The editor did not accept the code exactly as given.');
  const committed = `(() => { const b = ${COMMIT}; return !!b && b.classList.contains('disabled'); })()`;
  if (state === 'changed') await waitFor(shim, `!${committed}`, 'the Commit button to become available', 5_000);
  if (await shim.evaluate<boolean>(committed)) return;
  await clickElement(shim, COMMIT, 'the Commit button');
  await waitFor(shim, committed, 'the commit to finish');
  await sleep(1_500); // Analysis results arrive just after the commit.
}

async function readParams(shim: Shim): Promise<Param[]> {
  return (await shim.evaluate<Param[]>(`[...${DIALOG}.querySelectorAll('.os-parameter-list-item[data-parameter-id]')].map((item) => {
    const input = item.querySelector('input');
    const kind = input?.type === 'checkbox' ? 'checkbox' : input?.type === 'text' ? 'text' : 'other';
    const label = (item.querySelector('.os-param-label')?.textContent || item.textContent || '').trim().slice(0, 60);
    return { id: item.dataset.parameterId, label, kind, value: kind === 'checkbox' ? String(input.checked) : (input?.value ?? '') };
  })`)) ?? [];
}

async function setParams(shim: Shim, wanted: Record<string, unknown>): Promise<void> {
  for (const [id, raw] of Object.entries(wanted)) {
    const params = await readParams(shim);
    const param = params.find((p) => p.id === id);
    if (!param) throw new OnshapeError('validation', `No parameter "${id}". Available: ${params.map((p) => p.id).join(', ')}`);
    const value = String(raw);
    const input = `${DIALOG}.querySelector('.os-parameter-list-item[data-parameter-id=${js(id)}] input')`;
    if (param.kind === 'checkbox') {
      if (value !== 'true' && value !== 'false') throw new OnshapeError('validation', `"${id}" is a checkbox: use true or false.`);
      if (param.value !== value) await clickElement(shim, input, `checkbox "${id}"`);
    } else if (param.kind === 'text') {
      await clickElement(shim, input, `field "${id}"`);
      await shim.evaluate(`(() => { const i = ${input}; i.focus(); i.select(); })()`);
      await shim.insertText(value);
      await shim.evaluate(`(() => { const i = ${input}; i.dispatchEvent(new Event('change', { bubbles: true })); i.blur(); })()`);
    } else {
      throw new OnshapeError('not_supported', `Parameter "${id}" is a list or selection, which this tool cannot set. Give it a default in the code.`);
    }
    await sleep(400);
    // Set both for unreadable values and when the feature's own code blames this parameter.
    const invalid = await shim.evaluate<string>(`${input}.classList.contains('os-invalid-textbox') ? (${input}.dataset.automationTooltipText || 'no reason given') : ''`);
    const after = (await readParams(shim)).find((p) => p.id === id);
    if (invalid || !after || (param.kind === 'checkbox' && after.value !== value)) {
      throw new OnshapeError('validation', `Onshape did not accept "${value}" for "${id}" (${invalid || `it shows "${after?.value ?? ''}"`}). Nothing was changed.`);
    }
  }
}

/** Fill in and accept the open feature dialog. Cancels it on any problem, so nothing is left half done. */
async function completeDialog(shim: Shim, params: Record<string, unknown>): Promise<{ name: string; params: Param[] }> {
  await waitFor(shim, `!!${DIALOG}`, 'the feature dialog');
  await sleep(500);
  try {
    await setParams(shim, params);
    const name = (await shim.evaluate<string>(`${DIALOG}.querySelector('.ns-dialog-title').textContent.trim()`)) ?? '';
    const final = await readParams(shim);
    await clickElement(shim, `${DIALOG}.querySelector('.button-ok')`, 'the OK button');
    await waitFor(shim, `!${DIALOG}`, 'the feature dialog to close', 10_000);
    return { name, params: final };
  } catch (e) {
    if (await shim.evaluate<boolean>(`!!${DIALOG}`)) {
      await clickElement(shim, `${DIALOG}.querySelector('.ns-dialog-button-cancel')`, 'the Cancel button').catch(() => {});
    }
    throw e;
  }
}

async function describeResult(shim: Shim, done: { name: string; params: Param[] }): Promise<string> {
  await sleep(1_500); // Let the model regenerate before judging it.
  const state = await waitFor<{ failed: boolean }>(shim, `(() => {
    const row = ${FEATURES}.find((f) => ${FEATURE_NAME}(f) === ${js(done.name)});
    return row ? { failed: /ns-list-item-error/.test(row.className) } : null;
  })()`, `"${done.name}" in the feature tree`);
  const values = done.params.map((p) => `${p.id}=${p.value}`).join(', ');
  const notices = formatNotices(await readNotices(shim));
  if (state.failed) throw new OnshapeError('validation', `"${done.name}" is in the tree but failed to build (${values}).\n${notices}`);
  return `"${done.name}" built (${values}).\n${notices}`;
}

function asParams(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new OnshapeError('validation', 'parameters must be an object');
  return value as Record<string, unknown>;
}

export function parseDocumentUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new OnshapeError('validation', `Not a URL: ${value}`); }
  if (url.origin !== 'https://cad.onshape.com' || !url.pathname.startsWith('/documents/')) {
    throw new OnshapeError('validation', 'Only https://cad.onshape.com/documents/... links can be opened.');
  }
  return url.href;
}

const PARAMETERS = {
  type: 'object',
  description: 'Values by parameter id as written in the code (definition.<id>), e.g. {"width": "80 mm", "rounded": true}. Omitted ones keep their value.',
};

export function makeFeatureScriptTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const write = <T,>(fn: () => Promise<T>) => schedule(fn, { kind: 'write', spacingMs: 300 });
  return [
    {
      name: 'open_page',
      description: 'Open an Onshape document by link and/or switch to one of its tabs by name. Returns the tab names.',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string', description: 'Link to the document' }, tab: { type: 'string', description: 'Exact tab name' } },
      },
      handler: async (args) => write(async () => {
        if (args.url !== undefined) {
          await shim.evaluate(`location.href = ${js(parseDocumentUrl(asString(args.url, 'url')))}`);
          await sleep(2_000);
        }
        if (args.tab !== undefined) await openTab(shim, asString(args.tab, 'tab'));
        const active = await waitForActiveTab(shim);
        return `Active tab: ${active}\nTabs: ${(await tabNames(shim)).join(', ')}`;
      }),
    },
    {
      name: 'create_feature_studio',
      description: 'Add a new Feature Studio (a FeatureScript code tab) to the open document and switch to it.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => write(async () => {
        await waitForActiveTab(shim);
        const before = await tabNames(shim);
        await clickElement(shim, `document.querySelector('use[href="#svg-icon-plus-button"]')?.closest('button, [role="button"], .os-tab-button, svg')`, 'the + button');
        await clickElement(shim, `[...document.querySelectorAll('.dropdown-item, [role="menuitem"]')].find((e) => /^create feature studio$/i.test(e.textContent.replace(/\\s+/g, ' ').trim()))`, 'the "Create Feature Studio" menu item');
        await waitFor(shim, `${TABS}.length > ${before.length}`, 'the new tab');
        await requireEditor(shim);
        return `Created and opened "${await waitForActiveTab(shim)}".`;
      }),
    },
    {
      name: 'read_feature_studio',
      description: 'Read the FeatureScript code in a Feature Studio tab.',
      inputSchema: { type: 'object', properties: { tab: { type: 'string', description: 'Tab name (default: the active tab)' } } },
      handler: async (args) => write(async () => {
        if (args.tab !== undefined) await openTab(shim, asString(args.tab, 'tab'));
        await requireEditor(shim);
        return (await shim.evaluate<string>(`${EDITOR}.getValue()`)) ?? '';
      }),
    },
    {
      name: 'write_feature_studio',
      description: 'Replace ALL code in a Feature Studio, commit it, and return errors and warnings with line numbers. Features already using this code update immediately. Keep the "FeatureScript <version>;" and import lines from read_feature_studio.',
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string' }, tab: { type: 'string', description: 'Tab name (default: the active tab)' } },
        required: ['code'],
      },
      handler: async (args) => write(async () => {
        const code = asString(args.code, 'code');
        if (args.tab !== undefined) await openTab(shim, asString(args.tab, 'tab'));
        await commitCode(shim, code);
        return `Committed.\n${formatNotices(await readNotices(shim))}`;
      }),
    },
    {
      name: 'get_featurescript_notices',
      description: 'Read current FeatureScript errors, warnings and println output for the open document.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => write(async () => formatNotices(await readNotices(shim))),
    },
    {
      name: 'insert_custom_feature',
      description: 'Insert a custom feature from this document into a Part Studio and check that it builds.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The "Feature Type Name" from the code' },
          tab: { type: 'string', description: 'Part Studio tab name (default: the active tab)' },
          parameters: PARAMETERS,
        },
        required: ['name'],
      },
      handler: async (args) => write(async () => {
        const name = asString(args.name, 'name');
        const params = asParams(args.parameters);
        if (args.tab !== undefined) await openTab(shim, asString(args.tab, 'tab'));
        const input = `[...document.querySelectorAll('input[placeholder="Search tools"]')].find((i) => i.getBoundingClientRect().width > 0)`;
        if (!(await shim.evaluate<boolean>(`!!${input}`))) {
          await clickElement(shim, `[...document.querySelectorAll('.command-search-trigger, [class*="search-trigger"]')].find((e) => e.getBoundingClientRect().width > 20)`, 'the "Search tools" button');
        }
        // Clicking while the popup is still opening closes it again, so focus the field instead.
        await waitFor(shim, `!!${input}`, 'the tool search field');
        await sleep(600);
        await shim.evaluate(`(() => { const i = ${input}; i.focus(); i.select(); })()`);
        await shim.insertText(name);
        // The label excludes the icon initials. The detail text separates our feature from a built-in with the same name.
        const match = `[...document.querySelectorAll('.command-search-list .tool')].find((t) => t.querySelector('.tool-label')?.textContent.trim() === ${js(name)} && t.querySelector('.tool-initials-icon, img'))`;
        try {
          await clickElement(shim, match, `custom feature "${name}" in the tool search`);
        } catch (e) {
          await shim.pressKey('Escape', 'Escape');
          throw e;
        }
        return describeResult(shim, await completeDialog(shim, params));
      }),
    },
    {
      name: 'edit_custom_feature',
      description: 'Change parameters of a feature already in the active Part Studio and check that it still builds.',
      inputSchema: {
        type: 'object',
        properties: {
          feature: { type: 'string', description: 'Exact name in the feature tree, e.g. "Filleted box 1"' },
          tab: { type: 'string', description: 'Part Studio tab name (default: the active tab)' },
          parameters: PARAMETERS,
        },
        required: ['feature', 'parameters'],
      },
      handler: async (args) => write(async () => {
        const feature = asString(args.feature, 'feature');
        const params = asParams(args.parameters);
        if (args.tab !== undefined) await openTab(shim, asString(args.tab, 'tab'));
        await waitForActiveTab(shim);
        await clickElement(shim, `${FEATURES}.find((f) => ${FEATURE_NAME}(f) === ${js(feature)})`, `"${feature}" in the feature tree`, true);
        return describeResult(shim, await completeDialog(shim, params));
      }),
    },
  ];
}
