// Pixel-detection seam — pure TypeScript / Bun.
//
// This module decodes the captured screenshot PNG (pngjs) and runs the detection
// logic used by the tools:
//   - edge-highlight: warm/tan LONG THIN STRIP (elongated, PCA aspect >= 2.5)
//   - face-highlight: warm/tan FILLED REGION (any reasonably-sized component)
//   - arrowhead:      hollow gray triangle (circular-pattern flow)
//   - angle-label:    small dark ring with hollow interior (circular-pattern flow)
//
// `black-arc` existed in the legacy helper but was never called by the project — dropped.
// Keep exported signatures identical when porting; tests depend on them.

import { PNG } from 'pngjs';

export interface DetectionResult {
  found: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  n?: number;
  bbox?: [number, number, number, number];
  meanColor?: [number, number, number];
  [key: string]: unknown;
}

type Pixel = [number, number]; // [y, x]

interface ImgData { data: Uint8Array; width: number; height: number }

function loadPng(base64: string): ImgData {
  const png = PNG.sync.read(Buffer.from(base64, 'base64'));
  return { data: png.data, width: png.width, height: png.height };
}

/** Connected components (4-neighbour). Returns list of [y,x] point arrays. */
function components(mask: Uint8Array, w: number, h: number): Pixel[][] {
  const visited = new Uint8Array(w * h);
  const comps: Pixel[][] = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || visited[i]) continue;
    const comp: Pixel[] = [];
    const stack = [i];
    visited[i] = 1;
    while (stack.length) {
      const idx = stack.pop()!;
      const y = Math.floor(idx / w);
      const x = idx % w;
      comp.push([y, x]);
      if (y > 0 && mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; stack.push(idx - w); }
      if (y < h - 1 && mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; stack.push(idx + w); }
      if (x > 0 && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; stack.push(idx - 1); }
      if (x < w - 1 && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; stack.push(idx + 1); }
    }
    if (comp.length) comps.push(comp);
  }
  return comps;
}

function bbox(comp: Pixel[]): { x0: number; y0: number; x1: number; y1: number; n: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [y, x] of comp) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1, n: comp.length };
}

/** Rotation-invariant thinness: std along the principal axes (population variance). */
function stripAspect(comp: Pixel[]): { aspect: number; stdLong: number; stdShort: number } {
  const pts = comp.map(([y, x]) => [x, y] as [number, number]); // [x, y]
  const n = pts.length;
  if (n < 4) return { aspect: 1, stdLong: 0, stdShort: 0 };
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= n; my /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pts) {
    const dx = x - mx, dy = y - my;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const cxx = sxx / n, cyy = syy / n, cxy = sxy / n;
  const tr = cxx + cyy;
  const disc = Math.sqrt(Math.max(0, (cxx - cyy) * (cxx - cyy) + 4 * cxy * cxy));
  const lam1 = (tr + disc) / 2;
  const lam2 = (tr - disc) / 2;
  const stdLong = Math.sqrt(Math.max(lam1, 1e-9));
  const stdShort = Math.sqrt(Math.max(lam2, 1e-9));
  return { aspect: stdLong / Math.max(stdShort, 1e-9), stdLong, stdShort };
}

/**
 * Canvas mask for warm detectors. Excludes: tree (x<245), toolbar (y<95), bottom tabs (y>700),
 * and the view-cube corner (x>=1150 AND y<180).
 */
function warmCanvasMask(img: ImgData): Uint8Array {
  const { width: w, height: h } = img;
  const mask = new Uint8Array(w * h);
  for (let y = 95; y <= 700; y++) {
    if (y >= h) break;
    for (let x = 245; x < w; x++) {
      if (x >= 1150 && y < 180) continue;
      mask[y * w + x] = 1;
    }
  }
  return mask;
}

function warmMask(img: ImgData): Uint8Array {
  const { data, width: w, height: h } = img;
  const mask = new Uint8Array(w * h);
  const canvas = warmCanvasMask(img);
  for (let i = 0; i < w * h; i++) {
    if (!canvas[i]) continue;
    const o = i * 4;
    const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (r > 175 && g > 105 && b < 175 && r > g + 12 && g > b + 15 && (mx - mn) > 55) {
      mask[i] = 1;
    }
  }
  return mask;
}

function canvasRegionRect(w: number, h: number): Uint8Array {
  // canvas_region for angle-label: x in [245,1150), y in [95,700)
  const canvas = new Uint8Array(w * h);
  for (let y = 95; y < 700 && y < h; y++) {
    for (let x = 245; x < 1150 && x < w; x++) {
      canvas[y * w + x] = 1;
    }
  }
  return canvas;
}

function meanColor(img: ImgData, comp: Pixel[]): [number, number, number] {
  const { width: w, data } = img;
  let sr = 0, sg = 0, sb = 0;
  for (const [y, x] of comp) {
    const o = (y * w + x) * 4;
    sr += data[o]!; sg += data[o + 1]!; sb += data[o + 2]!;
  }
  const n = comp.length;
  return [Math.round((sr / n) * 10) / 10, Math.round((sg / n) * 10) / 10, Math.round((sb / n) * 10) / 10];
}

/** Warm/tan edge highlight — long thin strip. */
export async function detectEdgeHighlight(base64: string): Promise<DetectionResult> {
  const img = loadPng(base64);
  const { width: w, height: h } = img;
  const mask = warmMask(img);
  const comps = components(mask, w, h);
  const candidates: Array<{ x: number; y: number; w: number; h: number; n: number; x0: number; y0: number; x1: number; y1: number; meanColor: [number, number, number]; dist: number }> = [];
  for (const comp of comps) {
    const { x0, y0, x1, y1, n } = bbox(comp);
    const wpx = x1 - x0 + 1;
    const hgt = y1 - y0 + 1;
    if (n < 20) continue;
    const { aspect, stdLong } = stripAspect(comp);
    if (stdLong < 12 || aspect < 2.5) continue;
    if ((wpx > 800 && hgt > 100) || (wpx > 700 && hgt > 120)) continue;
    candidates.push({
      x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: wpx, h: hgt, n, x0, y0, x1, y1,
      meanColor: meanColor(img, comp),
      dist: 0,
    });
  }
  if (!candidates.length) return { found: false };
  candidates.sort((a, b) => b.n - a.n);
  const best = candidates[0]!;
  return {
    found: true, x: best.x, y: best.y, w: best.w, h: best.h, n: best.n,
    bbox: [best.x0, best.y0, best.x1, best.y1], meanColor: best.meanColor,
  };
}

/** Warm/tan face highlight — filled region; prefers the region nearest the target when given. */
export async function detectFaceHighlight(base64: string, targetX?: number, targetY?: number): Promise<DetectionResult> {
  const img = loadPng(base64);
  const { width: w, height: h } = img;
  const mask = warmMask(img);
  const comps = components(mask, w, h);
  const candidates: Array<{ x: number; y: number; w: number; h: number; n: number; x0: number; y0: number; x1: number; y1: number; meanColor: [number, number, number]; dist: number }> = [];
  for (const comp of comps) {
    const { x0, y0, x1, y1, n } = bbox(comp);
    const wpx = x1 - x0 + 1;
    const hgt = y1 - y0 + 1;
    if (n < 25) continue;
    if (wpx < 12 || hgt < 12) continue;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const dist = targetX !== undefined && targetY !== undefined
      ? Math.sqrt((cx - targetX) ** 2 + (cy - targetY) ** 2)
      : 0;
    candidates.push({
      x: cx, y: cy, w: wpx, h: hgt, n, x0, y0, x1, y1,
      meanColor: meanColor(img, comp), dist,
    });
  }
  if (!candidates.length) return { found: false };
  if (targetX !== undefined && targetY !== undefined) {
    candidates.sort((a, b) => a.dist - b.dist);
  } else {
    candidates.sort((a, b) => b.n - a.n);
  }
  const best = candidates[0]!;
  return {
    found: true, x: best.x, y: best.y, w: best.w, h: best.h, n: best.n,
    bbox: [best.x0, best.y0, best.x1, best.y1], meanColor: best.meanColor,
  };
}

/** Hollow gray arrowhead (circular-pattern flow). */
export async function detectArrowhead(base64: string): Promise<DetectionResult> {
  const img = loadPng(base64);
  const { data, width: w, height: h } = img;
  // region: x in [245,1150), y in [95,350)
  const mask = new Uint8Array(w * h);
  for (let y = 95; y < Math.min(350, h); y++) {
    for (let x = 245; x < Math.min(1150, w); x++) {
      const o = (y * w + x) * 4;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx - mn < 25 && mx > 90 && mx < 225) mask[y * w + x] = 1;
    }
  }
  const comps = components(mask, w, h);
  const candidates: Array<{ x: number; y: number; w: number; h: number; n: number; x0: number; y0: number; x1: number; y1: number }> = [];
  for (const comp of comps) {
    const { x0, y0, x1, y1, n } = bbox(comp);
    const wpx = x1 - x0 + 1;
    const hgt = y1 - y0 + 1;
    if (!(15 <= wpx && wpx <= 45 && 15 <= hgt && hgt <= 45)) continue;
    if (n < 30) continue;
    if (!(0.4 <= wpx / hgt && wpx / hgt <= 2.6)) continue;
    candidates.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: wpx, h: hgt, n, x0, y0, x1, y1 });
  }
  if (!candidates.length) return { found: false };
  candidates.sort((a, b) => b.n - a.n);
  const best = candidates[0]!;
  return { found: true, x: best.x, y: best.y, tip: null, w: best.w, h: best.h, n: best.n };
}

/** Small dark ring with hollow interior (angle label, circular-pattern flow). */
export async function detectAngleLabel(base64: string): Promise<DetectionResult> {
  const img = loadPng(base64);
  const { data, width: w, height: h } = img;
  // canvas region for angle-label: x in [245,1150), y in [95,700)
  const canvas = canvasRegionRect(w, h);
  const dark = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!canvas[idx]) continue;
      const o = idx * 4;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      if (r < 90 && g < 90 && b < 90) dark[idx] = 1;
    }
  }
  // exclude the crosshair center (densest dark cluster in the upper-middle region)
  // counts & means only over the core rectangle
  let coreCount = 0, coreSumX = 0, coreSumY = 0;
  for (let y = 300; y < Math.min(500, h); y++) {
    for (let x = 600; x < Math.min(900, w); x++) {
      if (dark[y * w + x]) { coreCount++; coreSumX += x; coreSumY += y; }
    }
  }
  let centerExclusion: Uint8Array | null = null;
  if (coreCount > 0) {
    const cx = coreSumX / coreCount;
    const cy = coreSumY / coreCount;
    centerExclusion = new Uint8Array(w * h);
    const R2 = 160 * 160;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy < R2) centerExclusion[y * w + x] = 1;
      }
    }
  }
  if (centerExclusion) {
    const tmp = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) tmp[i] = dark[i]! && !centerExclusion[i]! ? 1 : 0;
    for (let i = 0; i < w * h; i++) dark[i] = tmp[i]!;
  }
  const comps = components(dark, w, h);
  const ringCandidates: Array<{ x: number; y: number; w: number; h: number; n: number; interiorFrac: number }> = [];
  for (const comp of comps) {
    const { x0, y0, x1, y1, n } = bbox(comp);
    const wpx = x1 - x0 + 1;
    const hgt = y1 - y0 + 1;
    if (!(8 <= wpx && wpx <= 20 && 8 <= hgt && hgt <= 20)) continue;
    if (!(0.6 <= wpx / hgt && wpx / hgt <= 1.6)) continue;
    // hollow interior check — sub = dark[y0+3 .. y1-3, x0+3 .. x1-3]
    const ix0 = x0 + 3, ix1 = x1 - 2; // spec: range(x0+3, x1-2) → x1-2 exclusive → last index x1-3
    const iy0 = y0 + 3, iy1 = y1 - 2;
    const ix = ix1 - ix0; // exclusive end
    const iy = iy1 - iy0;
    if (ix < 1 || iy < 1) continue;
    let inside = 0, total = 0;
    for (let y = iy0; y < iy1; y++) {
      for (let x = ix0; x < ix1; x++) {
        total++;
        if (dark[y * w + x]) inside++;
      }
    }
    if (total === 0) continue;
    const interiorFrac = 1.0 - inside / total;
    if (interiorFrac >= 0.55) {
      ringCandidates.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: wpx, h: hgt, n, interiorFrac });
    }
  }
  if (!ringCandidates.length) return { found: false };
  // spec: sort by -n then stable sort by w → final order: w asc, ties by n desc
  ringCandidates.sort((a, b) => (a.w - b.w) || (b.n - a.n));
  const best = ringCandidates[0]!;
  return { found: true, x: best.x, y: best.y, w: best.w, h: best.h };
}

/** Warm/orange SKETCH POINT highlight — a small circular marker (~8-20 px). */
export async function detectSketchPointHighlight(base64: string, targetX?: number, targetY?: number): Promise<DetectionResult> {
  const img = loadPng(base64);
  const { width: w, height: h } = img;
  const mask = warmMask(img);
  const comps = components(mask, w, h);
  const candidates: Array<{ x: number; y: number; w: number; h: number; n: number; x0: number; y0: number; x1: number; y1: number; meanColor: [number, number, number]; dist: number }> = [];
  for (const comp of comps) {
    const { x0, y0, x1, y1, n } = bbox(comp);
    const wpx = x1 - x0 + 1;
    const hgt = y1 - y0 + 1;
    if (n < 8) continue;
    if (wpx < 5 || hgt < 5) continue;
    if (wpx > 40 || hgt > 40) continue; // not a small point
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const dist = targetX !== undefined && targetY !== undefined
      ? Math.sqrt((cx - targetX) ** 2 + (cy - targetY) ** 2)
      : 0;
    candidates.push({
      x: cx, y: cy, w: wpx, h: hgt, n, x0, y0, x1, y1,
      meanColor: meanColor(img, comp), dist,
    });
  }
  if (!candidates.length) return { found: false };
  if (targetX !== undefined && targetY !== undefined) {
    candidates.sort((a, b) => a.dist - b.dist);
  } else {
    candidates.sort((a, b) => b.n - a.n);
  }
  const best = candidates[0]!;
  return {
    found: true, x: best.x, y: best.y, w: best.w, h: best.h, n: best.n,
    bbox: [best.x0, best.y0, best.x1, best.y1], meanColor: best.meanColor,
  };
}
