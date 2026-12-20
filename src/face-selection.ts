// Face-selection handler for the 3D viewport — the face counterpart of selectEdgeAt.
//
// Onshape faces highlight on hover (a warm tan tint over the face region — a FILLED area,
// not a thin strip) — after the click, the highlight shows the clicked state (a saturated
// orange). A successful selection is verified by a color/coverage change after the click,
// exactly as with edges.
//
// Flow per attempt:
//   1. compute a candidate point around the target (exact target first, then a golden-angle spiral)
//   2. organic stepped mouse move
//   3. wait for the highlight to render → screenshot → pixel-analyze (face-highlight mode)
//   4. confirm the cursor sits on the detected region (else: spiral to a different point)
//   5. click ONCE (a click is a commit — do NOT spiral-retry after this)
//   6. re-screenshot → confirm the region is still present AND the mean color changed
//      (hover tan → click orange) → success
//   7. if the post-click check does not verify → THROW
//
// Returns the confirmed click point + regions + mean colors. Reports
// (not_supported) if the hover or the click cannot be verified — it never pretends to have
// selected a face that wasn't confirmed.

import { OnshapeError } from './errors';
import * as shim from './shim';
import { detectFaceHighlight } from './pixel-detect';

export interface FaceSelectOptions {
  searchRadiusPx?: number;
  maxAttempts?: number;
  settleMs?: number;
  postClickSettleMs?: number;
  cursorTolerancePx?: number;
  colorChangeTolerance?: number;
}

export interface FaceSelectResult {
  clicked: boolean;
  x: number;
  y: number;
  attempts: number;
  hoverBbox: [number, number, number, number];
  postClickBbox: [number, number, number, number];
  hoverMeanColor: [number, number, number];
  postClickMeanColor: [number, number, number];
  highlightConfirmed: boolean;
}

interface FaceDetection {
  found: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  n?: number;
  bbox?: [number, number, number, number];
  meanColor?: [number, number, number];
}

function spiralOffset(attempt: number, radiusPx: number, maxAttempts: number): [number, number] {
  if (attempt <= 1 || maxAttempts <= 1) return [0, 0];
  const t = (attempt - 1) / (maxAttempts - 1);
  const r = radiusPx * Math.sqrt(t);
  const angle = (attempt - 1) * 2.39996323;
  return [Math.round(r * Math.cos(angle)), Math.round(r * Math.sin(angle))];
}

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
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(i * 2.1) * 2.4 * (1 - t * 0.4);
    const mx = Math.round(fromX + dx * ease + perpX * wobble);
    const my = Math.round(fromY + dy * ease + perpY * wobble);
    await shimAny.hoverAt(mx, my);
    await sleep(55 + ((i * 47) % 70));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function detectFaceRegion(shimAny: typeof shim, tag: string, tx: number, ty: number): Promise<FaceDetection> {
  const shot = await shimAny.captureScreenshot();
  return await detectFaceHighlight(shot.base64, tx, ty) as FaceDetection;
}

function meanColorDelta(a: [number, number, number], b: [number, number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

export async function selectFaceAt(
  shimAny: typeof shim,
  targetX: number,
  targetY: number,
  opts: FaceSelectOptions = {},
): Promise<FaceSelectResult> {
  const searchRadiusPx = opts.searchRadiusPx ?? 20;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 6);
  const settleMs = opts.settleMs ?? 600;
  const postClickSettleMs = opts.postClickSettleMs ?? 900;
  const cursorTolerancePx = opts.cursorTolerancePx ?? 16;
  const colorChangeTolerance = opts.colorChangeTolerance ?? 10;

  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
    throw new OnshapeError('validation', `selectFaceAt — target must be finite coordinates (got ${targetX}, ${targetY})`, undefined, 'Pass the target face coordinates from a fresh take_screenshot.');
  }

  let lastDetection: FaceDetection = { found: false };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const [dx, dy] = spiralOffset(attempt, searchRadiusPx, maxAttempts);
    const x = Math.round(targetX + dx);
    const y = Math.round(targetY + dy);

    const approachAngle = (attempt % 4) * 1.57 + 0.45;
    const approachDist = 36 + ((attempt * 13) % 28);
    const startX = x - Math.cos(approachAngle) * approachDist;
    const startY = y - Math.sin(approachAngle) * approachDist;
    await organicMove(shimAny, startX, startY, x, y);
    await sleep(settleMs);

    const pre = await detectFaceRegion(shimAny, `hover${attempt}`, x, y);
    lastDetection = pre;

    if (!pre.found || !pre.bbox || !pre.meanColor) {
      await shimAny.hoverAt(x + 30, y + 30);
      await sleep(150);
      continue;
    }

    const [x0, y0, x1, y1] = pre.bbox;
    const inX = x >= x0 - cursorTolerancePx && x <= x1 + cursorTolerancePx;
    const inY = y >= y0 - cursorTolerancePx && y <= y1 + cursorTolerancePx;
    if (!inX || !inY) {
      await shimAny.hoverAt(x + 30, y + 30);
      await sleep(150);
      continue;
    }

    // Hover confirmed — CLICK ONCE (a click is a commit — do NOT spiral-retry after this)
    await shimAny.clickAt(x, y);
    await sleep(postClickSettleMs);

    const post = await detectFaceRegion(shimAny, `click${attempt}`, x, y);

    if (!post.found || !post.bbox || !post.meanColor) {
      throw new OnshapeError(
        'not_supported',
        `selectFaceAt — hover confirmed the warm face region at (${x}, ${y}) but the click produced NO highlight — the face was not selected. Not claiming a selection that did not happen.`,
        undefined,
        'Take a fresh screenshot and retry. If the click was on the wrong face or the selection toggles on a second press, do NOT retry blindly — inspect the UI first.',
      );
    }

    const delta = meanColorDelta(pre.meanColor, post.meanColor);
    const colorChanged = delta >= colorChangeTolerance;
    const coverageChanged = Math.abs((post.bbox[2] - post.bbox[0]) - (x1 - x0)) > 24 || Math.abs((post.bbox[3] - post.bbox[1]) - (y1 - y0)) > 24;
    if (!colorChanged && !coverageChanged) {
      throw new OnshapeError(
        'not_supported',
        `selectFaceAt — hover showed the warm region (meanColor ${pre.meanColor.map((v) => v.toFixed(0)).join(',')}) but the post-click region is IDENTICAL (meanColor ${post.meanColor.map((v) => v.toFixed(0)).join(',')}) — the click did not register as a face selection. Not claiming a selection that did not happen.`,
        undefined,
        'Take a fresh screenshot; the click may have missed, the target may be an edge that happens to show a warm region, or the selection was toggled off. Do NOT re-click blindly — inspect first.',
      );
    }

    return {
      clicked: true,
      x, y, attempts: attempt,
      hoverBbox: pre.bbox,
      postClickBbox: post.bbox,
      hoverMeanColor: pre.meanColor,
      postClickMeanColor: post.meanColor,
      highlightConfirmed: true,
    };
  }

  throw new OnshapeError(
    'not_supported',
    `selectFaceAt — no warm face highlight confirmed after ${maxAttempts} attempt(s) around (${Math.round(targetX)}, ${Math.round(targetY)}). ` +
      (lastDetection.found
        ? `A warm region was detected nearby (bbox ${(lastDetection.bbox ?? []).join(',')}) but the cursor is not on it — the target is probably an edge, a panel, or in a different camera state.`
        : 'No warm region was detected at any attempt — the target may be an edge, a panel, or in a different camera state.') +
      ' Not clicking blind.',
    undefined,
    'Take a fresh screenshot, pick a point visibly ON the face, then retry. If the face cannot be selected in the viewport (e.g. occluded), the tool cannot verify it.',
  );
}
