import { expect, test } from 'bun:test';
import { describe, describeInputs, encode, expand, isShown, type ConfigurationInput } from '../src/configuration';
import { asRows, describeProperties, findMaterial, findPart, refusals, shownValue, type Property } from '../src/tools/properties';

const list = (id: string, name: string, options: Array<[string, string]>, over: Partial<ConfigurationInput> = {}): ConfigurationInput => ({ btType: 'BTMConfigurationParameterEnum-105', parameterId: id, parameterName: name, isCosmetic: false, defaultValue: options[0]![0], options: options.map(([option, optionName]) => ({ option, optionName })), ...over });
const width = list('L1', 'Width', [['Default', 'Single'], ['Double', 'Double']]);
const height = list('L2', 'Height', [['Default', 'Bar'], ['Desk', 'Desk']]);
// Only offered for the double cabinet.
const light: ConfigurationInput = { btType: 'BTMConfigurationParameterBoolean-2550', parameterId: 'Light', parameterName: 'Light', isCosmetic: false, defaultValue: false, visibilityCondition: { btType: 'BTParameterVisibilityLogical-178', operation: 'OR', children: [{ btType: 'BTParameterVisibilityOnEqual-180', parameterId: 'L1', value: 'Double' }] } };
const depth: ConfigurationInput = { btType: 'BTMConfigurationParameterQuantity-1826', parameterId: 'Depth', parameterName: 'Depth', isCosmetic: false, rangeAndDefault: { defaultValue: 20, units: 'millimeter' } };
const inputs = [width, height, light, depth];

test('left out inputs take all values that are really offered', () => {
  const all = expand(inputs);
  expect(all).toHaveLength(6); // Single: 2 heights. Double: 2 heights, with and without light.
  expect(all.filter((c) => c.L1 === 'Default').every((c) => c.Light === 'false')).toBe(true);
  expect(all.every((c) => c.Depth === '20 millimeter')).toBe(true);
});
test('a value is found by the name people see before the id', () => {
  expect(expand(inputs, { width: 'Single', Height: 'Bar' })).toEqual([{ L1: 'Default', L2: 'Default', Light: 'false', Depth: '20 millimeter' }]);
  const swapped = list('X', 'X', [['a', 'b'], ['b', 'a']]);
  expect(expand([swapped], { X: 'a' })).toEqual([{ X: 'b' }]);
});
test('an input that is excluded from properties is not multiplied', () => {
  expect(expand([width, { ...height, isCosmetic: true }])).toHaveLength(2);
});
test('unknown inputs and options are refused with what there is', () => {
  expect(() => expand(inputs, { Colour: 'red' })).toThrow('Inputs: Width, Height, Light, Depth');
  expect(() => expand(inputs, { Width: 'Triple' })).toThrow('Options: Single, Double');
  expect(() => expand(inputs, { Light: 'yes' })).toThrow('Options: true, false');
});
test('a tab without inputs has one configuration', () => {
  expect(expand([])).toEqual([{}]);
  expect(encode({})).toBe('');
});
test('configurations are written the way Onshape does', () => {
  expect(encode({ Depth: '50 mm', Type: 'A/B;C' })).toBe('Depth=50+mm;Type=A%2FB%3BC');
});
test('hidden inputs and excluded inputs are left out of descriptions', () => {
  const [single] = expand(inputs, { Width: 'Single', Height: 'Bar' });
  expect(describe(inputs, single!)).toBe('Width=Single, Height=Bar, Depth=20 millimeter');
  expect(describeInputs([{ ...height, isCosmetic: true }, depth])).toBe('Height (Bar | Desk) [excluded from properties], Depth [any value, now read at 20 millimeter]');
});
test('rules for showing an input', () => {
  const is = (value: string) => ({ btType: 'BTParameterVisibilityOnEqual-180', parameterId: 'A', value });
  expect(isShown({ btType: 'BTParameterVisibilityLogical-178', operation: 'NOT', children: [is('1')] }, { A: '1' })).toBe(false);
  expect(isShown({ btType: 'BTParameterVisibilityLogical-178', operation: 'AND', children: [is('1'), is('2')] }, { A: '1' })).toBe(false);
  expect(isShown({ btType: 'BTParameterVisibilityAlwaysHidden-176' }, {})).toBe(false);
  expect(isShown({ btType: 'BTParameterVisibilityInRange-2980' }, {})).toBe(true);
});

const property = (name: string, value: unknown, valueType = 'STRING'): Property => ({ name, value, propertyId: name, editable: true, valueType });
const part = (name: string, number: string | null) => [property('Name', name), property('Part number', number), property('Description', null), property('Material', { displayName: 'MDF' }, 'OBJECT')];
const configurations = expand([width]);
const reads = [new Map([['A', part('Side', 'S-1')], ['B', part('Door', null)]]), new Map([['A', part('Side', 'S-2')]])];

test('what is the same everywhere is shown once, gaps and missing parts are named', () => {
  const text = describeProperties([width], configurations, reads);
  expect(text).toContain('Part A, everywhere: Name=Side, Description=EMPTY, Material=MDF');
  expect(text).toContain('  Width=Double: Part number=S-2');
  expect(text).toContain('Part number=EMPTY');
  expect(text).toContain('Does not exist in 1 of 2');
});
test('a part is found by id or by a name it has in some configuration', () => {
  expect(findPart(reads, 'Door', false)).toBe('B');
  expect(findPart(reads, 'A', false)).toBe('A');
  expect(findPart(reads, undefined, true)).toBe('');
  expect(() => findPart(reads, 'Lid', false)).toThrow('Parts: A Side, B Door');
  expect(() => findPart(reads, undefined, false)).toThrow('Name a part');
  expect(() => findPart(reads, 'Side', true)).toThrow('Leave out part');
});
test('a material brings its density along, and a misspelled one is refused with similar names', () => {
  const library = { displayName: 'Mine', propertyDefinitions: [{ name: 'DENS', type: 'REAL', units: 'kg/m^3' }], materials: [{ id: 'm1', displayName: 'MDF 18 mm', propertyValues: { DENS: '710' } }] };
  const found = findMaterial([library], 'mdf 18 mm');
  expect(found.libraryName).toBe('Mine');
  expect(found.properties).toEqual([expect.objectContaining({ name: 'DENS', value: '710', units: 'kg/m^3' })]);
  expect(shownValue(property('Material', found, 'OBJECT'))).toBe('MDF 18 mm');
  expect(() => findMaterial([library], 'MDF 19 mm')).toThrow('Similar: MDF 18 mm');
});
test('rows without anything to set are refused', () => {
  expect(() => asRows([{ part: 'A', properties: {} }])).toThrow('rows[0] needs properties');
  expect(() => asRows([{ properties: { Name: 5 } }])).toThrow('"Name" must be text');
});
test('a value that was already there is no refusal, a real one is', () => {
  const fine = { status: 'SUCCEEDED', properties: [{ status: 'SUCCEEDED', errorMessage: '' }] };
  expect(refusals({ status: 'NOTHING_TO_UPDATE', properties: [{ status: 'NOTHING_TO_UPDATE', errorMessage: '' }] })).toEqual([]);
  expect(refusals({ status: 'FAILED', items: [fine, { status: 'FAILED', properties: [{ status: 'FAILED', errorMessage: 'No material id' }] }] })).toEqual(['No material id']);
  expect(refusals({ status: 'FAILED' })).toEqual(['FAILED']);
});
