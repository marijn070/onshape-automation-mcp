export type RateKind = 'read' | 'write';

export type ScheduleOptions = { kind?: RateKind; spacingMs?: number };
export type ScheduleFn = <T>(fn: () => Promise<T>, opts?: ScheduleOptions) => Promise<T>;

const DEFAULT_SPACING_MS: Record<RateKind, number> = { read: 1500, write: 3000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tail: Promise<void> = Promise.resolve();
let lastEndAt = 0;

/**
 * Single-worker serialized queue. Actions run one at a time; each action starts
 * only after the previous one settles plus the spacing delay. Errors settle the
 * queue (they do not wedge it) while still propagating to the caller.
 */
export const schedule: ScheduleFn = async <T,>(fn: () => Promise<T>, opts: ScheduleOptions = {}) => {
  const spacingMs = opts.spacingMs ?? DEFAULT_SPACING_MS[opts.kind ?? 'read'];
  const run = tail.then(async () => {
    const wait = Math.max(0, lastEndAt + spacingMs - Date.now());
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      lastEndAt = Date.now();
    }
  });
  tail = run.then(() => undefined, () => undefined);
  return run;
};
