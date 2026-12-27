import { OnshapeError } from './errors';
import type * as shimModule from './shim';

export type Shim = typeof shimModule;
/** The part of the shim that the helpers below need. A drawing's own frame offers the same functions. */
export type Ui = Pick<Shim, 'evaluate' | 'hoverAt' | 'clickAt' | 'doubleClickAt'>;
interface Point { x: number; y: number }
export interface Param { id: string; label: string; kind: 'text' | 'checkbox' | 'list' | 'other'; value: string }

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const js = (value: unknown) => JSON.stringify(value);

const SIGNED_OUT = '__signed_out__';
const OTHER_FOLDER = '__other_folder__';
export const TABS = `[...document.querySelectorAll('.os-tab-bar-tab')]`;
const TAB_NAME = `((t) => (t.querySelector('.os-tab-name')?.textContent || '').trim())`;
export const FEATURES = `[...document.querySelectorAll('div.os-list-item[data-id]')]`;
export const FEATURE_NAME = `((f) => (f.querySelector('.os-list-item-name')?.textContent || f.textContent || '').trim())`;
export const EDITOR = `document.querySelector('.ace_editor')?.env?.editor`;

export async function waitFor<T>(shim: Ui, expression: string, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await shim.evaluate<T>(expression);
    if (value) return value;
    if (Date.now() >= deadline) throw new OnshapeError('timeout', `Timed out waiting for ${what}`);
    await sleep(250);
  }
}

/** Click with real input events: Onshape ignores synthetic DOM clicks on tabs and lists. */
export async function clickElement(shim: Ui, element: string, what: string, how: 'left' | 'right' | 'double' = 'left'): Promise<void> {
  const place = () => waitFor<Point>(shim, `(() => {
    const el = ${element};
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
  })()`, what);
  // Lists and menus appear first and then move to their place, so wait until the element stands still.
  let p = await place();
  for (let look = 0; look < 20; look++) {
    await sleep(100);
    const next = await place();
    const still = next.x === p.x && next.y === p.y;
    p = next;
    if (still) break;
  }
  await shim.hoverAt(p.x, p.y);
  if (how === 'double') await shim.doubleClickAt(p.x, p.y);
  else await shim.clickAt(p.x, p.y, how);
}

export const tabNames = async (shim: Shim) => (await shim.evaluate<string[]>(`${TABS}.map(${TAB_NAME})`)) ?? [];

/** The id of the open tab. The address changes at once when another tab is opened, the rest of the page follows. */
const OPEN_ID = `location.pathname.match(/\\/e\\/(\\w+)/)?.[1]`;
const barTab = (id: string) => `${TABS}.find((t) => t.dataset.id === ${id})`;

export async function waitForActiveTab(shim: Shim): Promise<string> {
  const state = `(() => {
    if (location.pathname.startsWith('/signin')) return ${js(SIGNED_OUT)};
    const tab = ${barTab(OPEN_ID)};
    // The bar only holds the tabs of one folder, which need not be the folder of the open tab.
    if (!tab) return ${OPEN_ID} && ${TABS}.length > 0 ? ${js(OTHER_FOLDER)} : null;
    const ready = ${EDITOR} || ${FEATURES}.length > 0 || !/partstudio|featurestudio|feature-studio/.test(tab.dataset.iconSrc || '');
    return ready && tab.classList.contains('active') ? ${TAB_NAME}(tab) : null;
  })()`;
  let tab: string;
  do {
    tab = await waitFor<string>(shim, state, 'a document tab to load (is a document open? use open_page with its link)', 45_000);
    if (tab !== OTHER_FOLDER) break;
    await sleep(1_000); // While a page loads, the bar can be one step behind.
  } while ((await shim.evaluate<string>(state)) !== OTHER_FOLDER);
  if (tab === SIGNED_OUT) throw new OnshapeError('auth', 'Onshape is signed out. Ask the user to run "bun run login" in the folder of this server.');
  return tab === OTHER_FOLDER ? (await listTabs(shim)).open!.name : tab;
}

/** Open a tab, also when it is in a folder that is not showing. */
export async function openTab(shim: Shim, wanted: string | Tab): Promise<void> {
  await waitForActiveTab(shim);
  const tab = typeof wanted === 'string' ? (await findTab(shim, wanted)).tab : wanted;
  const isOpen = `${OPEN_ID} === ${js(tab.id)}`;
  if (!(await shim.evaluate<boolean>(isOpen))) {
    if (await shim.evaluate<boolean>(`!!${barTab(js(tab.id))}`)) await clickElement(shim, barTab(js(tab.id)), `tab "${tab.name}"`);
    else await shim.evaluate(`location.href = ${js(`https://cad.onshape.com/documents/${tab.path}`)}`);
    await waitFor(shim, isOpen, `tab "${tab.name}" to open`, 20_000);
    // The previous tab's content stays in the DOM for a moment after the switch.
    await sleep(1_000);
  }
  await waitForActiveTab(shim);
}

const LIST_ROWS = `[...document.querySelectorAll('.osx-select-choices-row')].filter((r) => r.getBoundingClientRect().width > 0)`;

/** Read the input fields inside `box`, a page expression for the dialog that holds them. */
export async function readParams(shim: Shim, box: string): Promise<Param[]> {
  return (await shim.evaluate<Param[]>(`[...(${box}?.querySelectorAll('.os-parameter-list-item[data-parameter-id]') ?? [])].map((item) => {
    const list = item.querySelector('.osx-select-container');
    const input = item.querySelector('input');
    const kind = list ? 'list' : input?.type === 'checkbox' ? 'checkbox' : input?.type === 'text' ? 'text' : 'other';
    const label = (item.querySelector('.os-param-label')?.textContent || item.textContent || '').trim().slice(0, 60);
    const value = list ? (list.querySelector('.os-select-match-text')?.textContent || '').trim() : kind === 'checkbox' ? String(input.checked) : (input?.value ?? '');
    return { id: item.dataset.parameterId, label, kind, value };
  })`)) ?? [];
}

/** Find a field by its id or, when that is unambiguous, by the label shown in the dialog. */
export function findParam(params: Param[], key: string): Param {
  const byLabel = params.filter((p) => p.label === key);
  const found = params.find((p) => p.id === key) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (!found) {
    throw new OnshapeError('validation', `${byLabel.length > 1 ? `Several fields are labelled "${key}", use the id` : `No field "${key}"`}. Available: ${params.map((p) => (p.label && p.label !== p.id ? `${p.label} (${p.id})` : p.id)).join(', ')}`);
  }
  return found;
}

async function chooseFromList(shim: Shim, item: string, param: Param, value: string): Promise<void> {
  if (param.value === value) return;
  await clickElement(shim, `${item}.querySelector('.osx-select-toggle')`, `list "${param.label}"`);
  const options = await waitFor<string[]>(shim, `(() => { const rows = ${LIST_ROWS}.map((r) => r.textContent.trim()); return rows.length ? rows : null; })()`, `the options of "${param.label}"`);
  if (options.filter((o) => o === value).length !== 1) {
    await shim.pressKey('Escape', 'Escape');
    throw new OnshapeError('validation', `"${param.label}" has no option "${value}". Options: ${options.join(', ')}`);
  }
  // A busy page can lose a click. The list closes when it was received.
  for (let attempt = 0; attempt < 3; attempt++) {
    await clickElement(shim, `${LIST_ROWS}.find((r) => r.textContent.trim() === ${js(value)})`, `option "${value}"`);
    for (let wait = 0; wait < 8; wait++) {
      await sleep(250);
      if (await shim.evaluate<boolean>(`${LIST_ROWS}.length === 0`)) return;
    }
  }
  throw new OnshapeError('timeout', `The list "${param.label}" did not close after choosing "${value}"`);
}

/**
 * Set fields of the dialog `box`. One field can show or hide another, so a field that is not there yet
 * waits for the others. Returns the fields that the other values took away.
 */
export async function setParams(shim: Shim, box: string, wanted: Record<string, unknown>): Promise<string[]> {
  const before = await readParams(shim, box);
  const waiting = Object.entries(wanted);
  while (waiting.length > 0) {
    const params = await readParams(shim, box);
    const next = waiting.findIndex(([key]) => params.some((p) => p.id === key || p.label === key));
    if (next === -1) {
      for (const [key] of waiting) findParam([...params, ...before.filter((b) => !params.some((p) => p.id === b.id))], key);
      return waiting.map(([key]) => key);
    }
    const [[key, raw]] = waiting.splice(next, 1) as [[string, unknown]];
    const param = findParam(params, key);
    const value = String(raw);
    const item = `${box}.querySelector('.os-parameter-list-item[data-parameter-id=${js(param.id)}]')`;
    const input = `${item}.querySelector('input')`;
    if (param.kind === 'checkbox') {
      if (value !== 'true' && value !== 'false') throw new OnshapeError('validation', `"${key}" is a checkbox: use true or false.`);
      // The real checkbox has no width, a drawn one covers it.
      if (param.value !== value) await clickElement(shim, `(${item}.querySelector('.os-checkbox-indicator') ?? ${input})`, `checkbox "${key}"`);
    } else if (param.kind === 'list') {
      await chooseFromList(shim, item, param, value);
    } else if (param.kind === 'text') {
      await clickElement(shim, input, `field "${key}"`);
      await shim.evaluate(`(() => { const i = ${input}; i.focus(); i.select(); })()`);
      await shim.insertText(value);
      await shim.evaluate(`(() => { const i = ${input}; i.dispatchEvent(new Event('change', { bubbles: true })); i.blur(); })()`);
    } else {
      throw new OnshapeError('not_supported', `Field "${key}" is a selection, which this tool cannot set. Give it a default in the code.`);
    }
    await sleep(400);
    // Set both for unreadable values and when the feature's own code blames this parameter.
    const invalid = param.kind === 'list' ? '' : await shim.evaluate<string>(`${input}.classList.contains('os-invalid-textbox') ? (${input}.dataset.automationTooltipText || 'no reason given') : ''`);
    // A chosen value can take a moment to appear in the dialog, longer when Onshape is busy.
    let after = (await readParams(shim, box)).find((p) => p.id === param.id);
    for (let wait = 0; wait < 40 && !invalid && param.kind !== 'text' && after?.value !== value; wait++) {
      await sleep(250);
      after = (await readParams(shim, box)).find((p) => p.id === param.id);
    }
    if (invalid || !after || (param.kind !== 'text' && after.value !== value)) {
      throw new OnshapeError('validation', `Onshape did not accept "${value}" for "${key}" (${invalid || `it shows "${after?.value ?? ''}"`}). Nothing was changed.`);
    }
  }
  return [];
}

export function parseDocumentUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new OnshapeError('validation', `Not a URL: ${value}`); }
  if (url.origin !== 'https://cad.onshape.com' || !url.pathname.startsWith('/documents/')) {
    throw new OnshapeError('validation', 'Only https://cad.onshape.com/documents/... links can be opened.');
  }
  return url.href;
}


/** Onshape computes a configuration it has not shown before on request, which can take over half a minute. */
const API_TIMEOUT = 120_000;

/** Call one of the addresses the Onshape web app itself uses, from inside the signed-in page. */
export async function pageApi<T>(shim: Shim, path: string, body?: unknown): Promise<T> {
  const result = await shim.evaluate<{ status: number; text: string }>(`(async () => {
    const token = document.cookie.split('; ').find((c) => c.startsWith('XSRF-TOKEN='))?.slice('XSRF-TOKEN='.length) ?? '';
    const res = await fetch(${js(path)}, {
      method: ${js(body === undefined ? 'GET' : 'POST')}, credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': decodeURIComponent(token) },
      ${body === undefined ? '' : `body: ${js(js(body))},`}
    });
    return { status: res.status, text: await res.text() };
  })()`, API_TIMEOUT);
  if (!result || result.status < 200 || result.status >= 300) {
    throw new OnshapeError(result?.status === 401 ? 'auth' : 'api', `Onshape answered ${result?.status ?? 'nothing'} for ${path.split('?')[0]}: ${(result?.text ?? '').slice(0, 200)}`);
  }
  return (result.text === '' ? undefined : JSON.parse(result.text)) as T;
}

export interface Tab { id: string; name: string; elementType: string; path: string }

async function listTabs(shim: Shim): Promise<{ open?: Tab; all: Tab[] }> {
  const at = await waitFor<string[]>(shim, `location.pathname.match(/^\\/documents\\/(\\w+)\\/([wvm])\\/(\\w+)\\/e\\/(\\w+)/)?.slice(1)`, 'a document to be open (use open_page with its link)', 20_000);
  const where = `d/${at[0]}/${at[1]}/${at[2]}`;
  const all = (await pageApi<Omit<Tab, 'path'>[]>(shim, `/api/documents/${where}/elements`)).map((e) => ({ id: e.id, name: e.name, elementType: e.elementType, path: `${where}/e/${e.id}` }));
  return { open: all.find((t) => t.id === at[3]), all };
}

/** Look up a tab of the open document without switching to it, in any folder. Default: the open tab. */
export async function findTab(shim: Shim, name?: string): Promise<{ tab: Tab; all: Tab[] }> {
  if (name === undefined) await waitForActiveTab(shim);
  const { open, all } = await listTabs(shim);
  if (name === undefined) {
    if (!open) throw new OnshapeError('validation', 'The open tab no longer exists. Name another one.');
    return { tab: open, all };
  }
  const matches = all.filter((t) => t.name === name);
  if (matches.length !== 1) throw new OnshapeError('validation', `${matches.length} tabs are named "${name}". ${matches.length > 1 ? 'Open the right one with its link first, then leave out the name' : `Tabs: ${all.map((t) => t.name).join(', ')}`}.`);
  return { tab: matches[0]!, all };
}

const DRAWING_HOST = '^https://[^/]*drawing[^/]*\\.onshape\\.com/';
/** Every drawing that was opened keeps an editor in the page, all of the same size. Only the address tells them apart. */
export const OPEN_EDITOR = `[...document.querySelectorAll('iframe')].find((f) => new RegExp(${js(DRAWING_HOST)}).test(f.src) && new URL(f.src).searchParams.get('elementId') === ${OPEN_ID})`;

/** The editor of the open drawing is a page of its own inside the Onshape page: same functions, shifted coordinates. */
export async function openEditor(shim: Shim): Promise<(Ui & Point) | undefined> {
  const at = await shim.evaluate<Point & { id: string }>(`(() => { const r = ${OPEN_EDITOR}?.getBoundingClientRect(); return r?.width ? { x: r.x, y: r.y, id: ${OPEN_ID} } : null; })()`);
  if (!at) return undefined;
  const url = new RegExp(`${DRAWING_HOST}.*[?&]elementId=${at.id}(&|$)`);
  return {
    x: at.x,
    y: at.y,
    evaluate: (expression, timeoutMs) => shim.evaluateInFrame(url, expression, timeoutMs),
    hoverAt: (x, y) => shim.hoverAt(x + at.x, y + at.y),
    clickAt: (x, y, button) => shim.clickAt(x + at.x, y + at.y, button),
    doubleClickAt: (x, y) => shim.doubleClickAt(x + at.x, y + at.y),
  };
}
