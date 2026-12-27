import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { js, openEditor, sleep, type Shim } from '../page';

interface Hit { x: number; y: number }
const ACTIONS = ['click', 'double_click', 'right_click', 'hover', 'drag', 'scroll'];

/** Page code that finds the innermost visible elements whose tooltip, name or text is `label`. */
const findLabel = (label: string) => `(() => {
  const clean = (s) => (s || '').replace(/<[^>]*>|&nbsp;/g, ' ').replace(/…/g, '...').replace(/\\s+/g, ' ').trim().toLowerCase();
  const wanted = clean(${js(label)});
  const same = (s) => { const c = clean(s); return c === wanted || c.replace(/ \\([^)]*\\)$/, '') === wanted; };
  const hits = [...document.querySelectorAll('body *')].filter((e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
    return ['data-original-title', 'title', 'aria-label', 'placeholder'].some((a) => same(e.getAttribute(a))) || ((e.textContent || '').length < 200 && same(e.textContent));
  });
  const points = hits.filter((e) => !hits.some((o) => o !== e && e.contains(o))).map((e) => {
    const r = e.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  });
  return points;
})()`;

async function locate(shim: Shim, label: string): Promise<Hit> {
  // A menu or dialog that was just opened needs a moment to appear.
  const deadline = Date.now() + 2_000;
  for (;;) {
    const hits = await findHits(shim, label);
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new OnshapeError('validation', `${hits.length} things are labelled "${label}", use one of these positions: ${hits.map((h) => `${h.x},${h.y}`).join(' | ')}`);
    if (Date.now() >= deadline) throw new OnshapeError('validation', `Nothing visible is labelled "${label}".`);
    await sleep(200);
  }
}

async function findHits(shim: Shim, label: string): Promise<Hit[]> {
  const inPage = (await shim.evaluate<Hit[]>(findLabel(label))) ?? [];
  const editor = await openEditor(shim);
  const inFrame = (await editor?.evaluate<Hit[]>(findLabel(label))) ?? [];
  return [...inPage, ...inFrame.map((p) => ({ x: p.x + editor!.x, y: p.y + editor!.y }))];
}

export function makeInputTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const write = <T,>(fn: () => Promise<T>) => schedule(fn, { kind: 'write', spacingMs: 300 });
  return [
    {
      name: 'use_mouse',
      description: 'Click, hover, drag or scroll in the open Onshape page. Only for what no other tool covers. Use a button\'s label or tooltip, or a position from take_screenshot.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ACTIONS },
          label: { type: 'string', description: 'Exact text or tooltip, e.g. "Dimension"' },
          x: { type: 'number' },
          y: { type: 'number' },
          toX: { type: 'number', description: 'For drag: where to let go' },
          toY: { type: 'number' },
          amount: { type: 'number', description: 'For scroll: pixels, positive is down. Positive zooms in on a drawing.' },
        },
        required: ['action'],
      },
      handler: async (args) => write(async () => {
        const action = asString(args.action, 'action');
        if (!ACTIONS.includes(action)) throw new OnshapeError('validation', `action must be one of: ${ACTIONS.join(', ')}`);
        const amount = action === 'scroll' ? asNumber(args.amount, 'amount', { min: -5_000, max: 5_000 }) : 0;
        const { x, y } = args.label !== undefined ? await locate(shim, asString(args.label, 'label'))
          : { x: asNumber(args.x, 'x', { min: 0, max: 4_000 }), y: asNumber(args.y, 'y', { min: 0, max: 4_000 }) };
        const to = action === 'drag' ? { x: asNumber(args.toX, 'toX', { min: 0, max: 4_000 }), y: asNumber(args.toY, 'toY', { min: 0, max: 4_000 }) } : undefined;
        await shim.hoverAt(x, y);
        await sleep(200); // Drawings and sketches pick what the pointer was already over.
        if (action === 'click') await shim.clickAt(x, y);
        if (action === 'right_click') await shim.clickAt(x, y, 'right');
        if (to) await shim.dragMouse(x, y, to.x, to.y);
        if (action === 'double_click') await shim.doubleClickAt(x, y);
        // Onshape zooms one step per wheel event, whatever its size.
        for (let left = Math.abs(amount); left > 0; left -= 120) {
          await shim.wheelAt(x, y, Math.sign(amount) * Math.min(120, left));
          await sleep(60);
        }
        await sleep(400);
        return `Done: ${action} at ${x},${y}.`;
      }),
    },
    {
      name: 'use_keyboard',
      description: 'Type text into the focused field and/or press a key such as "Enter", "Escape", "Delete" or "ctrl+z" in the open Onshape page.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' }, key: { type: 'string', description: 'Pressed after the text' } } },
      handler: async (args) => write(async () => {
        if (args.text === undefined && args.key === undefined) throw new OnshapeError('validation', 'Give text, key or both.');
        const key = args.key === undefined ? undefined : asString(args.key, 'key');
        if (key !== undefined) shim.parseShortcut(key); // Refuse an unknown key before typing anything.
        if (args.text !== undefined) {
          const text = asString(args.text, 'text');
          const inDrawing = await shim.evaluate<boolean>(`/drawing[^/]*\\.onshape\\.com/.test(document.activeElement?.src || '')`);
          await (inDrawing ? shim.typeKeys(text) : shim.insertText(text));
        }
        if (key !== undefined) await shim.pressShortcut(key);
        await sleep(400);
        return 'Done.';
      }),
    },
  ];
}
