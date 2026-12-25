import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const DOCUMENTS_URL = 'https://cad.onshape.com/documents';

export function profileDir(): string {
  return process.env.ONSHAPE_AUTOMATION_PROFILE || join(homedir(), '.onshape-automation-chrome');
}

/** The browser to drive: an explicit override, otherwise the first one on PATH. */
export function findSystemBrowser(): string | undefined {
  const explicit = process.env.ONSHAPE_AUTOMATION_CHROME;
  if (explicit) return explicit;
  for (const name of ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (dir && existsSync(join(dir, name))) return join(dir, name);
    }
  }
  return undefined;
}

/**
 * Create the dedicated profile (private to this OS user) and turn on "continue where you left off".
 * Onshape uses a session cookie, which Chromium otherwise drops every time the browser closes.
 * Only call this while the browser is not running.
 */
export function prepareProfile(dir: string): void {
  mkdirSync(join(dir, 'Default'), { recursive: true, mode: 0o700 });
  const file = join(dir, 'Default', 'Preferences');
  const prefs = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (prefs.session?.restore_on_startup === 1) return;
  prefs.session = { ...prefs.session, restore_on_startup: 1 };
  writeFileSync(`${file}.tmp`, JSON.stringify(prefs), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/**
 * Flags shared by the visible login window and the background browser.
 * Scale factor 1 keeps screenshot pixels equal to page pixels on fractionally scaled displays.
 */
export function browserArgs(port: number, dir: string, mode: 'background' | 'login'): string[] {
  return [
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--force-device-scale-factor=1', '--window-size=1600,1000',
    // No window at all, so nothing can take focus. EGL gives WebGL without a display server.
    ...(mode === 'background' ? ['--headless=new', '--use-angle=gl-egl', '--ignore-gpu-blocklist'] : []),
  ];
}

/**
 * MCP clients often start servers with a minimal environment. On Linux, Chromium needs the session
 * bus to reach the keyring that decrypts its cookies; without it the saved login is unreadable.
 */
export function browserEnv(env: NodeJS.ProcessEnv = process.env, uid = process.getuid?.()): NodeJS.ProcessEnv {
  if (process.platform !== 'linux' || uid === undefined) return env;
  const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return {
    ...env,
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`,
  };
}
