import { OnshapeError } from './errors';

/** Where dimensions and balloons go on a sheet. Pure geometry: nothing here talks to Onshape. */

export interface Point2 { x: number; y: number }
export interface Extent { min: Point2; max: Point2 }
export interface ViewLine {
  type: string; visible: boolean; uniqueId: string; deterministicId: string; geometryClass: string;
  data: { start?: number[]; end?: number[]; center?: number[]; axisDir?: number[]; radius?: number };
}
export type Snap = 'ModeStart' | 'ModeEnd';
/** An end of a drawn line. `x` and `y` are real mm from the bottom left corner of what the view shows. */
export interface Corner extends Point2 { coordinate: number[]; uniqueId: string; deterministicId: string; snap: Snap }
export interface ViewShape { corners: Corner[]; lines: ViewLine[]; width: number; height: number; onSheet: Extent; toSheet: (p: Point2) => Point2; project: (p: number[]) => Point2 }
export type Direction = 'horizontal' | 'vertical';
export type Side = 'top' | 'bottom' | 'left' | 'right';

const TEXT_HEIGHT = 3.5;
/** Room for one row of dimensions, and from the view to the first row. */
const ROW = 7;
const FIRST_ROW = 9;
const ROWS = 6;
export const BALLOON_RADIUS = 5.25;

export const overlaps = (a: Extent, b: Extent) => a.min.x < b.max.x && a.max.x > b.min.x && a.min.y < b.max.y && a.max.y > b.min.y;
const inside = (a: Extent, b: Extent) => a.min.x >= b.min.x && a.max.x <= b.max.x && a.min.y >= b.min.y && a.max.y <= b.max.y;
const round = (value: number) => Number(value.toFixed(2));

/** Points along a line, arc or circle, close enough together to measure how far it reaches. */
function outline({ data }: ViewLine): number[][] {
  const { start, end, center, axisDir, radius } = data;
  if (!center || !axisDir || !radius) return [start, end].filter((p): p is number[] => p !== undefined);
  const cross = (a: number[], b: number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
  const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const unit = (a: number[]) => { const l = Math.hypot(...a); return a.map((v) => v / l); };
  const u = unit(start ? start.map((v, i) => v - center[i]!) : cross(axisDir, Math.abs(axisDir[0]!) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const v = cross(axisDir, u);
  let sweep = 2 * Math.PI;
  if (start && end) {
    const to = end.map((value, i) => value - center[i]!);
    sweep = Math.atan2(dot(to, v), dot(to, u));
    if (sweep <= 0) sweep += 2 * Math.PI;
  }
  return Array.from({ length: 65 }, (_, i) => {
    const angle = (sweep * i) / 64;
    return center.map((c, k) => c + radius * (Math.cos(angle) * u[k]! + Math.sin(angle) * v[k]!));
  });
}

export function readView(name: string, bodies: ViewLine[], matrix: number[]): ViewShape {
  const [a, b, , dx, c, d, , dy] = matrix as [number, number, number, number, number, number, number, number];
  if (Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) throw new OnshapeError('not_supported', `View "${name}" is rotated on the sheet, which this tool cannot measure.`);
  const lines = bodies.filter((l) => l.visible && l.geometryClass === 'NORMAL');
  const reach = lines.flatMap(outline);
  if (reach.length === 0) throw new OnshapeError('validation', `View "${name}" shows no lines.`);
  const xs = reach.map((p) => p[0]!);
  const ys = reach.map((p) => p[1]!);
  const origin = { x: xs.reduce((m, v) => Math.min(m, v)), y: ys.reduce((m, v) => Math.min(m, v)) };
  const project = (p: number[]) => ({ x: round((p[0]! - origin.x) * 1000), y: round((p[1]! - origin.y) * 1000) });
  const toSheet = (p: Point2) => ({ x: (p.x / 1000 + origin.x) * a + dx, y: (p.y / 1000 + origin.y) * d + dy });
  const far = project([xs.reduce((m, v) => Math.max(m, v)), ys.reduce((m, v) => Math.max(m, v))]);
  const corners = lines.flatMap((l) => (['start', 'end'] as const).flatMap((at) => {
    const coordinate = l.data[at];
    return coordinate ? [{ ...project(coordinate), coordinate, uniqueId: l.uniqueId, deterministicId: l.deterministicId, snap: at === 'start' ? 'ModeStart' as const : 'ModeEnd' as const }] : [];
  }));
  return { corners, lines, width: far.x, height: far.y, onSheet: { min: toSheet({ x: 0, y: 0 }), max: toSheet(far) }, toSheet, project };
}

/** Values without those that are the same to a tenth of a millimetre. */
const distinct = (values: number[]) => [...values].sort((p, q) => p - q).filter((v, i, all) => i === 0 || v - all[i - 1]! > 0.1);

export function describeView(name: string, view: ViewShape): string {
  const list = (values: number[]) => (values.length > 40 ? `${values.slice(0, 20).join(', ')}, ... ${values.length - 40} more ..., ${values.slice(-20).join(', ')}` : values.join(', '));
  const across = view.lines.filter((l) => l.type === 'line' && l.data.start && l.data.end).map((l) => [view.project(l.data.start!), view.project(l.data.end!)] as const);
  const upright = distinct(across.filter(([p, q]) => Math.abs(p.x - q.x) < 0.05 && p.y !== q.y).map(([p]) => p.x));
  const level = distinct(across.filter(([p, q]) => Math.abs(p.y - q.y) < 0.05 && p.x !== q.x).map(([p]) => p.y));
  const holes = new Map<number, number>();
  for (const l of view.lines) if (l.type === 'circle' && l.data.radius) holes.set(round(l.data.radius * 2000), (holes.get(round(l.data.radius * 2000)) ?? 0) + 1);
  return [
    `${name}: ${view.width} wide, ${view.height} high. Positions in mm from its bottom left corner.`,
    `  Vertical lines at x: ${list(upright) || 'none'}`,
    `  Horizontal lines at y: ${list(level) || 'none'}`,
    ...(holes.size > 0 ? [`  Circles: ${[...holes].map(([size, n]) => `${n}x diameter ${size}`).join(', ')}`] : []),
  ].join('\n');
}

export interface DimensionRequest { direction: Direction; from?: number | [number, number]; to?: number | [number, number]; side?: Side }

/** The corner at a position. With only one number, the one closest to where the dimension will be. */
export function cornerAt(name: string, view: ViewShape, direction: Direction, at: number | [number, number], side: Side): Corner {
  const along = direction === 'horizontal' ? 'x' : 'y';
  const across = direction === 'horizontal' ? 'y' : 'x';
  const outwards = side === 'top' || side === 'right' ? -1 : 1;
  const [x, y] = Array.isArray(at) ? at : [];
  const miss = (c: Corner) => (Array.isArray(at) ? Math.hypot(c.x - x!, c.y - y!) : Math.abs(c[along] - at));
  const nearest = view.corners.reduce((m, c) => Math.min(m, miss(c)), Infinity);
  if (nearest > 1) {
    const near: Array<string | number> = Array.isArray(at)
      ? [...view.corners].sort((p, q) => miss(p) - miss(q)).slice(0, 5).map((c) => `[${c.x}, ${c.y}]`)
      : distinct(view.corners.map((c) => c[along])).sort((p, q) => Math.abs(p - at) - Math.abs(q - at)).slice(0, 6);
    throw new OnshapeError('validation', `${name} has no corner at ${along === 'x' || Array.isArray(at) ? '' : 'y '}${JSON.stringify(at)}. Closest: ${[...new Set(near)].join(', ')}. Nothing was changed.`);
  }
  return view.corners.filter((c) => miss(c) <= nearest + 0.05).sort((p, q) => outwards * (p[across] - q[across]))[0]!;
}

export interface PlacedDimension { from: Corner; to: Corner; side: Side; text: Point2; strip: Extent; length: number; start: number; end: number; free: boolean }

const textWidth = (length: number) => String(round(length)).length * TEXT_HEIGHT * 0.75;

/** The sheet area taken by the line of a dimension at `at`, and by its text: Onshape writes that above the line, or left of an upright one. */
export function lineStrip(direction: Direction, start: number, end: number, at: number): Extent {
  return direction === 'horizontal'
    ? { min: { x: start, y: at - 1 }, max: { x: end, y: at + TEXT_HEIGHT + 2 } }
    : { min: { x: at - TEXT_HEIGHT - 2, y: start }, max: { x: at + 1, y: end } };
}

function stripOf(direction: Direction, start: number, end: number, text: Point2, length: number): Extent {
  const half = textWidth(length) / 2 + 1;
  return direction === 'horizontal'
    ? lineStrip(direction, Math.min(start, text.x - half), Math.max(end, text.x + half), text.y)
    : lineStrip(direction, Math.min(start, text.y - half), Math.max(end, text.y + half), text.x);
}

/** Put a dimension beside the view, in the first row where it covers nothing. */
export function placeDimension(name: string, view: ViewShape, wanted: DimensionRequest, taken: Extent[], frame: Extent): PlacedDimension {
  const horizontal = wanted.direction === 'horizontal';
  const sides: Side[] = wanted.side ? [wanted.side] : horizontal ? ['top', 'bottom'] : ['left', 'right'];
  if (sides.some((s) => horizontal !== (s === 'top' || s === 'bottom'))) throw new OnshapeError('validation', `A ${wanted.direction} dimension goes at the ${horizontal ? 'top or bottom' : 'left or right'}, not the ${wanted.side}. Nothing was changed.`);
  let first: PlacedDimension | undefined;
  for (const side of sides) {
    const from = cornerAt(name, view, wanted.direction, wanted.from ?? 0, side);
    const to = cornerAt(name, view, wanted.direction, wanted.to ?? (horizontal ? view.width : view.height), side);
    const axis = horizontal ? 'x' : 'y';
    const length = round(Math.abs(to[axis] - from[axis]));
    if (length < 0.05) throw new OnshapeError('validation', `Both ends of this ${wanted.direction} dimension on ${name} are at ${from[axis]}. Nothing was changed.`);
    const [start, end] = [view.toSheet(from)[axis], view.toSheet(to)[axis]].sort((p, q) => p - q) as [number, number];
    // Too narrow for the text and two arrows: the text goes beside the far end.
    const room = textWidth(length) + 6;
    const middle = end - start >= room ? (start + end) / 2 : end + 4 + textWidth(length) / 2;
    for (let row = 0; row < ROWS; row++) {
      const away = FIRST_ROW + row * ROW;
      const at = { top: view.onSheet.max.y + away, bottom: view.onSheet.min.y - away, left: view.onSheet.min.x - away, right: view.onSheet.max.x + away }[side];
      const text = horizontal ? { x: middle, y: at } : { x: at, y: middle };
      const strip = stripOf(wanted.direction, start, end, text, length);
      const free = inside(strip, frame) && !taken.some((t) => overlaps(t, strip));
      const placed = { from, to, side, text, strip, length, start, end, free };
      if (free) return placed;
      first ??= placed;
    }
  }
  return first!;
}

/** `listed` are the parts of a subassembly that have a number of their own. */
export interface BomItem { item: string; name: string; occurrences: string[]; listed?: string[] }
export interface PlacedBalloon { item: string; name: string; line: ViewLine; coordinate: number[]; position: Point2; free: boolean }

/** Whether a line belongs to one of these parts, or to something inside it. */
export const within = (id: string, occurrences: string[]) => occurrences.some((o) => id === o || id.startsWith(`${o}.`));

const middleOf = (l: ViewLine) => l.data.start!.map((v, i) => (v + l.data.end![i]!) / 2);

function distanceTo(p: Point2, a: Point2, b: Point2): number {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const along = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy);
}

function crosses(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const turn = (p: Point2, q: Point2, r: Point2) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return turn(a, b, c) !== turn(a, b, d) && turn(c, d, a) !== turn(c, d, b);
}

interface Stroke { line: ViewLine; at: Point2; a: Point2; b: Point2; length: number }
/** The straight lines of a view, where they are on the sheet. */
const strokes = (view: ViewShape): Stroke[] => view.lines.filter((l) => l.type === 'line' && l.data.start && l.data.end).map((line) => {
  const [at, a, b] = [middleOf(line), line.data.start!, line.data.end!].map((p) => view.toSheet(view.project(p))) as [Point2, Point2, Point2];
  return { line, at, a, b, length: Math.hypot(a.x - b.x, a.y - b.y) };
});

/** Whether a part has lines on all four sides of a point, so that the point lies on it. */
function surrounds(lines: Stroke[], p: Point2): boolean {
  const sides = { left: false, right: false, below: false, above: false };
  for (const { a, b } of lines) {
    if ((a.y > p.y) !== (b.y > p.y)) sides[a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y) < p.x ? 'left' : 'right'] = true;
    if ((a.x > p.x) !== (b.x > p.x)) sides[a.y + ((p.x - a.x) * (b.y - a.y)) / (b.x - a.x) < p.y ? 'below' : 'above'] = true;
  }
  return Object.values(sides).every(Boolean);
}

/** A check whether something round on the sheet lies over the model. `parts` are the occurrences of single parts. */
export function modelCover(view: ViewShape, parts: string[]): (p: Point2, radius: number) => boolean {
  const lines = strokes(view);
  const perPart = parts.map((part) => lines.filter((l) => within(l.line.deterministicId, [part]))).filter((own) => own.length > 0);
  return (p, radius) => lines.some((l) => distanceTo(p, l.a, l.b) < radius) || perPart.some((own) => surrounds(own, p));
}

/** The parts of a list that are not themselves made of listed parts. */
export const singleParts = (items: BomItem[]) => items.filter((i) => !i.listed?.length).flatMap((i) => i.occurrences);

/** Positions around a box, pulled in where they would leave the frame. */
function ring(box: Extent, away: number, frame: Extent, margin: number): Point2[] {
  const min = { x: Math.max(box.min.x - away, frame.min.x + margin), y: Math.max(box.min.y - away, frame.min.y + margin) };
  const max = { x: Math.min(box.max.x + away, frame.max.x - margin), y: Math.min(box.max.y + away, frame.max.y - margin) };
  const steps = (from: number, to: number) => Array.from({ length: Math.max(1, Math.ceil(to - from)) + 1 }, (_, i) => Math.min(from + i, to));
  return [...steps(min.x, max.x).flatMap((x) => [{ x, y: min.y }, { x, y: max.y }]), ...steps(min.y, max.y).flatMap((y) => [{ x: min.x, y }, { x: max.x, y }])];
}

/** Point at each item with a balloon around the view, with short arrows that stay clear of the other balloons. `taken` must leave out the view itself. */
export function placeBalloons(view: ViewShape, items: BomItem[], taken: Extent[], frame: Extent, covers = modelCover(view, singleParts(items))): { placed: PlacedBalloon[]; missing: string[] } {
  const straight = strokes(view);
  const missing: string[] = [];
  const anchors = items.flatMap((item) => {
    const own = straight.filter((l) => within(l.line.deterministicId, item.occurrences) && !within(l.line.deterministicId, item.listed ?? []));
    if (own.length === 0) {
      // A subassembly of which every part has its own number needs no balloon.
      if (!item.listed?.length) missing.push(item.item);
      return [];
    }
    // Where parts touch, their lines coincide and an arrow would not show which one is meant.
    const others = straight.filter((l) => !own.includes(l));
    const clear = own.filter((l) => !others.some((o) => Math.hypot(o.at.x - l.at.x, o.at.y - l.at.y) < 1));
    const usable = clear.length > 0 ? clear : own;
    const longest = Math.max(...usable.map((l) => l.length));
    const good = usable.filter((l) => l.length >= Math.min(longest, Math.max(3, longest * 0.3)));
    // The outermost line gives the shortest arrow.
    const edge = (l: (typeof good)[number]) => Math.min(l.at.x - view.onSheet.min.x, view.onSheet.max.x - l.at.x);
    return [{ item, best: good.reduce((m, l) => (edge(l) < edge(m) ? l : m)) }];
  });
  const reach = BALLOON_RADIUS + 1;
  const box = (p: Point2): Extent => ({ min: { x: p.x - reach, y: p.y - reach }, max: { x: p.x + reach, y: p.y + reach } });
  const around = [12, 25].flatMap((away) => ring(view.onSheet, away, frame, reach + 1));
  const open = around.filter((p) => inside(box(p), frame) && !taken.some((t) => overlaps(t, box(p))) && !covers(p, reach));
  const placed: PlacedBalloon[] = [];
  const arrows: Array<[Point2, Point2]> = [];
  // Outermost parts first: they have the shortest arrows, and the others can go around them.
  const depth = (p: Point2) => Math.min(p.x - view.onSheet.min.x, view.onSheet.max.x - p.x, p.y - view.onSheet.min.y, view.onSheet.max.y - p.y);
  for (const { item, best } of [...anchors].sort((p, q) => depth(p.best.at) - depth(q.best.at))) {
    const options = open.filter((p) => placed.every((o) => Math.hypot(o.position.x - p.x, o.position.y - p.y) > 2 * reach && distanceTo(o.position, best.at, p) > reach) && arrows.every(([a, b]) => distanceTo(p, a, b) > reach));
    // An arrow that runs along its own line is hard to see.
    const along = (p: Point2) => Math.abs((p.x - best.at.x) * (best.b.x - best.a.x) + (p.y - best.at.y) * (best.b.y - best.a.y)) / (Math.hypot(p.x - best.at.x, p.y - best.at.y) * best.length || 1) > 0.9;
    const cost = (p: Point2) => Math.hypot(p.x - best.at.x, p.y - best.at.y) + (along(p) ? 30 : 0) + 30 * arrows.filter(([a, b]) => crosses(a, b, best.at, p)).length;
    const position = (options.length > 0 ? options : around).reduce((m, p) => (cost(p) < cost(m) ? p : m));
    placed.push({ item: item.item, name: item.name, line: best.line, coordinate: middleOf(best.line), position, free: options.length > 0 });
    arrows.push([best.at, position]);
  }
  return { placed, missing };
}
