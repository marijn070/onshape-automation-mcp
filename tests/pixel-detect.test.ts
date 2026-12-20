// Synthetic pixel-detection tests — the detector is exercised against checked-in fixture
// screenshots from previous live sessions, so the suite runs with no live browser.
//
// Ground truth: measured live on 2026-12-09 against the fixture images committed here.
// Tolerances are loose enough to survive PNG re-encodes but tight enough to catch a broken
// detector (meanColor ±2, bbox ±3, n ±30).

import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  detectEdgeHighlight,
  detectFaceHighlight,
  detectArrowhead,
  detectAngleLabel,
} from '../src/pixel-detect';

const FIXTURES = path.join(__dirname, 'fixtures');

function fixture(name: string): string {
  const p = path.join(FIXTURES, name);
  return fs.readFileSync(p, 'base64');
}

function expectBbox(r: { bbox?: [number, number, number, number] }, expected: [number, number, number, number], tag: string) {
  expect(r.found).toBe(true);
  expect(r.bbox).toBeDefined();
  const [x0, y0, x1, y1] = r.bbox!;
  const [ex0, ey0, ex1, ey1] = expected;
  expect(Math.abs(x0 - ex0), `${tag} bbox x0`).toBeLessThanOrEqual(3);
  expect(Math.abs(y0 - ey0), `${tag} bbox y0`).toBeLessThanOrEqual(3);
  expect(Math.abs(x1 - ex1), `${tag} bbox x1`).toBeLessThanOrEqual(3);
  expect(Math.abs(y1 - ey1), `${tag} bbox y1`).toBeLessThanOrEqual(3);
}

function expectMeanColor(r: { meanColor?: [number, number, number] }, expected: [number, number, number], tag: string) {
  expect(r.meanColor).toBeDefined();
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(r.meanColor![i] - expected[i]), `${tag} meanColor channel ${i}`).toBeLessThanOrEqual(2);
  }
}

describe('detectEdgeHighlight (fixture: chamfer hover/click)', () => {
  test('chamfer-hover → warm strip [594,338,701,401]', async () => {
    const r = await detectEdgeHighlight(fixture('chamfer-hover.png'));
    expectBbox(r, [594, 338, 701, 401], 'chamfer-hover');
    expectMeanColor(r, [231.4, 184.3, 130.3], 'chamfer-hover');
  });

  test('chamfer-clicked → warm strip [594,337,701,401] + saturated orange', async () => {
    const r = await detectEdgeHighlight(fixture('chamfer-clicked.png'));
    expectBbox(r, [594, 337, 701, 401], 'chamfer-clicked');
    expectMeanColor(r, [234.0, 163.8, 33.5], 'chamfer-clicked');
  });

  test('idle frame → found:false', async () => {
    const r = await detectEdgeHighlight(fixture('face-idle.png'));
    expect(r.found).toBe(false);
  });
});

describe('detectFaceHighlight (fixture: face hover/click)', () => {
  test('face-hover4 → warm region [580,345,687,409]', async () => {
    const r = await detectFaceHighlight(fixture('face-hover4.png'), 610, 362);
    expectBbox(r, [580, 345, 687, 409], 'face-hover4');
    expectMeanColor(r, [230.6, 185.4, 132.4], 'face-hover4');
  });

  test('face-clicked → saturated orange [577,338,701,410]', async () => {
    const r = await detectFaceHighlight(fixture('face-clicked.png'), 610, 362);
    expectBbox(r, [577, 338, 701, 410], 'face-clicked');
    expectMeanColor(r, [255.0, 169.0, 10.0], 'face-clicked');
  });

  test('idle frame → found:false', async () => {
    const r = await detectFaceHighlight(fixture('face-idle.png'), 600, 370);
    expect(r.found).toBe(false);
  });
});

describe('face vs edge distinction', () => {
  test('face hover is recognized in face mode (not only edge mode)', async () => {
    const r = await detectFaceHighlight(fixture('face-hover4.png'), 610, 362);
    expect(r.found).toBe(true);
    const [x0, y0, x1, y1] = r.bbox!;
    expect(x1 - x0).toBeGreaterThan(50);
    expect(y1 - y0).toBeGreaterThan(20);
  });
});

describe('detectArrowhead (fixture: circular-pattern frame)', () => {
  test('circular-pattern frame → hollow gray arrowhead [919.5,120.5]', async () => {
    const r = await detectArrowhead(fixture('circ-arrowhead.png'));
    expect(r.found).toBe(true);
    expect(Math.abs(r.x! - 919.5)).toBeLessThanOrEqual(2);
    expect(Math.abs(r.y! - 120.5)).toBeLessThanOrEqual(2);
  });

  test('angle-label frame → no arrowhead', async () => {
    const r = await detectArrowhead(fixture('circ-label.png'));
    expect(r.found).toBe(false);
  });
});

describe('detectAngleLabel (fixture: after arrowhead drag)', () => {
  test('angle-label frame → hollow ring [388.0,438.5]', async () => {
    const r = await detectAngleLabel(fixture('circ-label.png'));
    expect(r.found).toBe(true);
    expect(Math.abs(r.x! - 388.0)).toBeLessThanOrEqual(2);
    expect(Math.abs(r.y! - 438.5)).toBeLessThanOrEqual(2);
  });

  test('arrowhead frame → no angle label', async () => {
    const r = await detectAngleLabel(fixture('circ-arrowhead.png'));
    expect(r.found).toBe(false);
  });
});
