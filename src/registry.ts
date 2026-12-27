import { OnshapeError, formatForClient } from './errors';
import { makeDocumentsTools } from './tools/documents';
import { makeDiscoveryTools } from './tools/discovery';
import { makeAnalysisTools } from './tools/analysis';
import { makeVariablesTools } from './tools/variables';
import { makeScreenshotTools } from './tools/screenshot';
import { makeSketchTools } from './tools/sketch';
import { makeSheetMetalTools } from './tools/sheetmetal';
import { makeBodyTools } from './tools/body';
import { makeNavigationTools } from './tools/navigation';
import { makeSessionTools } from './tools/session';
import { makeFeatureScriptTools } from './tools/featurescript';
import { makeDrawingTools } from './tools/drawings';
import { makeAnnotationTools } from './tools/annotations';
import { makePropertyTools } from './tools/properties';
import { makeInputTools } from './tools/input';
import { schedule } from './rateLimiter';
import * as shim from './shim';
import type { ToolSpec, ContentBlock } from './toolTypes';

export const SERVER_NAME = 'onshape-automation-mcp';
export const SERVER_VERSION = '0.1.0';

/** Sent to the client on connect, so the assistant knows when and how to use this server. */
export const SERVER_INSTRUCTIONS = `Use this server for any work in the user's Onshape documents, instead of driving a browser yourself.
Start with open_page and a document link; ask the user for the link if you do not have one.
Prefer FeatureScript: read_feature_studio for the version lines, write_feature_studio, fix what it reports, then insert_custom_feature in a Part Studio. Give lists and geometry selections a default in the code.
To change sizes, use edit_custom_feature. For names, part numbers and materials, also per configuration: get_properties and set_properties, never by hand.
After changing code, open the Part Studio and call get_featurescript_notices: writing only checks the code itself.
For drawings: get_drawing reads the sheets, set_drawing_properties fills in title blocks, set_drawing_configuration changes what a sheet shows, zoom_drawing gets close enough to click small things.
Never click dimensions or balloons into a drawing: get_drawing_view gives the positions in a view, add_dimensions places all dimensions of a sheet in one call, add_balloons numbers the parts from the parts list, and remove_broken_annotations clears what lost its reference. Use do_steps only for what no tool covers: put all clicks and keys you can foresee in one call, with a screenshot at the end. It waits for Onshape after every step, so never sleep in between.
Take a screenshot only to check shape or placement. Only change documents the user asked you to change.
If Onshape is signed out, ask the user to run "bun run login" in the server's folder. Never ask for their password.`;

export interface ToolContext {
  tools: ToolSpec[];
  toolMap: Map<string, ToolSpec>;
}

/** Stubs — tool names matching the onshape-mcp-ts surface that are not yet served. */
const STUB_TOOL_NAMES: string[] = [
  // (no stubs remaining)
];

export function makeStubTools(): ToolSpec[] {
  return STUB_TOOL_NAMES.map((name) => ({
    name,
    description: `[stub] ${name} — not available in browser mode yet`,
    inputSchema: { type: 'object' as const, properties: {} },
    handler: async () => {
      throw new OnshapeError('not_supported', `${name} is not available in browser mode yet — use the onshape-ts API server for this tool`);
    },
  }));
}

/** Keep only the named tools (comma separated). Every tool description costs the client context. */
export function selectTools(tools: ToolSpec[], raw: string | undefined): ToolSpec[] {
  const wanted = (raw ?? '').split(',').map((n) => n.trim()).filter(Boolean);
  if (wanted.length === 0) return tools;
  const known = new Set(tools.map((t) => t.name));
  const unknown = wanted.filter((n) => !known.has(n));
  if (unknown.length > 0) throw new Error(`ONSHAPE_AUTOMATION_TOOLS names unknown tools: ${unknown.join(', ')}`);
  return tools.filter((t) => wanted.includes(t.name));
}

/** Drop the screenshot most tools attach, unless a screenshot was what the caller asked for. */
export function withoutExtraImages(name: string, content: ContentBlock[], mode: string | undefined): ContentBlock[] {
  if (mode !== 'on-request' || ['take_screenshot', 'do_steps'].includes(name)) return content;
  return content.filter((b) => b.type !== 'image');
}

export function buildTools(): ToolContext {
  const tools: ToolSpec[] = [
    ...makeDocumentsTools(shim, schedule),
    ...makeDiscoveryTools(shim, schedule),
    ...makeAnalysisTools(shim, schedule),
    ...makeVariablesTools(shim, schedule),
    ...makeScreenshotTools(schedule),
    ...makeSketchTools(shim, schedule),
    ...makeSheetMetalTools(shim, schedule),
    ...makeBodyTools(shim, schedule),
    ...makeNavigationTools(shim, schedule),
    ...makeSessionTools(shim, schedule),
    ...makeFeatureScriptTools(shim, schedule),
    ...makeDrawingTools(shim, schedule),
    ...makeAnnotationTools(shim, schedule),
    ...makePropertyTools(shim, schedule),
    ...makeInputTools(shim, schedule),
    ...makeStubTools(),
  ];
  const enabled = selectTools(tools, process.env.ONSHAPE_AUTOMATION_TOOLS);
  return { tools: enabled, toolMap: new Map(enabled.map((t) => [t.name, t])) };
}

/** Render a tool call result into an MCP protocol response object. */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, any>,
): Promise<{ content: ContentBlock[]; isError?: boolean }> {
  const spec = ctx.toolMap.get(name);
  if (!spec) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          kind: 'not_found',
          error: `Unknown tool "${name}"`,
          suggestion: `Available tools: ${[...ctx.toolMap.keys()].join(', ')}`,
        }),
      }],
    };
  }
  try {
    const result = await spec.handler(args);
    if (typeof result === 'string') return { content: [{ type: 'text', text: result }] };
    return { ...result, content: withoutExtraImages(name, result.content, process.env.ONSHAPE_AUTOMATION_IMAGES) };
  } catch (e) {
    const info = formatForClient(e);
    const text = `Error: ${info.error}${info.suggestion ? `\n\nSuggestion: ${info.suggestion}` : ''}${info.kind ? `\n(kind: ${info.kind})` : ''}`;
    return { content: [{ type: 'text', text }], isError: true };
  }
}
