import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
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

export const WINDOW_SIZE = { width: 1600, height: 1000 };

/**
 * Flags shared by the visible login window and the background browser.
 * Scale factor 1 keeps screenshot pixels equal to page pixels on fractionally scaled displays.
 */
export function browserArgs(port: number, dir: string, mode: 'background' | 'login'): string[] {
  return [
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', `--window-size=${WINDOW_SIZE.width},${WINDOW_SIZE.height}`,
    // No window at all, so nothing can take focus. EGL gives WebGL without a display server.
    // Extensions stay on for the login window, so a password manager can fill in the form.
    ...(mode === 'background' ? ['--disable-extensions', '--headless=new', '--use-angle=gl-egl', '--ignore-gpu-blocklist'] : []),
  ];
}

const ONE_PASSWORD_ID = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';
const ONE_PASSWORD_HOST = 'com.1password.1password.json';
export const ONE_PASSWORD_STORE_URL = `https://chromewebstore.google.com/detail/${ONE_PASSWORD_ID}`;

/**
 * Let the 1Password extension in our profile reach the 1Password app, so it unlocks with the app.
 * 1Password registers itself only in the standard browser folders, not in custom profiles.
 * Returns whether 1Password is set up on this computer and whether the extension is already in the profile.
 */
export function linkOnePassword(dir: string, configDir = join(homedir(), '.config')): { app: boolean; extension: boolean } {
  const source = ['chromium', 'google-chrome']
    .map((name) => join(configDir, name, 'NativeMessagingHosts', ONE_PASSWORD_HOST)).find((file) => existsSync(file));
  if (source) {
    const target = join(dir, 'NativeMessagingHosts', ONE_PASSWORD_HOST);
    mkdirSync(join(dir, 'NativeMessagingHosts'), { recursive: true, mode: 0o700 });
    if (!existsSync(target)) symlinkSync(source, target);
  }
  return { app: !!source, extension: existsSync(join(dir, 'Default', 'Extensions', ONE_PASSWORD_ID)) };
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
