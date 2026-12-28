import { OnshapeError } from '../errors';
import { asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { describeView, lineStrip, placeBalloons, modelCover, placeDimension, readView, singleParts, within, type BomItem, type Corner, type DimensionRequest, type Direction, type Extent, type PlacedDimension, type Point2, type Side, type ViewLine, type ViewShape } from '../drawing-layout';
import { pageApi, sleep, type Shim, type Tab } from '../page';
import { bodyOf, brokenBecause, exportSheets, findDrawing, frameOf, misplaced, plainText, TAB, viewMargin, type Annotation, type Reference, type Sheet, type View } from './drawings';

const FORMAT = '2021-01-01';
const DIRECTIONS: Direction[] = ['horizontal', 'vertical'];
const SIDES: Side[] = ['top', 'bottom', 'left', 'right'];

interface TableCell { row: number; propertyId?: string; content: string; isContentOverridden?: boolean }
export interface BomTable {
  bomType: string; reference: Reference; cells: TableCell[]; position: { coordinate: number[] };
  formatting: { fixedCorners: string; tableColumnWidth: Array<{ columnWidth: number }>; tableRowHeight: Array<{ rowHeight: number }> };
}
interface Bom { headers: Array<{ id: string; propertyName: string }>; rows: Array<{ relatedOccurrences?: string[]; headerIdToValue: Record<string, unknown> }> }
interface Dimension { displayedValue?: string; measurement?: number; isDangling?: boolean; rotation?: number; boundingBoxPoints?: Extent; textPosition?: { coordinate: number[] }; point1?: { coordinate: number[] }; point2?: { coordinate: number[] } }
interface Callout { logicalId?: string; isDangling?: boolean; contents?: string; position?: { coordinate: number[] }; boundingBoxPoints?: Extent; leaderPosition?: { viewId?: string; deterministicId?: string } }

/** Send changes to a drawing and wait until Onshape made them. Returns the ids of what was created. */
async function modifyDrawing(shim: Shim, tab: Tab, request: Record<string, unknown>): Promise<string[]> {
  const job = await pageApi<{ id: string }>(shim, `/api/v6/drawings/${tab.path}/modify`, { description: 'onshape-automation-mcp', jsonRequests: [{ formatVersion: FORMAT, ...request }] });
  for (let attempt = 0; attempt < 240; attempt++) {
    await sleep(250);
    const state = await pageApi<{ requestState: string; output?: string }>(shim, `/api/v6/drawings/modify/status/${job.id}`);
    if (state.requestState === 'ACTIVE') continue;
    // A request can be "done" while nothing in it worked: the real outcome is in the output.
    const output = JSON.parse(state.output || '{}') as { status?: string; errorDescription?: string; results?: Array<{ status: string; logicalId?: string; errorDescription?: string }> };
    const results = output.results ?? [];
    const failed = results.filter((r) => r.status !== 'OK');
    if (state.requestState !== 'DONE' || output.status !== 'OK' || failed.length > 0) {
      const reasons = [...new Set(failed.map((r) => r.errorDescription ?? 'no reason given'))].join('; ') || output.errorDescription || state.requestState;
      throw new OnshapeError('api', `Onshape refused ${failed.length || 'all'} of the changes: ${reasons}. ${results.length - failed.length} were made; check with get_drawing.`);
    }
    return results.flatMap((r) => (r.logicalId ? [r.logicalId] : []));
  }
  throw new OnshapeError('timeout', 'Onshape did not finish changing the drawing within a minute. Check with get_drawing before trying again.');
}

/** View names on a sheet, with a number behind the ones that occur more than once. */
export function viewNames(views: Pick<View, 'name'>[]): string[] {
  return views.map((v, i) => {
    const before = views.slice(0, i).filter((o) => o.name === v.name).length;
    return before === 0 ? v.name : `${v.name} (${before + 1})`;
  });
}

function findSheet(sheets: Sheet[], name: string): Sheet {
  const sheet = sheets.find((s) => s.name === name);
  if (!sheet) throw new OnshapeError('validation', `No sheet "${name}". Sheets: ${sheets.map((s) => s.name).join(', ')}`);
  return sheet;
}

async function loadViews(shim: Shim, tab: Tab, sheet: Sheet, wanted: string[]): Promise<Map<string, { view: View; shape: ViewShape }>> {
  const names = viewNames(sheet.views);
  const unique = [...new Set(wanted)];
  const unknown = unique.filter((n) => !names.includes(n));
  if (unknown.length > 0) throw new OnshapeError('validation', `No view "${unknown.join('", "')}" on ${sheet.name}. Views: ${names.join(', ') || 'none'}`);
  const loaded = await Promise.all(unique.map(async (name) => {
    const view = sheet.views[names.indexOf(name)]!;
    const { bodyData } = await pageApi<{ bodyData: ViewLine[] }>(shim, `/api/v8/drawings/${tab.path}/views/${view.viewId}/jsongeometry`);
    return [name, { view, shape: readView(name, bodyData, view.viewToPaperMatrix!.items) }] as const;
  }));
  return new Map(loaded);
}

function tableBox(table: BomTable): Extent {
  const [x, y] = table.position.coordinate as [number, number];
  const width = table.formatting.tableColumnWidth.reduce((sum, c) => sum + c.columnWidth, 0);
  const height = table.formatting.tableRowHeight.reduce((sum, r) => sum + r.rowHeight, 0);
  const left = /Right$/.test(table.formatting.fixedCorners) ? x - width : x;
  const bottom = /Bottom/.test(table.formatting.fixedCorners) ? y : y - height;
  return { min: { x: left, y: bottom }, max: { x: left + width, y: bottom + height } };
}

/** The line and text of a dimension, without the space between its extension lines. */
function dimensionBox({ boundingBoxPoints: box, textPosition, rotation, point1, point2 }: Dimension): Extent[] {
  if (!box || !textPosition) return [];
  const [x, y] = textPosition.coordinate as [number, number];
  // Without a rotation, a dimension between two points runs straight from one to the other.
  const run = (axis: 0 | 1) => Math.abs((point2?.coordinate[axis] ?? 0) - (point1?.coordinate[axis] ?? 0));
  const level = rotation === undefined ? run(0) >= run(1) : Math.abs(Math.sin((rotation * Math.PI) / 180)) < 0.5;
  return [level ? lineStrip('horizontal', box.min.x, box.max.x, y) : lineStrip('vertical', box.min.y, box.max.y, x)];
}

/** Whether a sheet already has this dimension: same view and direction, between the same two places. */
export function alreadyThere(sheet: Sheet, viewId: string, direction: Direction, wanted: Pick<PlacedDimension, 'length' | 'start' | 'end'>): boolean {
  return sheet.annotations.some((a) => {
    if (!a.type.startsWith('Onshape::Dimension')) return false;
    const { measurement, isDangling, rotation, boundingBoxPoints: box } = bodyOf(a) as Dimension;
    if (measurement === undefined || isDangling || rotation === undefined || !box || Math.abs(measurement - wanted.length) > 0.05 || !JSON.stringify(a).includes(`"viewId":"${viewId}"`)) return false;
    const level = Math.abs(Math.sin((rotation * Math.PI) / 180));
    if (direction === 'horizontal' ? level > 0.01 : level < 0.99) return false;
    // The box also holds the text, which can lie beyond the ends of a narrow dimension.
    const axis = direction === 'horizontal' ? 'x' : 'y';
    return box.min[axis] < wanted.start + 0.5 && box.max[axis] > wanted.end - 0.5;
  });
}

/** Everything on a sheet that a new dimension or balloon should not cover. */
export function takenAreas(sheet: Sheet, except?: View): Extent[] {
  const views = sheet.views.flatMap((view) => {
    const b = view.boundingBoxPoints;
    if (!b || view === except) return [];
    const m = viewMargin(b);
    return [{ min: { x: b.min.x + m, y: b.min.y + m }, max: { x: b.max.x - m, y: b.max.y - m } }];
  });
  const marks = sheet.annotations.flatMap((a) => {
    if (a.type === 'Onshape::Table::BomTable') return [tableBox(a.bomTable as BomTable)];
    if (a.type.startsWith('Onshape::Dimension')) return dimensionBox(bodyOf(a) as Dimension);
    const box = bodyOf(a).boundingBoxPoints;
    return box && !/Line$|Circle$|Arc$|Centermark/.test(a.type) ? [box] : [];
  });
  const block = sheet.titleBlock?.boundingBoxPoints;
  return [...views, ...marks, ...(block ? [block] : [])];
}

const onSheet = (p: Point2) => ({ type: 'Onshape::Reference::Point', coordinate: [p.x, p.y, 0] });

function dimensionAnnotation(placed: PlacedDimension, direction: Direction, viewId: string): Annotation {
  const end = (c: Corner) => ({ type: 'Onshape::Reference::Point', viewId, uniqueId: c.uniqueId, deterministicId: c.deterministicId, coordinate: c.coordinate, snapPointType: c.snap });
  // Without a rotation Onshape measures the straight distance between the two corners.
  return { type: 'Onshape::Dimension::PointToPoint', pointToPointDimension: { point1: end(placed.from), point2: end(placed.to), rotation: direction === 'horizontal' ? 0 : 90, textPosition: onSheet(placed.text) } };
}

function asPosition(value: unknown, name: string): number | [number, number] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return asNumber(value, name);
  if (value.length !== 2) throw new OnshapeError('validation', `${name} must be a number or [x, y]`);
  return [asNumber(value[0], `${name}[0]`), asNumber(value[1], `${name}[1]`)];
}

export function asDimensions(value: unknown): Array<DimensionRequest & { view: string }> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) throw new OnshapeError('validation', 'dimensions must be a list of 1 to 100 dimensions');
  return value.map((raw: Record<string, unknown>, i) => {
    const name = `dimensions[${i}]`;
    if (typeof raw !== 'object' || raw === null) throw new OnshapeError('validation', `${name} must be an object`);
    const oneOf = <T extends string>(v: unknown, field: string, all: T[]) => {
      if (!all.includes(v as T)) throw new OnshapeError('validation', `${name}.${field} must be one of: ${all.join(', ')}`);
      return v as T;
    };
    return {
      view: asString(raw.view, `${name}.view`),
      direction: oneOf(raw.direction, 'direction', DIRECTIONS),
      from: asPosition(raw.from, `${name}.from`),
      to: asPosition(raw.to, `${name}.to`),
      side: raw.side === undefined ? undefined : oneOf(raw.side, 'side', SIDES),
    };
  });
}

/** The numbered parts of a parts list, checked against the table that is on the drawing. */
export function bomItems(bom: Bom, table: BomTable): BomItem[] {
  const value = (row: Bom['rows'][number], property: string) => String(row.headerIdToValue[bom.headers.find((h) => h.propertyName === property)?.id ?? ''] ?? '');
  const cell = (row: number, property: string) => table.cells.find((c) => c.row === row && c.propertyId === property);
  const tableRow = new Map(table.cells.filter((c) => c.propertyId === 'item').map((c) => [c.content, c.row]));
  const listed = bom.rows.filter((r) => tableRow.has(value(r, 'item')));
  const stale = listed.filter((r) => ['partNumber', 'name'].some((property) => {
    const shown = cell(tableRow.get(value(r, 'item'))!, property);
    return shown !== undefined && !shown.isContentOverridden && shown.content.trim() !== value(r, property).trim();
  }));
  if (listed.length !== tableRow.size || stale.length > 0) throw new OnshapeError('validation', 'The parts list on the drawing differs from the one of the assembly. Update the drawing first, then add the balloons. Nothing was changed.');
  return listed.map((r) => {
    const item = value(r, 'item');
    return {
      item, name: value(r, 'name') || value(r, 'partNumber'), occurrences: r.relatedOccurrences ?? [],
      listed: listed.filter((o) => value(o, 'item').startsWith(`${item}.`)).flatMap((o) => o.relatedOccurrences ?? []),
    };
  });
}

async function readBom(shim: Shim, tab: Tab, sheets: Sheet[], sheet: Sheet, view: View): Promise<BomItem[]> {
  const tables = [sheet, ...sheets.filter((s) => s !== sheet)].flatMap((s) => s.annotations.filter((a) => a.type === 'Onshape::Table::BomTable').map((a) => a.bomTable as BomTable));
  const table = tables.find((t) => t.reference.elementId === view.reference?.elementId && (t.reference.versionId ?? '') === (view.reference?.versionId ?? ''));
  if (!table) throw new OnshapeError('validation', `This drawing has no parts list of the assembly and version that this view shows. Nothing was changed.`);
  const { documentId, versionId, elementId, configuration } = table.reference;
  const [, , kind, workspace] = tab.path.split('/');
  const where = versionId ? `v/${versionId}` : `${kind}/${workspace}`;
  const multiLevel = table.bomType === 'StructuredMultiLevel';
  const query = `indented=${table.bomType !== 'Flattened'}&multiLevel=${multiLevel}&generateIfAbsent=true&configuration=${encodeURIComponent(configuration || 'default')}`;
  return bomItems(await pageApi<Bom>(shim, `/api/v10/assemblies/d/${documentId}/${where}/e/${elementId}/bom?${query}`), table);
}

/** Whether a balloon lost its part, or points at one that now has another number, as after a change of configuration. */
export function isMisnumbered({ contents, isDangling, leaderPosition }: Callout, items: BomItem[]): boolean {
  const number = plainText(contents ?? '');
  if (!/^\d+(\.\d+)*$/.test(number)) return false;
  if (isDangling) return true;
  const part = leaderPosition?.deterministicId;
  if (!part) return false;
  return items.some((i) => within(part, i.occurrences)) && !within(part, items.find((i) => i.item === number)?.occurrences ?? []);
}

function balloonAnnotation(contents: string, position: Point2, viewId: string, line: ViewLine, coordinate: number[]): Annotation {
  return {
    type: 'Onshape::Callout',
    callout: {
      contents, borderShape: 'Circle', borderSize: 2, textHeight: 3.5, position: onSheet(position),
      leaderPosition: { type: 'Onshape::Reference::Point', viewId, uniqueId: line.uniqueId, deterministicId: line.deterministicId, coordinate, snapPointType: 'ModeMid' },
    },
  };
}

const problems = (sheet: Sheet | undefined) => (sheet ? misplaced(sheet).map((p) => `\nMISPLACED ${p}`).join('') : '');
const crowded = (names: string[]) => (names.length > 0 ? `\nNo free place found, so these may cover something: ${names.join(', ')}. Check with a screenshot.` : '');

export function makeAnnotationTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const write = <T,>(fn: () => Promise<T>) => schedule(fn, { kind: 'write', spacingMs: 300 });
  const SHEET = { type: 'string' };
  return [
    {
      name: 'get_drawing_view',
      description: 'Real size of views on a sheet and the positions of their lines, to choose the from and to of add_dimensions. Works without opening the drawing.',
      inputSchema: { type: 'object', properties: { tab: TAB, sheet: SHEET, views: { type: 'array', items: { type: 'string' }, description: 'View names, as get_drawing shows them. Default: all. The second of two views named "Top" is "Top (2)".' } }, required: ['sheet'] },
      handler: async (args) => write(async () => {
        const { tab } = await findDrawing(shim, args.tab);
        const sheet = findSheet(await exportSheets(shim, tab), asString(args.sheet, 'sheet'));
        if (args.views !== undefined && !Array.isArray(args.views)) throw new OnshapeError('validation', 'views must be a list of names');
        const wanted = args.views === undefined ? viewNames(sheet.views) : (args.views as unknown[]).map((v, i) => asString(v, `views[${i}]`));
        const views = await loadViews(shim, tab, sheet, wanted);
        return [...views].map(([name, { shape }]) => describeView(name, shape)).join('\n') || `${sheet.name} has no views.`;
      }),
    },
    {
      name: 'add_dimensions',
      description: 'Place horizontal and vertical dimensions on a sheet, all in one call. They are attached to the model and put beside the view where there is room. Ones that are already there are skipped. Works without opening the drawing.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB,
          sheet: SHEET,
          dimensions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                view: { type: 'string' },
                direction: { type: 'string', enum: DIRECTIONS },
                from: { description: 'Position in mm as in get_drawing_view: x for horizontal, y for vertical, or [x, y] for one exact corner. Default: the left or bottom edge.' },
                to: { description: 'Same. Default: the right or top edge, so leaving out both gives the overall size.' },
                side: { type: 'string', enum: SIDES, description: 'Side of the view. Default: where there is room.' },
              },
              required: ['view', 'direction'],
            },
          },
        },
        required: ['sheet', 'dimensions'],
      },
      handler: async (args) => write(async () => {
        const wanted = asDimensions(args.dimensions);
        const { tab } = await findDrawing(shim, args.tab);
        const name = asString(args.sheet, 'sheet');
        const sheet = findSheet(await exportSheets(shim, tab), name);
        const views = await loadViews(shim, tab, sheet, wanted.map((d) => d.view));
        const [taken, frame] = [takenAreas(sheet), frameOf(sheet)];
        const size = (d: (typeof wanted)[number]) => {
          const { shape } = views.get(d.view)!;
          const along = (p: number | [number, number]) => (Array.isArray(p) ? p[d.direction === 'horizontal' ? 0 : 1] : p);
          return Math.abs(along(d.to ?? (d.direction === 'horizontal' ? shape.width : shape.height)) - along(d.from ?? 0));
        };
        // Short ones first, so that they end up closest to the view and lines do not cross.
        const present: string[] = [];
        const placed = [...wanted].sort((a, b) => size(a) - size(b)).flatMap((d) => {
          const { view, shape } = views.get(d.view)!;
          const result = placeDimension(d.view, shape, d, taken, frame);
          if (alreadyThere(sheet, view.viewId!, d.direction, result)) { present.push(`${d.view} ${d.direction} ${result.length}`); return []; }
          taken.push(result.strip);
          return [{ ...result, label: `${d.view} ${d.direction} ${result.length} (${result.side})`, annotation: dimensionAnnotation(result, d.direction, view.viewId!) }];
        });
        const skipped = present.length > 0 ? `\nAlready there, so not placed again: ${present.join(', ')}.` : '';
        if (placed.length === 0) return `No dimensions to add on ${name}.${skipped}`;
        const ids = await modifyDrawing(shim, tab, { messageName: 'onshapeCreateAnnotations', annotations: placed.map((p) => p.annotation) });
        const after = (await exportSheets(shim, tab)).find((s) => s.name === name);
        const made = new Map((after?.annotations ?? []).map(bodyOf).map((b) => [b.logicalId, b]));
        const wrong = placed.flatMap((p, i) => {
          const shown = made.get(ids[i]);
          const value = (shown as { measurement?: number } | undefined)?.measurement;
          return value === undefined || shown?.isDangling || Math.abs(value - p.length) > 0.05 ? [`${p.label} shows ${shown?.displayedValue ?? 'nothing'}`] : [];
        });
        return `Placed ${ids.length} dimensions on ${name}: ${placed.map((p) => p.label).join(', ')}.${skipped}${wrong.length > 0 ? `\nWRONG ${wrong.join(', ')}` : ''}${crowded(placed.filter((p) => !p.free).map((p) => p.label))}${problems(after)}`;
      }),
    },
    {
      name: 'add_balloons',
      description: 'Give the parts in an assembly view a balloon with their number from the parts list on the drawing. Parts that already have one in that view are skipped, and balloons that lost their part, have an old number or cover the model are placed again. Use it after a change of configuration too. Works without opening the drawing.',
      inputSchema: {
        type: 'object',
        properties: { tab: TAB, sheet: SHEET, view: { type: 'string', description: 'For example "Isometric"' }, items: { type: 'array', items: { type: 'string' }, description: 'Only these numbers, e.g. ["1.1", "3"]. Default: all parts.' } },
        required: ['sheet', 'view'],
      },
      handler: async (args) => write(async () => {
        const [name, viewName] = [asString(args.sheet, 'sheet'), asString(args.view, 'view')];
        if (args.items !== undefined && !Array.isArray(args.items)) throw new OnshapeError('validation', 'items must be a list of numbers from the parts list');
        const only = (args.items as unknown[] | undefined)?.map(String);
        const { tab } = await findDrawing(shim, args.tab);
        const sheets = await exportSheets(shim, tab);
        const sheet = findSheet(sheets, name);
        const { view, shape } = (await loadViews(shim, tab, sheet, [viewName])).get(viewName)!;
        const all = await readBom(shim, tab, sheets, sheet, view);
        const unknown = only?.filter((i) => !all.some((a) => a.item === i)) ?? [];
        if (unknown.length > 0) throw new OnshapeError('validation', `Not in the parts list: ${unknown.join(', ')}. It has: ${all.map((a) => `${a.item} ${a.name}`).join(', ')}. Nothing was changed.`);
        const number = (c: Callout) => plainText(c.contents ?? '');
        const balloons = sheet.annotations.filter((a) => a.type === 'Onshape::Callout').map((a) => a.callout as Callout).filter((c) => c.leaderPosition?.viewId === view.viewId);
        const wrong = balloons.filter((c) => c.logicalId && (only === undefined || only.includes(number(c))) && isMisnumbered(c, all));
        const covers = modelCover(shape, singleParts(all));
        // The model can grow over a balloon, as the balloon stays where it was.
        const covering = balloons.filter((c) => {
          const [box, at] = [c.boundingBoxPoints, c.position?.coordinate];
          if (!c.logicalId || !box || !at || wrong.includes(c) || (only !== undefined && !only.includes(number(c))) || !all.some((i) => i.item === number(c))) return false;
          return covers({ x: at[0]!, y: at[1]! }, (box.max.x - box.min.x) / 2);
        });
        // Of several balloons with one number, only the user knows which part each is for.
        const movable = covering.filter((c) => balloons.filter((o) => number(o) === number(c)).length === 1);
        const old = [...wrong, ...movable];
        const present = new Set(balloons.filter((c) => !old.includes(c)).map(number));
        const rest = { ...sheet, annotations: sheet.annotations.filter((a) => !old.includes(a.callout as Callout)) };
        const { placed, missing } = placeBalloons(shape, all.filter((i) => (only === undefined || only.includes(i.item)) && !present.has(i.item)), takenAreas(rest, view), frameOf(sheet), covers);
        const hidden = missing.length > 0 ? `\nNot visible in this view: ${missing.join(', ')}.` : '';
        if (placed.length === 0 && old.length === 0 && covering.length === 0) return `No balloons to add in ${viewName}.${present.size > 0 ? ` Already there: ${[...present].join(', ')}.` : ''}${hidden}`;
        if (placed.length > 0) await modifyDrawing(shim, tab, { messageName: 'onshapeCreateAnnotations', annotations: placed.map((p) => balloonAnnotation(p.item, p.position, view.viewId!, p.line, p.coordinate)) });
        // A balloon whose part is hidden in this view cannot be placed again, so it stays where it is.
        const moved = movable.filter((c) => placed.some((p) => p.item === number(c)));
        const gone = [...wrong, ...moved].map((c) => c.logicalId);
        if (gone.length > 0) await modifyDrawing(shim, tab, { messageName: 'onshapeDeleteEntities', entities: gone });
        const removed = [
          wrong.length > 0 ? `\nRemoved because their part is gone or has another number now: ${wrong.map(number).join(', ')}.` : '',
          moved.length > 0 ? `\nMoved because they covered the model: ${moved.map(number).join(', ')}.` : '',
          covering.length > moved.length ? `\nStill covering the model, move by hand: ${covering.filter((c) => !moved.includes(c)).map(number).join(', ')}.` : '',
        ].join('');
        const after = (await exportSheets(shim, tab)).find((s) => s.name === name);
        return `Placed ${placed.length} balloons in ${viewName}: ${placed.map((p) => `${p.item} ${p.name}`).join(', ') || 'none'}.${removed}${hidden}${crowded(placed.filter((p) => !p.free).map((p) => p.item))}${problems(after)}`;
      }),
    },
    {
      name: 'remove_broken_annotations',
      description: 'Delete the dimensions, balloons and symbols on a sheet that lost what they were attached to or measure nothing: the ones get_drawing lists as BROKEN. Works without opening the drawing.',
      inputSchema: { type: 'object', properties: { tab: TAB, sheet: SHEET }, required: ['sheet'] },
      handler: async (args) => write(async () => {
        const { tab } = await findDrawing(shim, args.tab);
        const name = asString(args.sheet, 'sheet');
        const broken = findSheet(await exportSheets(shim, tab), name).annotations.map((a) => ({ type: a.type, body: bodyOf(a), reason: brokenBecause(a) })).filter(({ body, reason }) => reason && body.logicalId);
        if (broken.length === 0) return `Nothing on ${name} is broken.`;
        await modifyDrawing(shim, tab, { messageName: 'onshapeDeleteEntities', entities: broken.map(({ body }) => body.logicalId) });
        return `Removed from ${name}: ${broken.map(({ type, body }) => `${type.split('::')[1]?.toLowerCase()} "${plainText(body.displayedValue ?? body.contents ?? '')}"`).join(', ')}.`;
      }),
    },
  ];
}
