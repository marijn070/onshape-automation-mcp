import * as shim from '../shim';
import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** App keyboard shortcuts (from the v14 keyboardshortcuts API, verified live):
 *  front/back/left/right/top/bottom/isometric — the only views the app binds to keys. */
const HOTKEY_VIEWS: Record<string, { code: string; key: string }> = {
  front: { code: 'Digit1', key: '!' },
  back: { code: 'Digit2', key: '@' },
  left: { code: 'Digit3', key: '#' },
  right: { code: 'Digit4', key: '$' },
  top: { code: 'Digit5', key: '%' },
  bottom: { code: 'Digit6', key: '^' },
  isometric: { code: 'Digit7', key: '&' },
};

// The ¾ views have no keybindings (verified against the v14 shortcut table).
// Corner notches on the view cube, canvas space, pressed while the app is in Top view:
// verified behavior (scene + view-cube readout checked via screenshot):
//   top-left notch (1256,146) -> back-left-top
//   top-right notch (1294,146) -> front-right-top (the app's "Trimetric" preset)
//   bottom-left notch (1256,188) -> front-left-top
// The back-right-top corner ("TrimetricTopRightBack") has no reliable notch path yet —
// it is deliberately not exposed (verified that bottom-right notch lands on front-right-top).
const NOTCH_VIEWS: Record<string, { x: number; y: number }> = {
  'trimetric-top-right-front': { x: 1294, y: 146 },   // the app's "Trimetric" preset
  'trimetric-top-left-back': { x: 1256, y: 146 },
  'trimetric-top-left-front': { x: 1256, y: 188 },
};

const ALL_VIEWS = ['current', ...Object.keys(HOTKEY_VIEWS), ...Object.keys(NOTCH_VIEWS)];

function keyDispatch(code: string, key: string): string {
  return `document.dispatchEvent(new KeyboardEvent('keydown', { code: '${code}', key: '${key}', shiftKey: true, bubbles: true, cancelable: true })); document.dispatchEvent(new KeyboardEvent('keyup', { code: '${code}', key: '${key}', shiftKey: true, bubbles: true, cancelable: true }));`;
}

function asRegion(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 4) throw new OnshapeError('validation', 'region must be [x, y, width, height]');
  const [x, y, width, height] = value.map((v, i) => asNumber(v, `region[${i}]`, { min: i < 2 ? 0 : 1, max: 4_000 })) as [number, number, number, number];
  return { x, y, width, height };
}

export function makeScreenshotTools(schedule: ScheduleFn): ToolSpec[] {
  return [
    {
      name: 'take_screenshot',
      description: 'Take a picture of the open Onshape page. For models it first turns to the given view (default isometric); "current" leaves the camera alone. Drawings are always shown as they are.',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ALL_VIEWS,
          },
          region: { type: 'array', items: { type: 'number' }, description: 'Only this part: [x, y, width, height]' },
          waitMs: {
            type: 'number',
            description: 'Milliseconds to wait for the camera to settle after applying the view (default 3000).',
          },
        },
      },
      handler: async (args) => {
        const region = asRegion(args.region);
        const requested = asString(args.view ?? 'isometric', 'view');
        if (!ALL_VIEWS.includes(requested)) {
          throw new OnshapeError('validation', `Unknown view "${requested}"`, undefined, `Choose one of: ${ALL_VIEWS.join(', ')}`);
        }
        const waitMs = args.waitMs != null ? asNumber(args.waitMs, 'waitMs', { positive: true, max: 60000 }) : 3000;

        // The camera shortcuts mean something else in a drawing.
        const drawing = await shim.evaluate<boolean>(`[...document.querySelectorAll('iframe')].some((f) => /drawing[^/]*\\.onshape\\.com/.test(f.src) && f.getBoundingClientRect().width > 0)`);
        const view = drawing ? 'current' : requested;
        const hotkey = HOTKEY_VIEWS[view];
        if (view === 'current') {
          await schedule(() => sleep(Math.min(waitMs, 500)), { kind: 'read', spacingMs: 300 });
        } else if (hotkey) {
          await schedule(async () => {
            await shim.evaluate(keyDispatch(hotkey.code, hotkey.key));
            await sleep(waitMs);
          });
        } else {
          const notch = NOTCH_VIEWS[view]!;
          await schedule(async () => {
            // reset to Top view (deterministic orientation for the notch coordinates)
            await shim.evaluate(keyDispatch('Digit5', '%'));
            await sleep(2000);
            await shim.clickAt(notch.x, notch.y);
            await sleep(waitMs);
          });
        }

        const shot = await shim.captureScreenshot(region);
        return {
          content: [
            { type: 'image', data: shot.base64, mimeType: 'image/png' },
            {
              type: 'text',
              text: `view: ${view}, ${shot.width} x ${shot.height} px${region ? `, from ${region.x},${region.y}` : ''}`,
            },
          ],
        };
      },
    },
  ];
}
