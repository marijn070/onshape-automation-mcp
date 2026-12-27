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
  const p = await waitFor<Point>(shim, `(() => {
    const el = ${element};
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
  })()`, what);
  await shim.hoverAt(p.x, p.y);
  if (how === 'double') await shim.doubleClickAt(p.x, p.y);
  else await shim.clickAt(p.x, p.y, how);
}

export const tabNames = async (shim: Shim) => (await shim.evaluate<string[]>(`${TABS}.map(${TAB_NAME})`)) ?? [];

export async function waitForActiveTab(shim: Shim): Promise<string> {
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

export async function openTab(shim: Shim, name: string): Promise<void> {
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
  await clickElement(shim, `${LIST_ROWS}.find((r) => r.textContent.trim() === ${js(value)})`, `option "${value}"`);
}

export async function setParams(shim: Shim, box: string, wanted: Record<string, unknown>): Promise<void> {
  for (const [key, raw] of Object.entries(wanted)) {
    const param = findParam(await readParams(shim, box), key);
    const value = String(raw);
    const item = `${box}.querySelector('.os-parameter-list-item[data-parameter-id=${js(param.id)}]')`;
    const input = `${item}.querySelector('input')`;
    if (param.kind === 'checkbox') {
      if (value !== 'true' && value !== 'false') throw new OnshapeError('validation', `"${key}" is a checkbox: use true or false.`);
      if (param.value !== value) await clickElement(shim, input, `checkbox "${key}"`);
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
    const after = (await readParams(shim, box)).find((p) => p.id === param.id);
    if (invalid || !after || (param.kind !== 'text' && after.value !== value)) {
      throw new OnshapeError('validation', `Onshape did not accept "${value}" for "${key}" (${invalid || `it shows "${after?.value ?? ''}"`}). Nothing was changed.`);
    }
  }
}

export function parseDocumentUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new OnshapeError('validation', `Not a URL: ${value}`); }
  if (url.origin !== 'https://cad.onshape.com' || !url.pathname.startsWith('/documents/')) {
    throw new OnshapeError('validation', 'Only https://cad.onshape.com/documents/... links can be opened.');
  }
  return url.href;
}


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
  })()`);
  if (!result || result.status < 200 || result.status >= 300) {
    throw new OnshapeError(result?.status === 401 ? 'auth' : 'api', `Onshape answered ${result?.status ?? 'nothing'} for ${path.split('?')[0]}: ${(result?.text ?? '').slice(0, 200)}`);
  }
  return (result.text === '' ? undefined : JSON.parse(result.text)) as T;
}

export interface Tab { id: string; name: string; elementType: string; path: string }

/** Look up a tab of the open document without switching to it. Default: the active tab. */
export async function findTab(shim: Shim, name?: string): Promise<{ tab: Tab; all: Tab[] }> {
  if (name === undefined) await waitForActiveTab(shim);
  const at = await waitFor<string[]>(shim, `location.pathname.match(/^\\/documents\\/(\\w+)\\/([wvm])\\/(\\w+)\\/e\\/(\\w+)/)?.slice(1)`, 'a document to be open (use open_page with its link)', 20_000);
  const where = `d/${at[0]}/${at[1]}/${at[2]}`;
  const all = (await pageApi<Omit<Tab, 'path'>[]>(shim, `/api/documents/${where}/elements`)).map((e) => ({ id: e.id, name: e.name, elementType: e.elementType, path: `${where}/e/${e.id}` }));
  const matches = all.filter((t) => (name === undefined ? t.id === at[3] : t.name === name));
  if (matches.length !== 1) throw new OnshapeError('validation', `${matches.length} tabs are named "${name ?? at[3]}". Tabs: ${all.map((t) => t.name).join(', ')}`);
  return { tab: matches[0]!, all };
}
