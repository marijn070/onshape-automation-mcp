import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import { resolveUserId } from '../userId';
import * as shim from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

function parseItems(body: string): Array<Record<string, any>> {
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    throw new OnshapeError('api', `v14 response was not JSON (first 200 chars): ${body.slice(0, 200)}`);
  }
  const items: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.items) ? data.items
      : Array.isArray(data?.nodes) ? data.nodes
        : Array.isArray(data?.documents) ? data.documents
          : Array.isArray(data?.data) ? data.data
            : null;
  if (!items) {
    throw new OnshapeError('api', 'v14 response had no items array — got keys: ' + (data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data), undefined, 'Inspect the raw response with a v14(...) probe and adapt the parser.');
  }
  return items.filter((x) => x && typeof x === 'object');
}

function first(obj: Record<string, any>, ...keys: string[]): any {
  for (const k of keys) {
    if (obj?.[k] !== undefined && obj?.[k] !== null && obj?.[k] !== '') return obj[k];
  }
  return undefined;
}

function formatDocument(d: Record<string, any>): string {
  const lines = [
    `name: ${first(d, 'name', 'documentName') ?? 'unknown'}`,
    `modifiedAt: ${first(d, 'modifiedAt', 'updatedAt') ?? 'unknown'}`,
    `public: ${first(d, 'isPublic') !== undefined ? first(d, 'isPublic') : first(d, 'public') !== undefined ? first(d, 'public') : 'unknown'}`,
    `permission: ${first(d, 'permission', 'permissions', 'accessLevel') ?? 'not present in response'}`,
    `defaultElementId: ${first(d, 'defaultElementId', 'defaultElement', 'defaultElementIdOrName') ?? 'not present in response'}`,
  ];
  return lines.join('\n');
}


/**
 * Build the in-page fetch expression for the v14 create-document POST.
 *
 * The v14 create-document endpoint is app-internal and NOT publicly documented:
 * the only observed write-path is the same one the app uses (observed in the
 * redactor/bill-drone projects): a JSON POST with the XSRF-TOKEN cookie sent as
 * the x-xsrf-token header, Content-Type: application/json, credentials: same-origin.
 * We send the observed body shape { name, ... } and stop if the
 * endpoint does not accept it — never retry blindly (a 2xx may have created
 * the document, so a blind re-POST would create a duplicate).
 */
function buildCreateExpression(bodyJson: string): string {
  return `(async () => {
    try {
      const cookie = document.cookie.split('; ').find((c) => c.startsWith('XSRF-TOKEN='));
      const xsrf = cookie ? decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) : null;
      if (!xsrf) return { status: 0, error: 'XSRF-TOKEN cookie not found — session may have expired' };
      const res = await fetch('/api/v14/documents', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf },
        body: ${JSON.stringify(bodyJson)},
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
      return { status: res.status, ok: res.ok, raw: raw.slice(0, 600), parsed };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    }
  })()`;
}

export function makeDocumentsTools(shimAny: typeof shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'list_documents',
      description: 'List Onshape documents for the authenticated user (via the app session, browser-driven). Returns name | id | modifiedAt | public | permission | defaultElementId.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max documents to return (default 50, max 50)' },
        },
      },
      handler: async (args) => {
        const limit = args.limit != null ? asNumber(args.limit, 'limit', { positive: true, max: 50 }) : 50;
        const uid = await resolveUserId(shimAny);
        return schedule(async () => {
          const res = await shimAny.v14(`/api/v14/globaltreenodes/resourceuserowner/${encodeURIComponent(uid)}?getPathToRoot=true&objectTypes=1&limit=${limit}&sortColumn=modifiedAt&sortOrder=desc&offset=0`);
          const docs = parseItems(res.body).slice(0, limit);
          const lines = docs.map((d) => `${first(d, 'name', 'documentName') ?? '?'} | ${first(d, 'id') ?? '-'} | ${first(d, 'modifiedAt') ?? '?'} | ${first(d, 'isPublic') !== undefined ? first(d, 'isPublic') : first(d, 'public') !== undefined ? first(d, 'public') : '?'} | ${first(d, 'permission', 'permissions', 'accessLevel') ?? '-'} | ${first(d, 'defaultElementId') ?? '-'}`);
          return `Documents (${lines.length}):\n` + lines.join('\n');
        }, { kind: 'read' });
      },
    },
    {
      name: 'create_document',
      description: "Create a new document in the user's Onshape account (via the app session, browser-driven, v14 API). SIDE EFFECT: this creates a real document in the user's account — run with care. Documents are created PUBLIC by default (matching the app's create flow: POST /api/v14/documents body { name, isPublic: true, ownerId, ownerType: 0 }). Pass `public: false` to create a private document instead. The endpoint is app-internal and undocumented, so errors are reported; a 2xx response is not claimed as proof of creation unless a name/id can be verified back out of it.",
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Name of the new document to create (required, non-empty).' },
          public: { type: 'boolean', description: 'Whether the document should be public/visible across the account (default true — public). Private when false.' },
          description: { type: 'string', description: 'Deprecated: the app create flow does not send a description — this is accepted but ignored.' },
        },
        required: ['title'],
      },
      handler: async (args) => {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw new OnshapeError('validation', 'title must be a non-empty string');
        const rawPublic = args.public;
        let isPublic: boolean;
        if (rawPublic === undefined || rawPublic === null) isPublic = true;
        else if (rawPublic === true || rawPublic === 'true' || rawPublic === 'yes') isPublic = true;
        else if (rawPublic === false || rawPublic === 'false' || rawPublic === 'no') isPublic = false;
        else throw new OnshapeError('validation', 'public must be a boolean (true = public, false = private)');
        const uid = await resolveUserId(shimAny);
        const body: Record<string, unknown> = { name: title, isPublic, ownerId: uid, ownerType: 0 };
        return schedule(async () => {
          const res = await shimAny.evaluate<{ status: number; ok?: boolean; error?: string; raw?: string; parsed?: any }>(buildCreateExpression(JSON.stringify(body)), 60_000);
          if (!res) throw new OnshapeError('api', 'create_document: in-page fetch did not complete', undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (res.status === 0) throw new OnshapeError('api', `create_document: in-page fetch did not complete: ${res.error ?? 'unknown error'}`, undefined, 'Check that the dd-chrome tab is logged in to cad.onshape.com.');
          if (!res.ok) {
            const raw = (res.raw ?? '').slice(0, 300);
            // Free-account restriction: private documents are not allowed.
            if (res.status === 409 || /free accounts only allow/i.test(raw)) {
              throw new OnshapeError('validation', `create_document: private documents are not allowed on this account (HTTP ${res.status}: ${raw}).`, undefined, 'Free accounts only allow public documents. Retry with the default (public). Nothing was created — verify with list_documents, then pass public: true.');
            }
            throw new OnshapeError('api', `create_document: POST /api/v14/documents returned HTTP ${res.status}: ${raw}`, undefined, 'The v14 create-document endpoint is app-internal and may need a different request shape. Do NOT blindly retry — a 2xx response may still have created the document; verify with list_documents first.');
          }
          const p = res.parsed;
          const doc = p && typeof p === 'object' ? (p.document ?? p) : ({} as Record<string, any>);
          const name = first(doc, 'name', 'documentName') ?? first(p ?? {}, 'name', 'documentName');
          const id = first(doc, 'id', 'documentId') ?? first(p ?? {}, 'id', 'documentId');
          if (!id && !name) {
            throw new OnshapeError('api', `create_document: POST /api/v14/documents returned HTTP ${res.status} but the response could not be parsed to verify the new document's name/id — raw: ${(res.raw ?? '').slice(0, 300)}`, undefined, 'The document may have been created; verify with list_documents before retrying. Do not retry blindly — a second POST may create a duplicate.');
          }
          const lines = ['Document created (v14 POST /api/v14/documents, browser-driven):'];
          lines.push(`name: ${name ?? '(not returned by the v14 response)'}`);
          lines.push(`id: ${id ?? '(not returned by the v14 response)'}`);
          lines.push(`visibility: ${isPublic ? 'public' : 'private'}`);
          return lines.join('\n');
        }, { kind: 'write' });
      },
    },
    {
      name: 'create_part_studio',
      description: "Create a new Part Studio in the CURRENT document, UI-driven: click the bottom-left + button → choose \"Create Part Studio\". The UI auto-names the studio (\"Part Studio N\") — it does NOT prompt for a name. SIDE EFFECT: creates a real Part Studio in the user's document. Never auto-invoke.",
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Id of the document that is currently open in the tab (required — the new studio is created in the open document; verified against the tab URL).' },
        },
        required: ['documentId'],
      },
      handler: async (args) => {
        const documentId = typeof args.documentId === 'string' ? args.documentId.trim() : '';
        if (!documentId) throw new OnshapeError('validation', 'documentId must be a non-empty string');
        return schedule(async () => {
          // 1. Verify the tab is showing the requested document
          const before = await shimAny.evaluate<{ url: string; title: string } | null>(
            `(() => ({ url: location.href, title: document.title }))()`, 30_000,
          );
          const urlMatch = before?.url?.match(/\/documents\/([^/]+)\/w\/([^/]+)\/e\/([^/?#]+)/);
          if (!urlMatch) throw new OnshapeError('api', 'Could not read the open document from the tab URL — is the dd-chrome tab on cad.onshape.com with a document open?', undefined, 'Open the target document in the tab, then retry.');
          if (urlMatch[1] !== documentId) {
            throw new OnshapeError('validation', `documentId "${documentId}" does not match the open document (tab URL is for "${urlMatch[1]}") — open the requested document first.`, undefined, 'Open the requested document in the tab, then retry.');
          }
          const beforeElementId = urlMatch[3];

          // 2. Resolve and click the bottom-left + button
          const plusBtn = await shimAny.evaluate<{ x: number; y: number } | null>(
            `(() => {
              const use = document.querySelector('use[href="#svg-icon-plus-button"]');
              if (!use) return null;
              const host = use.closest('button, [role="button"], .os-tab-button, svg');
              const el = host || use;
              const r = el.getBoundingClientRect();
              if (r.width < 1 || r.height < 1) return null;
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            })()`,
            30_000,
          );
          if (!plusBtn || !plusBtn.x || !plusBtn.y) {
            throw new OnshapeError('not_supported', 'Could not locate the bottom-left + button (use[href="#svg-icon-plus-button"]) — the tab bar layout may have changed.', undefined, 'Take a screenshot, find the + button, and update the selector in create_part_studio.');
          }
          await shimAny.clickAt(plusBtn.x, plusBtn.y);

          // 3. Find and click the "Create Part Studio" menu item (allow retry while the menu opens)
          let menuItem: { x: number; y: number } | null | undefined = null;
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => setTimeout(r, 500));
            menuItem = await shimAny.evaluate<{ x: number; y: number } | null>(
              `(() => {
                const items = [...document.querySelectorAll('.dropdown-item, [role="menuitem"]')];
                for (const el of items) {
                  const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
                  if (/^create part studio$/i.test(t)) {
                    const r = el.getBoundingClientRect();
                    if (r.width < 5 || r.height < 5) return null;
                    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
                  }
                }
                return null;
              })()`,
              15_000,
            );
            if (menuItem && menuItem.x) break;
          }
          if (!menuItem || !menuItem.x || !menuItem.y) {
            throw new OnshapeError('not_supported', 'The + menu opened but "Create Part Studio" was not found — the menu/item name may have changed. The menu may still be open; dismiss it (click the canvas or press Escape) before retrying.', undefined, 'Take a screenshot with the menu open, find the item, and update the selector in create_part_studio.');
          }
          await shimAny.clickAt(menuItem.x, menuItem.y);

          // 4. Wait for the tab URL to switch to a NEW element id (the new studio becomes active)
          for (let i = 0; i < 60; i++) {
            await new Promise((r) => setTimeout(r, 500));
            const r = await shimAny.evaluate<{ url: string; title: string } | null>(
              `(() => ({ url: location.href, title: document.title }))()`,
              15_000,
            );
            if (!r?.url) continue;
            const m = r.url.match(/\/documents\/([^/]+)\/w\/([^/]+)\/e\/([^/?#]+)/);
            if (m && m[3] !== beforeElementId) {
              const newName = (r.title || '').split('|').pop()?.trim() || undefined;
              const lines = ['Part Studio created (UI automation flow):'];
              lines.push(`documentId: ${documentId}`);
              lines.push(`name: ${newName ?? '(not returned by the tab title)'}`);
              lines.push(`id: ${m[3]}`);
              lines.push(`active: yes (tab URL switched to the new element)`);
              return lines.join('\n');
            }
          }
          throw new OnshapeError('not_supported', 'Clicked "Create Part Studio" but the tab URL never switched to a new element — the studio may not have been created. Verify with find_part_studios before retrying; do NOT retry blindly (a duplicate may already exist).', undefined, 'Take a screenshot, confirm the + flow opened, and inspect find_part_studios output.');
        }, { kind: 'write' });
      },
    },
    {
      name: 'get_document',
      description: 'Get metadata for one document (via the app session, browser-driven).',
      inputSchema: {
        type: 'object',
        properties: { documentId: { type: 'string' } },
        required: ['documentId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        return schedule(async () => {
          const res = await shimAny.v14(`/api/v14/documents/${encodeURIComponent(documentId)}`);
          let meta: Record<string, any>;
          try {
            const parsed = JSON.parse(res.body);
            meta = (parsed?.document ?? parsed) as Record<string, any>;
          } catch {
            throw new OnshapeError('api', `get_document: v14 response was not JSON (first 200 chars): ${res.body.slice(0, 200)}`);
          }
          return `Document:\n${formatDocument(meta)}`;
        }, { kind: 'read' });
      },
    },
  ];
}
