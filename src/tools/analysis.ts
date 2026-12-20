import { OnshapeError } from '../errors';
import type { Shim } from '../shim';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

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
      description: 'Get body/part-level details for the active Part Studio view (browser-driven). Returns part names+ids, feature-tree summary (counts/visibility) and viewport canvas state. NOTE: the DOM does NOT expose face/edge geometry, body bounding box, volume/mass, or camera/view state — those are reported as unavailable, not invented. Uses the currently open tab.',
      inputSchema: {
        type: 'object',
        properties: {
          partName: {
            type: 'string',
            description: 'Optional case-insensitive substring filter to narrow the report to matching part(s). Browser-driven and limitation-aware: geometry details are not available.',
          },
        },
      },
      handler: async (args) => {
        return schedule(async () => {
          const raw = await shim.evaluate<string>(`(() => {
            // Same feature/parts-tree split used by get_features / get_parts.
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
            const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
            const features = [];
            for (const el of scoped) {
              const id = el.dataset.id;
              if (!id || id.endsWith('_node_id')) continue;
              const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
              if (!name || /^Parts/.test(name)) continue;
              features.push({ id, name, hidden: el.classList.contains('ns-list-item-hidden') });
            }
            const parts = [];
            if (partsHeaderIndex !== -1) {
              for (const el of all.slice(partsHeaderIndex + 1)) {
                const id = el.dataset.id;
                const name = (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim();
                if (id && name) parts.push({ id, name });
              }
            }
            const canvas = document.querySelector('canvas');
            const canvasInfo = canvas ? { present: true, width: canvas.width, height: canvas.height } : { present: false };
            return JSON.stringify({ features, parts, canvas: canvasInfo });
          })()`);
          const res = parseJson(String(raw), 'get_body_details') as {
            features: Array<{ id: string; name: string; hidden: boolean }>;
            parts: Array<{ id: string; name: string }>;
            canvas: { present: boolean; width?: number; height?: number };
          };
          const partName = typeof args?.partName === 'string' ? args.partName.trim() : '';
          const needle = partName.toLowerCase();
          const selected = partName
            ? res.parts.filter((p) => p.name.toLowerCase().includes(needle))
            : res.parts;
          const visible = res.features.filter((f) => !f.hidden).length;
          const hidden = res.features.length - visible;
          const lines: string[] = [];
          lines.push('Body details — active Part Studio view (browser-driven)');
          if (partName) {
            if (selected.length === 0) {
              lines.push(`Requested part "${partName}": NO MATCH (parts present: ${res.parts.map((p) => p.name).join(', ') || 'none'})`);
            } else {
              lines.push(`Requested part "${partName}" — ${selected.length} match(es):`);
            }
          } else {
            lines.push(`Parts (${selected.length}):`);
          }
          for (const p of selected) lines.push(`- ${p.id} | ${p.name}`);
          if (selected.length === 0 && !partName) lines.push('(none found)');
          lines.push(`Features (${res.features.length} total, ${hidden} hidden, ${visible} visible) — feature type and suppressed flag NOT shown in the tree`);
          if (res.canvas.present) lines.push(`Viewport canvas: present (${res.canvas.width}x${res.canvas.height})`);
          else lines.push('Viewport canvas: NOT FOUND in DOM');
          lines.push('NOT available via the DOM (not reported as real values): face counts / edge lists / body bounding box / volume / mass / camera or view state / thumbnails / per-part feature association.');
          return lines.join('\n');
        }, { kind: 'read' });
      },
    },
    {
      name: 'get_bounding_box',
      description: 'Get bounding-box information for the active Part Studio view (browser-driven). NOTE: the browser DOM does NOT expose a 3D bounding box (no face/geometry/body data via CDP) — the 3D box is reported as NOT AVAILABLE, not invented. Best-effort: viewport canvas presence/size, any explicit dimensions readouts visible in the UI, and feature-tree summary. Uses the currently open tab.',
      inputSchema: {
        type: 'object',
        properties: {
          partName: {
            type: 'string',
            description: 'Optional case-insensitive substring filter to narrow the report to matching part(s). Browser-driven and limitation-aware: the 3D bounding box is NOT available via the DOM.',
          },
        },
      },
      handler: async (args) => {
        return schedule(async () => {
          const raw = await shim.evaluate<string>(`(() => {
            const canvas = document.querySelector('canvas');
            const canvasInfo = canvas ? { present: true, width: canvas.width, height: canvas.height } : { present: false };
            // Explicit readout attempts (best-effort): any visible text/element that looks like a dimensions readout.
            const seen = new Set();
            const readouts = [];
            const needleRe = /(\\d+(?:\\.\\d+)?\\s*(?:mm|cm|m|in|inch|ft|deg|degrees)|bounding|dimensions?|volume|mass)/i;
            for (const el of document.querySelectorAll('[class*="dimension"], [class*="measure"], [class*="readout"], [class*="bbox"], [class*="box"], [data-automation*="dim"], [data-automation*="meas"], [data-automation*="box"]')) {
              const t = (el.textContent || '').trim();
              if (t && needleRe.test(t) && !seen.has(t)) { seen.add(t); readouts.push(t.slice(0, 200)); }
            }
            // Feature tree quick summary — feature count/visibility is readable, not geometry.
            const all = [...document.querySelectorAll('div.os-list-item[data-id]')];
            const partsHeaderIndex = all.findIndex((el) => /^Parts/.test((el.textContent || '').trim()));
            const scoped = partsHeaderIndex === -1 ? all : all.slice(0, partsHeaderIndex);
            const features = [];
            for (const el of scoped) {
              const id = el.dataset.id;
              if (!id || id.endsWith('_node_id')) continue;
              const name = (el.querySelector('.os-list-item-name')?.textContent || '').trim() || (el.textContent || '').trim().slice(0, 80);
              if (!name || /^Parts/.test(name)) continue;
              features.push({ id, name, hidden: el.classList.contains('ns-list-item-hidden') });
            }
            const parts = [];
            if (partsHeaderIndex !== -1) {
              for (const el of all.slice(partsHeaderIndex + 1)) {
                const id = el.dataset.id;
                const name = (el.querySelector('.os-list-item-name')?.textContent || el.textContent || '').trim();
                if (id && name) parts.push({ id, name });
              }
            }
            return JSON.stringify({ canvas: canvasInfo, readouts, features, parts });
          })()`);
          const res = parseJson(String(raw), 'get_bounding_box') as {
            canvas: { present: boolean; width?: number; height?: number };
            readouts: string[];
            features: Array<{ id: string; name: string; hidden: boolean }>;
            parts: Array<{ id: string; name: string }>;
          };
          const partName = typeof args?.partName === 'string' ? args.partName.trim() : '';
          const needle = partName.toLowerCase();
          const selected = partName ? res.parts.filter((p) => p.name.toLowerCase().includes(needle)) : res.parts;
          const lines: string[] = [];
          lines.push('Bounding box — active Part Studio view (browser-driven)');
          if (partName) {
            if (selected.length === 0) {
              lines.push(`Requested part "${partName}": NO MATCH (parts present: ${res.parts.map((p) => p.name).join(', ') || 'none'})`);
            } else {
              lines.push(`Requested part "${partName}" — ${selected.length} match(es):`);
            }
          } else {
            lines.push(`Parts (${selected.length}):`);
          }
          for (const p of selected) lines.push(`- ${p.id} | ${p.name}`);
          lines.push(`Features: ${res.features.length} (${res.features.filter((f) => !f.hidden).length} visible, ${res.features.filter((f) => f.hidden).length} hidden)`);
          if (res.canvas.present) lines.push(`Viewport canvas: present (${res.canvas.width}x${res.canvas.height})`);
          else lines.push('Viewport canvas: NOT FOUND in DOM');
          if (res.readouts.length > 0) {
            lines.push('Visible dimensions/readouts (best-effort DOM scan, NOT a verified bounding box):');
            for (const r of res.readouts) lines.push(`- ${r}`);
          } else {
            lines.push('Explicit dimensions readouts: none found in DOM');
          }
          lines.push('3D bounding box: NOT AVAILABLE via the DOM (no face/geometry/body data via CDP) — not reported as a real value.');
          return lines.join('\n');
        }, { kind: 'read' });
      },
    },
  ];
}
