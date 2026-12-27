import { describe, expect, test } from 'bun:test';
import { isReport, parseShortcut } from '../src/shim';
import { asSteps, isSettled } from '../src/tools/input';

const parse = (steps: unknown) => asSteps(steps, parseShortcut);

describe('asSteps', () => {
  test('reads labels, positions, text and keys', () => {
    expect(parse([{ right_click: 'Part 1' }, { click: [10, 20] }, { scroll: [5, 6], amount: -240 }, { drag: [1, 2], to: 'Trash' }, { type: 'Door' }, { key: 'ctrl+a' }, { wait_for: 'Ready' }])).toEqual([
      { do: 'right_click', at: 'Part 1' },
      { do: 'click', at: { x: 10, y: 20 } },
      { do: 'scroll', at: { x: 5, y: 6 }, amount: -240 },
      { do: 'drag', at: { x: 1, y: 2 }, to: 'Trash' },
      { do: 'type', text: 'Door' },
      { do: 'key', text: 'ctrl+a' },
      { do: 'wait_for', text: 'Ready' },
    ]);
  });

  test('refuses the whole list when one step is wrong', () => {
    expect(() => parse([{ click: 'A' }, { klik: 'B' }])).toThrow('Step 2');
    expect(() => parse([{ click: 'A', key: 'Enter' }])).toThrow('exactly one');
    expect(() => parse([{ click: 'A', amount: 100 }])).toThrow('exactly one');
    expect(() => parse([{ click: 'A' }, { key: 'foo+z' }])).toThrow();
    expect(() => parse([{ click: [10] }])).toThrow('position');
    expect(() => parse([{ scroll: 'A' }])).toThrow('amount');
    expect(() => parse([{ drag: 'A' }])).toThrow('to');
    expect(() => parse([null])).toThrow('Step 1');
    expect(() => parse([])).toThrow('1 to 60');
  });
});

describe('isSettled', () => {
  test('waits for quiet, for loading and for the server', () => {
    expect(isSettled(1_000, 600, false, undefined)).toBe(true);
    expect(isSettled(1_000, 900, false, undefined)).toBe(false);
    expect(isSettled(1_000, 600, true, undefined)).toBe(false);
    expect(isSettled(1_000, 600, false, 500)).toBe(false);
  });

  test('stops waiting for an answer that never comes', () => {
    expect(isSettled(20_000, 600, false, 500)).toBe(true);
    expect(isSettled(20_000, 600, true, 500)).toBe(false);
  });
});

test('isReport recognises a message with several timestamps', () => {
  const binary = (text: string) => Buffer.from(text, 'latin1').toString('base64');
  expect(isReport(binary('\x01tab\x182026-01-02T03:04:05.678Z\x182026-01-02T03:04:06.000Z'), true)).toBe(true);
  expect(isReport(binary('\x01tab\x182026-01-02T03:04:05.678Z'), true)).toBe(false);
  expect(isReport('2026-01-02T03:04:05Z 2026-01-02T03:04:06Z', false)).toBe(true);
});
