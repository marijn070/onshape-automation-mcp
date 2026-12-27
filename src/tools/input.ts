import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import { asRegion } from './screenshot';
import type { ScheduleFn } from '../rateLimiter';
import type { ContentBlock, ToolSpec } from '../toolTypes';
import type { Traffic } from '../shim';
import { js, openEditor, sleep, type Shim } from '../page';

interface Hit { x: number; y: number }
type Target = string | Hit;
export type Step =
  | { do: 'click' | 'double_click' | 'right_click' | 'hover'; at: Target }
  | { do: 'scroll'; at: Target; amount: number }
  | { do: 'drag'; at: Target; to: Target }
  | { do: 'type' | 'key' | 'wait_for' | 'wait_until_gone'; text: string };
const POINTER = ['click', 'double_click', 'right_click', 'hover', 'scroll', 'drag'] as const;
const TEXT = ['type', 'key', 'wait_for', 'wait_until_gone'] as const;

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
  const deadline = Date.now() + 3_000;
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

function asTarget(value: unknown, name: string): Target {
  if (typeof value === 'string' && value.trim()) return value;
  if (!Array.isArray(value) || value.length !== 2) throw new OnshapeError('validation', `${name} must be a label or a position [x, y]`);
  return { x: asNumber(value[0], `${name}[0]`, { min: 0, max: 4_000 }), y: asNumber(value[1], `${name}[1]`, { min: 0, max: 4_000 }) };
}

/** Check every step before the first one is carried out. */
export function asSteps(value: unknown, isKey: (key: string) => unknown): Step[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 60) throw new OnshapeError('validation', 'steps must be a list of 1 to 60 steps');
  return value.map((raw: unknown, i): Step => {
    const step = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const extra = 'scroll' in step ? ['amount'] : 'drag' in step ? ['to'] : [];
    const names = Object.keys(step).filter((k) => !extra.includes(k));
    const name = names[0];
    const at = `Step ${i + 1}`;
    const pointer = POINTER.find((p) => p === name);
    const text = TEXT.find((t) => t === name);
    if (names.length !== 1 || (!pointer && !text)) throw new OnshapeError('validation', `${at} must have exactly one of: ${[...POINTER, ...TEXT].join(', ')}. Nothing was done.`);
    if (text) {
      const content = asString(step[text], `${at}: ${text}`);
      if (text === 'key') isKey(content);
      return { do: text, text: content };
    }
    const target = asTarget(step[pointer!], `${at}: ${pointer}`);
    if (pointer === 'scroll') return { do: pointer, at: target, amount: asNumber(step.amount, `${at}: amount`, { min: -5_000, max: 5_000 }) };
    if (pointer === 'drag') return { do: pointer, at: target, to: asTarget(step.to, `${at}: to`) };
    return { do: pointer!, at: target };
  });
}

const describeStep = (step: Step) => `${step.do} ${'text' in step ? js(step.text) : typeof step.at === 'string' ? js(step.at) : `${step.at.x},${step.at.y}`}`;

/** Remembers when the page last changed. Nothing changes in a page that is at rest. */
const WATCH_CHANGES = `(() => {
  if (window.__mcpChanges) return;
  const seen = window.__mcpChanges = { last: Date.now() };
  seen.observer = new MutationObserver(() => { seen.last = Date.now(); });
  seen.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
})()`;
const STOP_WATCHING = '(() => { window.__mcpChanges?.observer.disconnect(); delete window.__mcpChanges; })()';
const PAGE_STATE = `({ last: window.__mcpChanges?.last ?? 0, loading: [...document.querySelectorAll('.loading-progress-message, .os-spinner-spinning')].some((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0) })`;

const QUIET_MS = 300;
/** Some messages never get an answer, so an open question only counts for so long. Longer work shows a spinner. */
const ANSWER_MS = 5_000;
const SETTLE_MS = 45_000;

/** Whether Onshape is done: nothing moved for a moment, nothing is loading and the server has answered. */
export function isSettled(now: number, lastChange: number, loading: boolean, unansweredSince: number | undefined): boolean {
  return !loading && now - lastChange >= QUIET_MS && (unansweredSince === undefined || now - unansweredSince > ANSWER_MS);
}

async function settle(shim: Shim, traffic: Traffic): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    const editor = await openEditor(shim);
    // Again every time: a step can load another page or open another drawing.
    await Promise.all([shim.evaluate(WATCH_CHANGES), editor?.evaluate(WATCH_CHANGES)]);
    const states = await Promise.all([shim.evaluate<{ last: number; loading: boolean }>(PAGE_STATE), editor?.evaluate<{ last: number; loading: boolean }>(PAGE_STATE)]);
    const now = Date.now();
    const last = Math.max(start, traffic.last(), ...states.map((s) => s?.last ?? 0));
    if (states[0] && isSettled(now, last, states.some((s) => s?.loading), traffic.unansweredSince())) return true;
    if (now - start > SETTLE_MS) return false;
    await sleep(60);
  }
}

const SHOWS = (text: string) => `(() => {
  const clean = (s) => (s || '').replace(/…/g, '...').replace(/\\s+/g, ' ').toLowerCase();
  const wanted = clean(${js(text)});
  return [...document.querySelectorAll('body *')].some((e) => [...e.childNodes].some((n) => n.nodeType === 3 && clean(n.data).includes(wanted)) && e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0);
})()`;

async function waitForText(shim: Shim, text: string, wanted: boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const editor = await openEditor(shim);
    const shown = (await Promise.all([shim.evaluate<boolean>(SHOWS(text)), editor?.evaluate<boolean>(SHOWS(text))])).some(Boolean);
    if (shown === wanted) return;
    if (Date.now() > deadline) throw new OnshapeError('timeout', `"${text}" ${wanted ? 'did not appear' : 'was still there'} after a minute.`);
    await sleep(200);
  }
}

async function carryOut(shim: Shim, step: Step): Promise<void> {
  if (step.do === 'wait_for' || step.do === 'wait_until_gone') return waitForText(shim, step.text, step.do === 'wait_for');
  if (step.do === 'key') return shim.pressShortcut(step.text);
  if (step.do === 'type') {
    const inDrawing = await shim.evaluate<boolean>(`/drawing[^/]*\\.onshape\\.com/.test(document.activeElement?.src || '')`);
    return inDrawing ? shim.typeKeys(step.text) : shim.insertText(step.text);
  }
  if (!('at' in step)) return;
  const place = async (target: Target) => (typeof target === 'string' ? locate(shim, target) : target);
  const { x, y } = await place(step.at);
  const to = step.do === 'drag' ? await place(step.to) : undefined;
  await shim.hoverAt(x, y);
  await sleep(200); // Drawings and sketches pick what the pointer was already over.
  if (step.do === 'click') await shim.clickAt(x, y);
  if (step.do === 'right_click') await shim.clickAt(x, y, 'right');
  if (step.do === 'double_click') await shim.doubleClickAt(x, y);
  if (to) await shim.dragMouse(x, y, to.x, to.y);
  if (step.do !== 'scroll') return;
  // Onshape zooms one step per wheel event, whatever its size.
  for (let left = Math.abs(step.amount); left > 0; left -= 120) {
    await shim.wheelAt(x, y, Math.sign(step.amount) * Math.min(120, left));
    await sleep(60);
  }
}

export function makeInputTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const target = (description?: string) => ({ ...(description ? { description } : {}), anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'number' } }] });
  return [
    {
      name: 'do_steps',
      description: 'Click, type and press keys in the open Onshape page, many steps in one call. Only for what no other tool covers. Waits after every step until Onshape is done, and stops at the first step that fails, with a picture.',
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: 'Each step has one action, e.g. [{"right_click": "Part 1"}, {"click": "Rename"}, {"key": "ctrl+a"}, {"type": "Door"}, {"key": "Enter"}]',
            items: {
              type: 'object',
              properties: {
                click: target('Exact text or tooltip, or [x, y] from a screenshot. The same for the other mouse actions'),
                double_click: target(), right_click: target(), hover: target(),
                scroll: target('With amount'), amount: { type: 'number', description: 'Pixels, positive is down. Positive zooms in on a drawing' },
                drag: target('From here, with to'), to: target(),
                type: { type: 'string', description: 'Text for the focused field' },
                key: { type: 'string', description: 'E.g. "Enter", "Escape" or "ctrl+z"' },
                wait_for: { type: 'string', description: 'Wait until this text shows, for slow work with a known end' },
                wait_until_gone: { type: 'string' },
              },
            },
          },
          screenshot: { description: 'Picture at the end: true, or only [x, y, width, height]', anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'number' } }] },
        },
        required: ['steps'],
      },
      handler: async (args) => schedule(async () => {
        const steps = asSteps(args.steps, shim.parseShortcut);
        const region = typeof args.screenshot === 'boolean' ? undefined : asRegion(args.screenshot);
        const picture = async (part?: typeof region): Promise<ContentBlock> => ({ type: 'image', data: (await shim.captureScreenshot(part)).base64, mimeType: 'image/png' });
        const traffic = await shim.watchTraffic();
        const slow: string[] = [];
        let done = 0;
        try {
          await settle(shim, traffic); // The page may have been opened a moment ago.
          for (const step of steps) {
            const start = Date.now();
            await carryOut(shim, step);
            const settled = await settle(shim, traffic);
            done++;
            if (!settled) slow.push(`Onshape was still busy ${SETTLE_MS / 1000} s after step ${done} (${describeStep(step)}).`);
            else if (Date.now() - start > 5_000) slow.push(`Step ${done} (${describeStep(step)}) took ${Math.round((Date.now() - start) / 1000)} s.`);
          }
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          const text = `Step ${done + 1} of ${steps.length} failed (${describeStep(steps[done]!)}): ${reason} ${done > 0 ? `Steps 1 to ${done} were done.` : 'Nothing was done.'}`;
          return { isError: true, content: [{ type: 'text', text }, ...(await picture().then((p) => [p], () => []))] };
        } finally {
          traffic.stop();
          const editor = await openEditor(shim).catch(() => undefined);
          await Promise.all([shim.evaluate(STOP_WATCHING), editor?.evaluate(STOP_WATCHING)]).catch(() => undefined);
        }
        const text = [`Did ${done === 1 ? 'the step' : `all ${done} steps`}.`, ...slow].join(' ');
        return args.screenshot ? { content: [{ type: 'text', text }, await picture(region)] } : text;
      }, { kind: 'write', spacingMs: 0 }),
    },
  ];
}
