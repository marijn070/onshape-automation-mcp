#!/usr/bin/env bun
/** Opens a visible window for a one-time manual sign-in, then closes it. Never sees the password. */
import { browserArgs, DOCUMENTS_URL, findSystemBrowser, prepareProfile, profileDir } from '../src/browser';

const PORT = 9333;
const TIMEOUT_MS = 15 * 60_000;
const base = `http://127.0.0.1:${PORT}`;

async function closeBrowser(): Promise<void> {
  const { webSocketDebuggerUrl } = await (await fetch(`${base}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
}

if (await fetch(`${base}/json/version`).then(() => true, () => false)) {
  console.error(`Port ${PORT} is in use: the Onshape browser is probably already running. Close it first.`);
  process.exit(1);
}
const bin = findSystemBrowser();
if (!bin) {
  console.error('No Chromium or Chrome found. Set ONSHAPE_AUTOMATION_CHROME to its path.');
  process.exit(1);
}

const dir = profileDir();
prepareProfile(dir);
const browser = Bun.spawn([bin, ...browserArgs(PORT, dir, 'login'), DOCUMENTS_URL], { stdout: 'ignore', stderr: 'ignore' });
console.log('Sign in to Onshape in the window that just opened. It closes by itself afterwards.');

const deadline = Date.now() + TIMEOUT_MS;
let stable = 0;
while (stable < 4) {
  if (browser.exitCode !== null) {
    console.error('The window was closed before the sign-in finished.');
    process.exit(1);
  }
  if (Date.now() > deadline) {
    console.error('No sign-in within 15 minutes.');
    await closeBrowser();
    process.exit(1);
  }
  await Bun.sleep(1_000);
  const tabs = await fetch(`${base}/json/list`).then((r) => r.json(), () => []) as Array<{ type: string; url: string; title: string }>;
  // The title only becomes "<view> | Documents" once the app has rendered for a signed-in user.
  const signedIn = tabs.some((t) => t.type === 'page' && t.url.startsWith(DOCUMENTS_URL) && t.title.includes(' | '));
  stable = signedIn ? stable + 1 : 0;
}
await closeBrowser();
await browser.exited;
console.log('Signed in. From now on the tool runs in the background without a window.');
