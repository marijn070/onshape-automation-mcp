import { OnshapeError } from '../errors';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { asString } from '../validate';
import { findTab, pageApi, type Shim, type Tab } from '../page';

/**
 * Browser-native analysis tools — the feature/parts tree is read directly from the
 * rendered DOM (same-origin, no public-API endpoints). Feature type and the suppressed
 * flag are NOT exposed by the tree, so they are reported as unavailable.
 */

function parseJson(text: string, what: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new OnshapeError('api', `${what}: in-page extraction returned non-JSON (first 200 chars): ${String(text).slice(0, 200)}`);
  }
}

const TAB = { type: 'string', description: 'Part Studio tab name (default: the active tab)' };
const PART = { type: 'string', description: 'Only parts whose name contains this' };

interface Part { name: string; partId: string; bodyType: string }
interface Body { volume?: number[]; periphery?: number[]; mass?: number[]; centroid?: number[]; hasMass?: boolean }
export interface Box { lowX: number; lowY: number; lowZ: number; highX: number; highY: number; highZ: number }

/** Onshape answers in metres. */
const mm = (metres: number) => String(Number((metres * 1_000).toFixed(2)) + 0);

export function describeBox(name: string, b: Box): string {
  return `${name}: ${mm(b.highX - b.lowX)} x ${mm(b.highY - b.lowY)} x ${mm(b.highZ - b.lowZ)} mm (X ${mm(b.lowX)} to ${mm(b.highX)}, Y ${mm(b.lowY)} to ${mm(b.highY)}, Z ${mm(b.lowZ)} to ${mm(b.highZ)})`;
}

export function describeBody(part: Part, body: Body | undefined): string {
  if (!body) return `${part.name} (${part.bodyType}): no measurements`;
  // Without a material Onshape reports a mass and centre of zero.
  const mass = body.hasMass && body.mass ? `${Number(body.mass[0]!.toPrecision(4))} kg, centre of mass ${(body.centroid ?? []).slice(0, 3).map(mm).join(', ')} mm` : 'unknown, no material set';
  return `${part.name} (${part.bodyType}): volume ${Number(((body.volume?.[0] ?? 0) * 1e6).toPrecision(5))} cm3, surface ${Number(((body.periphery?.[0] ?? 0) * 1e4).toPrecision(5))} cm2, mass ${mass}`;
}

async function readParts(shim: Shim, args: Record<string, unknown>): Promise<{ tab: Tab; parts: Part[] }> {
  const { tab } = await findTab(shim, args.tab === undefined ? undefined : asString(args.tab, 'tab'));
  if (tab.elementType !== 'PARTSTUDIO') throw new OnshapeError('validation', `"${tab.name}" is not a Part Studio.`);
  const all = await pageApi<Part[]>(shim, `/api/parts/${tab.path}`);
  const needle = args.partName === undefined ? '' : asString(args.partName, 'partName').toLowerCase();
  const parts = all.filter((p) => p.name.toLowerCase().includes(needle));
  if (parts.length === 0) throw new OnshapeError('validation', `No matching parts. Parts: ${all.map((p) => p.name).join(', ') || 'none'}`);
  return { tab, parts };
}

export function makeAnalysisTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'get_features',
      description: 'Get all features in the active Part Studio view (browser-driven). Returns featureId, name, hidden state. NOTE: the tree does not show the feature type or suppressed flag — those are not available via the DOM. Uses the currently open tab.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args) => {
        return schedule(async () => {
          const raw = await shim.evaluate<string>(`(() => {
            // Items before the Parts section header — the feature tree (incl. Default geometry).
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
            const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
            const out = [];
            for (const el of scoped) {
              const id = el.dataset.id;
              if (!id) continue;
              if (id.endsWith('_node_id')) continue;
              const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
              if (!name || /^Parts/.test(name)) continue;
              out.push({ id, name, hidden: el.classList.contains('ns-list-item-hidden') });
            }
            return JSON.stringify(out);
          })()`);
          const list = parseJson(String(raw), 'get_features') as Array<{ id: string; name: string; hidden: boolean }>;
          const lines = list.map((f) => `${f.id} | ${f.name}${f.hidden ? ' | hidden' : ''}`);
          return `Features (${lines.length}) — feature tree state (hidden = hidden in the viewport; NOT suppressed; type not shown in the tree):\n` + (lines.join('\n') || '(none)');
        }, { kind: 'read' });
      },
    },
    {
      name: 'get_parts',
      description: 'Get all parts in the active Part Studio view (browser-driven). Returns partId + name. Uses the currently open tab.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args) => {
        return schedule(async () => {
          const raw = await shim.evaluate<string>(`(() => {
            // Find the "Parts (N)" node, then take every .os-list-item after it in the same pane.
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeader = all.find((el) => (el.textContent || '').trim().startsWith('Parts'));
            if (!partsHeader) return JSON.stringify({ parts: [], note: 'no Parts section found' });
            const idx = all.indexOf(partsHeader);
            const parts = all.slice(idx + 1).map((el) => ({
              id: el.dataset.id,
              name: (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim(),
            })).filter((p) => p.id && p.name);
            return JSON.stringify({ parts, note: null });
          })()`);
          const res = parseJson(String(raw), 'get_parts') as { parts: Array<{ id: string; name: string }>; note: string | null };
          const lines = res.parts.map((p) => `${p.id} | ${p.name}`);
          return `Parts (${lines.length}):\n` + (lines.join('\n') || '(none found)');
        }, { kind: 'read' });
      },
    },
    {
      name: 'get_body_details',
      description: 'Get volume, surface area and mass of each part in a Part Studio, in its default configuration.',
      inputSchema: { type: 'object', properties: { tab: TAB, partName: PART } },
      handler: async (args) => schedule(async () => {
        const { tab, parts } = await readParts(shim, args);
        const { bodies } = await pageApi<{ bodies: Record<string, Body> }>(shim, `/api/partstudios/${tab.path}/massproperties?massAsGroup=false`);
        return [`Parts of "${tab.name}", default configuration (${parts.length}):`, ...parts.map((p) => describeBody(p, bodies[p.partId]))].join('\n');
      }),
    },
    {
      name: 'get_bounding_box',
      description: 'Get the outer size and position in mm of a Part Studio and of each part in it, in its default configuration.',
      inputSchema: { type: 'object', properties: { tab: TAB, partName: PART } },
      handler: async (args) => schedule(async () => {
        const { tab, parts } = await readParts(shim, args);
        const lines = [`Sizes in "${tab.name}", default configuration:`];
        if (args.partName === undefined) lines.push(describeBox('Everything together', await pageApi<Box>(shim, `/api/partstudios/${tab.path}/boundingboxes`)));
        lines.push(...await Promise.all(parts.map(async (p) => describeBox(p.name, await pageApi<Box>(shim, `/api/parts/${tab.path}/partid/${encodeURIComponent(p.partId)}/boundingboxes`)))));
        return lines.join('\n');
      }),
    },
  ];
}
