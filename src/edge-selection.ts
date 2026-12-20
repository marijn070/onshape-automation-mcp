// Edge-selection handler for the 3D viewport.
//
// Onshape edges highlight on hover (warm tan strip, darker) — a face or panel does NOT
// produce an orange strip, so an orange strip = the cursor is over an edge. After the
// click, the highlight shows the CLICKED state (a paler gold, often a different region —
// e.g. the whole bottom perimeter loop) — so a successful selection is verified by a
// color/coverage CHANGE after the click, not by merely seeing the strip.
//
// Flow per attempt:
//   1. compute a candidate point around the target (exact target first, then a golden-angle spiral)
//   2. organic stepped mouse move (smoothstep easing, wobble, irregular cadence)
//   3. wait for the highlight to render → screenshot → pixel-analyze for the warm strip
//   4. confirm the cursor sits on the strip (else: spiral to a different point)
//   5. click ONCE (a click is a commit — do NOT spiral-retry after this; a second click could toggle
//      the selection off)
//   6. re-screenshot → confirm the strip is still present AND the mean color changed
//      (hover tan → click gold) → success
//   7. if the post-click check does not verify → THROW
//
// Returns the confirmed click point + strip regions + mean colors so callers can report
// exactly what happened. Reports not_supported if the hover or the click cannot
// be verified — it never pretends to have selected an edge that wasn't confirmed.

import { OnshapeError } from './errors';
import * as shim from './shim';
import { detectEdgeHighlight } from './pixel-detect';

export interface EdgeSelectOptions {
  /** Max radius of the search spiral for attempts 2+ (px). Default 20. */
  searchRadiusPx?: number;
  /** Max attempts (1 = target only, 6 = full spiral). Default 6. */
  maxAttempts?: number;
  /** Wait for the hover highlight to render before the screenshot (ms). Default 600. */
  settleMs?: number;
  /** Wait for the post-click highlight to render (ms). Default 900. */
  postClickSettleMs?: number;
  /** Extra tolerance when checking the cursor sits on the warm strip (px). Default 12. */
  cursorTolerancePx?: number;
  /** Min mean-color change (per-channel, any channel) to call the click successful. Default 10. */
  colorChangeTolerance?: number;
}

export interface EdgeSelectResult {
  clicked: boolean;
  x: number;
  y: number;
  attempts: number;
  /** Hover-strip region (x0,y0,x1,y1). */
  hoverStripBbox: [number, number, number, number];
  /** Post-click strip region (x0,y0,x1,y1). */
  postClickStripBbox: [number, number, number, number];
  hoverMeanColor: [number, number, number];
  postClickMeanColor: [number, number, number];
  highlightConfirmed: boolean;
}

interface StripDetection {
  found: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  n?: number;
  bbox?: [number, number, number, number];
  meanColor?: [number, number, number];
}

/** Golden-angle spiral offset for attempt i (1-based). Returns [dx, dy]. */
function spiralOffset(attempt: number, radiusPx: number, maxAttempts: number): [number, number] {
  if (attempt <= 1 || maxAttempts <= 1) return [0, 0];
  const t = (attempt - 1) / (maxAttempts - 1);
  const r = radiusPx * Math.sqrt(t);
  const angle = (attempt - 1) * 2.39996323; // golden angle, radians
  return [Math.round(r * Math.cos(angle)), Math.round(r * Math.sin(angle))];
}

/** Curved, slightly wobbling mouse path from (fromX,fromY) to (toX,toY) — not a straight-line jump. */
async function organicMove(
  shimAny: typeof shim,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): Promise<void> {
  const steps = 9;
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.hypot(dx, dy);
  const perpX = dist > 0 ? -dy / dist : 0;
  const perpY = dist > 0 ? dx / dist : 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t * t * (3 - 2 * t); // smoothstep
    const wobble = Math.sin(i * 2.1) * 2.4 * (1 - t * 0.4);
    const mx = Math.round(fromX + dx * ease + perpX * wobble);
    const my = Math.round(fromY + dy * ease + perpY * wobble);
    await shimAny.hoverAt(mx, my);
    await sleep(55 + ((i * 47) % 70)); // irregular cadence
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Capture, save, and pixel-analyze the screenshot for a warm (tan/gold) edge strip. */
async function detectEdgeStrip(shimAny: typeof shim, tag: string): Promise<StripDetection> {
  const shot = await shimAny.captureScreenshot();
  return await detectEdgeHighlight(shot.base64) as StripDetection;
}

function meanColorDelta(a: [number, number, number], b: [number, number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/**
 * Approach (targetX, targetY), organically, until the hover is confirmed. Click ONCE, then
 * verify the click state changed (color + coverage). Any unverifiable step throws.
 */
export async function selectEdgeAt(
  shimAny: typeof shim,
  targetX: number,
  targetY: number,
  opts: EdgeSelectOptions = {},
): Promise<EdgeSelectResult> {
  const searchRadiusPx = opts.searchRadiusPx ?? 20;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 6);
  const settleMs = opts.settleMs ?? 600;
  const postClickSettleMs = opts.postClickSettleMs ?? 900;
  const cursorTolerancePx = opts.cursorTolerancePx ?? 12;
  const colorChangeTolerance = opts.colorChangeTolerance ?? 10;

  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
    throw new OnshapeError('validation', `selectEdgeAt — target must be finite coordinates (got ${targetX}, ${targetY})`, undefined, 'Pass the target edge coordinates from a fresh take_screenshot.');
  }

  let lastDetection: StripDetection = { found: false };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const [dx, dy] = spiralOffset(attempt, searchRadiusPx, maxAttempts);
    const x = Math.round(targetX + dx);
    const y = Math.round(targetY + dy);

    // Organic approach: a pseudo-start slightly away from the target, direction varies per attempt
    const approachAngle = (attempt % 4) * 1.57 + 0.45;
    const approachDist = 36 + ((attempt * 13) % 28);
    const startX = x - Math.cos(approachAngle) * approachDist;
    const startY = y - Math.sin(approachAngle) * approachDist;
    await organicMove(shimAny, startX, startY, x, y);
    await sleep(settleMs);

    const pre = await detectEdgeStrip(shimAny, `hover${attempt}`);
    lastDetection = pre;

    if (!pre.found || !pre.bbox || !pre.meanColor) {
      // No hover highlight — spiral to a different point (safe: no click yet)
      await shimAny.hoverAt(x + 25, y + 25);
      await sleep(120);
      continue;
    }

    const [x0, y0, x1, y1] = pre.bbox;
    const inX = x >= x0 - cursorTolerancePx && x <= x1 + cursorTolerancePx;
    const inY = y >= y0 - cursorTolerancePx && y <= y1 + cursorTolerancePx;
    if (!inX || !inY) {
      // Strip is real but the cursor is not on it — not safe to click
      await shimAny.hoverAt(x + 25, y + 25);
      await sleep(120);
      continue;
    }

    // Hover confirmed — CLICK ONCE (a click is a commit — do NOT spiral-retry after this)
    await shimAny.clickAt(x, y);
    await sleep(postClickSettleMs);

    const post = await detectEdgeStrip(shimAny, `click${attempt}`);

    if (!post.found || !post.bbox || !post.meanColor) {
      throw new OnshapeError(
        'not_supported',
        `selectEdgeAt — hover confirmed the warm strip at (${x}, ${y}) but the click produced NO highlight — the edge was not selected (or the click landed on something else). Not claiming a selection that did not happen.`,
        undefined,
        'Take a fresh screenshot and retry. If the click toggles the selection off on a second press, do NOT retry blindly — inspect the UI first.',
      );
    }

    const delta = meanColorDelta(pre.meanColor, post.meanColor);
    const colorChanged = delta >= colorChangeTolerance;
    const coverageChanged = Math.abs((post.bbox[2] - post.bbox[0]) - (x1 - x0)) > 24 || Math.abs((post.bbox[3] - post.bbox[1]) - (y1 - y0)) > 24;
    if (!colorChanged && !coverageChanged) {
      throw new OnshapeError(
        'not_supported',
        `selectEdgeAt — hover showed the warm strip (meanColor ${pre.meanColor.map((v) => v.toFixed(0)).join(',')}) but the post-click strip is IDENTICAL (meanColor ${post.meanColor.map((v) => v.toFixed(0)).join(',')}) — the click did not register as an edge selection. A highlight that does not change between hover and click is not proof of selection. Not claiming a selection that did not happen.`,
        undefined,
        'Take a fresh screenshot; the click may have missed, the target may be a face that happens to show a warm strip, or the click may have toggled the selection off. Do NOT re-click blindly — inspect first.',
      );
    }

    return {
      clicked: true,
      x, y, attempts: attempt,
      hoverStripBbox: pre.bbox,
      postClickStripBbox: post.bbox,
      hoverMeanColor: pre.meanColor,
      postClickMeanColor: post.meanColor,
      highlightConfirmed: true,
    };
  }

  throw new OnshapeError(
    'not_supported',
    `selectEdgeAt — no edge highlight (warm/tan strip) confirmed after ${maxAttempts} attempt(s) around (${Math.round(targetX)}, ${Math.round(targetY)}). ` +
      (lastDetection.found
        ? `A warm strip was detected nearby (bbox ${(lastDetection.bbox ?? []).join(',')}) but the cursor is not on it — the target is probably a face, not an edge, or the strip is real but far from the cursor.`
        : 'No warm strip was detected at any attempt — the target may be a face, a panel, or in a different camera state.') +
      ' Not clicking blind.',
    undefined,
    'Take a fresh screenshot, pick a point visibly ON the edge line, then retry. If the edge is a 3D-viewport pick that the browser cannot expose (e.g. occluded), update the tool to take the edge point from a different source.',
  );
}
