import { expect, test } from 'bun:test';
import { findParam, type Param } from '../src/page';
import { isFreeTab, parseShortcut } from '../src/shim';
import { describeBody, describeBox } from '../src/tools/analysis';
import { asArea, changedDimensions, describeSheet, emptyFields, hasConfiguration, isPartMarker, matchProperties, misplaced, readableConfiguration, type Sheet } from '../src/tools/drawings';

const note = (contents: string, x: number, y: number) => ({ type: 'Onshape::Note', note: { contents, isDangling: false, boundingBoxPoints: { min: { x, y }, max: { x: x + 10, y: y + 3 } } } });
const dimension = (value: string, isDangling: boolean) => ({ type: 'Onshape::Dimension::PointToPoint', pointToPointDimension: { displayedValue: value, isDangling, boundingBoxPoints: { min: { x: 10, y: 20 }, max: { x: 30, y: 40 } } } });
const sheet = (over: Partial<Sheet>): Sheet => ({ name: 'Sheet1', width: 420, height: 297, views: [], annotations: [], ...over });

test('only dimensions that lost their reference are reported, with value and place', () => {
  const text = describeSheet(sheet({ annotations: [dimension('50.00', true), dimension('80.00', false)] }), []);
  expect(text).toContain('2 dimensions and symbols');
  expect(text).toContain('BROKEN dimension "50.00" near 20, 30 mm');
  expect(text).not.toContain('80.00');
});
test('dimensions that measure nothing or silently changed are reported', () => {
  const measured = (logicalId: string, measurement: number) => ({ type: 'Onshape::Dimension::LineToLine', lineToLineDimension: { logicalId, measurement, displayedValue: measurement.toFixed(2) } });
  const [before, after] = [sheet({ annotations: [measured('a', 598), measured('b', 48), measured('c', 70)] }), sheet({ annotations: [measured('a', 0), measured('b', 2), measured('c', 70)] })];
  expect(describeSheet(after, [])).toContain('BROKEN dimension "0.00" (both ends are in the same place)');
  expect(changedDimensions(before, after)).toEqual(['48.00 -> 2.00']);
});
test('views are grouped by the model and configuration they show', () => {
  const reference = { elementId: 'e1', idTag: 'JLD', configuration: 'Hoogte=35+mm;Type=A%2FB' };
  const text = describeSheet(sheet({ views: [{ name: 'Front', reference }, { name: 'Top', reference }, { name: 'Side', errorState: { value: 3, description: 'Part not found' } }] }), [{ id: 'e1', name: 'Kast' }]);
  expect(text).toContain('Views Front, Top: Kast, part JLD [Hoogte=35 mm, Type=A/B]');
  expect(text).toContain('BROKEN VIEW Side: Part not found');
});
test('an empty sheet has no scale', () => {
  expect(describeSheet(sheet({ scale: { numerator: 0, denumerator: 1 } }), [])).not.toContain('scale');
});
test('empty title block fields are named after the label next to them', () => {
  expect(emptyFields(sheet({ annotations: [note('-Onderdeel:', 0, 50), note('{\\pxql;----}', 20, 50.5), note('{\\pxql;-Project:}', 0, 60), note('Kast', 20, 60)] }))).toEqual(['Onderdeel']);
  expect(emptyFields(sheet({ annotations: [note('----', 0, 50), note('----', 20, 50)] }))).toEqual(['unnamed field', 'unnamed field']);
});
test('a configuration that cannot be decoded is shown as it is', () => {
  expect(readableConfiguration('a=100%')).toBe('a=100%');
  expect(readableConfiguration('default')).toBe('default configuration');
});
test('properties are matched without looking at case, and unknown or locked ones are refused', () => {
  const properties = [{ name: 'Title 1', value: null, propertyId: 'p1', editable: true, valueType: 'STRING' }, { name: 'State', value: '0', propertyId: 'p2', editable: false, valueType: 'ENUM' }];
  expect(matchProperties(properties, { 'title 1': 'Kast' })).toEqual([{ propertyId: 'p1', name: 'Title 1', value: 'Kast' }]);
  expect(() => matchProperties(properties, { Titel: 'x' })).toThrow('Available: Title 1');
  expect(() => matchProperties(properties, { State: '1' })).toThrow('cannot be changed');
  expect(() => matchProperties(properties, { 'Title 1': 5 })).toThrow('must be text');
});
test('fields are found by id or by a label that is not ambiguous', () => {
  const p = (id: string, label: string): Param => ({ id, label, kind: 'text', value: '' });
  const params = [p('w', 'Width'), p('a', 'Side'), p('b', 'Side')];
  expect(findParam(params, 'Width').id).toBe('w');
  expect(findParam(params, 'a').id).toBe('a');
  expect(() => findParam(params, 'Side')).toThrow('use the id');
  expect(() => findParam(params, 'x')).toThrow('Width (w)');
});
test('a tab is never taken from a running server or from an unknown owner', () => {
  const running = (pid: number) => pid === 7;
  expect(isFreeTab('onshape-mcp-7', true, running)).toBe(false);
  expect(isFreeTab('onshape-mcp-8', false, running)).toBe(true);
  expect(isFreeTab('', false, running)).toBe(false);
  expect(isFreeTab('', true, running)).toBe(true);
  expect(isFreeTab('something else', true, running)).toBe(false);
});
test('shortcuts are translated to what the browser expects', () => {
  expect(parseShortcut('ctrl+z')).toEqual({ key: 'z', code: 'KeyZ', keyCode: 90, modifiers: 2 });
  expect(parseShortcut('ctrl+shift+Z').modifiers).toBe(10);
  expect(parseShortcut('escape')).toEqual({ key: 'Escape', code: 'Escape', keyCode: 27, modifiers: 0 });
  expect(parseShortcut('5').code).toBe('Digit5');
  for (const bad of ['meta+a', 'F99', '']) expect(() => parseShortcut(bad)).toThrow();
});
test('sizes are given in mm, and a mass only when there is a material', () => {
  expect(describeBox('Box', { lowX: -0.01, lowY: 0, lowZ: 0, highX: 0.07, highY: 0.04, highZ: 0.02 })).toBe('Box: 80 x 40 x 20 mm (X -10 to 70, Y 0 to 40, Z 0 to 20)');
  const part = { name: 'Box', partId: 'J', bodyType: 'solid' };
  expect(describeBody(part, { volume: [6.4e-5], periphery: [0.0112], mass: [0], centroid: [0, 0, 0], hasMass: false })).toBe('Box (solid): volume 64 cm3, surface 112 cm2, mass unknown, no material set');
  expect(describeBody(part, { volume: [6.4e-5], periphery: [0.0112], mass: [0.5], centroid: [0.04, 0.02, 0.01], hasMass: true })).toContain('0.5 kg, centre of mass 40, 20, 10 mm');
});

const line = (x1: number, y1: number, x2: number, y2: number) => ({ type: 'Onshape::Line', line: { startPoint: { coordinate: [x1, y1, 0] }, endPoint: { coordinate: [x2, y2, 0] } } });
const border = [line(5, 5, 415, 5), line(415, 289, 5, 289), line(5, 5, 5, 289), line(415, 5, 415, 289)];
// A drawn view of 40 x 20 mm, reported by Onshape with its 5% margin.
const view = (name: string, x: number, y: number) => ({ name, boundingBoxPoints: { min: { x: x - 2, y: y - 2 }, max: { x: x + 42, y: y + 22 } } });

test('views outside the frame or over the title block are reported', () => {
  const titleBlock = { boundingBoxPoints: { min: { x: 343, y: 5 }, max: { x: 415, y: 82 } } };
  expect(misplaced(sheet({ titleBlock, annotations: border, views: [view('Fits', 5, 267), view('Left', -5, 100), view('Corner', 385, 275), view('Block', 350, 50), view('Above', 350, 82)] }))).toEqual([
    'view Left sticks out of the frame, 10 mm at the left',
    'view Corner sticks out of the frame, 10 mm at the right and 6 mm at the top',
    'view Block overlaps the title block',
  ]);
});
test('without a border the edge of the paper counts, and dimensions are checked too', () => {
  expect(misplaced(sheet({ views: [view('Edge', 0, 0)], annotations: [dimension('50.00', false)] }))).toEqual([]);
  const outside = { type: 'Onshape::Dimension::PointToPoint', d: { displayedValue: '12.00', boundingBoxPoints: { min: { x: 100, y: 290 }, max: { x: 120, y: 300 } } } };
  expect(misplaced(sheet({ annotations: [outside] }))).toEqual(['dimension "12.00" sticks out of the frame, 3 mm at the top']);
});
test('the same model is told apart by its whole configuration values', () => {
  const marker = 'Wt-tv-c xenon-reference-version versionStyle-0123456789abcdef01234567-JLD-false-Hoogte_3D25_2E5_2Bmm_3BList_Adzm9uzzzaYPhz_3DDefault';
  expect(hasConfiguration(marker, 'Hoogte=25.5 mm')).toBe(true);
  expect(hasConfiguration(marker, 'Hoogte=25.5 mm, List_Adzm9uzzzaYPhz=Default')).toBe(true);
  expect(hasConfiguration(marker, 'Hoogte=2')).toBe(false);
  expect(hasConfiguration(marker, 'default configuration')).toBe(false);
  expect(hasConfiguration('versionStyle-89abcdef0123456789abcdef-false-default', 'default configuration')).toBe(true);
});
test('an area must lie on the sheet', () => {
  const a3 = { width: 420, height: 297, unit: 'mm' as const };
  expect(asArea(undefined, a3)).toEqual({ x: 0, y: 0, width: 420, height: 297 });
  expect(asArea([1, 1, 2, 2], { width: 17, height: 11, unit: 'inch' })).toEqual({ x: 1, y: 1, width: 2, height: 2 });
  expect(asArea([340, 5, 80, 30], a3)).toEqual({ x: 340, y: 5, width: 80, height: 30 });
  for (const bad of [[400, 0, 50, 50], [0, 0, 1, 1], [0, 0, 10], 'x', [-1, 0, 10, 10]]) expect(() => asArea(bad, a3)).toThrow();
});

test('an assembly from another document is not taken for a part', () => {
  const tab = '0123456789abcdef01234567';
  const version = '89abcdef0123456789abcdef';
  expect(isPartMarker(`versionStyle-${tab}-false-default`)).toBe(false);
  expect(isPartMarker(`versionStyle-${tab}-${version}-false-default`)).toBe(false);
  expect(isPartMarker(`versionStyle-${tab}-JLD-false-Hoogte_3D70_2Bmm`)).toBe(true);
  expect(isPartMarker(`versionStyle-${tab}-${version}-JLD-false-default`)).toBe(true);
});
