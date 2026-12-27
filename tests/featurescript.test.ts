import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserArgs, browserEnv, linkOnePassword, prepareProfile } from '../src/browser';
import { parseDocumentUrl } from '../src/page';
import { formatNotices, type Notice } from '../src/tools/featurescript';

const dir = mkdtempSync(join(tmpdir(), 'onshape-profile-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const notice = (over: Partial<Notice>): Notice => ({ source: 'FS', stale: false, level: 'error', message: 'boom', at: [], ...over });

test('notices show level, source, message and location', () => {
  expect(formatNotices([notice({ at: ['FS 5:41'] })])).toBe('ERROR [FS] boom\n  at FS 5:41');
});
test('stale notices and the regeneration message are left out', () => {
  expect(formatNotices([notice({ stale: true }), notice({ level: 'output', message: 'Result: Regeneration complete' })])).toBe('No errors or warnings.');
});
test('only Onshape document links are opened', () => {
  expect(parseDocumentUrl('https://cad.onshape.com/documents/a/w/b/e/c')).toContain('/documents/a');
  for (const bad of ['https://example.com/documents/a', 'javascript:alert(1)', 'https://cad.onshape.com.evil.test/documents/a', 'nope']) {
    expect(() => parseDocumentUrl(bad)).toThrow();
  }
});
test('the profile is private, keeps its settings and restores the session', () => {
  const profile = join(dir, 'p');
  prepareProfile(profile);
  const file = join(profile, 'Default', 'Preferences');
  writeFileSync(file, JSON.stringify({ keep: 1, session: { restore_on_startup: 5, other: 2 } }));
  prepareProfile(profile);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ keep: 1, session: { restore_on_startup: 1, other: 2 } });
  expect(statSync(profile).mode & 0o777).toBe(0o700);
});
test('only the background browser is headless', () => {
  expect(browserArgs(1, dir, 'background')).toContain('--headless=new');
  expect(browserArgs(1, dir, 'login')).not.toContain('--headless=new');
});
test.if(process.platform === 'linux')('a minimal environment still reaches the keyring', () => {
  expect(browserEnv({}, 1000).DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus');
  expect(browserEnv({ DBUS_SESSION_BUS_ADDRESS: 'x' }, 1000).DBUS_SESSION_BUS_ADDRESS).toBe('x');
});

test('the sign-in window allows extensions, the background browser does not', () => {
  expect(browserArgs(9333, '/p', 'login')).not.toContain('--disable-extensions');
  expect(browserArgs(9333, '/p', 'background')).toContain('--disable-extensions');
});
test('1Password is linked into the profile once, and only when it is installed', () => {
  const root = mkdtempSync(join(tmpdir(), 'onshape-1p-'));
  const profile = join(root, 'profile');
  expect(linkOnePassword(profile, root)).toEqual({ app: false, extension: false });
  const hosts = join(root, 'chromium', 'NativeMessagingHosts');
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, 'com.1password.1password.json'), '{"name":"x"}');
  linkOnePassword(profile, root);
  expect(linkOnePassword(profile, root)).toEqual({ app: true, extension: false });
  expect(readFileSync(join(profile, 'NativeMessagingHosts', 'com.1password.1password.json'), 'utf8')).toBe('{"name":"x"}');
  rmSync(root, { recursive: true });
});
