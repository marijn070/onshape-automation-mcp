import { expect, test } from 'bun:test';
import { cornerAt, describeView, modelCover, overlaps, placeBalloons, placeDimension, readView, type Extent, type ViewLine } from '../src/drawing-layout';
import { alreadyThere, asDimensions, bomItems, isMisnumbered, takenAreas, viewNames, type BomTable } from '../src/tools/annotations';
import type { Sheet } from '../src/tools/drawings';

const line = (id: string, a: [number, number], b: [number, number], over: Partial<ViewLine> = {}): ViewLine => ({ type: 'line', visible: true, uniqueId: id, deterministicId: id, geometryClass: 'NORMAL', data: { start: [a[0] / 1000, a[1] / 1000, 0], end: [b[0] / 1000, b[1] / 1000, 0] }, ...over });
const box = (part: string, x: number, y: number, w: number, h: number) => [line(`${part}.a`, [x, y], [x + w, y]), line(`${part}.b`, [x + w, y], [x + w, y + h]), line(`${part}.c`, [x + w, y + h], [x, y + h]), line(`${part}.d`, [x, y + h], [x, y])];
// 1:10, so 100 mm on the model is 10 mm on paper; the model does not start at 0.
const matrix = [100, 0, 0, 100, 0, 100, 0, 100, 0, 0, 100, 0];
const cabinet = readView('Front', [...box('corpus', -300, 70, 600, 900), ...box('foot', -250, 0, 500, 70)], matrix);
const frame: Extent = { min: { x: 5, y: 5 }, max: { x: 415, y: 292 } };

test('positions count from the bottom left corner of what the view shows', () => {
  expect([cabinet.width, cabinet.height]).toEqual([600, 970]);
  expect(cabinet.onSheet.min.x).toBeCloseTo(70);
  expect(describeView('Front', cabinet)).toContain('Vertical lines at x: 0, 50, 550, 600');
  expect(describeView('Front', cabinet)).toContain('Horizontal lines at y: 0, 70, 970');
});
test('an arc counts as far as it bulges, and helper lines do not count', () => {
  const arc = line('arc', [0, 0], [0, 0], { type: 'circularArc', data: { center: [0, 0, 0], axisDir: [0, 0, 1], radius: 0.05, start: [0, -0.05, 0], end: [0, 0.05, 0] } });
  const view = readView('Top', [arc, line('explode', [0, 0], [900, 900], { geometryClass: 'EXPLODE_LINE' }), line('hidden', [0, 0], [900, 900], { visible: false })], matrix);
  expect([view.width, view.height]).toEqual([50, 100]);
});
test('a view that is turned on the sheet is refused instead of measured wrong', () => {
  expect(() => readView('Front', box('a', 0, 0, 10, 10), [0, 100, 0, 0, -100, 0, 0, 0, 0, 0, 100, 0])).toThrow('rotated');
});
test('without from and to a dimension gives the overall size', () => {
  const placed = placeDimension('Front', cabinet, { direction: 'horizontal' }, [], frame);
  expect([placed.length, placed.side, placed.free]).toEqual([600, 'top', true]);
  expect(placed.text.y).toBeGreaterThan(cabinet.onSheet.max.y);
  expect(placeDimension('Front', cabinet, { direction: 'vertical' }, [], frame).length).toBe(970);
});
test('one number picks the corner on the side of the dimension, two pick that corner', () => {
  expect(cornerAt('Front', cabinet, 'horizontal', 50, 'top').y).toBe(70);
  expect(cornerAt('Front', cabinet, 'horizontal', 50, 'bottom').y).toBe(0);
  expect(cornerAt('Front', cabinet, 'horizontal', [0, 970], 'bottom').y).toBe(970);
});
test('a position without a corner is refused, with the ones nearby', () => {
  expect(() => cornerAt('Front', cabinet, 'horizontal', 300, 'top')).toThrow('Closest: 50, 550');
  expect(() => placeDimension('Front', cabinet, { direction: 'vertical', from: 70, to: 70 }, [], frame)).toThrow('Both ends');
  expect(() => placeDimension('Front', cabinet, { direction: 'vertical', side: 'top' }, [], frame)).toThrow('left or right');
});
test('dimensions stack instead of covering each other, and say so when nothing is free', () => {
  const first = placeDimension('Front', cabinet, { direction: 'horizontal', side: 'top' }, [], frame);
  const second = placeDimension('Front', cabinet, { direction: 'horizontal', side: 'top' }, [first.strip], frame);
  expect(second.text.y).toBeGreaterThan(first.text.y);
  expect(overlaps(first.strip, second.strip)).toBe(false);
  expect(placeDimension('Front', cabinet, { direction: 'horizontal' }, [frame], frame).free).toBe(false);
});
test('the text of a short dimension goes beside it', () => {
  const placed = placeDimension('Front', cabinet, { direction: 'horizontal', from: 0, to: 50, side: 'bottom' }, [], frame);
  expect(placed.text.x).toBeGreaterThan(cabinet.toSheet(placed.to).x + 4);
});

const items = [{ item: '1', name: 'Corpus', occurrences: ['corpus'] }, { item: '2', name: 'Foot', occurrences: ['foot'] }, { item: '3', name: 'Lamp', occurrences: ['lamp'] }];
test('balloons point at their own part, keep apart, and hidden parts are named', () => {
  const { placed, missing } = placeBalloons(cabinet, items, [], frame);
  expect(missing).toEqual(['3']);
  expect(placed.map((p) => p.line.deterministicId.split('.')[0]).sort()).toEqual(['corpus', 'foot']);
  const [a, b] = placed.map((p) => p.position) as [{ x: number; y: number }, { x: number; y: number }];
  expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(11);
  expect(placed.every((p) => p.free)).toBe(true);
});
test('a balloon avoids lines that two parts share', () => {
  const touching = readView('Front', [...box('p', 0, 0, 100, 100), ...box('q', 100, 0, 100, 100)], matrix);
  const { placed } = placeBalloons(touching, [{ item: '1', name: 'p', occurrences: ['p'] }], [], frame);
  expect(placed[0]!.line.deterministicId).not.toBe('p.b');
});
test('part ids match whole, not by their first letters', () => {
  expect(placeBalloons(cabinet, [{ item: '1', name: 'x', occurrences: ['corp'] }], [], frame).missing).toEqual(['1']);
});

const table = (rows: string[][]): BomTable => ({ bomType: 'StructuredMultiLevel', reference: { elementId: 'e' }, position: { coordinate: [100, 50, 0] }, formatting: { fixedCorners: 'FixedCornerBottomRight', tableColumnWidth: [{ columnWidth: 40 }], tableRowHeight: [{ rowHeight: 10 }, { rowHeight: 10 }] }, cells: rows.flatMap(([item, name], row) => [{ row, propertyId: 'item', content: item! }, { row, propertyId: 'name', content: name! }]) });
const bom = { headers: [{ id: 'i', propertyName: 'item' }, { id: 'n', propertyName: 'name' }], rows: [['1', 'corpus'], ['1.1', 'panel'], ['2', 'foot']].map(([i, n]) => ({ relatedOccurrences: [n!], headerIdToValue: { i, n } })) };
test('a subassembly gets a balloon only for parts without a number of their own', () => {
  expect(bomItems(bom, table([['1', 'corpus'], ['1.1', 'panel'], ['2', 'foot']])).map((i) => i.listed)).toEqual([['panel'], [], []]);
  const numbers = (view: typeof cabinet) => placeBalloons(view, [{ item: '1', name: 'base', occurrences: ['base'], listed: ['base.bend'] }, { item: '1.1', name: 'bend', occurrences: ['base.bend'] }], [], frame);
  const bend = box('base.bend', 0, 0, 100, 100);
  expect(numbers(readView('Front', bend, matrix))).toMatchObject({ placed: [{ item: '1.1' }], missing: [] });
  expect(numbers(readView('Front', [...bend, ...box('base.steel', 300, 0, 100, 100)], matrix)).placed.map((p) => p.item).sort()).toEqual(['1', '1.1']);
});
test('a balloon covers the model on a line and on a face, not next to a part or between parts', () => {
  const covers = modelCover(readView('Front', [...box('p', 0, 0, 1000, 1000), ...box('q', 2000, 0, 1000, 1000)], matrix), ['p', 'q']);
  expect(covers({ x: 100, y: 150 }, 5)).toBe(true);
  expect(covers({ x: 150, y: 150 }, 5)).toBe(true);
  expect(covers({ x: 92, y: 150 }, 5)).toBe(false);
  expect(covers({ x: 250, y: 150 }, 5)).toBe(false);
});
test('a balloon is wrong when its part has another number now', () => {
  const now = [{ item: '1', name: 'base', occurrences: ['base'] }, { item: '1.1', name: 'bend', occurrences: ['base.bend'] }, { item: '2', name: 'side', occurrences: ['side'] }];
  const wrong = (contents: string, deterministicId?: string) => isMisnumbered({ contents, leaderPosition: { deterministicId } }, now);
  expect(wrong('1', 'side.a')).toBe(true);
  expect(wrong('9', 'side.a')).toBe(true);
  expect(wrong('2', 'side.a')).toBe(false);
  expect(wrong('1', 'base.bend.a')).toBe(false);
  expect(wrong('glue', 'side.a')).toBe(false);
  expect(wrong('1', 'unlisted.a')).toBe(false);
  expect(wrong('1')).toBe(false);
  expect(isMisnumbered({ contents: '2', isDangling: true }, now)).toBe(true);
  expect(isMisnumbered({ contents: 'glue', isDangling: true }, now)).toBe(false);
});
test('a dimension counts as present only in the same view, direction and place', () => {
  const existing: Sheet = { name: 'S', width: 420, height: 297, views: [], annotations: [{ type: 'Onshape::Dimension::LineToLine', lineToLineDimension: { measurement: 600, rotation: 180, edge1: { viewId: 'v' }, boundingBoxPoints: { min: { x: 70, y: 100 }, max: { x: 130, y: 120 } } } }] };
  const wanted = { length: 600, start: 70, end: 130 };
  expect(alreadyThere(existing, 'v', 'horizontal', wanted)).toBe(true);
  expect(alreadyThere(existing, 'w', 'horizontal', wanted)).toBe(false);
  expect(alreadyThere(existing, 'v', 'vertical', wanted)).toBe(false);
  expect(alreadyThere(existing, 'v', 'horizontal', { length: 600, start: 80, end: 140 })).toBe(false);
  expect(alreadyThere(existing, 'v', 'horizontal', { ...wanted, length: 580 })).toBe(false);
});
test('a parts list that no longer matches the assembly is refused', () => {
  expect(() => bomItems(bom, table([['1', 'corpus'], ['1.1', 'foot'], ['2', 'panel']]))).toThrow('Update the drawing first');
  expect(() => bomItems(bom, table([['1', 'corpus'], ['1.1', 'panel'], ['2', 'foot'], ['3', 'door']]))).toThrow('Update the drawing first');
});
test('tables, dimension lines and other views are kept clear, the space below a dimension is not', () => {
  const sheet: Sheet = { name: 'S', width: 420, height: 297, views: [{ name: 'Front', boundingBoxPoints: { min: { x: 0, y: 0 }, max: { x: 110, y: 110 } } }], annotations: [
    { type: 'Onshape::Table::BomTable', bomTable: table([]) },
    { type: 'Onshape::Dimension::PointToPoint', pointToPointDimension: { rotation: 0, boundingBoxPoints: { min: { x: 200, y: 100 }, max: { x: 300, y: 150 } }, textPosition: { coordinate: [250, 149, 0] } } },
    // Dragged far below what it measures, so its box is no clue to its direction.
    { type: 'Onshape::Dimension::PointToPoint', pointToPointDimension: { point1: { coordinate: [0.07, 0, 0] }, point2: { coordinate: [0.07, 0.07, 0] }, boundingBoxPoints: { min: { x: 116, y: 166 }, max: { x: 154, y: 256 } }, textPosition: { coordinate: [121.5, 170, 0] } } },
  ] };
  const taken = takenAreas(sheet);
  expect(taken).toContainEqual({ min: { x: 116, y: 166 }, max: { x: 122.5, y: 256 } });
  expect(taken).toContainEqual({ min: { x: 5, y: 5 }, max: { x: 105, y: 105 } });
  expect(taken).toContainEqual({ min: { x: 60, y: 50 }, max: { x: 100, y: 70 } });
  expect(taken).toContainEqual({ min: { x: 200, y: 148 }, max: { x: 300, y: 154.5 } });
  expect(takenAreas(sheet, sheet.views[0])).toHaveLength(3);
});
test('views with the same name can be told apart', () => {
  expect(viewNames([{ name: 'Top' }, { name: 'Front' }, { name: 'Top' }])).toEqual(['Top', 'Front', 'Top (2)']);
});
test('a dimension that is described wrongly names the field', () => {
  expect(() => asDimensions([{ view: 'Front', direction: 'up' }])).toThrow('dimensions[0].direction');
  expect(() => asDimensions([{ view: 'Front', direction: 'vertical', from: [1] }])).toThrow('dimensions[0].from');
  expect(() => asDimensions([])).toThrow('1 to 100');
});
