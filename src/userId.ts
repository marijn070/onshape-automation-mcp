import { OnshapeError } from './errors';

let cachedId: string | null = null;

export function cacheUserId(id: string | null): void {
  cachedId = id;
}

/** The id of the signed-in user: ONSHAPE_USER_ID if set, otherwise asked from the page's own session. */
export async function resolveUserId(shim: { evaluate: <T>(expr: string, timeoutMs?: number) => Promise<T | undefined> }): Promise<string> {
  if (process.env.ONSHAPE_USER_ID) return process.env.ONSHAPE_USER_ID;
  if (cachedId) return cachedId;
  const id = await shim.evaluate<string>(`fetch('/api/users/sessioninfo', { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(async (r) => (r.ok ? (await r.json()).id : null)).catch(() => null)`);
  if (!id || !/^[a-z0-9]{24}$/i.test(id)) {
    throw new OnshapeError('auth', 'Onshape is signed out. Ask the user to run "bun run login" in the folder of this server.');
  }
  cachedId = id;
  return cachedId;
}
