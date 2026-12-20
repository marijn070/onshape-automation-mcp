import { OnshapeError } from '../errors';
import { asString } from '../validate';
import type { Shim } from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function first(obj: Record<string, any> | undefined, ...keys: string[]): any {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function parseArray(body: string, what: string): any[] {
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    throw new OnshapeError('api', `${what} response was not JSON (first 200 chars): ${body.slice(0, 200)}`);
  }
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.elements)
      ? data.elements
      : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data?.workspaces)
          ? data.workspaces
          : null;
  if (!items) {
    throw new OnshapeError('api', `${what} response had no array — got keys: ${data && typeof data === 'object' ? Object.keys(data).join(', ') : typeof data}`);
  }
  return items.filter((x: any) => x && typeof x === 'object');
}

async function getWorkspaces(shim: Shim, documentId: string): Promise<Array<Record<string, any>>> {
  const res = await shim.v14(`/api/v14/documents/${encodeURIComponent(documentId)}/workspaces`);
  return parseArray(res.body, 'workspaces');
}

async function getElements(shim: Shim, documentId: string, workspaceId: string): Promise<Array<Record<string, any>>> {
  const res = await shim.v14(`/api/v14/documents/d/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}/elements?elementId=&linkDocumentId=&withThumbnails=false`);
  return parseArray(res.body, 'elements');
}

async function getDocumentMeta(shim: Shim, documentId: string): Promise<Record<string, any>> {
  const res = await shim.v14(`/api/v14/documents/${encodeURIComponent(documentId)}`);
  let meta: any;
  try {
    const parsed = JSON.parse(res.body);
    meta = parsed?.document ?? parsed;
  } catch {
    throw new OnshapeError('api', `get_document meta response was not JSON (first 200 chars): ${res.body.slice(0, 200)}`);
  }
  return meta as Record<string, any>;
}

function docUrl(documentId: string, workspaceId: string, elementId: string): string {
  return `https://cad.onshape.com/documents/${encodeURIComponent(documentId)}/w/${encodeURIComponent(workspaceId)}/e/${encodeURIComponent(elementId)}`;
}

async function navigateTo(shim: Shim, documentId: string, workspaceId: string, elementId: string, timeoutMs = 60_000): Promise<{ title: string; href: string }> {
  const url = docUrl(documentId, workspaceId, elementId);
  await shim.evaluate(`location.href = '${url}'`, 30_000);
  const deadline = Date.now() + timeoutMs;
  const needle = `/documents/${documentId}/`;
  while (Date.now() < deadline) {
    await sleep(1500);
    const state = await shim.evaluate<{ href: string; title: string }>(`(function(){ return { href: location.href, title: document.title }; })()`);
    if (state && state.href.includes(needle)) return state;
  }
  throw new OnshapeError('network', `Document ${documentId} did not load within ${Math.round(timeoutMs / 1000)}s (last href: ${await shim.evaluate<string>('location.href')})`);
}

async function listTabs(shim: Shim): Promise<string[]> {
  for (let i = 0; i < 5; i++) {
    const tabs = await shim.evaluate<Array<{ text: string }>>(`(function(){ return [...document.querySelectorAll('.os-tab-bar-tab .os-tab-name')].map(el => ({ text: (el.textContent||'').trim().replace(/^\\*/, '').trim() })); })()`);
    const texts = (tabs ?? []).map((t) => t.text).filter(Boolean);
    if (texts.length) return texts;
    await sleep(1200);
  }
  return [];
}

export function makeNavigationTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'open_document',
      description:
        'Open a Document in the browser (the driven cad.onshape.com tab) and select the app\u2019s default Part Studio tab for it. ' +
        'Navigates the MCP\u2019s browser tab to the document via its standard URL pattern and waits for the app to load. ' +
        'Returns the document title, URL, and the part-studio tabs shown. Use select_element to jump straight to a specific part studio.',
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Document id (e.g. from list_documents).' },
        },
        required: ['documentId'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        return schedule(async () => {
          const meta = await getDocumentMeta(shim, documentId);
          const defaultElementId = first(meta, 'defaultElementId') ?? first(meta, 'defaultElement');
          if (!defaultElementId) {
            throw new OnshapeError('api', `Document ${documentId} has no defaultElementId in its metadata — open it via a workspace/element URL instead (see select_element).`);
          }
          const workspaces = await getWorkspaces(shim, documentId);
          if (!workspaces.length) {
            throw new OnshapeError('api', `Document ${documentId} has no workspaces — cannot open it.`);
          }
          const workspaceId = first(workspaces[0], 'id');
          if (!workspaceId) {
            throw new OnshapeError('api', `Document ${documentId}: first workspace has no id — raw: ${JSON.stringify(workspaces[0]).slice(0, 300)}`);
          }
          const nav = await navigateTo(shim, documentId, workspaceId, defaultElementId);
          const tabs = await listTabs(shim);
          return `Opened: ${nav.title}\nURL: ${nav.href}\nPart-studio tabs: ${tabs.length ? tabs.join(' | ') : '(not readable yet — app still loading)'}`;
        }, { kind: 'write' });
      },
    },
    {
      name: 'select_element',
      description:
        'Open a Document in the browser (the driven cad.onshape.com tab) and select one of its Part Studio tabs by name. ' +
        'The element can live in any workspace of the document; the name is matched case-insensitively as a substring. ' +
        'Returns the verified URL and title with the requested part studio loaded. The app\u2019s tab strip is a shadow-DOM custom element — synthetic clicks do not work, so this navigates to the standard element URL (the same mechanism the documents list uses), which is what drives the tab selection in the UI.',
      inputSchema: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'Document id (e.g. from list_documents).' },
          elementName: { type: 'string', description: 'Name of the Part Studio to select (substring, case-insensitive).' },
        },
        required: ['documentId', 'elementName'],
      },
      handler: async (args) => {
        const documentId = asString(args.documentId, 'documentId');
        const elementName = asString(args.elementName, 'elementName');
        return schedule(async () => {
          const workspaces = await getWorkspaces(shim, documentId);
          if (!workspaces.length) {
            throw new OnshapeError('api', `Document ${documentId} has no workspaces.`);
          }
          let match: { workspaceId: string; elementId: string; name: string } | null = null;
          const candidates: string[] = [];
          for (const ws of workspaces) {
            const workspaceId = first(ws, 'id');
            if (!workspaceId) continue;
            const elements = await getElements(shim, documentId, workspaceId);
            for (const el of elements) {
              const name = first(el, 'name', 'elementName');
              const elementId = first(el, 'id');
              if (!name || !elementId) continue;
              candidates.push(String(name));
              if (String(name).toLowerCase().includes(elementName.toLowerCase())) {
                match = { workspaceId, elementId, name: String(name) };
                break;
              }
            }
            if (match) break;
          }
          if (!match) {
            throw new OnshapeError('validation', `No Part Studio matching "${elementName}" in document ${documentId}. Found: ${candidates.join(', ') || '(none)'}.`);
          }
          const nav = await navigateTo(shim, documentId, match.workspaceId, match.elementId);
          const tabs = await listTabs(shim);
          return [
            `Selected: ${match.name}`,
            `URL: ${nav.href}`,
            `Title: ${nav.title}`,
            `Part-studio tabs: ${tabs.length ? tabs.join(' | ') : '(not readable yet — app still loading)'}`,
          ].join('\n');
        }, { kind: 'write' });
      },
    },
  ];
}
