import { OnshapeError } from './errors';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { WINDOW_SIZE, browserArgs, browserEnv, DOCUMENTS_URL, findSystemBrowser, prepareProfile, profileDir } from './browser';

const DEFAULT_PORT = 9222;
const AUTO_LAUNCH_MIN_PORT = 9333;
const LAUNCH_TIMEOUT_MS = 20_000;

export interface TabInfo {
  id: string; title: string; url: string; webSocketDebuggerUrl: string;
}
export interface V14Options { method?: string; body?: unknown; timeoutMs?: number }
export interface V14Result { status: number; body: string }
export type Shim = {
  resolveTabId(): Promise<{ id: string; title: string }>;
  evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T | undefined>;
  v14<T = unknown>(path: string, opts?: V14Options): Promise<V14Result>;
};

function configuredPort(): number | null {
  const raw = process.env.ONSHAPE_AUTOMATION_CDP_PORT;
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    throw new OnshapeError('validation', `ONSHAPE_AUTOMATION_CDP_PORT="${raw}" is not a valid port`);
  }
  return n;
}

function findChromiumBinary(): string | undefined {
  const system = findSystemBrowser();
  if (system) return system;
  const home = homedir();
  const bases = [join(home, '.cache', 'ms-playwright'), join(home, '.hermes', 'tools')];
  const hits: { bin: string; base: number; ver: number }[] = [];
  bases.forEach((base, baseIdx) => {
    let entries: string[];
    try { entries = readdirSync(base); } catch { return; }
    for (const entry of entries) {
      const m = /^chromium-(\d+)$/.exec(entry);
      if (!m) continue;
      const bin = join(base, entry, 'chrome-linux64', 'chrome');
      if (existsSync(bin)) hits.push({ bin, base: baseIdx, ver: Number(m[1]) });
    }
  });
  hits.sort((a, b) => a.base - b.base || b.ver - a.ver);
  return hits[0]?.bin;
}

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort(): Promise<number> {
  for (let p = AUTO_LAUNCH_MIN_PORT; p < AUTO_LAUNCH_MIN_PORT + 100; p++) {
    if (await probePort(p)) return p;
  }
  throw new OnshapeError('network', `No free port found at or above ${AUTO_LAUNCH_MIN_PORT}`);
}

let chromiumSpawned = false;

async function reachableCdp(port: number, timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function readDevToolsPort(): number | null {
  try {
    const file = join(profileDir(), 'DevToolsActivePort');
    if (!existsSync(file)) return null;
    const txt = readFileSync(file, 'utf8');
    const port = Number((txt.split('\n')[0] || '').trim());
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function dropStaleProfileLocks(dir: string): void {
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
    const p = join(dir, f);
    try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
  }
}

async function findReusablePort(): Promise<number | null> {
  // 1) DevToolsActivePort hint, if present
  const hinted = readDevToolsPort();
  if (hinted !== null && await reachableCdp(hinted)) return hinted;
  // 2) otherwise probe the shim's auto-launch range for a live Chromium
  for (let p = AUTO_LAUNCH_MIN_PORT; p < AUTO_LAUNCH_MIN_PORT + 12; p++) {
    if (await reachableCdp(p)) return p;
  }
  // drop stale locks in case a stale instance leaves the profile locked
  dropStaleProfileLocks(profileDir());
  return null;
}

async function autoLaunch(): Promise<number> {
  const reused = await findReusablePort();
  if (reused !== null) return reused;
  const bin = findChromiumBinary();
  if (!bin) {
    throw new OnshapeError('network',
      'No Chromium or Chrome found on PATH, in ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome or ~/.hermes/tools/chromium-*/chrome-linux64/chrome',
      undefined,
      'Install Chromium, or set ONSHAPE_AUTOMATION_CHROME to its path.');
  }
  const port = await findFreePort();
  const dir = profileDir();
  try { prepareProfile(dir); } catch (e) {
    throw new OnshapeError('network', `Cannot prepare Chromium profile dir ${dir}`, e);
  }
  try {
    const proc = spawn(bin, browserArgs(port, dir, 'background'), { detached: true, stdio: 'ignore', env: browserEnv() });
    proc.unref();
    chromiumSpawned = true;
  } catch (e) {
    throw new OnshapeError('network', `Chromium did not launch at ${bin}`, e);
  }
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        const raw = await res.json() as Array<{ type: string; url?: string }>;
        const hasCad = raw.some((t) => t.type === 'page' && (t.url ?? '').includes('cad.onshape.com'));
        if (!hasCad) {
          try {
            await fetch(`http://127.0.0.1:${port}/json/new?${DOCUMENTS_URL}`, { method: 'PUT' });
            await sleep(8_000);
          } catch (e) {
            throw new OnshapeError('network', `Could not open the signin tab on 127.0.0.1:${port}`, e);
          }
        }
        return port;
      }
    } catch (e) {
      if (e instanceof OnshapeError) throw e;
      /* not ready yet */
    }
    if (Date.now() >= deadline) {
      throw new OnshapeError('network', `Chromium on 127.0.0.1:${port} did not become reachable within ${Math.round(LAUNCH_TIMEOUT_MS / 1000)}s`,
        undefined, 'Call start_session — it launches the Onshape browser when unset, or re-checks the current session.');
    }
    await sleep(400);
  }
}

async function listTabs(port: number): Promise<TabInfo[]> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new OnshapeError('network', `Cannot reach chromium DevTools on 127.0.0.1:${port} — start the Onshape chromium instance with --remote-debugging-port=${port}`, e,
      'Call start_session — it launches the Onshape browser and verifies a logged-in tab, or re-checks the current session.');
  }
  if (!res.ok) throw new OnshapeError('network', `DevTools /json/list returned HTTP ${res.status}`);
  const raw = await res.json() as Array<{ id: string; type: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>;
  return raw.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    .map((t) => ({ id: t.id, title: t.title ?? '', url: t.url ?? '', webSocketDebuggerUrl: t.webSocketDebuggerUrl as string }));
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

function loginCredentials(): { login: string; password: string } | null {
  const login = process.env.ONSHAPE_LOGIN ?? process.env.login;
  const password = process.env.ONSHAPE_PASSWORD ?? process.env.password;
  if (!login || !password) return null;
  return { login, password };
}

const JS_SET_NATIVE = `
  function setNative(el, val) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
`;
const JS_FILL_EMAIL = `
  (function(){
    ${JS_SET_NATIVE}
    const input = document.querySelector('input[type=email], input[type=text], input[name=username], input[name=email]');
    if (!input) return 'NO_INPUT';
    setNative(input, EMAIL_PLACEHOLDER);
    return 'email_filled';
  })()
`;
const JS_CLICK_CONTINUE = `
  (function(){
    const btn = [...document.querySelectorAll('button, a[role=button]')].find(b => /continue|sign in|submit/i.test(b.textContent) && !/another/i.test(b.textContent));
    if (!btn) return 'NO_BUTTON';
    btn.click(); return 'clicked:' + btn.textContent.trim();
  })()
`;
const JS_FILL_PASSWORD = `
  (function(){
    ${JS_SET_NATIVE}
    const pwd = document.querySelector('input[type=password]');
    if (!pwd) return 'NO_PASSWORD_FIELD';
    setNative(pwd, PASSWORD_PLACEHOLDER);
    return 'password_filled';
  })()
`;

const JS_PASSWORD_FIELD = `(function(){ return document.querySelector('input[type=password]') ? 'password_field_present' : 'no_password_field'; })()`;
const JS_FINAL_STATE = `(function(){ return { href: location.href, title: document.title }; })()`;

const JS_EMAIL_FIELD = `(function(){ return document.querySelector('input[type=email], input[type=text], input[name=username], input[name=email]') ? 'email_field_present' : 'no_email_field'; })()`;

async function waitForField(tab: TabInfo, js: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await cdpEvaluate<string>(tab.webSocketDebuggerUrl, js, 10_000);
    if (r && r.endsWith('_present')) return true;
    if (Date.now() >= deadline) return false;
    await sleep(1_500);
  }
}

async function maybeRunAutoLogin(port: number, tabs: TabInfo[]): Promise<void> {
  const creds = loginCredentials();
  if (!creds) return;
  let tab = tabs.find((t) => t.url.includes('cad.onshape.com'));
  if (tab && tab.url.includes('/documents')) return;
  if (!tab) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/new?https://cad.onshape.com/signin`, { method: 'PUT' });
      await sleep(8_000);
    } catch (e) {
      throw new OnshapeError('auth', `Auto-login: could not open a cad.onshape.com signin tab on 127.0.0.1:${port}`, e,
        'Call start_session — it ensures the Onshape browser is up and logged in.');
    }
    const tabs2 = await listTabs(port);
    tab = tabs2.find((t) => t.url.includes('cad.onshape.com'));
    if (!tab) throw new OnshapeError('auth', 'Auto-login: could not open a cad.onshape.com tab', undefined,
      'Call start_session — it ensures the Onshape browser is up and logged in.');
  }
  if (tab.url.includes('/documents')) return;
  if (!tab.url.includes('/signin')) {
    await cdpEvaluate(tab.webSocketDebuggerUrl, `location.href = 'https://cad.onshape.com/signin'`, 30_000);
    await sleep(6_000);
    const tabs2 = await listTabs(port);
    tab = tabs2.find((t) => t.url.includes('cad.onshape.com')) ?? tab;
    if (tab.url.includes('/documents')) return;
  }
  const tabDesc = `tab ${tab.id} "${tab.title.slice(0, 60)}"`;
  if (!(await waitForField(tab, JS_EMAIL_FIELD, 30_000))) {
    throw new OnshapeError('auth', `Auto-login: no email field appeared within 30s — ${tabDesc} at ${tab.url}`, undefined,
      'Call start_session — it ensures the Onshape browser is up and logged in.');
  }
  const step1 = await cdpEvaluate<string>(tab.webSocketDebuggerUrl,
    JS_FILL_EMAIL.replace('EMAIL_PLACEHOLDER', JSON.stringify(creds.login)), 60_000);
  if (step1 !== 'email_filled') {
    throw new OnshapeError('auth', `Auto-login: email field fill did not take (${step1}) — ${tabDesc} at ${tab.url}`, undefined,
      'Call start_session — it ensures the Onshape browser is up and logged in.');
  }
  await cdpEvaluate(tab.webSocketDebuggerUrl, JS_CLICK_CONTINUE, 60_000);
  const passwordShown = await waitForField(tab, JS_PASSWORD_FIELD, 30_000);
  if (passwordShown) {
    const step2 = await cdpEvaluate<string>(tab.webSocketDebuggerUrl,
      JS_FILL_PASSWORD.replace('PASSWORD_PLACEHOLDER', JSON.stringify(creds.password)), 60_000);
    if (step2 !== 'password_filled') {
      throw new OnshapeError('auth', `Auto-login: password field fill did not take (${step2}) — ${tabDesc} at ${tab.url}`, undefined,
        'Call start_session — it ensures the Onshape browser is up and logged in.');
    }
    await cdpEvaluate(tab.webSocketDebuggerUrl, JS_CLICK_CONTINUE, 60_000);
    await sleep(9_000);
  }
  const after = await cdpEvaluate<{ href: string; title: string }>(tab.webSocketDebuggerUrl, JS_FINAL_STATE, 60_000);
  const href = after?.href ?? '';
  const title = after?.title ?? '';
  if (!href.includes('/documents')) {
    throw new OnshapeError('auth', `Auto-login did not reach /documents — tab ${tab.id} "${title.slice(0, 60)}" is at ${href}`, undefined,
      'Call start_session — it re-checks the login state. If it reports a pending 2FA/captcha, complete it in the MCP tab and retry.');
  }
  console.error(`[shim] auto-login verified: tab ${tab.id} "${title.slice(0, 60)}" at ${href}`);
}

let launchOnce: Promise<number> | null = null;
let loginOnce: Promise<void> | null = null;

async function ensureSession(): Promise<number> {
  const explicitPort = configuredPort();
  if (explicitPort !== null) {
    const tabs = await listTabs(explicitPort);
    // A session that expired (or is missing) is NOT the same as a valid one — do not keep
    // a stale memoized login alive across calls. If the tab is not at /documents right
    // now, reset the memo and re-run auto-login so the flow actually re-executes.
    const currentTab = tabs.find((t) => t.url.includes('cad.onshape.com'));
    if (!currentTab || !currentTab.url.includes('/documents')) {
      loginOnce = null;
    }
    if (!loginOnce) {
      loginOnce = maybeRunAutoLogin(explicitPort, tabs);
      loginOnce.catch(() => { loginOnce = null; });
    }
    await loginOnce;
    return explicitPort;
  }
  const explicitTab = process.env.ONSHAPE_AUTOMATION_TAB;
  let port: number;
  if (explicitTab) {
    // Explicit tab chosen — respect it; never auto-launch.
    port = DEFAULT_PORT;
  } else {
    if (!launchOnce) launchOnce = autoLaunch();
    try {
      port = await launchOnce;
    } catch (e) {
      // Allow retry only for deterministic pre-spawn errors (missing binary, no free port, mkdir).
      if (!chromiumSpawned) launchOnce = null;
      throw e;
    }
  }
  const tabs = await listTabs(port);
  // Stale memo guard — same as the explicit-port path: if the tab is not at /documents
  // right now, the auto-login must re-run, not reuse an earlier successful (stale) one.
  const currentTab = tabs.find((t) => t.url.includes('cad.onshape.com'));
  if (!currentTab || !currentTab.url.includes('/documents')) {
    loginOnce = null;
  }
  if (!loginOnce) {
    loginOnce = maybeRunAutoLogin(port, tabs);
    loginOnce.catch(() => { loginOnce = null; });
  }
  await loginOnce;
  return port;
}

const TAB_OWNER = 'onshape-mcp-';
let ownTabId: string | null = null;
let claiming: Promise<TabInfo> | null = null;

/** Whether this process may take a tab, given its window.name. A tab without an owner can belong to anyone, or still be loading. */
export function isFreeTab(owner: string, launchedHere: boolean, isRunning: (pid: number) => boolean): boolean {
  if (owner.startsWith(TAB_OWNER)) return !isRunning(Number(owner.slice(TAB_OWNER.length)));
  return owner === '' && launchedHere;
}

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Every server process works in a tab of its own, so two AI sessions cannot change each other's document. */
async function ownTab(port: number, tabs: TabInfo[]): Promise<TabInfo> {
  const known = tabs.find((t) => t.id === ownTabId);
  if (known) return known;
  claiming ??= claimTab(port, tabs).finally(() => { claiming = null; });
  return claiming;
}

/** A new window, not a new tab: Chromium slows down every tab that is behind another one, up to a second per timer. */
async function openWindow(port: number): Promise<TabInfo> {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(10_000) })).json() as { webSocketDebuggerUrl: string };
  const target = await cdpCommand<{ targetId: string }>(version.webSocketDebuggerUrl, 'Target.createTarget', { url: DOCUMENTS_URL, newWindow: true, width: WINDOW_SIZE.width, height: WINDOW_SIZE.height }, 10_000);
  const created = (await listTabs(port)).find((t) => t.id === target?.targetId);
  if (!created) throw new OnshapeError('network', 'Could not open a new browser window');
  return created;
}

async function claimTab(port: number, tabs: TabInfo[]): Promise<TabInfo> {
  const mine = `${TAB_OWNER}${process.pid}`;
  const behind: TabInfo[] = [];
  for (const tab of tabs.filter((t) => t.url.startsWith('https://cad.onshape.com/'))) {
    const state = await cdpEvaluate<{ owner: string; visible: boolean }>(tab.webSocketDebuggerUrl, `({ owner: window.name, visible: document.visibilityState === 'visible' })`, 10_000).catch(() => undefined);
    if (!state || !isFreeTab(state.owner, chromiumSpawned && ownTabId === null, isRunning)) continue;
    if (!state.visible) { behind.push(tab); continue; }
    await cdpEvaluate(tab.webSocketDebuggerUrl, `window.name = ${JSON.stringify(mine)}`, 10_000);
    await sleep(300); // Another server that starts at the same moment may have picked this tab too: the last one keeps it.
    if ((await cdpEvaluate<string>(tab.webSocketDebuggerUrl, 'window.name', 10_000)) !== mine) continue;
    ownTabId = tab.id;
    return tab;
  }
  const created = await openWindow(port);
  for (let attempt = 0; attempt < 40; attempt++) {
    await sleep(500);
    // Naming the blank page that comes first would be lost when Onshape loads.
    const named = await cdpEvaluate<boolean>(created.webSocketDebuggerUrl, `location.origin === 'https://cad.onshape.com' && document.readyState !== 'loading' && !!(window.name = ${JSON.stringify(mine)})`, 10_000).catch(() => false);
    if (named) {
      ownTabId = created.id;
      // Left behind by servers that stopped. Closing them also releases the drawings they had open.
      await Promise.all(behind.map((t) => fetch(`http://127.0.0.1:${port}/json/close/${t.id}`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)));
      return (await listTabs(port)).find((t) => t.id === created.id) ?? created;
    }
  }
  throw new OnshapeError('timeout', 'Onshape did not load in a new browser window');
}

async function resolveTab(): Promise<TabInfo> {
  const port = await ensureSession();
  const tabs = await listTabs(port);
  const explicit = process.env.ONSHAPE_AUTOMATION_TAB;
  if (explicit) {
    const tab = tabs.find((t) => t.id === explicit);
    if (!tab) throw new OnshapeError('network', `ONSHAPE_AUTOMATION_TAB="${explicit}" did not match any page tab on 127.0.0.1:${port}`, undefined,
      'Set ONSHAPE_AUTOMATION_TAB to a tab id from /json/list, or unset it to auto-detect.');
    return tab;
  }
  const page = configuredPort() === null ? await ownTab(port, tabs) : tabs.find((t) => t.url.includes('cad.onshape.com'));
  if (!page) throw new OnshapeError('network', 'Call start_session — it opens the Onshape browser and a logged-in tab, or re-checks the current session.');
  return page;
}

export async function resolveTabId(): Promise<{ id: string; title: string }> {
  const tab = await resolveTab();
  return { id: tab.id, title: tab.title };
}

/** Ensure the session is alive and logged in, then report what that means. */
export async function sessionInfo(): Promise<{ port: number; tabId: string; tabTitle: string; url: string }> {
  const port = await ensureSession();
  const tab = await resolveTab();
  return { port, tabId: tab.id, tabTitle: tab.title, url: tab.url };
}

async function cdpEvaluate<T>(wsUrl: string, expression: string, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => finish(() => reject(new OnshapeError('timeout', `CDP evaluation timed out after ${timeoutMs}ms`))), timeoutMs);
    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      fn();
    }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg: any;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id !== 1) return;
      finish(() => msg.error
        ? reject(new OnshapeError('network', `CDP error: ${msg.error.message ?? JSON.stringify(msg.error)}`))
        : resolve((msg.result?.result?.value as T | undefined) ?? undefined));
    };
    ws.onerror = () => finish(() => reject(new OnshapeError('network', 'CDP WebSocket connection could not be established')));
  });
}

/** Run `expression` in the resolved Onshape page and return its value. */
export async function evaluate<T = unknown>(expression: string, timeoutMs = 30_000): Promise<T | undefined> {
  const tab = await resolveTab();
  return cdpEvaluate<T>(tab.webSocketDebuggerUrl, expression, timeoutMs);
}

/** Run `expression` in a frame inside the page, such as the drawing editor. Undefined while that frame is not there. */
export async function evaluateInFrame<T = unknown>(frameUrl: RegExp, expression: string, timeoutMs = 30_000): Promise<T | undefined> {
  const tab = await resolveTab();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    const contexts = new Map<string, number>();
    const timer = setTimeout(() => finish(() => reject(new OnshapeError('timeout', `CDP evaluation timed out after ${timeoutMs}ms`))), timeoutMs);
    function finish(fn: () => void): void {
      clearTimeout(timer);
      ws.onmessage = null;
      ws.onerror = null;
      try { ws.close(); } catch { /* ignore */ }
      fn();
    }
    const send = (id: number, method: string, params: Record<string, unknown> = {}) => ws.send(JSON.stringify({ id, method, params }));
    ws.onopen = () => send(1, 'Runtime.enable');
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      // The frame was replaced between looking it up and using it.
      if (msg.error && msg.id === 3) return finish(() => resolve(undefined));
      if (msg.error) return finish(() => reject(new OnshapeError('network', `CDP error: ${msg.error.message}`)));
      if (msg.method === 'Runtime.executionContextCreated') {
        const { id, auxData } = msg.params.context;
        if (auxData?.isDefault) contexts.set(auxData.frameId, id);
      } else if (msg.id === 1) {
        send(2, 'Page.getFrameTree');
      } else if (msg.id === 2) {
        const flatten = (node: any): any[] => [node.frame, ...(node.childFrames ?? []).flatMap(flatten)];
        const frame = flatten(msg.result.frameTree).find((f) => frameUrl.test(f.url));
        const contextId = frame && contexts.get(frame.id);
        if (contextId === undefined) return finish(() => resolve(undefined));
        send(3, 'Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true });
      } else if (msg.id === 3) {
        finish(() => resolve(msg.result?.result?.value));
      }
    };
    ws.onerror = () => finish(() => reject(new OnshapeError('network', 'CDP WebSocket connection could not be established')));
  });
}

/** Same-origin v14 fetch executed inside the logged-in tab. */
export async function v14<T = unknown>(path: string, opts: V14Options = {}): Promise<V14Result> {
  const method = opts.method ?? 'GET';
  const expression = `(async () => {
    try {
      const res = await fetch(${JSON.stringify(path)}, {
        method: ${JSON.stringify(method)}, credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        body: ${opts.body !== undefined ? `JSON.stringify(${JSON.stringify(opts.body)})` : 'undefined'},
      });
      return { status: res.status, body: await res.text() };
    } catch (e) {
      return { status: 0, body: String((e && e.message) || e) };
    }
  })()`;
  const result = await evaluate<{ status: number; body: string }>(expression, opts.timeoutMs ?? 30_000);
  const status = result?.status ?? 0;
  const body = result?.body ?? '';
  if (status === 0) throw new OnshapeError('api', `v14 ${method} ${path} did not succeed: ${body || 'in-page fetch did not complete'}`, undefined, 'Call start_session — it ensures the Onshape tab is logged in.');
  if (status < 200 || status >= 300) throw new OnshapeError('api', `v14 ${method} ${path} returned HTTP ${status}: ${body.slice(0, 300)}`, undefined, 'Call start_session — it ensures the Onshape tab is logged in.');
  return { status, body };
}

/** What the page and the server are saying to each other. */
export interface Traffic {
  /** When something last came in or went out. */
  last: () => number;
  /** Since when a question to the server has had no answer. */
  unansweredSince: () => number | undefined;
  stop: () => void;
}

/** Sockets send tiny messages all the time to stay open. */
const HEARTBEAT_BYTES = 64;
/** After loading a tab the page reports how long that took, in several timestamps. The server does not answer. */
export const isReport = (payload: string, binary: boolean) => ((binary ? Buffer.from(payload, 'base64').toString('latin1') : payload).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g)?.length ?? 0) > 1;
const BACKGROUND_REQUEST = /\/notifications\/|telemetry|\/collect\?|\/thumbnails\//;

export async function watchTraffic(): Promise<Traffic> {
  const tab = await resolveTab();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  const requests = new Map<string, number>();
  const sockets = new Map<string, { asked: number; answered: boolean }>();
  let last = 0;
  ws.onmessage = (ev) => {
    const { method, params } = JSON.parse(String(ev.data));
    const now = Date.now();
    if (method === 'Network.requestWillBeSent' && !BACKGROUND_REQUEST.test(params.request.url)) { requests.set(params.requestId, now); last = now; }
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') { if (requests.delete(params.requestId)) last = now; }
    if (method === 'Network.webSocketClosed') sockets.delete(params.requestId);
    if (!/^Network\.webSocketFrame(Sent|Received)$/.test(method ?? '') || params.response.payloadData.length <= HEARTBEAT_BYTES) return;
    if (method === 'Network.webSocketFrameSent' && params.response.payloadData.length < 2_000 && isReport(params.response.payloadData, params.response.opcode === 2)) return;
    last = now;
    const socket = sockets.get(params.requestId);
    if (method === 'Network.webSocketFrameReceived') { if (socket) socket.answered = true; }
    else sockets.set(params.requestId, { asked: now, answered: false });
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new OnshapeError('network', 'CDP WebSocket connection could not be established'));
  });
  ws.send(JSON.stringify({ id: 1, method: 'Network.enable' }));
  return {
    last: () => last,
    unansweredSince: () => {
      const open = [...requests.values(), ...[...sockets.values()].filter((s) => !s.answered).map((s) => s.asked)];
      return open.length > 0 ? Math.min(...open) : undefined;
    },
    stop: () => ws.close(),
  };
}

export interface ScreenshotResult { base64: string; width: number; height: number }

/** Send one CDP command to the resolved Onshape tab. */
async function cdpCommand<T = unknown>(wsUrl: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    let id = 1;
    const timer = setTimeout(() => finish(() => reject(new OnshapeError('timeout', `CDP ${method} timed out after ${timeoutMs}ms`))), timeoutMs);
    function finish(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      fn();
    }
    ws.onopen = () => { ws.send(JSON.stringify({ id: id++, method, params })); };
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg: any;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.id !== 1) return;
      finish(() => msg.error
        ? reject(new OnshapeError('network', `CDP ${method} error: ${msg.error.message ?? JSON.stringify(msg.error)}`))
        : resolve(msg.result as T));
    };
    ws.onerror = () => finish(() => reject(new OnshapeError('network', 'CDP WebSocket connection could not be established')));
  });
}

/** Take a PNG screenshot of the viewport via Page.captureScreenshot. Returns base64 + dimensions. */
export async function captureScreenshot(region?: { x: number; y: number; width: number; height: number }): Promise<ScreenshotResult> {
  const tab = await resolveTab();
  const result = await cdpCommand<{ data?: string }>(tab.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'png', ...(region ? { clip: { ...region, scale: 1 } } : {}) }, 30_000);
  const data = result?.data;
  if (!data) throw new OnshapeError('network', 'Page.captureScreenshot returned no image data');
  // Parse PNG IHDR (bytes 16..24) — the CDP response carries no dimensions.
  const buf = Buffer.from(data, 'base64');
  const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
  const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
  return { base64: data, width, height };
}

/** Click at viewport (x, y) coordinates using raw CDP Input.dispatchMouseEvent. */
export async function clickAt(x: number, y: number, button: 'left' | 'right' = 'left'): Promise<void> {
  const tab = await resolveTab();
  const opts = { x, y, button, clickCount: 1, modifiers: 0 };
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed' }, 15_000);
  await new Promise((r) => setTimeout(r, 100));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased' }, 15_000);
}

/** Drag from (x1,y1) to (x2,y2): hover the start point first (the sketch canvas tracks
 *  hover before a press — pressing with no prior move can anchor the first point at the
 *  last hovered spot, e.g. the toolbar, producing a degenerate/open profile that commits
 *  but extrudes red), then press, stepped moves with small pauses, and release. */
export async function dragMouse(x1: number, y1: number, x2: number, y2: number, steps = 8): Promise<void> {
  const tab = await resolveTab();
  const opts = { button: 'left' as const, clickCount: 1, modifiers: 0 };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, x: x1, y: y1, type: 'mouseMoved' }, 15_000);
  await pause(120);
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, x: x1, y: y1, type: 'mousePressed' }, 15_000);
  await pause(80);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', {
      ...opts, x: Math.round(x1 + (x2 - x1) * t), y: Math.round(y1 + (y2 - y1) * t), type: 'mouseMoved',
    }, 15_000);
    await pause(40);
  }
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, x: x2, y: y2, type: 'mouseReleased' }, 15_000);
  await pause(100);
}

/** Double-click at viewport (x, y) — single-click with clickCount 1, then clickCount 2,
 *  verified live against the Onshape feature tree (opens the sketch dialog in edit mode). */
export async function doubleClickAt(x: number, y: number): Promise<void> {
  const tab = await resolveTab();
  const opts = { button: 'left' as const, x, y, clickCount: 1, modifiers: 0 };
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseMoved' }, 15_000);
  await new Promise((r) => setTimeout(r, 130));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mousePressed' }, 15_000);
  await new Promise((r) => setTimeout(r, 120));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, type: 'mouseReleased' }, 15_000);
  await new Promise((r) => setTimeout(r, 130));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, clickCount: 2, type: 'mousePressed' }, 15_000);
  await new Promise((r) => setTimeout(r, 120));
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { ...opts, clickCount: 2, type: 'mouseReleased' }, 15_000);
}

/** Hover at viewport (x, y) — mouse move only, no button press. */
export async function hoverAt(x: number, y: number): Promise<void> {
  const tab = await resolveTab();
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0 }, 15_000);
}

/** Mouse-wheel at viewport (x, y) — negative deltaY zooms in, positive zooms out. */
export async function wheelAt(x: number, y: number, deltaY: number): Promise<void> {
  const tab = await resolveTab();
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, modifiers: 0 }, 15_000);
}

/** Send text into the currently-focused editable field via CDP Input.insertText (reliable for text fields). */
export async function insertText(text: string): Promise<void> {
  const tab = await resolveTab();
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.insertText', { text }, 15_000);
}

/** Send a real CDP key down/up (real Input events — reliable for app shortcut handlers).
 *  Known keys carry their legacy virtual-key code: Onshape handlers that test
 *  `event.keyCode` (e.g. the Search tools palette Enter-to-activate) ignore a
 *  keyDown with virtual-key code 0. */
export async function pressKey(code: string, key: string, shiftKey = false): Promise<void> {
  const tab = await resolveTab();
  const vk = key === 'Enter' ? 13 : key === 'Escape' ? 27 : 0;
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, shiftKey, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  }, 15_000);
  await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, shiftKey, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  }, 15_000);
}

const KEY_CODES: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 };

/** Split a shortcut such as "ctrl+shift+z" or "Escape" into what the browser needs to see. */
export function parseShortcut(shortcut: string): { key: string; code: string; keyCode: number; modifiers: number } {
  const parts = shortcut.split('+');
  const name = parts.pop() ?? '';
  const bits: Record<string, number> = { alt: 1, ctrl: 2, shift: 8 };
  const modifiers = parts.reduce((sum, m) => {
    const bit = bits[m.toLowerCase()];
    if (!bit) throw new OnshapeError('validation', `Unknown modifier "${m}". Use ctrl, shift or alt.`);
    return sum | bit;
  }, 0);
  const named = Object.keys(KEY_CODES).find((k) => k.toLowerCase() === name.toLowerCase());
  if (named) return { key: named, code: named, keyCode: KEY_CODES[named]!, modifiers };
  if (!/^[a-z0-9]$/i.test(name)) throw new OnshapeError('validation', `Unknown key "${name}". Use a letter, a digit or one of: ${Object.keys(KEY_CODES).join(', ')}`);
  const upper = name.toUpperCase();
  return { key: modifiers & 8 ? upper : name.toLowerCase(), code: /\d/.test(name) ? `Digit${name}` : `Key${upper}`, keyCode: upper.charCodeAt(0), modifiers };
}

export async function pressShortcut(shortcut: string): Promise<void> {
  const { key, code, keyCode, modifiers } = parseShortcut(shortcut);
  const tab = await resolveTab();
  const text = key === 'Enter' ? '\r' : key.length === 1 && !(modifiers & 3) ? key : undefined;
  const event = { key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await cdpCommand(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', { ...event, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) }, 15_000);
  await cdpCommand(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', { ...event, type: 'keyUp' }, 15_000);
}

/** Type text one key at a time, for editors that ignore inserted text, such as notes on a drawing. */
export async function typeKeys(text: string): Promise<void> {
  const tab = await resolveTab();
  for (const char of text) {
    const shared = { key: char === '\n' ? 'Enter' : char, windowsVirtualKeyCode: char === '\n' ? 13 : /[a-z0-9 ]/i.test(char) ? char.toUpperCase().charCodeAt(0) : 0 };
    await cdpCommand(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', { ...shared, type: 'keyDown', text: char === '\n' ? '\r' : char }, 15_000);
    await cdpCommand(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', { ...shared, type: 'keyUp' }, 15_000);
  }
}

/** Clear an empty-at-end field by sending N real Backspace key events (proper key codes). */
export async function pressBackspace(times: number, pauseMs = 40): Promise<void> {
  const tab = await resolveTab();
  for (let i = 0; i < times; i++) {
    await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    }, 15_000).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    await cdpCommand<unknown>(tab.webSocketDebuggerUrl, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    }, 15_000).catch(() => {});
    await new Promise((r) => setTimeout(r, pauseMs));
  }
}
