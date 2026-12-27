#!/usr/bin/env bun
/** Opens a visible window for a one-time manual sign-in, then closes it. Never sees the password. */
import { browserArgs, DOCUMENTS_URL, findSystemBrowser, linkOnePassword, ONE_PASSWORD_STORE_URL, prepareProfile, profileDir } from '../src/browser';

const PORT = 9333;
const TIMEOUT_MS = 15 * 60_000;
const base = `http://127.0.0.1:${PORT}`;

async function closeBrowser(): Promise<void> {
  const { webSocketDebuggerUrl } = await (await fetch(`${base}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
}

const running = await fetch(`${base}/json/version`).then((r) => r.json() as Promise<{ 'User-Agent'?: string }>, () => null);
if (running) {
  // The tool that reported the missing sign-in leaves its background browser running. It only shows sign-in pages, so it can go.
  const pages = ((await (await fetch(`${base}/json/list`)).json()) as Array<{ type: string; url: string }>).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
  const idle = running['User-Agent']?.includes('HeadlessChrome') && pages.every((t) => new URL(t.url).pathname.startsWith('/signin'));
  if (!idle) {
    console.error(`Port ${PORT} is in use by a browser that is signed in or that this tool did not start. Close it first.`);
    process.exit(1);
  }
  await closeBrowser();
  for (let i = 0; i < 50 && await fetch(`${base}/json/version`).then(() => true, () => false); i++) await Bun.sleep(200);
  await Bun.sleep(1_000); // The profile is released just after the port.
}
const bin = findSystemBrowser();
if (!bin) {
  console.error('No Chromium or Chrome found. Set ONSHAPE_AUTOMATION_CHROME to its path.');
  process.exit(1);
}

const dir = profileDir();
prepareProfile(dir);
const onePassword = linkOnePassword(dir);
const offerExtension = onePassword.app && !onePassword.extension;
const browser = Bun.spawn([bin, ...browserArgs(PORT, dir, 'login'), DOCUMENTS_URL, ...(offerExtension ? [ONE_PASSWORD_STORE_URL] : [])], { stdout: 'ignore', stderr: 'ignore' });
console.log('Sign in to Onshape in the window that just opened. It closes by itself afterwards.');
if (offerExtension) console.log('To fill in the login with 1Password, first add its extension from the second tab. This is needed only once.');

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
