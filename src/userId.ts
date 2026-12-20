import { OnshapeError } from './errors';

/**
 * Resolve the Onshape user/owner id without requiring it to be hardcoded.
 *
 * Resolution order:
 *   1. process.env.ONSHAPE_USER_ID (explicit override)
 *   2. in-process cache (populated by start_session or a prior successful resolution)
 *   3. nodeId query param in the live page URL — the documents page owns that
 *      (https://cad.onshape.com/documents?resourceType=resourceuserowner&nodeId=<id>)
 *   4. any 24-char id in document.title / document.body.innerText
 *
 * The resolved id is cached in-process; call start_session to (re)establish the
 * session and re-resolve the id.
 *
 * The v14 endpoints care about the id for THIS user; the ids of documents and
 * elements also appear in the DOM, so (3) is the most reliable signal.
 */

let cachedId: string | null = null;

export function cacheUserId(id: string | null): void {
  cachedId = id;
}

export async function resolveUserId(shim: { evaluate: <T>(expr: string, timeoutMs?: number) => Promise<T | undefined> }): Promise<string> {
  const envId = process.env.ONSHAPE_USER_ID;
  if (envId) return envId;
  if (cachedId) return cachedId;
  const info = await shim.evaluate<{ nodeId: string | null; title: string; text: string; cdn: string | null }>(`(function(){
    const url = new URL(location.href);
    const nodeId = url.searchParams.get('nodeId');
    const title = document.title || '';
    const text = (document.body && document.body.innerText) || '';
    return { nodeId: nodeId || null, title, text, cdn: null };
  })()`);
  if (info?.nodeId && /^[a-z0-9]{24}$/i.test(info.nodeId)) {
    cachedId = info.nodeId.toLowerCase();
    return cachedId;
  }
  const fromDom = [info?.title, info?.text]
    .filter((v): v is string => Boolean(v))
    .flatMap(v => v.match(/[a-z0-9]{24}/gi) || [])
    .filter((v, i, a) => a.indexOf(v) === i);
  const uid = fromDom[0];
  if (uid) {
    cachedId = uid.toLowerCase();
    return cachedId;
  }
  throw new OnshapeError(
    'validation',
    `ONSHAPE_USER_ID is not set and no 24-char id was found in the live page URL or DOM (title: ${info?.title ?? '?'})`,
    undefined,
    'Call start_session — it navigates the MCP tab to the documents page and resolves the owner id. Then retry the tool.',
  );
}
